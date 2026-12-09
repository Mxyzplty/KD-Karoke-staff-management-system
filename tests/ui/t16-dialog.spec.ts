// SPDX-License-Identifier: AGPL-3.0-only
// T16 W3 export dialog in real Chromium (apps/web/src/editor/export-dialog.tsx). WRITTEN, NOT RUN: listed only (`playwright test --list`).
// Each test starts with its plan row id (t16-plan §4 rows A3, A12, A13, A24, B5; §5 R8, R9). Oracles:
//   "written-spec oracle" = a rule or string in findings §7 l.112-118 / part 3 §44.8, W3-RF-08, §46.15, typed here as a literal
//   "provisional"         = a T16 choice that is not Xapp parity (filename default = project title, plan OQ8 / D57; the YouTube Shorts third part)
// The pure rules are tests/t16-dialog-rules.test.ts; the labels and opening render are tests/t16-dialog-ui.test.ts. This file is wiring.
// Fixture: richDoc() is 1920×1080, 20 s, title "Dialog Reel" (openEditor's third argument).
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { expectUntouched, guard, intents, openEditor, richDoc, stored, skipTour, watchIntents } from './t02-support';

test.beforeEach(async ({ page }) => { await skipTour(page); });

const TITLE = 'Dialog Reel';
const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Export Video' });
const field = (page: Page) => ({
  preset: dialogOf(page).getByRole('combobox', { name: 'Preset', exact: true }),
  resolution: dialogOf(page).getByRole('combobox', { name: 'Resolution', exact: true }),
  bitrate: dialogOf(page).getByRole('spinbutton', { name: 'Bitrate (Mbps)', exact: true }),
  slider: dialogOf(page).getByRole('slider', { name: 'Bitrate slider', exact: true }),
  format: dialogOf(page).getByRole('combobox', { name: 'Format', exact: true }),
  filename: dialogOf(page).getByRole('textbox', { name: 'Filename', exact: true }),
  start: dialogOf(page).getByRole('slider', { name: 'Range start', exact: true }),
  end: dialogOf(page).getByRole('slider', { name: 'Range end', exact: true }),
});
async function openDialog(page: Page, doc: unknown = richDoc(), title = TITLE) {
  const id = await openEditor(page, doc, title);
  await page.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toBeVisible();
  return id;
}
/** Preset id, resolution and bitrate the dialog shows right now. */
async function shown(page: Page) {
  const f = field(page);
  return { preset: await f.preset.inputValue(), resolution: await f.resolution.inputValue(), bitrate: await f.bitrate.inputValue(), slider: await f.slider.inputValue() };
}

test('A3 the dialog opens on Instagram / TikTok, 1080p, 20 Mbps, MP4, empty filename, whole timeline (written-spec oracle: findings l.112)', async ({ page }) => {
  const leaks = guard(page); await openDialog(page); const f = field(page);
  expect(await shown(page)).toEqual({ preset: 'instagram', resolution: '1080p', bitrate: '20', slider: '20' });
  await expect(f.preset.locator('option:checked')).toHaveText('Instagram / TikTok'); await expect(f.format).toHaveValue('mp4'); await expect(f.filename).toHaveValue('');
  await expect(dialogOf(page).getByTestId('range-start')).toHaveText('0:00.0'); await expect(dialogOf(page).getByTestId('range-length')).toHaveText('Full duration'); await expect(dialogOf(page).getByTestId('range-end')).toHaveText('0:20.0');
  expect(leaks).toEqual([]);
});

test('A3 each preset gives its (resolution, bitrate) pair; the Mbps field and slider agree (written-spec oracle: findings l.113, literals)', async ({ page }) => {
  await openDialog(page); const f = field(page);
  const pairs: [string, string, string][] = [['youtube-shorts', '1080p', '20'], ['high-quality', 'original', '35'], ['balanced', 'original', '10'], ['small-file', '720p', '5'], ['instagram', '1080p', '20']];
  for (const [preset, resolution, bitrate] of pairs) {
    await f.preset.selectOption(preset);
    expect(await shown(page), preset).toEqual({ preset, resolution, bitrate, slider: bitrate });
  }
});

