// SPDX-License-Identifier: AGPL-3.0-only
// captureFrame (agent tool contracts captureFrame; results §1 rule 6, G-02 and G-03 rows): composed preview frames as JPEG
// image blocks for the agent. Read-only: no bus command, no ledger. Each timestamp snaps to the nearest frame, halves up,
// which is the frame the paused preview shows (G-02, G-06: round(t × fps)); transitions are drawn (T11; results §11, G-08:
// Xapp's capture hard-cuts, Cutframe renders them through the compositor, as the export does).
// The size is the stored one (standard 378 × 672, high 810 × 1440 for 1080 × 1920).
// Provisional, not Xapp parity: the text block's shape, the refusal codes (Xapp's failures have none), the black backdrop
// (the export's; the stage's CSS background is not captured), and the size on other canvases (the stored factors
// 0.35 / 0.75 on both sides, rounded).
// T10 fix round 2: an item the effect stage could not draw is listed in notRendered and its code in errors (B3); a frame that
// cannot be read back (a tainted canvas) fails with CANVAS_TAINTED's message; a frame read back while a WebGPU device loss
// was reported is drawn once more (N5).
// T18 RC 10.4 C2 (Xapp's handler, applied in T18 as an RC-proven fix): only the first 5 times are used, cut before the range
// check; the range is inclusive and a duration not above 0 counts as 1 s; JPEG 0.75 / 0.85; a frame that fails goes into
// `warnings` ("Frame at <t>s failed: <error>") and the others are still returned; every frame failing refuses the call with
// "All captures failed: ..." (CAPTURE_FAILED, T18's own code; CANVAS_TAINTED when every failure was a tainted read-back);
// a video or image whose asset is gone from the project fails its frame with Xapp's "Source asset ... unavailable" text.
import type { ProjectStore } from '../store/database';
import type { Asset, ProjectDocument, RecordData } from '../store/model';
import { composite } from './compositor';
import type { Source } from './compositor';
import { EFFECT_FAILURES, effectsDeviceLosses, isTaint } from './effects';
import { fpsOf, framePlan, frameTime, previewFrame, projectSize } from './model';
import type { Draw, Pending } from './model';
import type { Source } from './compositor';
import { picture } from './sources';
import { readyMasks } from '../masks/render';

export const MAX_CAPTURES = 5;
export const CAPTURE_SCALE = { standard: 0.35, high: 0.75 } as const;
const JPEG_QUALITY = { standard: 0.75, high: 0.85 } as const;
export type ContentBlock = { type: 'text'; text: string } | { type: 'image'; mimeType: 'image/jpeg'; base64: string };
export type CaptureEnv = { store: ProjectStore; doc: ProjectDocument; asset: (id: string) => Asset | undefined; playheadMs: number };

