import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

// Tests share one console instance and run in order.
test.describe.configure({ mode: 'serial' });

const KEY_P = 'TESTKEY-primary-1a2b';
const KEY_B = 'TESTKEY-backup-9z8y';
const SHOTS = 'screenshots';
const bodies = []; // every response body seen by any page, scanned for secrets at the end

let page;
test.beforeAll(async ({ browser }) => {
  mkdirSync(SHOTS, { recursive: true });
  page = await (await browser.newContext({ httpCredentials: { username: 'engineer', password: process.env.E2E_PASSWORD || 'e2e-password-123' } })).newPage();
  page.on('response', async (res) => {
    if (res.url().includes('/api/')) bodies.push(await res.text().catch(() => ''));
  });
  page.on('dialog', (d) => d.accept());
  await page.goto('/#pipelines');
  await expect(page.getByRole('tab', { name: 'Pipelines' })).toHaveAttribute('aria-selected', 'true');
});

const card = () => page.locator('#pipelines .card[data-pipeline="show"]');
const slot = (s) => page.locator(`#pipeline-drawer fieldset[data-slot="${s}"]`);

async function openNew() {
  await page.getByRole('button', { name: '+ New pipeline' }).click();
  await expect(page.locator('#pipeline-drawer')).toBeVisible();
}

test('create a passthrough pipeline with the YouTube preset pair', async () => {
  await openNew();
  await page.locator('#pipeline-form [name="name"]').fill('show');
  await page.locator('#pipeline-form [name="label"]').fill('Main show');
  await page.locator('#pipeline-form [name="mode"]').selectOption('passthrough');
  await expect(page.locator('#pipeline-form [name="backup"]')).toBeHidden();
  await page.locator('#pipeline-form [name="primary"]').selectOption('input:cam1');

  await slot('primary').getByRole('checkbox', { name: 'Use this output' }).check();
  await slot('primary').locator('[name="preset"]').selectOption({ label: 'YouTube (primary)' });
  await slot('primary').locator('[name="streamKey"]').fill(KEY_P);
  // The paired preset fills the other slot.
  await expect(slot('secondary').locator('[name="preset"]')).toHaveValue('youtube-backup');
  await expect(slot('secondary').locator('[name="url"]')).toHaveValue(/b\.rtmps\.youtube\.com/);
  await slot('secondary').locator('[name="streamKey"]').fill(KEY_B);
  await page.screenshot({ path: `${SHOTS}/drawer-desktop.png` });
  await page.getByRole('button', { name: 'Save' }).click();

  await expect(page.locator('#pipeline-drawer')).toBeHidden();
  await expect(card()).toBeVisible();
  await expect(card().locator('.onair')).toHaveText('OFF');
  await expect(card().locator('.fmt')).toContainText('Passthrough');
  for (const s of ['primary', 'secondary']) {
    const row = card().locator(`[data-slot="${s}"]`);
    await expect(row).toBeVisible();
    await expect(row.locator('.slot-dest')).toContainText('rtmps://');
  }
  await expect(card().locator('[data-slot="primary"] .slot-dest')).toContainText('key ••••1a2b');
});

test('start shows both slots live and PRIMARY on air, then stop', async () => {
  await card().getByRole('button', { name: /^Start pipeline show/ }).click();
  await expect(card().locator('.onair')).toHaveText('PRIMARY', { timeout: 10_000 });
  await expect(card().locator('[data-slot="primary"] .slot-state')).toHaveText('live');
  await expect(card().locator('[data-slot="secondary"] .slot-state')).toHaveText('live');
  await expect(card().locator('[data-slot="primary"] .slot-stats')).toContainText('9310 kbps');
  await page.screenshot({ path: `${SHOTS}/card-desktop.png` });
  await card().getByRole('button', { name: /^Stop pipeline show/ }).click();
  await expect(card().locator('.onair')).toHaveText('OFF', { timeout: 10_000 });
  await expect(card().locator('[data-slot="primary"] .slot-state')).toHaveText('off');
});

test('recording cannot start while the pipeline is off', async () => {
  await expect(card().getByRole('button', { name: /Start recording/ })).toBeDisabled();
});

test('editing keeps the stored key when the field is left blank', async () => {
  await card().getByRole('button', { name: 'Edit' }).click();
  const key = slot('primary').locator('[name="streamKey"]');
  await expect(key).toHaveValue('');
  await expect(key).toHaveAttribute('type', 'password');
  await expect(slot('primary').locator('.key-hint')).toContainText('set ••••1a2b');
  await page.locator('#pipeline-form [name="label"]').fill('Main show (edited)');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#pipeline-drawer')).toBeHidden();
  await expect(card().locator('.name')).toHaveText('Main show (edited)');
  await expect(card().locator('[data-slot="primary"] .slot-dest')).toContainText('key ••••1a2b');
  await expect(card().locator('[data-slot="secondary"] .slot-dest')).toContainText('key ••••9z8y');
});

test('server validation errors are shown inline and the drawer stays open', async () => {
  await openNew();
  await page.locator('#pipeline-form [name="name"]').fill('bad');
  await page.locator('#pipeline-form [name="mode"]').selectOption('passthrough');
  await page.locator('#pipeline-form [name="primary"]').selectOption('input:cam2');
  await slot('primary').getByRole('checkbox', { name: 'Use this output' }).check();
  await slot('primary').locator('[name="protocol"]').selectOption('rtmps');
  await slot('primary').locator('[name="url"]').fill('http://not-rtmps.example.com/live');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(slot('primary').locator('.slot-error-msg')).toContainText('outputs.primary');
  await expect(page.locator('#pipeline-drawer')).toBeVisible();
  // A name error goes to the general message area.
  await page.locator('#pipeline-form [name="name"]').fill('Bad Name!');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#pd-error')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('#pipeline-drawer')).toBeHidden();
});