test('A3 choosing Custom keeps the current resolution and bitrate (written-spec oracle: part 3 §44.8, it opened at 1080p 20)', async ({ page }) => {
  await openDialog(page); const f = field(page);
  await f.preset.selectOption('custom'); expect(await shown(page)).toEqual({ preset: 'custom', resolution: '1080p', bitrate: '20', slider: '20' });
  await f.preset.selectOption('small-file'); await f.preset.selectOption('custom'); expect(await shown(page)).toEqual({ preset: 'custom', resolution: '720p', bitrate: '5', slider: '5' });
  await f.preset.selectOption('high-quality'); await f.preset.selectOption('custom'); expect(await shown(page)).toEqual({ preset: 'custom', resolution: 'original', bitrate: '35', slider: '35' });
});

test('A12 the filename placeholder is "<project title>.mp4" and the field starts empty (provisional: plan OQ8, D57)', async ({ page }) => {
  await openDialog(page, richDoc(), 'Summer Cut'); const f = field(page);
  await expect(f.filename).toHaveAttribute('placeholder', 'Summer Cut.mp4'); await expect(f.filename).toHaveValue('');
  await f.filename.fill('Other'); await expect(f.filename).toHaveAttribute('placeholder', 'Summer Cut.mp4'); // typing does not change the hint
});

test('A12 the typed name is the downloaded file name, and a blank one gives "<project title>.mp4" (provisional: OQ8, D57; observed on the Download Video link, startExport is not stubbed)', async ({ page }) => {
  // A text-only 2 s doc: no media asset to read, so the real export can run. Not run here: if the encoder is unavailable in the runner,
  // the download never arrives and this test is the one to look at first.
  const doc = richDoc({ duration: 2000, items: richDoc().items.filter(i => i.id === 'title').map(i => ({ ...i, display: { from: 0, to: 2000 }, trim: { from: 0, to: 2000 } })), markers: [] });
  for (const [typed, expected] of [['My Export', 'My Export.mp4'], ['', 'Plain Title.mp4']] as const) {
    await openDialog(page, doc, 'Plain Title'); const f = field(page);
    if (typed) await f.filename.fill(typed);
    // W5: nothing downloads by itself; the file is offered by the "Download Video" link of the "Rendering Success!" dialog (part 3 §44.8).
    await dialogOf(page).getByRole('button', { name: 'Export', exact: true }).click();
    await expect(dialogOf(page)).toHaveCount(0);
    const success = page.getByRole('dialog', { name: 'Rendering Success!' }); await expect(success).toBeVisible({ timeout: 60_000 });
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), success.getByRole('link', { name: 'Download Video' }).click()]);
    expect(download.suggestedFilename()).toBe(expected);
  }
});

test('A13 range thumbs: ArrowRight / ArrowLeft move 0.1 s, PageUp / PageDown 1 s, labels read m:ss.d (written-spec oracle: findings l.118, part 3 §46.15)', async ({ page }) => {
  await openDialog(page); const f = field(page), d = dialogOf(page);
  const start = d.getByTestId('range-start'), len = d.getByTestId('range-length'), end = d.getByTestId('range-end');
  await f.start.focus();
  await page.keyboard.press('ArrowRight'); await expect(start).toHaveText('0:00.1'); await expect(len).toHaveText('0:19.9');
  await page.keyboard.press('PageUp'); await expect(start).toHaveText('0:01.1'); await expect(len).toHaveText('0:18.9');
  await page.keyboard.press('ArrowLeft'); await expect(start).toHaveText('0:01.0');
  await page.keyboard.press('PageDown'); await expect(start).toHaveText('0:00.0'); await expect(len).toHaveText('Full duration');
  await page.keyboard.press('PageDown'); await expect(start).toHaveText('0:00.0'); // stays at 0
  await f.end.focus();
  await page.keyboard.press('ArrowLeft'); await expect(end).toHaveText('0:19.9'); await expect(len).toHaveText('0:19.9');
  await page.keyboard.press('PageDown'); await expect(end).toHaveText('0:18.9');
  await page.keyboard.press('ArrowRight'); await expect(end).toHaveText('0:19.0');
  await page.keyboard.press('PageUp'); await expect(end).toHaveText('0:20.0'); await expect(len).toHaveText('Full duration');
  await page.keyboard.press('PageUp'); await expect(end).toHaveText('0:20.0'); // stays at the duration
});

