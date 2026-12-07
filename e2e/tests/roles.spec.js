import { test, expect } from '@playwright/test';

const ADMIN = { username: 'engineer', password: process.env.E2E_PASSWORD || 'e2e-password-123' };
const OPERATOR = { username: 'show-op', password: 'operator-e2e-pass-1' };

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright, baseURL }) => {
  const api = await playwright.request.newContext({ baseURL, httpCredentials: ADMIN, extraHTTPHeaders: { 'X-C2C-Request': '1' } });
  const res = await api.post('/api/users', { data: { name: OPERATOR.username, password: OPERATOR.password, role: 'operator' } });
  expect([201, 409]).toContain(res.status());
  await api.dispose();
});

test('operator sees the controls to run a show but none of the admin controls', async ({ browser }) => {
  const page = await (await browser.newContext({ httpCredentials: OPERATOR })).newPage();
  await page.goto('/');
  await expect(page.locator('#who')).toHaveText('show-op · operator');
  await expect(page.getByRole('button', { name: '+ Add input' })).toBeHidden();
  await expect(page.locator('#start-all')).toBeVisible();
  await page.getByRole('tab', { name: 'Pipelines' }).click();
  await expect(page.getByRole('button', { name: '+ New pipeline' })).toBeHidden();
  await expect(page.locator('#banner')).toBeHidden();
});

test('admin sees everything and the audit log shows the user change', async ({ browser }) => {
  const page = await (await browser.newContext({ httpCredentials: ADMIN })).newPage();
  await page.goto('/');
  await expect(page.locator('#who')).toHaveText('engineer · admin');
  await expect(page.getByRole('button', { name: '+ Add input' })).toBeVisible();
  const audit = await page.request.get('/api/audit?action=user.');
  const entries = (await audit.json()).data.entries;
  expect(entries.some((e) => e.action === 'user.create' && e.target === OPERATOR.username)).toBe(true);
  expect(JSON.stringify(entries)).not.toContain(OPERATOR.password);
});