test('an encode pipeline warns above a preset bitrate limit but still saves', async () => {
  await openNew();
  await page.locator('#pipeline-form [name="name"]').fill('enc');
  await page.locator('#pipeline-form [name="primary"]').selectOption('input:cam2');
  await slot('primary').getByRole('checkbox', { name: 'Use this output' }).check();
  await slot('primary').locator('[name="preset"]').selectOption({ label: 'YouTube (primary)' });
  await page.locator('#pipeline-form [name="kbps"]').fill('12000');
  await expect(slot('primary').locator('.kbps-warn')).toContainText('advisory limit of 9000');
  await page.locator('#pipeline-form [name="size"]').selectOption('720p');
  await expect(page.locator('#pipeline-form [name="kbps"]')).toHaveValue('12000'); // edited by hand: not overwritten
  await slot('primary').locator('[name="streamKey"]').fill('TESTKEY-enc-0000');
  await slot('secondary').locator('[name="streamKey"]').fill('TESTKEY-enc-1111');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#pipeline-drawer')).toBeHidden();
  const enc = page.locator('#pipelines .card[data-pipeline="enc"]');
  await expect(enc.locator('.fmt')).toContainText('720p');
  await expect(enc.locator('.fmt')).toContainText('12 Mbps');
});

// A valid 1x1 PNG.
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('upload a placeholder image, use it, see inline errors, then delete it', async () => {
  const enc = page.locator('#pipelines .card[data-pipeline="enc"]');
  await enc.getByRole('button', { name: 'Edit' }).click();
  await expect(page.locator('#pipeline-drawer')).toBeVisible();
  const select = page.locator('#pipeline-form [name="placeholder"]');
  const file = page.locator('#media-file');

  await file.setInputFiles({ name: 'not-an-image.png', mimeType: 'image/png', buffer: Buffer.from('<svg/>') });
  await expect(page.locator('#media-error')).toContainText(/PNG, JPEG, MP4, MOV, MKV and TS/);

  await file.setInputFiles({ name: 'Show Slate.png', mimeType: 'image/png', buffer: PNG_1X1 });
  await expect(select).toHaveValue(/^media:[0-9a-f]{12}-Show-Slate\.png$/);
  await expect(page.locator('#media-error')).toBeHidden();
  await expect.poll(() => page.locator('#media-thumb').evaluate((i) => i.naturalWidth)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#pipeline-drawer')).toBeHidden();

  // In use: delete is refused and names the pipeline.
  await enc.getByRole('button', { name: 'Edit' }).click();
  await page.locator('#media-delete').click();
  await expect(page.locator('#media-error')).toContainText(/used by pipeline.*enc/);

  // Detach, save, then delete works.
  const value = await select.inputValue();
  await select.selectOption('');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#pipeline-drawer')).toBeHidden();
  await enc.getByRole('button', { name: 'Edit' }).click();
  await select.selectOption(value);
  await page.locator('#media-delete').click();
  await expect(select).toHaveValue('');
  await page.getByRole('button', { name: 'Cancel' }).click();
});

test('upload a loop: it converts, becomes selectable, and can be deleted', async () => {
  const enc = page.locator('#pipelines .card[data-pipeline="enc"]');
  await enc.getByRole('button', { name: 'Edit' }).click();
  const select = page.locator('#pipeline-form [name="placeholder"]');
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypqt  '), Buffer.alloc(64)]);

  await page.locator('#media-file').setInputFiles({ name: 'Show Loop.mov', mimeType: 'video/quicktime', buffer: mp4 });
  await expect(select).toHaveValue(/^media:[0-9a-f]{12}-Show-Loop\.mp4$/, { timeout: 20_000 });
  await expect(select.locator('option:checked')).toContainText(/^Loop: Show-Loop\.mp4 \(1920x1080, 5 s\)/);
  await expect(page.locator('#media-error')).toBeHidden();

  await page.locator('#media-file').setInputFiles({ name: 'bad.mov', mimeType: 'video/quicktime', buffer: Buffer.from('not a video at all') });
  await expect(page.locator('#media-error')).toContainText(/PNG, JPEG, MP4, MOV, MKV and TS/);

  await page.locator('#media-delete').click();
  await expect(select).toHaveValue('');
  await page.getByRole('button', { name: 'Cancel' }).click();
});

test('phone width screenshots and no secret reaches the page or the network', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${SHOTS}/card-phone.png`, fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await card().getByRole('button', { name: 'Edit' }).click();
  await page.screenshot({ path: `${SHOTS}/drawer-phone.png` });
  await page.getByRole('button', { name: 'Cancel' }).click();

  const html = await page.content();
  expect(html).not.toContain('TESTKEY-');
  const inputs = await page.locator('input').evaluateAll((els) => els.map((e) => e.value));
  expect(inputs.join('|')).not.toContain('TESTKEY-');
  expect(bodies.length).toBeGreaterThan(5);
  expect(bodies.filter((b) => b.includes('TESTKEY-'))).toEqual([]);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain('TESTKEY-');
});