test('A13 the start thumb cannot pass the end thumb, nor the end the start: one 0.1 s step stays between them (written-spec oracle: findings l.118 "two-thumb slider")', async ({ page }) => {
  await openDialog(page); const f = field(page), d = dialogOf(page);
  const start = d.getByTestId('range-start'), len = d.getByTestId('range-length'), end = d.getByTestId('range-end');
  await f.start.fill('20'); await expect(start).toHaveText('0:19.9'); await expect(end).toHaveText('0:20.0'); await expect(len).toHaveText('0:00.1');
  await f.start.focus(); await page.keyboard.press('PageUp'); await expect(start).toHaveText('0:19.9'); // already at end − 0.1
  await f.start.fill('0'); await f.end.fill('0'); await expect(end).toHaveText('0:00.1'); await expect(start).toHaveText('0:00.0');
  await f.end.focus(); await page.keyboard.press('PageDown'); await expect(end).toHaveText('0:00.1'); // already at start + 0.1
});

test('A13 the footer estimate follows the range: 20 Mbps × 19.9 s ÷ 8 = 49.75 → ~50 MB; 20 × 10 ÷ 8 = 25 MB (formula oracle)', async ({ page }) => {
  await openDialog(page); const f = field(page), est = dialogOf(page).getByTestId('export-estimate');
  await expect(est).toHaveText('MP4 · ~50 MB');
  await f.end.fill('10'); await expect(est).toHaveText('MP4 · ~25 MB'); await expect(dialogOf(page).getByTestId('range-length')).toHaveText('0:10.0');
});

test('A24 ten scripted field edits, preset after each: edits re-match a preset else Custom; a typed 45 is 40 at Original and 30 at 1080p; a resolution change lowers the bitrate to the cap (written-spec oracle: findings l.114-116, W3-RF-08)', async ({ page }) => {
  await openDialog(page); const f = field(page);
  type Step = { do: () => Promise<unknown>; preset: string; resolution: string; bitrate: string };
  const steps: Step[] = [
    { do: () => f.bitrate.fill('10'), preset: 'custom', resolution: '1080p', bitrate: '10' },          // 1080p 10: no preset has it
    { do: () => f.resolution.selectOption('original'), preset: 'balanced', resolution: 'original', bitrate: '10' },
    { do: () => f.bitrate.fill('35'), preset: 'high-quality', resolution: 'original', bitrate: '35' },
    { do: () => f.bitrate.fill('45'), preset: 'custom', resolution: 'original', bitrate: '40' },       // typed 45 at Original becomes 40
    { do: () => f.resolution.selectOption('1080p'), preset: 'custom', resolution: '1080p', bitrate: '30' }, // 40 lowered to the 1080p cap
    { do: () => f.bitrate.fill('45'), preset: 'custom', resolution: '1080p', bitrate: '30' },          // typed 45 at 1080p becomes 30
    { do: () => f.bitrate.fill('20'), preset: 'instagram', resolution: '1080p', bitrate: '20' },       // tie with YouTube Shorts: first listed (D26 default, not spec)
    { do: () => f.resolution.selectOption('720p'), preset: 'custom', resolution: '720p', bitrate: '15' }, // 20 lowered to the 720p cap
    { do: () => f.bitrate.fill('5'), preset: 'small-file', resolution: '720p', bitrate: '5' },
    { do: () => f.resolution.selectOption('480p'), preset: 'custom', resolution: '480p', bitrate: '5' },
  ];
  let n = 0;
  for (const step of steps) {
    await step.do(); n++;
    expect(await shown(page), `edit ${n}`).toEqual({ preset: step.preset, resolution: step.resolution, bitrate: step.bitrate, slider: step.bitrate });
  }
  expect(n).toBe(10);
  await f.bitrate.fill('99'); expect(await f.bitrate.inputValue()).toBe('8'); // 480p cap (findings l.114)
  await f.bitrate.fill('1'); expect(await f.bitrate.inputValue()).toBe('5'); // minimum
  await expect(f.slider).toHaveAttribute('max', '8'); await expect(f.slider).toHaveAttribute('min', '5');
});

