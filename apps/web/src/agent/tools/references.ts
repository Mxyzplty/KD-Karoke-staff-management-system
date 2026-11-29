// SPDX-License-Identifier: AGPL-3.0-only
// T18 reference video tools: viewReferenceVideo, viewReferenceFrame (contracts §2, §3h item 50; results §2, §4). In-tab, over
// T14's reference videos (media/references.ts). Xapp's results were never stored, so the shapes are ours (results §2), except
// §4: viewReferenceVideo with nothing attached succeeds with Xapp's `hasReference: false` result (RC 10.5), and a missing
// reference keeps Xapp's code-less text "No reference video found for this project." (§4 rule 2; the codes are ours). T14's
// analyser seam stores only a status,
// so summary, sections, segments, cut labels, transcript and user notes stay empty until an analysis writes them; range mode
// still returns evenly spaced source frames (no cuts to frame around). Frames travel as image blocks in the viewItemDetails
// `_orderedContent` order: the result JSON, then per frame its JSON and its image.
import { projectReferences, readReference } from '../../media/references';
import type { ReferenceVideo } from '../../media/references';
import type { ProjectStore } from '../../store/database';
import { NO_PROJECT } from '../protocol';
import type { ToolResult } from '../protocol';
import type { Handler, ToolContext, ToolGroup } from './types';

/** Per call, like viewItemDetails' image budget (results §2 viewItemDetails §4). */
export const MAX_FRAMES = 10;
/** Range mode: at least 5 frames, one per this many seconds, at most MAX_FRAMES (contracts viewReferenceVideo). */
export const MIN_RANGE_FRAMES = 5, RANGE_STEP_S = 2;
const BOX = 512, JPEG_QUALITY = 0.9;
export const NOT_FOUND_TEXT = 'No reference video found for this project.';
/** Xapp's viewReferenceVideo result with nothing attached (RC 10.5, G-13 D35/D36), quoted: the replay compares it. */
export const NO_REFERENCE_TEXT = 'No reference video in this project.';
const NO_ANALYSIS = 'This reference has no stored analysis yet, so summary, sections, segments, cuts and transcript are empty. Pass start / end for frames of a range, or use viewReferenceFrame.';

type Block = { type: 'text'; text: string } | { type: 'image'; mimeType: 'image/jpeg'; base64: string };
type Frame = { timestamp_s: number; width: number; height: number };
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const fail = (code: string, error: string): ToolResult => ({ success: false, code, error });
const listed = (r: ReferenceVideo) => ({ referenceId: r.id, filename: r.name, duration: r.durationMs === null ? null : r3(r.durationMs / 1000) });
async function base64(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

type Resolved = { store: ProjectStore; refs: ReferenceVideo[]; ref?: ReferenceVideo } | { refusal: ToolResult };
/** The project's attached references and, when one is named or only one is attached, that one. */
async function resolve(input: Record<string, unknown>, ctx: ToolContext): Promise<Resolved> {
  const runtime = ctx.runtime();
  if (!runtime) return { refusal: NO_PROJECT };
  const store = (await ctx.analysis()).store as ProjectStore;
  const refs = runtime.projectId ? await projectReferences(store, runtime.projectId) : [];
  const id = typeof input.referenceId === 'string' && input.referenceId ? input.referenceId : undefined;
  // Nothing attached: no reference either way, named or not (RC 11.5 Q5, G-13 D36 named one and got the empty result).
  if (id === undefined || !refs.length) return { store, refs, ref: refs.length === 1 ? refs[0] : undefined };
  const ref = refs.find(r => r.id === id);
  return ref ? { store, refs, ref } : { refusal: fail('REFERENCE_NOT_FOUND', NOT_FOUND_TEXT) };
}

type Decoded = { timestamp: number; width: number; height: number; data: Uint8ClampedArray };
/** media/work.ts:110 throws this when none of the asked times has a frame: those times go to `skipped` (notes; review r2
 *  C1a). Any other error, a stream that cannot be decoded included, still refuses. */
const NO_FRAME_TEXT = 'No frame could be decoded for analysis.';
const noFrame = (e: unknown): Decoded[] => { const err = e as { code?: string; message?: string }; if (err?.code === 'DECODE_ERROR' && err.message === NO_FRAME_TEXT) return []; throw e; };

/** Source frames at `times` (reference s): inside the reference, deduplicated, at most MAX_FRAMES; the rest in `skipped`. */
async function grab(store: ProjectStore, ref: ReferenceVideo, times: number[]): Promise<{ frames: Frame[]; images: Block[]; skipped: number[]; durationS: number } | ToolResult> {
  try {
    const [{ probeMedia }, { runWorker }] = await Promise.all([import('../../media/probe'), import('../../media/worker-client')]);
    const blob = await readReference(store, ref.id), info = await probeMedia(blob, ref.name, 'video');
    const durationS = (info.durationMs ?? ref.durationMs ?? 0) / 1000, wanted: number[] = [], skipped: number[] = [];
    for (const t of times) {
      if (!Number.isFinite(t) || t < 0 || t > durationS || wanted.length >= MAX_FRAMES) skipped.push(t);
      else if (!wanted.includes(t)) wanted.push(t);
    }
    const decoded = wanted.length ? await runWorker<Decoded[]>({ op: 'frames', blob, info, times: wanted, box: BOX }).catch(noFrame) : [];
    const frames: Frame[] = [], images: Block[] = [];
    for (const t of wanted) {
      const f = decoded.find(d => d.timestamp === t);
      if (!f) { skipped.push(t); continue; }
      const canvas = new OffscreenCanvas(f.width, f.height);
      canvas.getContext('2d')!.putImageData(new ImageData(f.data as Uint8ClampedArray<ArrayBuffer>, f.width, f.height), 0, 0);
      frames.push({ timestamp_s: r3(t), width: f.width, height: f.height });
      images.push({ type: 'image', mimeType: 'image/jpeg', base64: await base64(await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY })) });
    }
    return { frames, images, skipped, durationS };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return fail(err?.code ?? 'REFERENCE_UNAVAILABLE', err?.message ?? String(e));
  }
}
const isRefusal = (x: object): x is ToolResult => 'success' in x;
/** The result fields, plus `content`: the fields' JSON, then each frame's JSON followed by its image. */
function withFrames(result: Record<string, unknown>, frames: Frame[], images: Block[]): ToolResult {
  const out = { success: true, ...result, frames };
  return { ...out, content: [{ type: 'text', text: JSON.stringify({ ...out, frames: undefined }) }, ...frames.flatMap((f, i) => [{ type: 'text', text: JSON.stringify(f) }, images[i]])] };
}

