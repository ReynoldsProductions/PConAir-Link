import { test, expect } from '@playwright/test';

// Master-control view (#/mc/<pipeline>) against the console with the fake c2c-switcher (support/stack.js).
test.describe.configure({ mode: 'serial' });

const SW = `http://127.0.0.1:${Number(process.env.E2E_SWITCHER_PORT || Number(process.env.E2E_PORT || 20810) + 1)}`;
const SHOTS_3F = '../docs/findings/3F/';
const CSRF = { 'X-C2C-Request': '1' };
const ADMIN = { username: 'engineer', password: process.env.E2E_PASSWORD || 'e2e-password-123' };
const OPERATOR = { username: 'mc-op', password: 'operator-e2e-pass-2' };
const status = (over = {}) => ({
  state: 'on-air', role: 'PRIMARY', onAir: 'input:cam1', preview: null, failoverActive: false, locked: false,
  sources: { 'input:cam1': { healthy: true, lastFrameAgeMs: 20 }, 'input:cam2': { healthy: true, lastFrameAgeMs: 20 } }, ...over,
});

let page;
const setSwitcher = (data) => page.request.post(`${SW}/__set`, { data });
const calls = async () => (await page.request.get(`${SW}/__calls`)).json();
const tile = (ref) => page.locator(`.mc-tile[data-ref="${ref}"]`);

test.beforeAll(async ({ browser, playwright, baseURL }) => {
  const admin = await playwright.request.newContext({ baseURL, httpCredentials: ADMIN, extraHTTPHeaders: CSRF });
  await admin.post('/api/users', { data: { name: OPERATOR.username, password: OPERATOR.password, role: 'operator' } });
  const created = await admin.post('/api/pipelines', {
    data: { name: 'mc', mode: 'encode', format: { size: '720p', fps: '30000/1001' }, sources: { primary: 'input:cam1', backup: 'input:cam2', extra: ['bars'] }, outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: 'TESTKEY-mc-0000', enabled: true } } },
  });
  expect(created.status(), await created.text()).toBe(201);
  await admin.post('/api/pipelines/mc/start', { data: {} });
  await admin.dispose();
  await playwright.request.newContext().then((a) => a.post(`${SW}/__set`, { data: { reset: true, reachable: true, pipelines: { mc: status() } } }));
  page = await (await browser.newContext({ httpCredentials: ADMIN, viewport: { width: 1920, height: 1080 } })).newPage();
  page.on('dialog', (d) => d.accept());
  await page.goto('/#/mc/mc');
});

test('tiles show tally: red on air, green preview; click previews, TAKE puts it on air', async () => {
  await expect(page.locator('#view-mc')).toBeVisible();
  await expect(page.locator('#view-inputs')).toBeHidden();
  await expect(page.locator('.mc-tile')).toHaveCount(4); // cam1, cam2, bars, slate
  await expect(tile('input:cam1')).toHaveAttribute('data-tally', 'program', { timeout: 10_000 });
  await expect(page.locator('.mc-take')).toBeDisabled();
  await tile('input:cam2').click();
  await expect(tile('input:cam2')).toHaveAttribute('data-tally', 'preview', { timeout: 10_000 });
  await expect(page.locator('.mc-pvw-src')).toHaveText('input:cam2');
  await page.locator('.mc-take').click();
  await expect(tile('input:cam2')).toHaveAttribute('data-tally', 'program', { timeout: 10_000 });
  await expect(page.locator('.mc-banner')).toContainText('MANUAL – auto-failover paused');
  expect((await calls()).map((c) => c.action).slice(-2)).toEqual(['preview', 'take']);
  await page.screenshot({ path: 'screenshots/mc-1080p.png' });
  await page.screenshot({ path: SHOTS_3F + 'mc-1080p.png' });
});

