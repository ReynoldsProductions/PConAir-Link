import { test, expect } from '@playwright/test';

// Schedule panel on master control (#/mc/<pipeline>) against the console with the fake pcl-switcher schedule
// backend (support/stack.js): create a break, create a 2-clip playlist, run now, abort, delete.
test.describe.configure({ mode: 'serial' });

const SW = `http://127.0.0.1:${Number(process.env.E2E_SWITCHER_PORT || Number(process.env.E2E_PORT || 20810) + 1)}`;
const CSRF = { 'X-PCL-Request': '1' };
const ADMIN = { username: 'engineer', password: process.env.E2E_PASSWORD || 'e2e-password-123' };
// Passes the e2e ffprobe stand-in (starts like an MP4/MOV); the ffmpeg stand-in conforms it instantly.
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypqt  '), Buffer.alloc(64)]);

let page;
const dlg = () => page.locator('#schedule-drawer');
const panel = () => page.locator('#mc-schedule');
const row = (label) => panel().locator('.sch-cue', { hasText: label });

async function pickClip(name) {
  await page.locator('.sf-media', { hasText: name }).getByRole('button', { name: `Add ${name}` }).click();
}

test.beforeAll(async ({ browser, playwright, baseURL }) => {
  const admin = await playwright.request.newContext({ baseURL, httpCredentials: ADMIN, extraHTTPHeaders: CSRF });
  const created = await admin.post('/api/pipelines', {
    data: { name: 'sch', mode: 'encode', format: { size: '720p', fps: '30000/1001' }, sources: { primary: 'input:cam1', backup: 'input:cam2' }, outputs: { primary: { protocol: 'rtmps', url: 'rtmps://a.rtmps.youtube.com:443/live2', streamKey: 'TESTKEY-sch-0000', enabled: true } } },
  });
  expect(created.status(), await created.text()).toBe(201);
  await admin.post('/api/pipelines/sch/start', { data: {} });
  await playwright.request.newContext().then((a) => a.post(`${SW}/__set`, { data: { reset: true, reachable: true, pipelines: { sch: { state: 'on-air', role: 'PRIMARY', onAir: 'input:cam1', failoverActive: false, locked: false, sources: {} } } } }));
  page = await (await browser.newContext({ httpCredentials: ADMIN, viewport: { width: 1400, height: 1000 } })).newPage();
  for (const n of ['Ad One', 'Ad Two']) {
    const up = await admin.post(`/api/media?name=${encodeURIComponent(`${n}.mov`)}`, { headers: { 'Content-Type': 'application/octet-stream' }, data: mp4 });
    expect(up.status(), await up.text()).toBeLessThan(300);
  }
  await expect.poll(async () => (await (await admin.get('/api/media/summary')).json()).data.media.filter((m) => m.state === 'ready').length, { timeout: 20_000 }).toBe(2);
  await admin.dispose();
  page.on('dialog', (d) => d.accept());
  await page.goto('/#/mc/sch');
});

test('empty state, then client-side validation explains what is missing', async () => {
  await expect(panel()).toBeVisible();
  await expect(panel().locator('.sch-empty')).toContainText('No cues yet');
  await expect(panel().getByRole('button', { name: 'Abort running cue' })).toBeDisabled();
  await panel().getByRole('button', { name: '+ New cue' }).click();
  await dlg().locator('[name=label]').fill('Mid-roll');
  await page.getByRole('button', { name: 'Save cue' }).click();
  await expect(page.locator('.sf-error')).toContainText('at least one item');
  await expect(page.locator('.sf-picker .sf-media')).toHaveCount(2);
});

test('create a break: clip, absolute time in a zone', async () => {
  await dlg().locator('[name=at]').fill(`${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T12:00`);
  await dlg().locator('[name=tz]').fill('Europe/London');
  await pickClip('Ad-One.mp4');
  await expect(page.locator('.sf-items li')).toHaveCount(1);
  await page.getByRole('button', { name: 'Save cue' }).click();
  await expect(page.locator('#schedule-drawer')).toBeHidden();
  const r = row('Mid-roll');
  await expect(r).toHaveCount(1);
  await expect(r.locator('.sch-kind')).toHaveText('Break');
  await expect(r.locator('.sch-state')).toHaveText('scheduled');
  await expect(r.locator('.sch-when')).toContainText('(Europe/London)');
  await expect(r.locator('.sch-when')).toContainText('12:00:00');
  await expect(r.locator('.sch-countdown')).toContainText('in ');
  await expect(panel().locator('.sch-track .sch-mark')).toHaveCount(1);
});

