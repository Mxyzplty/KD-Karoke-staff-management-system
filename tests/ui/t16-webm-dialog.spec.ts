// SPDX-License-Identifier: AGPL-3.0-only
// T16 B9 in the Export dialog: choosing WebM in real Chromium (apps/web/src/editor/export-dialog.tsx; the rules are
// apps/web/src/export/settings.ts). WRITTEN, NOT RUN: listed only (`playwright test --list`). Oracles:
//   "CR"      = Author, 14 Nov 23:16: WebM is a real extra, a documented difference from Xapp; lane A, 14 Nov: WebM has MP4's
//               resolutions and per-resolution bitrate caps (findings l.114: 8 / 15 / 30 / 40 / 40 / 50, minimum 5), no limit of its own.
//   "D26"     = a T16 default, not from spec: the note's wording ("VP9 / AV1 · Opus audio") and the placeholder following the format.
//   "formula" = the footer estimate, Mbps × s ÷ 8 (as t16-dialog A13).
// The pure rules are tests/t16-webm.test.ts; the opening render is tests/t16-webm-ui.test.ts. This file is wiring.
// Fixture: richDoc() is 1920×1080, 20 s, title "Dialog Reel" (openEditor's third argument).
import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openEditor, richDoc, skipTour } from './t02-support';

test.beforeEach(async ({ page }) => { await skipTour(page); });

const TITLE = 'Dialog Reel', WEBM_NOTE = 'VP9 / AV1 · Opus audio', MP4_NOTE = 'H.264 · Best compatibility';
const ALL = ['4K', '1440p', 'Original (1920×1080)', '1080p', '720p', '480p'];
const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Export Video' });
const field = (page: Page) => ({
  preset: dialogOf(page).getByRole('combobox', { name: 'Preset', exact: true }),
  resolution: dialogOf(page).getByRole('combobox', { name: 'Resolution', exact: true }),
  bitrate: dialogOf(page).getByRole('spinbutton', { name: 'Bitrate (Mbps)', exact: true }),
  slider: dialogOf(page).getByRole('slider', { name: 'Bitrate slider', exact: true }),
  format: dialogOf(page).getByRole('combobox', { name: 'Format', exact: true }),
  filename: dialogOf(page).getByRole('textbox', { name: 'Filename', exact: true }),
});
async function openDialog(page: Page, doc: unknown = richDoc(), title = TITLE) {
  await openEditor(page, doc, title);
  await page.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toBeVisible();
}
/** Preset id, resolution and bitrate the dialog shows right now. */
async function shown(page: Page) {
  const f = field(page);
  return { preset: await f.preset.inputValue(), resolution: await f.resolution.inputValue(), bitrate: await f.bitrate.inputValue(), slider: await f.slider.inputValue() };
}

test('B9 dialog: choosing WebM changes the format note, the footer and the filename placeholder, and MP4 puts them back (CR; D26 wording; formula 20 × 20 ÷ 8 = 50)', async ({ page }) => {
  await openDialog(page); const f = field(page), d = dialogOf(page), note = d.getByTestId('format-note'), est = d.getByTestId('export-estimate');
  await expect(note).toHaveText(MP4_NOTE); await expect(est).toHaveText('MP4 · ~50 MB'); await expect(f.filename).toHaveAttribute('placeholder', `${TITLE}.mp4`);
  await f.format.selectOption('webm');
  await expect(f.format.locator('option:checked')).toHaveText('WebM');
  await expect(note).toHaveText(WEBM_NOTE); await expect(d.getByText(MP4_NOTE, { exact: true })).toHaveCount(0);
  await expect(est).toHaveText('WEBM · ~50 MB'); await expect(f.filename).toHaveAttribute('placeholder', `${TITLE}.webm`); // the footer uppercases the format (lane R s4)
  expect(await shown(page)).toEqual({ preset: 'instagram', resolution: '1080p', bitrate: '20', slider: '20' }); // the format changes nothing else
  await f.filename.fill('Other'); await expect(f.filename).toHaveAttribute('placeholder', `${TITLE}.webm`); await expect(f.filename).toHaveValue('Other');
  await f.format.selectOption('mp4');
  await expect(note).toHaveText(MP4_NOTE); await expect(est).toHaveText('MP4 · ~50 MB'); await expect(f.filename).toHaveAttribute('placeholder', `${TITLE}.mp4`);
  await expect(f.filename).toHaveValue('Other'); // the typed name is kept across formats
});