test('keyboard: 1-9 preview, space takes, typing is safe, Esc dismisses', async () => {
  await setSwitcher({ reset: true, pipelines: { mc: status() } });
  await expect(tile('input:cam1')).toHaveAttribute('data-tally', 'program', { timeout: 10_000 });
  await page.keyboard.press('2');
  await expect(tile('input:cam2')).toHaveAttribute('data-tally', 'preview', { timeout: 10_000 });
  await page.keyboard.press('Escape');
  await expect(page.locator('.mc-take')).toBeDisabled();
  await page.keyboard.press('2');
  await expect(page.locator('.mc-take')).toBeEnabled({ timeout: 10_000 });
  // typing in a field must not take
  await page.evaluate(() => { const i = document.createElement('input'); i.id = 'scratch'; document.body.append(i); i.focus(); });
  await page.keyboard.type('x y');
  expect((await calls()).map((c) => c.action)).not.toContain('take');
  await page.evaluate(() => document.getElementById('scratch').remove());
  await page.keyboard.press('Space');
  await expect.poll(async () => (await calls()).map((c) => c.action).includes('take')).toBe(true);
  await expect(tile('input:cam2')).toHaveAttribute('data-tally', 'program', { timeout: 10_000 });
});

test('double-click hot cuts; emergency cuts to placeholder without a confirm', async () => {
  await setSwitcher({ reset: true, pipelines: { mc: status() } });
  let confirms = 0;
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => { confirms += 1; d.accept(); });
  await tile('input:cam2').dblclick();
  await expect.poll(async () => (await calls()).some((c) => c.action === 'cut' && c.body.to === 'input:cam2')).toBe(true);
  await page.locator('.mc-emergency').click();
  await expect(page.locator('.mc-role')).toHaveText('PLACEHOLDER', { timeout: 10_000 });
  expect(confirms).toBe(0);
  await page.locator('.mc-lock').click();
  await expect(page.locator('.mc-lock')).toHaveText('Unlock', { timeout: 10_000 });
  await page.locator('.mc-swap').click();
  await expect.poll(async () => (await calls()).map((c) => c.action)).toContain('swap');
});

test('failover banner, lost-source tally and the event log', async () => {
  await setSwitcher({ pipelines: { mc: status({ role: 'BACKUP', failoverActive: true, locked: false, onAir: 'input:cam2', sources: { 'input:cam1': { healthy: false }, 'input:cam2': { healthy: true } } }) } });
  await expect(page.locator('.mc-banner')).toContainText('FAILOVER ACTIVE', { timeout: 10_000 });
  await expect(tile('input:cam1')).toHaveAttribute('data-health', 'lost');
  await expect(page.locator('.mc-events')).toContainText('cut to placeholder (emergency)', { timeout: 10_000 });
  await expect(page.locator('.mc-events')).toContainText('engineer');
  await expect(page.locator('.mc-slots [data-slot="primary"]')).toBeVisible();
});

test('double-click previews once and cuts; the log has no duplicate preview line', async () => {
  await setSwitcher({ reset: true, pipelines: { mc: status() } });
  await tile('input:cam2').dblclick();
  await expect.poll(async () => (await calls()).map((c) => c.action)).toEqual(['preview', 'cut']);
});

test('removed on-air source, frozen program and the last reconfig show up', async () => {
  const reconfig = { at: new Date().toISOString(), mode: 'live', restartRequired: false, reasons: [], added: ['black'], removed: ['input:cam3'], updated: [], deferred: ['input:cam3'], settings: {}, error: null };
  await setSwitcher({ pipelines: { mc: status({ onAir: 'input:cam3', role: 'MANUAL', frozen: true, pendingRemoval: ['input:cam3'], reconfig, sources: { 'input:cam1': { healthy: true }, 'input:cam2': { healthy: true }, 'input:cam3': { healthy: true } } }) } });
  await expect(tile('input:cam3')).toHaveAttribute('data-removing', '1', { timeout: 10_000 });
  await expect(tile('input:cam3')).toHaveAttribute('data-tally', 'program');
  await expect(tile('input:cam3').locator('.tile-badge')).toHaveText('removing after cut');
  await expect(tile('input:cam1').locator('.tile-badge')).toBeHidden();
  await expect(page.locator('.mc-banner')).toContainText('FROZEN – holding last frame');
  await expect(page.locator('.mc-pgm')).toHaveAttribute('data-frozen', '1');
  await expect(page.locator('.mc-events')).toContainText('Config applied live (+black -input:cam3); on air until cut away: input:cam3');
  await page.screenshot({ path: SHOTS_3F + 'mc-1080p-reconfig.png' });
  await setSwitcher({ pipelines: { mc: status() } });
  await expect(page.locator('.mc-pgm')).toHaveAttribute('data-frozen', '', { timeout: 10_000 });
  await expect(tile('input:cam3')).toHaveCount(0);
});