test('create a two-clip playlist, reorder the clips, manual trigger', async () => {
  await panel().getByRole('button', { name: '+ New cue' }).click();
  await dlg().locator('[name=label]').fill('Pre-recorded show');
  await dlg().locator('[name=kind]').selectOption('playlist');
  await dlg().locator('[name=triggerType]').selectOption('manual');
  await pickClip('Ad-One.mp4');
  await pickClip('Ad-Two.mp4');
  await page.getByRole('button', { name: 'Move item 2 up' }).click();
  await expect(page.locator('.sf-items li').first()).toContainText('Ad-Two.mp4');
  await expect(dlg().getByLabel('Out point for item 1')).toHaveCount(1);
  await expect(dlg().getByLabel('In point for item 1')).toHaveCount(0); // the engine cannot seek: no in point
  await dlg().locator('[name=endMode]').selectOption('hold');
  await page.getByRole('button', { name: 'Save cue' }).click();
  await expect(page.locator('#schedule-drawer')).toBeHidden();
  const r = row('Pre-recorded show');
  await expect(r.locator('.sch-kind')).toHaveText('Playlist');
  await expect(r).toContainText('2 items');
  await expect(r).toContainText('then hold');
  await expect(r.locator('.sch-when')).toHaveText('Manual only (Run now)');
  await expect(r.locator('.sch-detail')).toContainText('Ad-Two.mp4, Ad-One.mp4');
});

test('server errors are shown in the form', async () => {
  await row('Mid-roll').getByRole('button', { name: 'Edit: Mid-roll' }).click();
  await expect(dlg().locator('[name=label]')).toHaveValue('Mid-roll');
  await dlg().locator('[name=triggerType]').selectOption('offset');
  await dlg().locator('[name=after]').selectOption({ label: 'Pre-recorded show' });
  await dlg().locator('[name=offset]').fill('0:30');
  // make the stored playlist disappear underneath the form so the server (not the page) rejects the offset
  await page.request.delete('/api/pipelines/sch/schedule/pre-recorded-show', { headers: CSRF });
  await page.getByRole('button', { name: 'Save cue' }).click();
  await expect(page.locator('.sf-error')).toContainText(/offset|playlist/i);
  await dlg().getByRole('button', { name: 'Cancel' }).click();
  await expect(row('Pre-recorded show')).toHaveCount(0, { timeout: 10_000 });
});

test('run now shows the running cue, abort needs confirmation and raises an alert', async () => {
  await panel().getByRole('button', { name: '+ New cue' }).click();
  await dlg().locator('[name=label]').fill('Show two');
  await dlg().locator('[name=kind]').selectOption('playlist');
  await dlg().locator('[name=triggerType]').selectOption('manual');
  await pickClip('Ad-One.mp4');
  await pickClip('Ad-Two.mp4');
  await page.getByRole('button', { name: 'Save cue' }).click();
  await expect(row('Show two')).toHaveCount(1);

  await row('Show two').getByRole('button', { name: 'Run now: Show two' }).click();
  await expect(panel().locator('.sch-running')).toBeVisible({ timeout: 10_000 });
  await expect(panel().locator('.sch-running-text')).toContainText('Show two · item 1 of 2 (Ad-One.mp4)');
  await expect(panel().locator('.sch-left')).toContainText('left');
  await expect(row('Show two').locator('.sch-state')).toHaveText('running');
  await expect(row('Mid-roll').getByRole('button', { name: 'Run now: Mid-roll' })).toBeDisabled();
  await page.screenshot({ path: 'screenshots/schedule-running.png' });

  const seen = [];
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => { seen.push(d.message()); d.dismiss(); });
  await panel().getByRole('button', { name: 'Abort running cue' }).click();
  await expect(panel().locator('.sch-running')).toBeVisible(); // dismissed: still running
  expect(seen[0]).toContain('Abort Show two');
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => d.accept());
  await panel().getByRole('button', { name: 'Abort running cue' }).click();
  await expect(panel().locator('.sch-running')).toBeHidden({ timeout: 10_000 });
  await expect(panel().locator('.sch-alert')).toContainText('aborted by operator');
  await expect(row('Show two').getByRole('button', { name: 'Run now: Show two' })).toBeEnabled();
});

test('enabled toggle and delete (with confirmation); narrow screens do not scroll sideways', async () => {
  await row('Mid-roll').getByLabel('Enabled: Mid-roll').uncheck();
  await expect(panel().locator('.sch-track .sch-mark')).toHaveCount(0, { timeout: 10_000 });
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1400, height: 1000 });
  await row('Mid-roll').getByRole('button', { name: 'Delete: Mid-roll' }).click();
  await expect(row('Mid-roll')).toHaveCount(0, { timeout: 10_000 });
  await row('Show two').getByRole('button', { name: 'Delete: Show two' }).click();
  await expect(panel().locator('.sch-empty')).toBeVisible({ timeout: 10_000 });
});
