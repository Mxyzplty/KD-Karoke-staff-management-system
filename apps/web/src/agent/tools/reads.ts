// SPDX-License-Identifier: AGPL-3.0-only
// T18 reads, the status line and the chat-only motion-graphic code pair. listEffects / getEffectDetails wrap the T10a
// registry queries (results §2 listEffects; §4 rule 2 and table: getEffectDetails without a name fails code-less in Xapp,
// an unknown name succeeds with an empty result). captureFrame wraps T15's render/capture.ts. setStatus is UI state only
// (contracts §2 setStatus, §3h item 46): no history, no journal, no timelineChanges. getMotionGraphicCode and
// editMotionGraphicCode are Xapp's chat-only tools (contracts §4, §3b item 5): mapped onto editMotionGraphic view / patchCode.
import { getEffectDetails, listEffects } from '../../effects/queries';
import type { EffectDetails } from '../../effects/queries';
import { CODE_PAIR, callMotionGraphicTool } from '../../mg/tools';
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
  // The helper schema's codes and texts (RC 10.4 C3, A16); no trim, as over MCP.
  if (label === undefined) return invalid('setStatus', '$.label', 'REQUIRED', "must have required property 'label'");
  if (typeof label !== 'string') return invalid('setStatus', '$.label', 'TYPE', 'must be string');
  if (!label) return invalid('setStatus', '$.label', 'MINLENGTH', 'must NOT have fewer than 1 characters');
  if (detail !== undefined && typeof detail !== 'string') return invalid('setStatus', '$.detail', 'TYPE', 'must be string');
  if (done !== undefined && typeof done !== 'boolean') return invalid('setStatus', '$.done', 'TYPE', 'must be boolean');
  const next: AgentStatus = { label, ...(detail ? { detail } : {}), done: done === true };
  agentStatus.set(next);
  // RC 10.4 C3: Xapp's result shape; detail null when not given.
  return { success: true, ui: { event: 'STATUS', payload: { source: 'agent', label, detail: detail ?? null, done: next.done } } };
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
// store's `row` and `media`, which the analysis store carries. The cut to 5, the range check and its text, and the
// failure texts are capture.ts's (RC 10.4 C2).
const capture: Handler = async (input, ctx) => {
  const runtime = ctx.runtime();
  if (!runtime) return NO_PROJECT;
  // The render modules load on first capture, so this module stays light for the executor and its tests.
  const [{ store }, { captureFrame }] = await Promise.all([ctx.analysis(), import('../../render/capture')]);
  if (ctx.runtime() !== runtime) return NO_PROJECT;
  const result = await captureFrame({ store: store as ProjectStore, doc: runtime.bus.doc, asset: id => runtime.assets.get(id), playheadMs: ctx.ui().playheadMs }, input);
  return result.success ? { success: true, content: xappFrames(result.content as ContentBlock[]) } : result as ToolResult;
};
/** RC 8.1 C5 (D11): per time an image block, then "Frame at <t>s". A frame with items not drawn or draw errors adds them as
 *  a second line of its text block (ours; Xapp has no such report). RC 10.4 C2: each warning ("Frame at <t>s failed: …")
 *  follows the frames as its own text block (MCP has no warnings field; the block form is ours). */
function xappFrames([summary, ...images]: ContentBlock[]): ContentBlock[] {
  const { frames, warnings = [] } = JSON.parse((summary as { text: string }).text) as { frames: { timestamp: number; notRendered?: string[]; errors?: unknown[] }[]; warnings?: string[] };
  return [...frames.flatMap((f, i) => {
    const extra = f.notRendered || f.errors ? `\n${JSON.stringify({ ...(f.notRendered ? { notRendered: f.notRendered } : {}), ...(f.errors ? { errors: f.errors } : {}) })}` : '';
    return [images[i], { type: 'text' as const, text: `Frame at ${f.timestamp}s${extra}` }];
  }), ...warnings.map(text => ({ type: 'text' as const, text }))];
}

// ---- The chat-only motion-graphic code pair (built-in chat only, never served over MCP).
const getCode: Handler = (input, ctx) => {
  const runtime = ctx.runtime();
  return runtime ? runtime.call('editMotionGraphic', { itemId: input.itemId, action: 'view' }) : NO_PROJECT;
};
/** One exact replacement through editMotionGraphic patchCode (sandbox dry run first, as the executor's MG path), first
 *  occurrence only. RC 10.6 E1/E3, lane G's ruling B: Xapp's pair edits the legacy details.html / details.css, which our
 *  code-mode MGs don't have, so the pair stays on details.code (a recorded gap); the texts that fit are Xapp's. `section`
 *  names the part in the texts only ("code" when not given, ours); no section delimiter is defined (T08a notes).
 *  Review r2 B2: a missing or non-string old_string / new_string is refused before the call, and CODE_PAIR skips
 *  editMotionGraphic's summary check (Xapp's pair has no summary input, contracts §3b item 5). */
const editCode: Handler = async (input, ctx) => {
  const runtime = ctx.runtime();
  if (!runtime) return NO_PROJECT;
  for (const key of ['old_string', 'new_string'] as const)
    if (typeof input[key] !== 'string') return { success: false, code: 'MISSING_PARAM', error: `Missing ${key}`, message: `editMotionGraphicCode requires the '${key}' parameter` };
  const args = { itemId: input.itemId, action: 'patchCode', patches: [{ old_string: input.old_string, new_string: input.new_string }], ...(input.summary !== undefined ? { summary: input.summary } : {}), [CODE_PAIR]: true };
  // ctx.runtime() is pinned to the call: a different value means the project was switched during the dry run.
  const r = await callMotionGraphicTool(runtime.tools, 'editMotionGraphic', args, { dryRun: ctx.dryRun,
    run: () => ctx.runtime() !== runtime ? NO_PROJECT : ctx.asAgent(() => runtime.call('editMotionGraphic', args)) });
  const section = typeof input.section === 'string' && input.section ? input.section : 'code';
  if (r.success) return { ...r, message: `${section.toUpperCase()} updated successfully`, replacedCount: 1 };
  if (r.code !== 'STRING_NOT_FOUND') return r;
  // Xapp's miss (RC 11.6), verbatim but for <section>: Xapp's is html | css.
  const old = String(input.old_string), searchedFor = old.length > 100 ? `${old.slice(0, 100)}...` : old;
  return { success: false, error: 'String not found', message: `The text to replace was not found in the ${section}. Make sure old_string matches exactly (character-for-character).`,
    code: 'STRING_NOT_FOUND', details: { section, searchedFor } };
};

export const group: ToolGroup = {
  handlers: { listEffects: effects, getEffectDetails: effectDetails, captureFrame: capture, setStatus, getMotionGraphicCode: getCode, editMotionGraphicCode: editCode },
  noProject: new Set(['listEffects', 'getEffectDetails', 'setStatus']),
};
