// SPDX-License-Identifier: AGPL-3.0-only
// T18 reads, the status line and the chat-only motion-graphic code pair. listEffects / getEffectDetails wrap the T10a
// registry queries (results §2 listEffects; §4 rule 2 and table: getEffectDetails without a name fails code-less in Xapp,
// an unknown name succeeds with an empty result). captureFrame wraps T15's render/capture.ts. setStatus is UI state only
// (contracts §2 setStatus, §3h item 46): no history, no journal, no timelineChanges. getMotionGraphicCode and
// editMotionGraphicCode are Xapp's chat-only tools (contracts §4, §3b item 5): mapped onto editMotionGraphic view / patchCode.
import { getEffectDetails, listEffects } from '../../effects/queries';
import type { EffectDetails } from '../../effects/queries';
import { callMotionGraphicTool } from '../../mg/tools';
import type { ContentBlock } from '../../render/capture';
import type { ProjectStore } from '../../store/database';
import { NO_PROJECT } from '../protocol';
import type { ToolResult } from '../protocol';
import type { Handler, ToolGroup } from './types';

// ---- The status line (setStatus): one replace-only value, read by AgentLink.tsx.
export type AgentStatus = { label: string; detail?: string; done: boolean };
/** A done line clears this long after it was set (contracts: "the line clears soon after"; the delay is ours). */
export const STATUS_DONE_MS = 4000;
let status: AgentStatus | null = null, clearTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };
export const agentStatus = {
  get state() { return status; },
  subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
  set(next: AgentStatus | null) {
    clearTimeout(clearTimer); clearTimer = undefined; status = next; emit();
    if (next?.done) clearTimer = setTimeout(() => { if (status === next) { status = null; emit(); } }, STATUS_DONE_MS);
  },
};

const invalid = (tool: string, path: string, code: string, message: string): ToolResult =>
  ({ success: false, code: 'INVALID_TOOL_INPUT', error: `Invalid input for ${tool}`, message: `${path}: ${message}`, details: { errors: [{ path, code, message }] } });

const setStatus: Handler = input => {
  const { label, detail, done } = input;
  if (typeof label !== 'string' || !label.trim()) return invalid('setStatus', '$.label', label === undefined ? 'REQUIRED' : 'MIN_LENGTH', label === undefined ? 'is required' : 'must be a non-empty string');
  if (detail !== undefined && typeof detail !== 'string') return invalid('setStatus', '$.detail', 'TYPE', 'must be string');
  if (done !== undefined && typeof done !== 'boolean') return invalid('setStatus', '$.done', 'TYPE', 'must be boolean');
  const next: AgentStatus = { label, ...(detail ? { detail } : {}), done: done === true };
  agentStatus.set(next);
  return { success: true, status: next };
};

// ---- Effects catalogue (no project needed).
const effects: Handler = input => ({ ...listEffects(typeof input.itemType === 'string' ? input.itemType : undefined) });
const effectDetails: Handler = input => {
  const names = Array.isArray(input.effectNames) ? input.effectNames.filter((n): n is string => typeof n === 'string' && !!n)
    : typeof input.effectName === 'string' && input.effectName ? [input.effectName] : [];
  // Xapp's texts (RC 8.1 C4, D23), code-less there; the code is ours.
  if (!names.length) return { success: false, code: 'MISSING_PARAM', error: 'Missing effect name', message: 'Pass effectNames (array of effect IDs) or effectName (single ID). Use listEffects() to discover available effects.' };
  // RC 8.1 C4 (D21, D22): data keyed by effect name; an unknown or hidden id succeeds and is named in `message`. Known and
  // unknown together (not stored): the known ones in data, "Not found: <names>" (8.1's inferred layout, D26 default).
  const data: Record<string, unknown> = {}, missing: string[] = [];
  for (const n of names) { const r = getEffectDetails(n); if (r.success) data[r.data.id] = xappDetails(r.data); else if (!missing.includes(n)) missing.push(n); }
  return { success: true, data, ...(missing.length ? { message: `Not found: ${missing.join(', ')}` } : {}) };
};
/** The T10a registry's details in Xapp's layout (D21): description, supportedTypes, parameters (name … step, in that order);
 *  min / max / step only where the param has them (D26). A retired effect keeps today's retired / replacement (G-13 has none). */
