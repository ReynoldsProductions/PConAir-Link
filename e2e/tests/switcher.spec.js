import { test, expect } from '@playwright/test';

// Runs after pipelines.spec.js on the same console: reuses its encode pipeline "enc" (primary input:cam2).
// The fake pcl-switcher (support/stack.js) is driven over its /__set and /__calls endpoints.
test.describe.configure({ mode: 'serial' });

const SW = `http://127.0.0.1:${Number(process.env.E2E_SWITCHER_PORT || Number(process.env.E2E_PORT || 20810) + 1)}`;
const CSRF = { 'X-PCL-Request': '1' };
const status = (over = {}) => ({
  state: 'on-air', role: 'PRIMARY', onAir: 'input:cam2', preview: null, failoverActive: false, locked: false,
  sources: { 'input:cam2': { healthy: true, lastFrameAgeMs: 20 } }, ...over,
});

let page;
test.beforeAll(async ({ browser, playwright }) => {
  page = await (await browser.newContext({ httpCredentials: { username: 'engineer', password: process.env.E2E_PASSWORD || 'e2e-password-123' }, viewport: { width: 1280, height: 900 } })).newPage();
  page.on('dialog', (d) => d.accept());
  const api = await playwright.request.newContext();
  await api.post(`${SW}/__set`, { data: { reset: true, reachable: true, pipelines: { enc: status() } } });
  await page.request.post('/api/pipelines/enc/start', { headers: CSRF, data: {} });
  await page.goto('/#pipelines');
});

const enc = () => page.locator('#pipelines .card[data-pipeline="enc"]');
const setSwitcher = (data) => page.request.post(`${SW}/__set`, { data });
const calls = async () => (await page.request.get(`${SW}/__calls`)).json();

test('on-air role pill follows the switcher status', async () => {
  await expect(enc().locator('.onair')).toHaveText('PRIMARY', { timeout: 10_000 });
  await expect(enc().locator('.onair')).toHaveClass(/role-primary/);
  for (const [role, cls] of [['BACKUP', 'role-backup'], ['PLACEHOLDER', 'role-placeholder'], ['MANUAL', 'role-manual']]) {
    await setSwitcher({ pipelines: { enc: status({ role, failoverActive: role !== 'MANUAL' }) } });
    await expect(enc().locator('.onair')).toHaveText(role, { timeout: 10_000 });
    await expect(enc().locator('.onair')).toHaveClass(new RegExp(cls));
  }
  await expect(enc().locator('.sw-note')).toContainText('MANUAL');
});

test('source health dots show healthy and lost sources', async () => {
  await setSwitcher({ pipelines: { enc: status({ sources: { 'input:cam2': { healthy: false, lastFrameAgeMs: 5300 } } }) } });
  const dot = enc().locator('[data-source="input:cam2"]');
  await expect(dot).toHaveAttribute('data-health', 'lost', { timeout: 10_000 });
  await expect(dot).toHaveAttribute('title', /no frames/);
  await setSwitcher({ pipelines: { enc: status() } });
  await expect(dot).toHaveAttribute('data-health', 'ok', { timeout: 10_000 });
});

test('control buttons call the routes (emergency without a confirm)', async () => {
  await setSwitcher({ reset: true });
  let confirms = 0;
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => { confirms += 1; d.accept(); });
  await enc().getByRole('button', { name: 'Cut to backup' }).click();
  await expect.poll(async () => (await calls()).length).toBe(1);
  await enc().getByRole('button', { name: 'Swap' }).click();
  await enc().getByRole('button', { name: 'Lock', exact: true }).click();
  await enc().getByRole('button', { name: 'EMERGENCY' }).click();
  await expect.poll(async () => (await calls()).map((c) => c.action)).toEqual(['cut', 'swap', 'lock', 'emergency']);
  const all = await calls();
  expect(all[0].body).toMatchObject({ to: 'backup', actor: 'engineer' });
  expect(all[2].body).toMatchObject({ locked: true });
  expect(confirms).toBe(0);
  await expect(enc().locator('.onair')).toHaveText('PLACEHOLDER', { timeout: 10_000 });
  await expect(enc().getByRole('button', { name: 'Unlock' })).toBeVisible({ timeout: 10_000 });
  await enc().screenshot({ path: 'screenshots/switcher-card.png' });
});

test('controls are disabled with a tooltip while the switcher is unreachable', async () => {
  await setSwitcher({ reachable: false });
  const emergency = enc().getByRole('button', { name: 'EMERGENCY' });
  await expect(emergency).toBeDisabled({ timeout: 10_000 });
  await expect(emergency).toHaveAttribute('title', 'Switcher unreachable');
  await expect(enc().locator('.onair')).toHaveText('OFF');
  await setSwitcher({ reachable: true });
  await expect(emergency).toBeEnabled({ timeout: 10_000 });
});
