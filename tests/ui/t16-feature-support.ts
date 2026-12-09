// SPDX-License-Identifier: AGPL-3.0-only
// T16 W11 (deferred feature exports): helpers shared by t16-feature-exports.spec.ts, t16-feature-exports-store.spec.ts and
// t16-audio-streams.spec.ts. Three references an export frame is scored against:
//   oracleRenderer  the T00 formula oracle (parity/oracle renderFrame, sources decoded by ffmpeg, D34/D35 export colour), as
//                   t16a-render.spec.ts and t11-export.spec.ts use it;
//   previewCapture  the in-page preview path with no source frames (render/model framePlan + render/compositor composite on black),
//                   as t05-export.spec.ts uses it: right for sourceless items (shapes, text); the D34 output table is applied here;
//   editorFrame     the paused editor canvas at a time (T15's preview), for items whose preview needs the real decoder (HDR).
// Match rule (plan OQ12, D26 pick 1, lane C 15 Nov): mean SSIM of 8x8 Rec. 709 luma >= MIN_SSIM (.98), and at the flat sample
// points (8x8 blocks of the reference whose channels span <= FLAT_SPAN) every channel within FLAT_TOL (32, T15 notes l.667: the
// decoded-export allowance for BT.709 limited-range I420, H.264 4:2:0 and the decode round trip).
import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { quantise8 } from '../../parity/oracle/image';
import { exportPlan, planTime, type Project } from '../../parity/oracle/item';
import { renderFrame, type Deps } from '../../parity/oracle/render';
import { fixtureSource, oracleDeps } from '../../parity/oracle/frame';
import { transferBytes } from '../../parity/oracle/transfer';
import { MIN_SSIM, ssim } from '../../parity/transition-metrics';
import { downscale } from './t10a-support';
import { canvasSizeOf, seekMs, shown } from './t15-support';
import { genMedia } from './t16a-support';

export { MIN_SSIM, ssim, exportPlan, planTime };
export const FLAT_TOL = 32, FLAT_SPAN = 2, BLOCK = 8;

export const u8 = (a: Uint8Array | Uint8ClampedArray | Buffer) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
const b64ToU8 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

// ---- media -------------------------------------------------------------------------------------------------------------------------
/** ffmpeg output args for an H.264 file tagged BT.709 limited range (untagged files are read as BT.601 by ffmpeg and as BT.709 by
 *  Chromium; t16a-render.spec.ts l.25). */