test('B9 dialog resolution list: WebM lists the same six resolutions as MP4 on a landscape, a portrait and a 4K canvas (CR, lane A)', async ({ page }) => {
  const canvases: [{ width: number; height: number }, string[]][] = [
    [{ width: 1920, height: 1080 }, ALL],
    [{ width: 1080, height: 1920 }, ['4K', '1440p', 'Original (1080×1920)', '1080p', '720p', '480p']],
    [{ width: 3840, height: 2160 }, ['4K', '1440p', 'Original (3840×2160)', '1080p', '720p', '480p']],
  ];
  for (const [size, list] of canvases) {
    await openDialog(page, richDoc({ size })); const f = field(page), options = f.resolution.locator('option');
    await expect(options, `${size.width}×${size.height} MP4`).toHaveText(list);
    await f.format.selectOption('webm'); await expect(options, `${size.width}×${size.height} WebM`).toHaveText(list);
  }
});

test('B9 dialog no WebM fallback: 4K at 50 Mbps stays 4K at 50 Mbps (Custom) when WebM is chosen, and back on MP4 (CR, lane A)', async ({ page }) => {
  await openDialog(page); const f = field(page), res = dialogOf(page).getByTestId('resolution-subtitle');
  await f.resolution.selectOption('4k'); await f.bitrate.fill('50');
  const fourK = { preset: 'custom', resolution: '4k', bitrate: '50', slider: '50' };
  expect(await shown(page)).toEqual(fourK);
  await f.format.selectOption('webm');
  expect(await shown(page)).toEqual(fourK);
  await expect(res).toHaveText('3840×2160 · Upscale'); await expect(dialogOf(page).getByTestId('export-estimate')).toHaveText('WEBM · ~125 MB'); // 50 × 20 ÷ 8; the format uppercased (lane R s4)
  await f.format.selectOption('mp4'); expect(await shown(page)).toEqual(fourK);
});

test('B9 dialog on a 4K canvas: Original (3840×2160) stays when WebM is chosen (CR, lane A)', async ({ page }) => {
  await openDialog(page, richDoc({ size: { width: 3840, height: 2160 } })); const f = field(page);
  await f.preset.selectOption('high-quality'); expect(await shown(page)).toEqual({ preset: 'high-quality', resolution: 'original', bitrate: '35', slider: '35' });
  await f.format.selectOption('webm');
  expect(await shown(page)).toEqual({ preset: 'high-quality', resolution: 'original', bitrate: '35', slider: '35' });
  await expect(dialogOf(page).getByTestId('resolution-subtitle')).toHaveText('Keep source resolution');
});

test('B9 dialog caps: in WebM the field and the slider follow MP4\'s per-resolution caps (50 / 40 / 40 / 30 / 15 / 8), 5 is the minimum, and every preset keeps its pair (CR, lane A; findings l.113-114)', async ({ page }) => {
  await openDialog(page); const f = field(page);
  await f.format.selectOption('webm');
  const caps: [string, string][] = [['4k', '50'], ['1440p', '40'], ['original', '40'], ['1080p', '30'], ['720p', '15'], ['480p', '8']];
  for (const [r, cap] of caps) {
    await f.resolution.selectOption(r);
    await expect(f.slider, r).toHaveAttribute('max', cap); await expect(f.bitrate, r).toHaveAttribute('max', cap);
    await expect(f.slider, r).toHaveAttribute('min', '5'); await expect(f.bitrate, r).toHaveAttribute('min', '5');
    await f.bitrate.fill('99'); expect((await shown(page)).bitrate, `${r} typed 99`).toBe(cap);
    await f.bitrate.fill('1'); expect((await shown(page)).bitrate, `${r} typed 1`).toBe('5');
  }
  const pairs: [string, string, string][] = [['youtube-shorts', '1080p', '20'], ['high-quality', 'original', '35'], ['balanced', 'original', '10'], ['small-file', '720p', '5'], ['instagram', '1080p', '20']];
  for (const [preset, resolution, bitrate] of pairs) {
    await f.preset.selectOption(preset);
    expect(await shown(page), preset).toEqual({ preset, resolution, bitrate, slider: bitrate });
  }
  await expect(field(page).format).toHaveValue('webm'); // presets never change the format
});

