import { test, expect } from '@playwright/test';

// Auto-return to primary: editor checkbox (admin) and the master-control toggle (operator).
test.describe.configure({ mode: 'serial' });

const SW = `http://127.0.0.1:${Number(process.env.E2E_SWITCHER_PORT || Number(process.env.E2E_PORT || 20810) + 1)}`;
const SHOTS = '../docs/findings/3G/';
const CSRF = { 'X-C2C-Request': '1' };
const ADMIN = { username: 'engineer', password: process.env.E2E_PASSWORD || 'e2e-password-123' };
const OPERATOR = { username: 'ar-op', password: 'operator-e2e-pass-3' };

let admin;
let page;
const stored = async () => (await (await admin.get('/api/pipelines')).json()).data.pipelines.find((p) => p.name === 'ar').failover;

test.beforeAll(async ({ browser, playwright, baseURL }) => {
  admin = await playwright.request.newContext({ baseURL, httpCredentials: ADMIN, extraHTTPHeaders: CSRF });
  await admin.post('/api/users', { data: { name: OPERATOR.username, password: OPERATOR.password, role: 'operator' } });
  const created = await admin.post('/api/pipelines', {
    data: { name: 'ar', mode: 'encode', format: { size: '720p', fps: '30000/1001' }, sources: { primary: 'input:cam1', backup: 'input:cam2' }, outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: 'TESTKEY-ar-0000', enabled: true } } },
  });
  expect(created.status(), await created.text()).toBe(201);
  await admin.post('/api/pipelines/ar/start', { data: {} });
  const sw = await playwright.request.newContext();
  await sw.post(`${SW}/__set`, { data: { reset: true, reachable: true, pipelines: { ar: { state: 'on-air', role: 'BACKUP', onAir: 'input:cam2', preview: null, failoverActive: true, locked: false, sources: { 'input:cam1': { healthy: true }, 'input:cam2': { healthy: true } } } } } });
  await sw.dispose();
  page = await (await browser.newContext({ httpCredentials: ADMIN, viewport: { width: 1600, height: 1000 } })).newPage();
});

test('editor: checkbox replaces the select, stable field follows it, stored values stay manual / after-stable', async () => {
  await page.goto('/#pipelines');
  await page.locator('#pipelines .card[data-pipeline="ar"]').getByRole('button', { name: 'Edit' }).click();
  const box = page.locator('#pipeline-form [name="autoReturn"]');
  await expect(box).toHaveAttribute('type', 'checkbox');
  await expect(box).not.toBeChecked();
  await expect(page.locator('#pipeline-form .stable-row')).toBeHidden();
  await expect(page.locator('#pipeline-form .auto-return-help')).toContainText('backup stays on air');
  await page.screenshot({ path: SHOTS + 'editor-auto-return-off.png' });
  await box.check();
  await expect(page.locator('#pipeline-form .stable-row')).toBeVisible();
  await page.locator('#pipeline-form [name="stableSeconds"]').fill('20');
  await page.screenshot({ path: SHOTS + 'editor-auto-return-on.png' });
  await page.locator('#pd-save').click();
  await expect(page.locator('#pipeline-drawer')).toBeHidden();
  const f = await stored();
  expect([f.autoReturn, f.stableSeconds]).toEqual(['after-stable', 20]);
});

test('master control: operator toggles auto-return live; backup-held note shows while it is off', async ({ browser }) => {
  const ctx = await browser.newContext({ httpCredentials: { username: OPERATOR.username, password: OPERATOR.password }, viewport: { width: 1600, height: 1000 } });
  const op = await ctx.newPage();
  await op.goto('/#/mc/ar');
  const toggle = op.locator('.mc-autoreturn');
  await expect(toggle).toContainText('ON', { timeout: 10_000 });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(op.locator('.mc-banner')).not.toContainText('Backup held');
  await toggle.click();
  await expect(toggle).toContainText('OFF', { timeout: 10_000 });
  await expect(op.locator('.mc-banner')).toContainText('Backup held - auto-return off');
  expect((await stored()).autoReturn).toBe('manual');
  await op.screenshot({ path: SHOTS + 'mc-auto-return-off.png' });
  await toggle.click();
  await expect(toggle).toContainText('ON', { timeout: 10_000 });
  expect((await stored()).autoReturn).toBe('after-stable');
  await ctx.close();
});
