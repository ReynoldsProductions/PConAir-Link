import { test, expect } from '@playwright/test';

// Recordings list: Download link, second-click delete, trash restore / purge, operator view. Console from support/stack.js
// (RECORDINGS_DELETE_ENABLED=1, two seeded recordings under E2E/cam1).
test.describe.configure({ mode: 'serial' });

const SHOTS = '../docs/screenshots/';
const CSRF = { 'X-PCL-Request': '1' };
const ADMIN = { username: 'engineer', password: process.env.E2E_PASSWORD || 'e2e-password-123' };
const OPERATOR = { username: 'rec-op', password: 'operator-e2e-pass-6' };
const T1 = 'E2E/cam1/demo_T001_2026-12-08_10-00-00_s0.ts';
const row = (page, take) => page.locator('#recordings tr', { hasText: take });

let page;
test.beforeAll(async ({ browser, playwright, baseURL }) => {
  const admin = await playwright.request.newContext({ baseURL, httpCredentials: ADMIN, extraHTTPHeaders: CSRF });
  await admin.post('/api/users', { data: { name: OPERATOR.username, password: OPERATOR.password, role: 'operator' } });
  await admin.dispose();
  page = await (await browser.newContext({ httpCredentials: ADMIN, viewport: { width: 1500, height: 1000 } })).newPage();
  await page.goto('/');
});

test('each finished recording has a Download link that serves the file', async () => {
  const link = row(page, 'T001').getByRole('link', { name: 'Download' });
  await expect(link).toHaveAttribute('href', `/api/recordings/download?path=${encodeURIComponent(T1)}`);
  const res = await page.request.get(await link.getAttribute('href'));
  expect(res.status()).toBe(200);
  expect(await res.text()).toBe('video:demo_T001_2026-12-08_10-00-00_s0');
  expect(res.headers()['content-disposition']).toContain('attachment');
});

test('operators can download but see no delete or trash controls and the API refuses them', async ({ browser, playwright, baseURL }) => {
  const admin = await playwright.request.newContext({ baseURL, httpCredentials: ADMIN, extraHTTPHeaders: CSRF });
  expect((await admin.post('/api/recordings/trash/restore', { data: { id: '1700000000000-deadbeef' } })).status()).toBe(404);
  await admin.dispose();
  const op = await (await browser.newContext({ httpCredentials: { username: OPERATOR.username, password: OPERATOR.password }, viewport: { width: 1500, height: 1000 } })).newPage();
  await op.goto('/');
  await expect(op.locator('#recordings tr', { hasText: 'No recordings' })).toHaveCount(0);
  await expect(op.getByRole('link', { name: 'Download' }).first()).toBeVisible();
  await expect(op.getByRole('button', { name: 'Delete' })).toHaveCount(0);
  await expect(op.locator('#trash')).toBeHidden();
  const refused = await op.request.post('/api/recordings/delete', { data: { path: 'E2E/cam1/demo_T002_2026-12-08_10-05-00_s0.ts' }, headers: CSRF });
  expect(refused.status()).toBe(403);
});

test('delete needs a second click, then the file is in the trash and gone from the list', async () => {
  await expect(page.locator('#trash')).toBeVisible();
  const del = row(page, 'T001').getByRole('button', { name: 'Delete' });
  await del.click();
  await expect(del).toHaveText('Click again to delete');
  await expect(row(page, 'T001')).toHaveCount(1); // armed, not deleted yet
  await page.locator('#view-inputs > section').nth(1).screenshot({ path: SHOTS + 'recordings-delete-armed.png' });
  await del.click();
  await expect(row(page, 'T001')).toHaveCount(0);
  await expect(page.locator('#trash-items tr')).toHaveCount(1);
  await expect(page.locator('#trash-items')).toContainText(T1);
  await expect(page.locator('#trash-note')).toContainText('Kept 30 days');
  await page.locator('#trash').screenshot({ path: SHOTS + 'recordings-trash.png' });
});

test('an armed delete disarms by itself', async () => {
  const del = row(page, 'T002').getByRole('button', { name: 'Delete' });
  await del.click();
  await expect(del).toHaveText('Click again to delete');
  await expect(del).toHaveText('Delete', { timeout: 6000 });
});

test('restore brings it back; "Delete now" and "Empty trash" erase only after a second click', async () => {
  await page.locator('#trash-items tr').getByRole('button', { name: 'Restore' }).click();
  await expect(page.locator('#trash-items tr')).toHaveCount(0);
  await expect(row(page, 'T001')).toHaveCount(1);
  for (const take of ['T001', 'T002']) {
    const del = row(page, take).getByRole('button', { name: 'Delete' });
    await del.click();
    await del.click();
    await expect(row(page, take)).toHaveCount(0);
  }
  await expect(page.locator('#trash-items tr')).toHaveCount(2);
  const now = page.locator('#trash-items tr').first().locator('button.danger'); // label changes when armed, so not by name
  await expect(now).toHaveText('Delete now');
  await now.click();
  await expect(page.locator('#trash-items tr')).toHaveCount(2); // armed only
  await now.click();
  await expect(page.locator('#trash-items tr')).toHaveCount(1);
  const empty = page.locator('#trash-empty');
  await empty.click();
  await empty.click();
  await expect(page.locator('#trash-items tr')).toHaveCount(0);
  await expect(page.locator('#trash-note')).toContainText('Empty');
  const gone = await page.request.get(`/api/recordings/download?path=${encodeURIComponent(T1)}`);
  expect(gone.status()).toBe(404);
});
