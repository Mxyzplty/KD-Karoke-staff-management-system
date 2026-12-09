// SPDX-License-Identifier: AGPL-3.0-only
// T16 W11 part B, audio streams of the export. Plan rows B3, R30, R31.
//   B3   written-spec oracle: master plan §44.8 / ticket l.185 and hasAudioStream (export/audio.ts): the export writes an audio stream
//        for any exported video or audio item, even a silent one, and none for a timeline with motion graphics only. ffprobe ground truth.
//   R30  plan OQ18 (ruled): a video Fade does not touch the audio; the export equals T13's mix (renderAudio over the same document),
//        judged with T13's own pre-registered file gates (t13-export.spec.ts expectFile: lag <= 1 ms, gain <= 0.1 dB, peak <= 0.3 dB,
//        residual <= -40 dBFS, first / last 50 ms and +-50 ms around the cut left out). t11-export.spec.ts E3 (iii) checks the hard
//        cut with Goertzel; this row checks equality with the mix, so a crossfade over the 1 s window (residual far above -40 dBFS) fails.
//   R31  T13 notes OQ2 and l.724-725: with the pre-roll kept (audio/reader.ts block 0), a clip starting its source at 0 holds its level
//        from 10 ms on; 0-10 ms is reported only (the AAC encoder's own fade-in).
// Not run in rest mode.
import { expect, test } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { createProject, skipTour } from './t02-support';
import { aacSupported, completed, decodePcm, expectOpus, mkDoc, runExport, setup, streams } from './t16a-support';
import { testClip } from './t16-feature-support';
import { renderAudio } from '../../apps/web/src/audio/stage';
import { compareAudio, dB, levels } from '../../apps/web/src/audio/oracle';
import type { Stereo } from '../../apps/web/src/audio/mix';
import type { ProjectDocument } from '../../apps/web/src/store/model';
import { pcmSource } from '../t13-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the media and decodes the export and the reference');
test.setTimeout(240_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const FS = 48000, EDGE = 0.05 * FS, SILENT = 10 ** (-90 / 20);
const S = (s: number) => Math.round(s * FS);
const span = (x: Stereo, a: number, b: number): Stereo => [x[0].subarray(a, b), x[1].subarray(a, b)];
const note = (type: string, description: string) => { test.info().annotations.push({ type, description }); console.log(`[${type}] ${description}`); };
const storedDoc = (page: import('@playwright/test').Page, id: string): Promise<ProjectDocument> => page.evaluate(async id => {
  const s = '/src/store/database.ts', { projectStore } = await import(/* @vite-ignore */ s);
  return (await projectStore.read(id)).document;
}, id);

// ---- B3 ---------------------------------------------------------------------------------------------------------------------------------
const SIZE = 64, p = (v: number) => ({ defaultValue: v, keyframes: [] });
const mgDoc = {
  schemaVersion: 4, rev: 0, groups: {}, duration: 1000, fps: 10, size: { width: SIZE, height: SIZE }, background: { type: 'color', value: 'transparent' }, transitions: [], markers: [],
  tracks: [{ id: 'o1', name: 'O1', kind: 'overlay', muted: false, solo: false, locked: false, hidden: false, volume: 1 }], layerOrder: [{ type: 'track', id: 'o1' }],
  items: [{
    id: 'g1', type: 'motionGraphic', trackId: 'o1', display: { from: 0, to: 1000 }, trim: { from: 0, to: 1000 }, sourceDuration: 1000, playbackRate: 1,
    details: { name: 'Plain graphic', code: `export const G = () => <div style={{width:${SIZE},height:${SIZE},background:'#e0402a'}} />;` }, metadata: {}, effects: [], masks: [],
    properties: { positionX: p(0), positionY: p(0), width: p(SIZE), height: p(SIZE), scale: p(1) },
  }],
};
test('B3: a timeline of motion graphics only exports with NO audio stream (written-spec oracle: plan §44.8 hasAudioStream; ffprobe ground truth)', async ({ page }) => {
  const id = await createProject(page, mgDoc, 'T16 B3 MG only');
  const run = await runExport(page, id), r = completed(run), all = streams(run.file!);
  note('B3 streams', `${all.map(s => s.codec_type + ':' + s.codec_name).join(', ')}; result.audioCodec ${String(r.audioCodec)}`);
  expect(all.filter(s => s.codec_type === 'video'), 'one video stream').toHaveLength(1);
  expect(all.filter(s => s.codec_type === 'audio'), 'no audio stream').toHaveLength(0);
});
test('B3: a video timeline with no sound exports a silent audio stream, AAC-LC 48 kHz stereo (Opus + message where AAC-LC is absent) (written-spec oracle: plan §44.8, ticket l.185; ffprobe ground truth)', async ({ page }) => {
  const file = testClip('t16-b3-soundless.mp4', { seconds: 1 });
  expect(streams(file).some(s => s.codec_type === 'audio'), 'precondition: the source has no audio').toBe(false);
  const { id } = await setup(page, mkDoc([{ id: 'v', from: 0, to: 1000, sourceDuration: 1000 }], { fps: 30, size: { width: 160, height: 90 } }), { v: file }, 'T16 B3 soundless');
  const run = await runExport(page, id), r = completed(run);
  let a;
  if (await aacSupported(page)) {
    a = streams(run.file!).find(s => s.codec_type === 'audio');
    expect(r.audioCodec).toBe('aac');
    expect(a, 'an audio stream').toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 });
  } else a = expectOpus(run, 30);
  const { left, right } = decodePcm(run.file!), peak = levels([left, right]).peakDb;
  note('B3 soundless', `${a.codec_name} ${left.length} frames, peak ${peak} dBFS`);
  expect(left.length, 'decoded audio frames cover the video (1 s)').toBeGreaterThanOrEqual(S(1));
  expect(peak, 'file peak (dBFS)').toBeLessThanOrEqual(dB(SILENT));
});