const xappDetails = (e: EffectDetails) => ({
  description: e.description, supportedTypes: e.itemTypes,
  parameters: e.params.map(p => ({ name: p.key, label: p.label, type: p.type, default: p.default, animatable: p.animatable,
    ...(p.min !== undefined ? { min: p.min } : {}), ...(p.max !== undefined ? { max: p.max } : {}), ...(p.step !== undefined ? { step: p.step } : {}) })),
  ...(e.retired ? { retired: e.retired, replacement: e.replacement } : {}),
});

// ---- captureFrame (T15's function; the default timestamp is the user's playhead). The capture path reads only the
// store's `row` and `media`, which the analysis store carries.
const capture: Handler = async (input, ctx) => {
  const runtime = ctx.runtime();
  if (!runtime) return NO_PROJECT;
  // The render modules load on first capture, so this module stays light for the executor and its tests.
  const [{ store }, { captureFrame }] = await Promise.all([ctx.analysis(), import('../../render/capture')]);
  if (ctx.runtime() !== runtime) return NO_PROJECT;
  const doc = runtime.bus.doc, playheadMs = ctx.ui().playheadMs;
  const result = await captureFrame({ store: store as ProjectStore, doc, asset: id => runtime.assets.get(id), playheadMs }, input);
  // RC 8.1 C5 (D12): Xapp's out-of-range text, en dash and 2-decimal duration; code-less there, the code is ours.
  if (result.code === 'TIME_OUT_OF_RANGE') {
    const times = Array.isArray(input.timestamps) ? input.timestamps as number[] : [playheadMs / 1000], end = doc.duration ?? 0;
    return { success: false, code: 'TIME_OUT_OF_RANGE', error: `Timestamps out of range (0–${(end / 1000).toFixed(2)}s): ${times.filter(t => t < 0 || t * 1000 > end).join(', ')}` };
  }
  return result.success ? { success: true, content: xappFrames(result.content as ContentBlock[]) } : result as ToolResult;
};
/** RC 8.1 C5 (D11): per time an image block, then "Frame at <t>s". A frame with items not drawn or draw errors adds them as
 *  a second line of its text block (ours; Xapp has no such report). */
function xappFrames([summary, ...images]: ContentBlock[]): ContentBlock[] {
  const frames = (JSON.parse((summary as { text: string }).text) as { frames: { timestamp: number; notRendered?: string[]; errors?: unknown[] }[] }).frames;
  return frames.flatMap((f, i) => {
    const extra = f.notRendered || f.errors ? `\n${JSON.stringify({ ...(f.notRendered ? { notRendered: f.notRendered } : {}), ...(f.errors ? { errors: f.errors } : {}) })}` : '';
    return [images[i], { type: 'text' as const, text: `Frame at ${f.timestamp}s${extra}` }];
  });
}

// ---- The chat-only motion-graphic code pair (built-in chat only, never served over MCP).
const getCode: Handler = (input, ctx) => {
  const runtime = ctx.runtime();
  return runtime ? runtime.call('editMotionGraphic', { itemId: input.itemId, action: 'view' }) : NO_PROJECT;
};
/** One exact replacement through editMotionGraphic patchCode (sandbox dry run first, as the executor's MG path). `section`
 *  is accepted and not used: no section delimiter is defined (T08a notes, "Browser section edit"). */
const editCode: Handler = (input, ctx) => {
  const runtime = ctx.runtime();
  if (!runtime) return NO_PROJECT;
  const args = { itemId: input.itemId, action: 'patchCode', patches: [{ old_string: input.old_string, new_string: input.new_string }], ...(input.summary !== undefined ? { summary: input.summary } : {}) };
  // ctx.runtime() is pinned to the call: a different value means the project was switched during the dry run.
  return callMotionGraphicTool(runtime.tools, 'editMotionGraphic', args, { dryRun: ctx.dryRun,
    run: () => ctx.runtime() !== runtime ? NO_PROJECT : ctx.asAgent(() => runtime.call('editMotionGraphic', args)) });
};

/** Built-in chat tools (Xapp exposes them to its chat only): dispatched by the executor, kept out of SERVED_TOOLS. */
export const chatTools: ReadonlySet<string> = new Set(['getMotionGraphicCode', 'editMotionGraphicCode']);
export const group: ToolGroup = {
  handlers: { listEffects: effects, getEffectDetails: effectDetails, captureFrame: capture, setStatus, getMotionGraphicCode: getCode, editMotionGraphicCode: editCode },
  noProject: new Set(['listEffects', 'getEffectDetails', 'setStatus']),
};