test('editing a running pipeline: restart and on-air removal need a confirmation, live edits do not', async () => {
  await setSwitcher({ reset: true, pipelines: { mc: status({ onAir: 'input:cam2', role: 'BACKUP' }) } });
  await page.goto('/#pipelines');
  const messages = [];
  page.removeAllListeners('dialog');
  let accept = false;
  page.on('dialog', (d) => { messages.push(d.message()); (accept ? d.accept() : d.dismiss()); });
  await page.locator('#pipelines .card[data-pipeline="mc"] .pl-edit').click();
  await expect(page.locator('#pipeline-drawer')).toBeVisible();
  // 1. a live edit (label) saves without a prompt
  await page.locator('#pipeline-form [name="label"]').fill('MC live');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#pipeline-drawer')).toBeHidden();
  expect(messages).toEqual([]);
  // 2. a video change restarts the engine: declined -> nothing saved
  await page.locator('#pipelines .card[data-pipeline="mc"] .pl-edit').click();
  await page.locator('#pipeline-form [name="kbps"]').fill('4321');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toMatch(/restarts the engine.*2-3 second gap.*recording split/s);
  await expect(page.locator('#pipeline-drawer')).toBeVisible();
  // 3. removing the source on air (cam2) is called out; accepting saves
  await page.locator('#pipeline-form [name="kbps"]').fill('');
  await page.locator('#pipeline-form [name="backup"]').selectOption('');
  accept = true;
  await page.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => messages.length).toBe(2);
  expect(messages[1]).toContain('input:cam2 is on air and is being removed');
  expect(messages[1]).toContain('stays on air until you cut away');
  await expect(page.locator('#pipeline-drawer')).toBeHidden();
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => d.accept());
  await page.goto('/#/mc/mc');
});

test('unreachable switcher disables the controls', async () => {
  await setSwitcher({ reachable: false });
  await expect(page.locator('.mc-take')).toBeDisabled({ timeout: 10_000 });
  await expect(page.locator('.mc-emergency')).toBeDisabled();
  await expect(page.locator('.mc-banner')).toContainText('Switcher unreachable');
  await setSwitcher({ reachable: true });
  await expect(page.locator('.mc-emergency')).toBeEnabled({ timeout: 10_000 });
});

test('tablet layout fits without horizontal scroll', async () => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await expect(page.locator('.mc-emergency')).toBeVisible();
  const wide = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1 && e.offsetParent).map((e) => `${e.tagName}.${e.className}`).slice(0, 5));
  expect(wide).toEqual([]);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: 'screenshots/mc-tablet.png', fullPage: true });
  await page.screenshot({ path: SHOTS_3F + 'mc-tablet.png', fullPage: true });
  expect(await page.evaluate(() => getComputedStyle(document.querySelector('header')).position)).toBe('static');
});

test('operator gets the same view with no admin controls, and leaving returns to Pipelines', async ({ browser }) => {
  const op = await (await browser.newContext({ httpCredentials: OPERATOR, viewport: { width: 1280, height: 800 } })).newPage();
  await op.goto('/');
  await expect(op.locator('#who')).toHaveText('mc-op · operator');
  await op.getByRole('tab', { name: 'Pipelines' }).click();
  await op.locator('#pipelines .card[data-pipeline="mc"] .pl-mc').click();
  await expect(op.locator('#view-mc')).toBeVisible();
  await expect(op.locator('#view-mc [data-admin]')).toHaveCount(0);
  await expect(op.locator('.mc-events')).toBeVisible();
  await op.locator('.mc-back').click();
  await expect(op.locator('#view-pipelines')).toBeVisible();
  await expect(op.locator('#view-mc')).toBeHidden();
});