// ---- R30 --------------------------------------------------------------------------------------------------------------------------------
test('R30: a video Fade between two tone clips leaves the audio alone: the exported PCM equals T13\'s mix (renderAudio) under T13\'s file gates (plan OQ18; ffmpeg ground truth for the sources, formula oracle = T13 reference pass)', async ({ page }) => {
  const files = { a: testClip('t16-r30-a440.mp4', { seconds: 4, tone: 440 }), b: testClip('t16-r30-b880.mp4', { seconds: 4, tone: 880 }) };
  const doc = mkDoc([{ id: 'a', from: 0, to: 2000, trim: 0, sourceDuration: 4000 }, { id: 'b', from: 2000, to: 4000, trim: 0, sourceDuration: 4000 }], { fps: 30, size: { width: 160, height: 90 } });
  const rec = { id: 'transition_abcdefghij', trackId: 'v1', fromId: 'a', toId: 'b', kind: 'fade', durationMs: 1000, alignment: 0.5 };
  const { id } = await setup(page, doc, files, 'T16 R30 fade audio');
  const run = await runExport(page, id, {}, `return { doc: { ...ctx.doc, transitions: [${JSON.stringify(rec)}] } };`);
  completed(run);
  const stored = await storedDoc(page, id), withFade = { ...stored, transitions: [rec] } as unknown as ProjectDocument;
  const a = decodePcm(files.a), b = decodePcm(files.b);
  const pcm = { a: [a.left, a.right], b: [b.left, b.right] };
  const ref = (await renderAudio({ doc: withFade, fromMs: 0, toMs: 4000, source: pcmSource(pcm) })).channels as Stereo;
  // The reference itself ignores the Fade (formula: the transition is picture only): same samples as the document without it.
  const plain = (await renderAudio({ doc: { ...stored, transitions: [] } as unknown as ProjectDocument, fromMs: 0, toMs: 4000, source: pcmSource(pcm) })).channels as Stereo;
  let diff = 0; for (let c = 0; c < 2; c++) for (let i = 0; i < ref[c].length; i++) diff = Math.max(diff, Math.abs(ref[c][i] - plain[c][i]));
  expect(diff, 'T13 mix with and without the Fade record: max |difference|').toBe(0);

  const { left, right } = decodePcm(run.file!), n = ref[0].length, cut = S(2);
  expect(left.length, 'the file holds the whole range').toBeGreaterThanOrEqual(n);
  const c = compareAudio(ref, span([left, right], 0, n), { exclude: [[0, EDGE], [n - EDGE, n], [cut - EDGE, cut + EDGE]] });
  note('R30 vs mix', `lag ${c.lagMs.toFixed(3)} ms, gain ${c.gainDb.toFixed(3)} dB, peak ${c.peakDb.toFixed(3)} dB, residual ${c.residualDb.toFixed(1)} dBFS`);
  expect(Math.abs(c.lagMs), 'lag (ms)').toBeLessThanOrEqual(1);
  expect(Math.abs(c.gainDb), 'RMS gain (dB)').toBeLessThanOrEqual(0.1);
  expect(Math.abs(c.peakDb), 'peak (dB)').toBeLessThanOrEqual(0.3);
  expect(c.residualDb, 'residual (dBFS)').toBeLessThanOrEqual(-40);
});

