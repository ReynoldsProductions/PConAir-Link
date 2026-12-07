import { test, expect } from '@playwright/test';

// Media library page + extra-sources picker: upload -> conform -> ready -> add as extra -> master-control tile.
test.describe.configure({ mode: 'serial' });

const SHOTS = '../docs/findings/3H/';
const CSRF = { 'X-C2C-Request': '1' };
const ADMIN = { username: 'engineer', password: process.env.E2E_PASSWORD || 'e2e-password-123' };
const OPERATOR = { username: 'lib-op', password: 'operator-e2e-pass-4' };
// Passes the e2e ffprobe stand-in (starts like an MP4/MOV); the ffmpeg stand-in conforms it instantly.
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypqt  '), Buffer.alloc(64)]);
const TILE = /^[0-9a-f]{12}-Ad-Break\.mp4$/;

let admin;
let page;

test.beforeAll(async ({ browser, playwright, baseURL }) => {
  admin = await playwright.request.newContext({ baseURL, httpCredentials: ADMIN, extraHTTPHeaders: CSRF });
  await admin.post('/api/users', { data: { name: OPERATOR.username, password: OPERATOR.password, role: 'operator' } });
  const created = await admin.post('/api/pipelines', {
    data: { name: 'lib', mode: 'encode', format: { size: '720p', fps: '30000/1001' }, sources: { primary: 'input:cam1', backup: 'input:cam2' }, outputs: {} },
  });
  expect(created.status(), await created.text()).toBe(201);
  page = await (await browser.newContext({ httpCredentials: ADMIN, viewport: { width: 1600, height: 1000 } })).newPage();
});

const extras = async () => (await (await admin.get('/api/pipelines')).json()).data.pipelines.find((p) => p.name === 'lib').sources.extra;

test('Media tab: drop zone, accepted-formats note, upload converts to ready with a short name', async () => {
  await page.goto('/#media');
  await expect(page.locator('#view-media')).toBeVisible();
  await expect(page.locator('#media-drop')).toContainText('PNG/JPEG up to 10 MB');
  await expect(page.locator('#media-drop')).toContainText('2 GiB');
  await page.locator('#library-file').setInputFiles({ name: 'Ad Break.mov', mimeType: 'video/quicktime', buffer: mp4 });
  const card = page.locator('.media-card', { hasText: 'Ad-Break.mp4' });
  await expect(card).toHaveCount(1, { timeout: 20_000 });
  await expect(card.locator('.media-card-name')).toHaveText('Ad-Break.mp4');
  await expect(card.locator('.media-state')).toHaveText('ready', { timeout: 20_000 });
  await expect(card).toContainText('Loop');
  await expect(card).toContainText('Not used by any pipeline');
  await expect(page.locator('.up-row .up-msg')).toContainText(/done|converting/);
  await expect(card.locator('img')).toHaveAttribute('src', /\/api\/media\/.+\/thumb$/); // the ffmpeg stand-in cannot render a poster
});

test('upload errors are explained', async () => {
  await page.locator('#library-file').setInputFiles({ name: 'notes.mov', mimeType: 'video/quicktime', buffer: Buffer.from('not a video at all') });
  await expect(page.locator('.up-row.up-failed .up-msg')).toContainText(/Unsupported file type|Rejected/, { timeout: 10_000 });
});

test('editor: extra sources picker lists ready media, orders extras, saves them', async () => {
  await page.locator('#tab-pipelines').click();
  await page.locator('#pipelines .card[data-pipeline="lib"]').getByRole('button', { name: 'Edit' }).click();
  const choice = page.locator('#extras-choices li', { hasText: 'Ad-Break.mp4' });
  await expect(choice).toHaveCount(1);
  await expect(choice.locator('input')).toBeEnabled();
  await expect(page.locator('#extras-choices li[data-ref="input:cam1"] input')).toBeDisabled(); // already primary
  await choice.locator('input').check();
  await page.locator('#extras-choices li[data-ref="bars"] input').check();
  await expect(page.locator('#extras-order li')).toHaveCount(2);
  await page.getByRole('button', { name: /Move up bars/ }).click();
  await expect(page.locator('#extras-order li').first()).toContainText('bars');
  await page.screenshot({ path: SHOTS + 'editor-extras-picker.png' });
  await page.locator('#pd-save').click();
  await expect(page.locator('#pipeline-drawer')).toBeHidden();
  const saved = await extras();
  expect(saved[0]).toBe('bars');
  expect(saved[1]).toMatch(/^media:[0-9a-f]{12}-Ad-Break\.mp4$/);
});

test('master control shows the clip as a tile with its short name, in the chosen order', async () => {
  await page.goto('/#/mc/lib');
  const tiles = page.locator('.mc-tile');
  await expect(tiles).toHaveCount(5); // cam1, cam2, bars, clip, slate
  await expect(tiles.nth(2)).toHaveAttribute('data-ref', 'bars');
  await expect(tiles.nth(3).locator('.tile-label')).toHaveText('Ad-Break.mp4 · extra');
  await expect(tiles.nth(3).locator('.tile-label')).not.toContainText(/[0-9a-f]{12}-/);
});

test('library: usage shown, delete refused with the pipeline list, then allowed once removed', async ({ browser }) => {
  await page.goto('/#pipelines');
  await page.locator('#tab-media').click();
  const card = page.locator('.media-card', { hasText: 'Ad-Break.mp4' });
  await expect(card).toContainText('Used by: lib');
  await page.screenshot({ path: SHOTS + 'library-desktop.png' });
  await page.setViewportSize({ width: 820, height: 1100 });
  await page.screenshot({ path: SHOTS + 'library-tablet.png' });
  await page.setViewportSize({ width: 1600, height: 1000 });

  page.once('dialog', (d) => d.accept());
  await card.getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('#media-note')).toContainText(/used by pipeline.*lib/);

  const ctx = await browser.newContext({ httpCredentials: { username: OPERATOR.username, password: OPERATOR.password }, viewport: { width: 1600, height: 1000 } });
  const op = await ctx.newPage();
  await op.goto('/#media');
  await expect(op.locator('.media-card', { hasText: 'Ad-Break.mp4' })).toBeVisible();
  await expect(op.locator('#media-drop')).toBeHidden();
  await expect(op.locator('.media-del')).toHaveCount(0);
  await ctx.close();

  await admin.put('/api/pipelines/lib', { data: { sources: { primary: 'input:cam1', backup: 'input:cam2', extra: [] }, outputs: {}, mode: 'encode', format: { size: '720p', fps: '30000/1001' }, renditions: [{ id: 'main' }], failover: {} } });
  expect(await extras()).toEqual([]);
  page.once('dialog', (d) => d.accept());
  await page.locator('.media-card', { hasText: 'Ad-Break.mp4' }).getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('.media-card', { hasText: 'Ad-Break.mp4' })).toHaveCount(0, { timeout: 10_000 });
  expect(TILE.test('abc123def456-Ad-Break.mp4')).toBe(true);
});