// ---- Review r1 F8 and F10, with the save picker forced (storage estimate 0, so OPFS has no room; output.ts). The picker is a stub
// that records what it is offered and whether the click's transient activation still holds when it is called
// (navigator.userActivation.isActive: the real showSaveFilePicker needs it). The activation lasts 5 s in Chromium
// (third_party/blink/public/common/frame/user_activation_state.h, kActivationLifespan = base::Seconds(5); HTML "transient
// activation duration", expected to be at most a few seconds), so the codec probe before the picker must stay well inside it:
// the bound here is 1 s from the click. The stub then answers "cancelled" (after `delayMs`), so the dialog stays open.
type Pick = { suggestedName: string; types: { accept: Record<string, string[]> }[]; active: boolean; ms: number };
const forcePicker = (page: Page, refuse: string[], delayMs = 0) => page.addInitScript(([refuse, delayMs]) => {
  const isSupported = VideoEncoder.isConfigSupported.bind(VideoEncoder);
  VideoEncoder.isConfigSupported = async c => refuse.some(p => c.codec.startsWith(p)) ? { supported: false, config: c } : isSupported(c);
  navigator.storage.estimate = async () => ({ quota: 0, usage: 0 });
  const w = window as unknown as { __pick: Pick[]; __clickAt: number; showSaveFilePicker: unknown };
  w.__pick = [];
  document.addEventListener('click', () => { w.__clickAt = performance.now(); }, true);
  w.showSaveFilePicker = async (o: Pick) => {
    w.__pick.push({ suggestedName: o.suggestedName, types: o.types, active: navigator.userActivation.isActive, ms: performance.now() - w.__clickAt });
    await new Promise(r => setTimeout(r, delayMs));
    throw new DOMException('cancelled', 'AbortError');
  };
}, [refuse, delayMs] as const);
const picks = (page: Page) => page.evaluate(() => (window as unknown as { __pick: Pick[] }).__pick);

for (const [label, refuse, name, accept] of [
  ['no VP9 or AV1 encoder: "Dialog Reel.mp4" with the MP4 type', ['vp09', 'av01'], `${TITLE}.mp4`, { 'video/mp4': ['.mp4'] }],
  ['VP9 encodes: "Dialog Reel.webm" with the WebM type', [], `${TITLE}.webm`, { 'video/webm': ['.webm'] }],
] as const) {
  test(`r1 F8 dialog: WebM with the picker forced, ${label}, called inside the click's activation within 1 s`, async ({ page }) => {
    await forcePicker(page, [...refuse]); await openDialog(page);
    await field(page).format.selectOption('webm');
    await dialogOf(page).getByRole('button', { name: 'Export', exact: true }).click();
    await expect.poll(async () => (await picks(page)).length).toBe(1);
    const [p] = await picks(page);
    expect(p).toMatchObject({ suggestedName: name, types: [{ accept }], active: true });
    expect(p.ms).toBeLessThan(1000);
    await expect(dialogOf(page)).toBeVisible(); // the picker was cancelled: nothing started
  });
}

test('r1 F10 dialog: a double-click on Export opens the picker once', async ({ page }) => {
  await forcePicker(page, [], 1500); await openDialog(page);
  await field(page).format.selectOption('webm');
  await dialogOf(page).getByRole('button', { name: 'Export', exact: true }).dblclick();
  await expect.poll(async () => (await picks(page)).length).toBe(1);
  await page.waitForTimeout(2500); // past the first picker's answer, so a queued second start would have shown
  expect(await picks(page)).toHaveLength(1);
  await expect(dialogOf(page)).toBeVisible();
});

test('B9 dialog export: WebM chosen in the dialog gives a ".webm" download that is a WebM file (CR; the EBML magic 1A 45 DF A3; startExport is not stubbed)', async ({ page }) => {
  // A text-only 2 s doc, as t16-dialog A12: no media asset to read, so the real export can run. If Chromium in the runner encodes
  // neither VP9 nor AV1, the export falls back to H.264/MP4 (findings §7 step 3) and this test reads ".mp4": look there first.
  const doc = richDoc({ duration: 2000, items: richDoc().items.filter(i => i.id === 'title').map(i => ({ ...i, display: { from: 0, to: 2000 }, trim: { from: 0, to: 2000 } })), markers: [] });
  for (const [typed, expected] of [['My Export', 'My Export.webm'], ['', 'Plain Title.webm']] as const) {
    await openDialog(page, doc, 'Plain Title'); const f = field(page);
    await f.format.selectOption('webm');
    if (typed) await f.filename.fill(typed);
    await dialogOf(page).getByRole('button', { name: 'Export', exact: true }).click();
    await expect(dialogOf(page)).toHaveCount(0);
    const success = page.getByRole('dialog', { name: 'Rendering Success!' }); await expect(success).toBeVisible({ timeout: 60_000 });
    await expect(success.getByTestId('export-filename')).toHaveText(expected);
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), success.getByRole('link', { name: 'Download Video' }).click()]);
    expect(download.suggestedFilename()).toBe(expected);
    expect([...readFileSync(await download.path()).subarray(0, 4)]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
  }
});