// ---- R31 file check ---------------------------------------------------------------------------------------------------------------------
// 400 Hz: 5 ms is exactly two periods, so a window's RMS does not depend on a sub-window shift of the file; the gate is level only.
// Gate 1.0 dB per 5 ms window from 10 to 50 ms. Basis: T13 n. l.724 measured 0.321 vs 0.354 (-0.85 dB) in the 10-15 ms window and
// <= 0.03 dB later, before this fix; 1.0 dB leaves 0.15 dB over the worst measured and still catches a lost pre-roll (OQ2: near-silent
// to 11.4 ms, which takes the 10-15 ms window more than 1.4 dB down). 0-10 ms is reported, not gated.
test('R31: a clip starting its source at 0 holds the mix\'s level in every 5 ms window from 10 to 50 ms of the file; 0-10 ms reported (AAC rows; ffmpeg ground truth + T13 mix reference)', async ({ page }) => {
  const file = testClip('t16-r31-400.mp4', { seconds: 2, tone: 400, amplitude: 0.2 });
  const { id } = await setup(page, mkDoc([{ id: 'vid', from: 0, to: 2000, sourceDuration: 2000 }], { fps: 30, size: { width: 160, height: 90 } }), { vid: file }, 'T16 R31 file');
  test.skip(!await aacSupported(page), 'AAC-LC is not encodable in this browser (Opus export): the encoder-fade reasoning is AAC-specific');
  const run = await runExport(page, id);
  completed(run);
  const source = decodePcm(file);
  const ref = (await renderAudio({ doc: await storedDoc(page, id), fromMs: 0, toMs: 2000, source: pcmSource({ vid: [source.left, source.right] }) })).channels as Stereo;
  const { left, right } = decodePcm(run.file!), W = S(0.005), db = (x: Float32Array, k: number) => levels([x.subarray(k * W, (k + 1) * W), x.subarray(k * W, (k + 1) * W)]).rmsDb;
  const rows: string[] = [];
  for (let k = 0; k < 10; k++) {
    const d = db(left, k) - db(ref[0], k);
    rows.push(`${k * 5}-${k * 5 + 5} ms: file ${db(left, k).toFixed(2)} / mix ${db(ref[0], k).toFixed(2)} dBFS (${d.toFixed(2)} dB)`);
    if (k >= 2) expect(Math.abs(d), `window ${k * 5}-${k * 5 + 5} ms: file RMS vs mix (dB)`).toBeLessThanOrEqual(1);
  }
  note('R31 first 50 ms (0-10 ms reported only)', rows.join('; '));
  expect(right.length).toBeGreaterThanOrEqual(S(2));
});