const viewReferenceVideo: Handler = async (input, ctx) => {
  const found = await resolve(input, ctx);
  if ('refusal' in found) return found.refusal;
  const { store, refs, ref } = found;
  if (!refs.length) return { success: true, hasReference: false, message: NO_REFERENCE_TEXT }; // results §4 table; RC 10.5 D35/D36
  if (!ref) return { success: true, references: refs.map(listed) };
  const page = typeof input.page === 'number' && input.page >= 1 ? Math.floor(input.page) : 1;
  const result: Record<string, unknown> = { referenceId: ref.id, filename: ref.name, duration: listed(ref).duration, analysis: ref.analysis,
    ...(page === 1 ? { summary: null } : {}), sections: [], segments: [], page, hasMore: false, nextPage: null, note: NO_ANALYSIS };
  if (input.start === undefined && input.end === undefined) return { success: true, ...result };
  const durationS = ref.durationMs === null ? Infinity : ref.durationMs / 1000;
  const start = typeof input.start === 'number' ? input.start : 0, end = typeof input.end === 'number' ? Math.min(input.end, durationS) : durationS;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= end) return fail('INVALID_RANGE', `start must be before end, inside the reference (0–${Number.isFinite(durationS) ? r3(durationS) : '?'} s).`);
  const n = Math.min(MAX_FRAMES, Math.max(MIN_RANGE_FRAMES, Math.ceil((end - start) / RANGE_STEP_S)));
  const got = await grab(store, ref, Array.from({ length: n }, (_, i) => r3(start + (i + 0.5) / n * (end - start))));
  if (isRefusal(got)) return got;
  return withFrames({ ...result, range: { start: r3(start), end: r3(end) }, ...(got.skipped.length ? { skipped: got.skipped } : {}) }, got.frames, got.images);
};

const viewReferenceFrame: Handler = async (input, ctx) => {
  const found = await resolve(input, ctx);
  if ('refusal' in found) return found.refusal;
  const { store, refs, ref } = found;
  if (!refs.length) return fail('NO_REFERENCE_ATTACHED', NOT_FOUND_TEXT);
  if (!ref) return { success: false, code: 'REFERENCE_ID_REQUIRED', error: 'Several reference videos are attached; pass referenceId.', references: refs.map(listed) };
  const times = Array.isArray(input.timestamps) ? input.timestamps.map(Number) : [];
  const got = await grab(store, ref, times);
  if (isRefusal(got)) return got;
  return withFrames({ referenceId: ref.id, ...(got.skipped.length ? { skipped: got.skipped } : {}) }, got.frames, got.images);
};

export const group: ToolGroup = { handlers: { viewReferenceVideo, viewReferenceFrame } };