test('A24 the bitrate slider is the same edit as the field: it re-matches and clamps to the cap of the resolution (written-spec oracle: findings l.114-116)', async ({ page }) => {
  await openDialog(page); const f = field(page);
  await f.resolution.selectOption('original'); await f.slider.fill('35'); expect(await shown(page)).toEqual({ preset: 'high-quality', resolution: 'original', bitrate: '35', slider: '35' });
  await f.slider.fill('10'); expect((await shown(page)).preset).toBe('balanced');
  await f.resolution.selectOption('4k'); await expect(f.slider).toHaveAttribute('max', '50'); await f.slider.fill('50'); expect((await shown(page)).bitrate).toBe('50');
  await f.resolution.selectOption('1440p'); expect((await shown(page)).bitrate).toBe('40'); // 50 lowered to the 1440p cap
});

test('B5 every label string (written-spec oracle: part 3 §46.15, literals): title, preset subtitles, resolution subtitles on a 1920×1080 canvas, bitrate ends, format, filename, range, footer, buttons', async ({ page }) => {
  await openDialog(page); const d = dialogOf(page), f = field(page);
  await expect(d.getByRole('heading', { name: 'Export Video' })).toBeVisible();
  for (const legend of ['Preset', 'Resolution', 'Bitrate (Mbps)', 'Format', 'Time Range']) await expect(d.getByRole('group', { name: legend, exact: true })).toBeVisible();
  await expect(d.getByText('Filename (optional)')).toBeVisible();
  await expect(f.preset.locator('option')).toHaveText(['Instagram / TikTok', 'YouTube Shorts', 'High Quality', 'Balanced', 'Small File', 'Custom']);
  await expect(f.resolution.locator('option')).toHaveText(['4K', '1440p', 'Original (1920×1080)', '1080p', '720p', '480p']);
  const sub = d.getByTestId('preset-subtitle');
  const presetText: [string, string][] = [
    ['instagram', '1080p · 20 Mbps · Optimized for social'], ['high-quality', 'Original · 35 Mbps · Maximum fidelity'], ['balanced', 'Original · 10 Mbps · Quality & size'],
    ['small-file', '720p · 5 Mbps · Fast uploads'], ['custom', 'Your own settings'],
  ];
  for (const [id, text] of presetText) { await f.preset.selectOption(id); await expect(sub, id).toHaveText(text); }
  await f.preset.selectOption('youtube-shorts'); await expect(sub).toHaveText('1080p · 20 Mbps'); // no note unless the timeline is 60 fps (Lane C ruling)
  const res = d.getByTestId('resolution-subtitle');
  const resText: [string, string][] = [['4k', '3840×2160 · Upscale'], ['1440p', '2560×1440 · Upscale'], ['original', 'Keep source resolution'], ['1080p', '1920×1080'], ['720p', '1280×720'], ['480p', '854×480']];
  for (const [id, text] of resText) { await f.resolution.selectOption(id); await expect(res, id).toHaveText(text); }
  await expect(d.getByText('Smaller file', { exact: true })).toBeVisible(); await expect(d.getByText('Higher quality', { exact: true })).toBeVisible();
  await expect(f.format.locator('option')).toHaveText(['MP4', 'WebM']); await expect(d.getByText('H.264 · Best compatibility', { exact: true })).toBeVisible(); // T16 W8 (assertion edit): was ['MP4']
  await expect(f.filename).toHaveAttribute('placeholder', `${TITLE}.mp4`);
  await expect(d.getByTestId('range-length')).toHaveText('Full duration');
  await expect(d.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible(); await expect(d.getByRole('button', { name: 'Export', exact: true })).toBeVisible();
});

test('B5 the resolution subtitles on a portrait 1080×1920 canvas read H×W-style (long edge on the height) and upscale only when truly larger (written-spec oracle: findings l.118, W3-RF-13)', async ({ page }) => {
  await openDialog(page, richDoc({ size: { width: 1080, height: 1920 } })); const f = field(page), res = dialogOf(page).getByTestId('resolution-subtitle');
  await expect(f.resolution.locator('option')).toHaveText(['4K', '1440p', 'Original (1080×1920)', '1080p', '720p', '480p']);
  const resText: [string, string][] = [['4k', '2160×3840 · Upscale'], ['1440p', '1440×2560 · Upscale'], ['original', 'Keep source resolution'], ['1080p', '1080×1920'], ['720p', '720×1280'], ['480p', '480×854']];
  for (const [id, text] of resText) { await f.resolution.selectOption(id); await expect(res, id).toHaveText(text); }
});

test('B5 the dialog never says "60fps ready" (YouTube Shorts is not 60 fps): no "60fps" text anywhere in the open dialog, for every preset (written-spec oracle: §46.15 last line)', async ({ page }) => {
  await openDialog(page); const d = dialogOf(page), f = field(page);
  for (const id of ['instagram', 'youtube-shorts', 'high-quality', 'balanced', 'small-file', 'custom']) {
    await f.preset.selectOption(id);
    const all = (await d.innerText()).toLowerCase(); expect(all, id).not.toMatch(/60\s*fps|fps ready/);
  }
  await expect(d.getByText(/60\s*fps/i)).toHaveCount(0);
});

test('R8 §46.15 wording: title, bitrate ends, format note and footer follow the written labels; Time Range reads start, "Full duration", end (written-spec oracle: part 3 §46.15)', async ({ page }) => {
  await openDialog(page); const d = dialogOf(page);
  await expect(d.getByRole('heading', { name: 'Export Video' })).toBeVisible();
  await expect(d.getByText('Smaller file', { exact: true })).toBeVisible(); await expect(d.getByText('Higher quality', { exact: true })).toBeVisible();
  await expect(d.getByText('H.264 · Best compatibility', { exact: true })).toBeVisible();
  await expect(d.getByTestId('range-start')).toHaveText('0:00.0'); await expect(d.getByTestId('range-length')).toHaveText('Full duration'); await expect(d.getByTestId('range-end')).toHaveText('0:20.0');
  await expect(d.getByTestId('export-estimate')).toHaveText('MP4 · ~50 MB'); // 20 Mbps × 20 s ÷ 8 = 50
  const f = field(page);
  await f.preset.selectOption('youtube-shorts'); await expect(d.getByTestId('preset-subtitle')).toContainText('1080p · 20 Mbps'); await expect(d.getByTestId('preset-subtitle')).not.toContainText('60fps');
  await f.resolution.selectOption('4k'); await expect(d.getByTestId('resolution-subtitle')).toHaveText('3840×2160 · Upscale'); // §46.15 gives this string for 4K
  await f.preset.selectOption('high-quality'); await expect(d.getByTestId('export-estimate')).toHaveText('MP4 · ~88 MB'); // 35 × 20 ÷ 8 = 87.5 → 88
});

test('R9 the Export button opens "Export Video"; Cancel closes it; Escape closes it; it sends no intent and stores nothing (written-spec oracle: part 3 §46.15; T02 B2 stub removed)', async ({ page }) => {
  const leaks = guard(page); const id = await openEditor(page, richDoc(), TITLE); await watchIntents(page); const before = await stored(page, id);
  const open = async () => { await page.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toBeVisible(); };
  await open(); await expect(dialogOf(page).getByRole('heading', { name: 'Export Video' })).toBeVisible();
  await dialogOf(page).getByRole('button', { name: 'Cancel', exact: true }).click(); await expect(dialogOf(page)).toHaveCount(0);
  await open(); await page.keyboard.press('Escape'); await expect(dialogOf(page)).toHaveCount(0);
  await open(); await dialogOf(page).getByRole('button', { name: 'Close Export Video' }).click(); await expect(dialogOf(page)).toHaveCount(0);
  // Reopening starts from the defaults again (the dialog state is not kept).
  await open(); await field(page).preset.selectOption('small-file'); await page.keyboard.press('Escape'); await expect(dialogOf(page)).toHaveCount(0);
  await open(); expect((await shown(page)).preset).toBe('instagram'); await page.keyboard.press('Escape');
  expect(await intents(page)).toEqual([]); await expectUntouched(page, id, before); expect(leaks).toEqual([]);
});