const schema = (path: string, code: string, message: string) =>
  ({ success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for captureFrame', message: `${path}: ${message}`, data: { details: { errors: [{ path, code, message }] } } });
async function base64(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
/** A source, or a layout's cell sources in its place (T07). */
const cellSources = (s: Source): Source[] => s !== null && typeof s === 'object' && 'cells' in s ? s.cells.flatMap(cellSources) : [s];

/** The refusal object, or `{success: true, content}`: one text block (the frames' JSON), then one image block per frame. */
export async function captureFrame(env: CaptureEnv, args: RecordData = {}): Promise<RecordData & { success: boolean }> {
  const { doc } = env, fps = fpsOf(doc), end = doc.duration > 0 ? doc.duration : 1000, quality: unknown = args.quality ?? 'standard';
  if (quality !== 'standard' && quality !== 'high') return schema('$.quality', 'ENUM', 'must be one of standard, high');
  // An empty list is the playhead, as an absent field (review r2 B5).
  const times: unknown[] = args.timestamps === undefined || (Array.isArray(args.timestamps) && !args.timestamps.length) ? [env.playheadMs / 1000] : args.timestamps;
  if (!Array.isArray(times)) return schema('$.timestamps', 'TYPE', 'must be array');
  const out = times.slice(0, MAX_CAPTURES);
  const bad = out.findIndex(t => typeof t !== 'number' || !Number.isFinite(t));
  if (bad >= 0) return schema(`$.timestamps[${bad}]`, 'TYPE', 'must be number');
  const outside = (out as number[]).filter(t => t < 0 || t * 1000 > end);
  // Xapp's D12 text (RC 8.1 C5): en dash, 2-decimal end; code-less there, the code is ours.
  if (outside.length) return { success: false, code: 'TIME_OUT_OF_RANGE', error: `Timestamps out of range (0–${(end / 1000).toFixed(2)}s): ${outside.join(', ')}` };
  const p = projectSize(doc), k = CAPTURE_SCALE[quality], size = { width: Math.round(p.width * k), height: Math.round(p.height * k) };
  const frames: RecordData[] = [], images: ContentBlock[] = [], lost: { timestamp: number; error: string; taint: boolean }[] = [];
  // Gone: the source could not be loaded and its asset is no longer in the project.
  const gone = (d: Draw, s: Source) => s === 'failed' && d.item.metadata?.assetId !== undefined && !env.asset(String(d.item.metadata.assetId));
  for (const t of out as number[]) {
    const frame = previewFrame(t * 1000, fps), tMs = frameTime(frame, fps), plan = framePlan(doc, tMs, size);
    const canvas = new OffscreenCanvas(size.width, size.height);
    let failed: Pending[] = [], blob!: Blob, sources: Source[] = [];
    try {
      sources = await Promise.all(plan.draws.map(d => picture(env.store, d, env.asset(String(d.item.metadata?.assetId)), 'capture', env.asset)));
      plan.draws.forEach((d, i) => {
        const s = sources[i];
        if (gone(d, s)) throw new Error(`Source asset for item '${d.item.id}' is unavailable in this project.`);
        if (s && typeof s === 'object' && 'cells' in s && d.layout?.cells.some((c, n) => c.media && gone(c.media.draw, s.cells[n])))
          throw new Error(`Source asset for layout '${d.item.id}' is unavailable in this project.`);
      });
      await readyMasks(plan.draws);
      for (let again = false; ; again = true) {
        const losses = effectsDeviceLosses();
        failed = composite(canvas.getContext('2d')!, plan.draws, sources, size, 'black');
        blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY[quality] });
        if (again || effectsDeviceLosses() === losses) break;
      }
    } catch (e) {
      const taint = isTaint(e);
      lost.push({ timestamp: t, taint, error: taint ? EFFECT_FAILURES.CANVAS_TAINTED.message : e instanceof Error ? e.message : String(e) });
      continue;
    }
    images.push({ type: 'image', mimeType: 'image/jpeg', base64: await base64(blob) });
    // A motion graphic that could not be rendered (T08) is listed by its error, which names it; a video or image that could not
    // be decoded (T15 F6), a layout cell's included, by its failure's text, and its code goes to errors.
    const all = sources.flatMap(cellSources);
    const failures = all.flatMap(s => s !== null && s !== 'failed' && 'error' in s ? [s.error] : []);
    const decodes = all.flatMap(s => s !== null && typeof s === 'object' && 'failed' in s ? [s.failed] : []);
    const notRendered = [...new Set([...[...plan.pending, ...failed].map(x => `${x.what} (${x.owner})`), ...failures, ...decodes.map(f => f.text)])];
    const errors = [...new Map([...failed, ...decodes].map(f => [f.code, { code: f.code, category: f.category, recovery: f.recovery, message: f.message }])).values()];
    frames.push({ timestamp: t, frame, time: tMs / 1000, ...size, ...notRendered.length ? { notRendered } : {}, ...errors.length ? { errors } : {} });
  }
  const warnings = lost.map(f => `Frame at ${f.timestamp}s failed: ${f.error}`);
  if (!frames.length) {
    const error = `All captures failed: ${warnings.join('; ')}`;
    return lost.every(f => f.taint) ? { success: false, code: 'CANVAS_TAINTED', category: 'system_error', recovery: 'our_bug', error, message: EFFECT_FAILURES.CANVAS_TAINTED.message }
      : { success: false, code: 'CAPTURE_FAILED', error };
  }
  return { success: true, content: [{ type: 'text', text: JSON.stringify({ success: true, quality, frames, capturedCount: frames.length, requestedCount: out.length, ...warnings.length ? { warnings } : {} }) }, ...images] };
}