export const H264_709 = ['-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', 'libx264', '-crf', '12', '-preset', 'ultrafast', '-g', '15', '-bf', '0', '-pix_fmt', 'yuv420p',
  '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
/** A testsrc2 clip (moving pattern with a frame counter), BT.709 tagged; optional sine tone as AAC 48 kHz stereo. */
export function testClip(name: string, o: { width?: number; height?: number; fps?: number; seconds: number; tone?: number; amplitude?: number }): string {
  const { width = 160, height = 90, fps = 30, seconds, tone, amplitude = 0.2 } = o;
  return genMedia(name, ['-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${fps}:duration=${seconds}`,
    ...(tone ? ['-f', 'lavfi', '-i', `sine=frequency=${tone}:sample_rate=48000:duration=${seconds},volume=${amplitude},aformat=channel_layouts=stereo`] : []),
    ...H264_709, ...(tone ? ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-shortest'] : [])]);
}

/** A BT.709-tagged stream copy of an untagged store file (same frames): ffmpeg reads an untagged file as BT.601, Chromium as BT.709 (t16a-render.spec.ts l.31). */
export const tag709 = (file: string, name: string) => genMedia(name, ['-i', file, '-map', '0', '-c', 'copy', '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0']);

// ---- T00 formula oracle ------------------------------------------------------------------------------------------------------------
/** The oracle's project for an app document: each clip in `files` gets its source as fixture://<basename>; all files share one dir. */
export function oracleProject(doc: any, files: Record<string, string>): { project: Project; dir: string } {
  const dirs = new Set(Object.values(files).map(f => path.dirname(f)));
  if (dirs.size > 1) throw Error(`oracleProject: media in ${dirs.size} directories; one is required`);
  const project = JSON.parse(JSON.stringify(doc));
  for (const item of project.items) if (files[item.id]) item.details = { ...item.details, src: `fixture://${path.basename(files[item.id])}` };
  return { project, dir: [...dirs][0] ?? '.' };
}
/** ffmpeg scaler flags for the oracle's source decode (Author item 46 Q4a, option 6-a2): exact rounding of the yuv420p→rgba step. */
const ORACLE_SWS_FLAGS = 'neighbor+accurate_rnd+full_chroma_int';
/** A renderer for the oracle's frame n of `project` (the export plan's own frame times), memoising source frames per (src, time). */
export function oracleRenderer(project: Project, dir: string, range?: { startS: number; endS: number }, extra: Partial<Deps> = {}) {
  const raw = fixtureSource(dir, ORACLE_SWS_FLAGS), memo = new Map<string, ReturnType<Deps['source']>>();
  const deps = oracleDeps((item, t, cell) => { const k = `${String(item.details?.src)}@${t}@${cell ?? ''}`; if (!memo.has(k)) memo.set(k, raw(item, t, cell)); return memo.get(k)!; }, { exportColour: true, ...extra });
  const plan = exportPlan(project, range), size = { width: project.size!.width, height: project.size!.height };
  return { plan, frame: (n: number) => u8(quantise8(renderFrame(project, planTime(plan, plan.first + n), deps, size))) };
}

// ---- in-page preview capture (sourceless items) --------------------------------------------------------------------------------------
/** The preview path's frame at `tMs` of stored project `id` (framePlan + composite on black, fonts loaded as the export does), with
 *  D34's output table applied, so it compares with a decoded export frame. Sources are not drawn (null): use it for shapes / text. */
export async function previewCapture(page: Page, id: string, width: number, height: number, tMs = 0): Promise<Uint8Array> {
  const s = await page.evaluate(async ({ id, width, height, tMs }) => {
    const modelPath = '/src/render/model.ts', compPath = '/src/render/compositor.ts', fontsPath = '/src/text/fonts.ts', dbPath = '/src/store/database.ts';
    const m = await import(/* @vite-ignore */ modelPath), comp = await import(/* @vite-ignore */ compPath);
    const fonts = await import(/* @vite-ignore */ fontsPath), { projectStore } = await import(/* @vite-ignore */ dbPath);
    const { document: doc } = await projectStore.read(id);
    await fonts.loadTextFonts(doc);
    const size = { width, height }, plan = m.framePlan(doc, tMs, size), ctx = new OffscreenCanvas(width, height).getContext('2d')!;
    comp.composite(ctx, plan.draws, plan.draws.map(() => null), size, 'black');
    const d = ctx.getImageData(0, 0, width, height).data;
    let bin = ''; for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode(...d.subarray(i, i + 0x8000));
    return btoa(bin);
  }, { id, width, height, tMs });
  return transferBytes(b64ToU8(s), 'output');
}

// ---- editor canvas (T15 preview) ----------------------------------------------------------------------------------------------------
/** The paused editor canvas showing frame round(ms × fps / 1000), box-downscaled to width × height when the canvas is larger, with
 *  D34's output table applied. The editor must be open on the project. */
export async function editorFrame(page: Page, ms: number, fps: number, width: number, height: number, timeout = 30_000): Promise<Uint8Array> {
  await seekMs(page, ms);
  await shown(page, Math.round(ms * fps / 1000), 0, timeout);
  const size = await canvasSizeOf(page);
  const s = await page.evaluate(() => {
    const c = document.querySelector('canvas.run[data-run="0"]') as HTMLCanvasElement, d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let bin = ''; for (let i = 0; i < d.length; i += 0x8000) bin += String.fromCharCode(...d.subarray(i, i + 0x8000)); return btoa(bin);
  });
  const raw = downscale({ width: size.width, height: size.height, data: b64ToU8(s) }, width, height);
  return transferBytes(raw.data, 'output');
}

// ---- match rule ---------------------------------------------------------------------------------------------------------------------
/** Max channel difference at the centres of the reference's flat 8x8 blocks (every channel spans <= FLAT_SPAN), and how many there were. */
export function flatDiff(actual: Uint8Array, reference: Uint8Array, width: number, height: number): { max: number; points: number } {
  let max = 0, points = 0;
  for (let by = 0; by + BLOCK <= height; by += BLOCK) for (let bx = 0; bx + BLOCK <= width; bx += BLOCK) {
    let flat = true;
    for (let k = 0; k < 3 && flat; k++) {
      let lo = 255, hi = 0;
      for (let y = 0; y < BLOCK; y++) for (let x = 0; x < BLOCK; x++) { const v = reference[((by + y) * width + bx + x) * 4 + k]; if (v < lo) lo = v; if (v > hi) hi = v; }
      flat = hi - lo <= FLAT_SPAN;
    }
    if (!flat) continue;
    const i = ((by + BLOCK / 2) * width + bx + BLOCK / 2) * 4; points++;
    for (let k = 0; k < 3; k++) max = Math.max(max, Math.abs(actual[i + k] - reference[i + k]));
  }
  return { max, points };
}
export type Score = { k: number; ssim: number; flatMax: number; flatPoints: number };
export function score(k: number, actual: Uint8Array, reference: Uint8Array, width: number, height: number): Score {
  const f = flatDiff(actual, reference, width, height);
  return { k, ssim: ssim(actual, reference, width, height), flatMax: f.max, flatPoints: f.points };
}
/** Annotates the scores and asserts the match rule on every one (`label` names the row). */
export function expectMatch(label: string, scores: Score[]) {
  test.info().annotations.push({ type: 'scores', description: `${label}: ${scores.map(s => `${s.k}:${s.ssim.toFixed(4)}/${s.flatMax}@${s.flatPoints}`).join(' ')}` });
  expect(scores.filter(s => s.ssim < MIN_SSIM).map(s => `frame ${s.k}: SSIM ${s.ssim.toFixed(4)}`), `${label}: frames below SSIM ${MIN_SSIM}`).toEqual([]);
  expect(scores.filter(s => s.flatMax > FLAT_TOL).map(s => `frame ${s.k}: ${s.flatMax} at flat points`), `${label}: flat points beyond ${FLAT_TOL} per channel`).toEqual([]);
}
