// SPDX-License-Identifier: AGPL-3.0-only
// T18 reads group (apps/web/src/agent/tools/reads.ts), test writer TB. Oracles:
// - agent tool results §2 listEffects (grouped ids, catalogue order, empty `data:{}` for an unsupported itemType), §2 setStatus
//   (missing/empty label → INVALID_TOOL_INPUT; review r1 F6: the helper's REQUIRED / MINLENGTH / TYPE entries, no trim
//   rule); RC 10.4 C3: Xapp's result `{success, ui:{event:'STATUS', payload:{source:'agent',
//   label, detail (null when not given), done}}}`;
// - results §4 rule 2 (getEffectDetails without a name: Xapp's code-less "Missing effect name", our code added) and the §4 table
//   (getEffectDetails unknown name → success; editMotionGraphic patchCode with no match → Cutframe fails), rule 6 (captureFrame
//   answers content blocks);
// - contracts §2 captureFrame (at most 5 timestamps, default the playhead, times inside the composition), §2 setStatus (value,
//   not a log: each call replaces the line; done clears soon after), §3h item 46, §3b item 5 and §4 (getMotionGraphicCode =
//   editMotionGraphic view, editMotionGraphicCode = patchCode);
// - error codes TIME_OUT_OF_RANGE, STRING_NOT_FOUND, PROJECT_UNAVAILABLE; RC 10.4 C2 (captureFrame: a failed frame becomes a
//   trailing "Frame at <t>s failed: <msg>" block, all failing is CAPTURE_FAILED "All captures failed: …"); RC 10.6 / 11.6
//   (editMotionGraphicCode: "<SECTION> updated successfully" + replacedCount, Xapp's "String not found" miss with details);
// - T18 r2 B5 (rulings B5, lane R Q14: captureFrame timestamps [] is the playhead, as absent) and B2 (rulings B2, U6 plan
//   T1–T5: the pair's MISSING_PARAM for old_string / new_string, ours; no summary asked).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Executor } from '../apps/web/src/agent/executor';
import type { Call } from '../apps/web/src/agent/executor';
import { agentStatus, group, STATUS_DONE_MS } from '../apps/web/src/agent/tools/reads';
import type { ToolContext } from '../apps/web/src/agent/tools/types';
import { CHAT_ONLY, SERVED_TOOLS } from '../apps/web/src/agent/protocol';
import { MotionGraphicError } from '../apps/web/src/mg/errors';
import { loadCompiler } from '../apps/web/src/mg/tools';
import { createEditor } from '../apps/web/src/timeline/harness';
import type { Runtime } from '../apps/web/src/timeline/runtime';
import { assets, build, fixture, links, mkItem, mkTrack, resetIds, useIds } from './t03-fixtures';

const NO_PROJECT = { success: false, code: 'PROJECT_UNAVAILABLE', error: 'No project is open in the connected editor tab. Open a project, then retry.' };
const fakeStorage = () => { const data = new Map<string, string>(); return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } }; };
let seq = 0;
const call = (toolName: string, input: Record<string, unknown> = {}, extra: Partial<Call> = {}): Call =>
  ({ type: 'call', callId: `r${++seq}`, executionKey: `mcp:conn:r${seq}`, toolName, input, ...extra });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** A fake ToolContext over an optional runtime; asAgent and markRead are spies. */
function ctxOf(runtime?: Runtime, over: Partial<ToolContext> = {}): ToolContext {
  return {
    session: 's1', runtime: () => runtime, asAgent: vi.fn((fn: () => unknown) => fn()) as unknown as ToolContext['asAgent'], markRead: vi.fn(),
    analysis: async () => ({ store: { row: async () => undefined, media: async () => undefined } as Any, service: {} as Any }),
    dryRun: vi.fn(async () => undefined), ui: () => ({ selection: [], playheadMs: 0 }), ...over,
  };
}
const h = (tool: string, input: Record<string, unknown>, ctx: ToolContext): Promise<Any> => Promise.resolve(group.handlers[tool](input, ctx));

afterEach(() => { agentStatus.set(null); vi.useRealTimers(); });

describe('t18 reads: listEffects (results §2 listEffects)', () => {
  it('video: the four stored categories in catalogue order, ids only; no message or counts', async () => {
    const r = await h('listEffects', { itemType: 'video' }, ctxOf());
    expect(r.success).toBe(true);
    expect(Object.keys(r.data)).toEqual(['color', 'stylize', 'distort', 'generate']);
    expect(r).not.toHaveProperty('message');
    for (const ids of Object.values(r.data)) for (const id of ids as unknown[]) expect(typeof id).toBe('string');
    // Stored example (results §2): catalogue order kept, not alphabetical.
    expect(r.data.distort).toEqual(['chromatic-aberration', 'lens-distortion', 'twirl', 'wave', 'kaleidoscope', 'mirror']);
    expect(r.data.generate).toEqual(['film-grain']);
    expect(r.data.color.slice(0, 4)).toEqual(['color-wheels', 'levels', 'curves', 'hsl']);
  });
  it('deprecated lumetri-color is never listed; without itemType every listed effect appears', async () => {
    const all = await h('listEffects', {}, ctxOf()), video = await h('listEffects', { itemType: 'video' }, ctxOf());
    const flat = (d: Record<string, string[]>) => Object.values(d).flat();
    expect(flat(all.data)).not.toContain('lumetri-color');
    for (const id of flat(video.data)) expect(flat(all.data)).toContain(id);
  });
  it('an itemType no effect supports gives success with data {} (no error)', async () => {
    expect(await h('listEffects', { itemType: 'nothing-supports-this' }, ctxOf())).toEqual({ success: true, data: {} });
  });
  it('answers with no project open, through the executor too (noProject)', async () => {
    expect(group.noProject?.has('listEffects')).toBe(true);
    const ex = new Executor({ storage: fakeStorage(), current: () => undefined, ui: () => ({ selection: [], playheadMs: 0 }) });
    expect(await ex.execute(call('listEffects', { itemType: 'video' }))).toMatchObject({ success: true, data: { generate: ['film-grain'] } });
  });
});

describe('t18 reads: getEffectDetails (results §4 rule 2 and table; lane R RC 8.1 C4)', () => {
  const MISSING = { success: false, code: 'MISSING_PARAM', error: 'Missing effect name', message: 'Pass effectNames (array of effect IDs) or effectName (single ID). Use listEffects() to discover available effects.' };
  it('no name: MISSING_PARAM with Xapp\'s exact texts "Missing effect name" and the hint message', async () => {
    for (const input of [{}, { effectNames: [] }, { effectName: '' }])
      expect(await h('getEffectDetails', input, ctxOf())).toEqual(MISSING);
  });
  it('all-unknown names: success with data {} and "Not found: <names>" (Xapp answers success, not EFFECT_NOT_FOUND)', async () => {
    expect(await h('getEffectDetails', { effectNames: ['no-such-effect', 'neither'] }, ctxOf())).toEqual({ success: true, data: {}, message: 'Not found: no-such-effect, neither' });
    expect(await h('getEffectDetails', { effectName: 'no-such-effect' }, ctxOf())).toEqual({ success: true, data: {}, message: 'Not found: no-such-effect' });
  });
  it('known names: data keyed by name with description, supportedTypes and parameters; unknown ones named in message', async () => {
    const r = await h('getEffectDetails', { effectNames: ['vignette', 'no-such-effect', 'film-grain'] }, ctxOf());
    expect(r.success).toBe(true);
    expect(Object.keys(r.data)).toEqual(['vignette', 'film-grain']);
    expect(r.message).toBe('Not found: no-such-effect');
    for (const e of Object.values(r.data) as Any[]) {
      expect(Object.keys(e)).toEqual(['description', 'supportedTypes', 'parameters']);
      expect(typeof e.description).toBe('string');
      expect(Array.isArray(e.supportedTypes)).toBe(true);
      expect(e.parameters.length).toBeGreaterThan(0);
      for (const p of e.parameters) {
        // Xapp's order (D21); min / max / step only when the registry param has them.
        const keys = Object.keys(p);
        expect(keys.slice(0, 5)).toEqual(['name', 'label', 'type', 'default', 'animatable']);
        expect(keys.slice(5).every(k => ['min', 'max', 'step'].includes(k))).toBe(true);
        for (const k of ['min', 'max', 'step']) if (k in p) expect(p[k]).not.toBeUndefined();
      }
    }
  });
  it('known names only: no message; a repeated name collapses into one key', async () => {
    const one = await h('getEffectDetails', { effectName: 'vignette' }, ctxOf());
    expect(Object.keys(one.data)).toEqual(['vignette']);
    expect(one).not.toHaveProperty('message');
    const dup = await h('getEffectDetails', { effectNames: ['vignette', 'vignette', 'nope', 'nope'] }, ctxOf());
    expect(Object.keys(dup.data)).toEqual(['vignette']);
    expect(dup.message).toBe('Not found: nope');
  });
  it('a hidden id counts as not found; a retired one is found and adds retired / replacement after parameters', async () => {
    expect(await h('getEffectDetails', { effectNames: ['recolor', 'bg-removal'] }, ctxOf())).toEqual({ success: true, data: {}, message: 'Not found: recolor, bg-removal' });
    const r = await h('getEffectDetails', { effectName: 'lumetri-color' }, ctxOf());
    expect(r).not.toHaveProperty('message');
    expect(Object.keys(r.data['lumetri-color'])).toEqual(['description', 'supportedTypes', 'parameters', 'retired', 'replacement']);
    expect(r.data['lumetri-color']).toMatchObject({ retired: true, replacement: 'Use Color Wheels, Levels or Curves instead.' });
  });
  it('answers with no project open', async () => {
    const ex = new Executor({ storage: fakeStorage(), current: () => undefined, ui: () => ({ selection: [], playheadMs: 0 }) });
    expect(await ex.execute(call('getEffectDetails', {}))).toEqual(MISSING);
  });
});

describe('t18 reads: captureFrame (contracts §2 captureFrame; results §4 rule 6)', () => {
  // OffscreenCanvas is a browser API: a no-op 2D context and a fixed JPEG blob stand in, so the image block can be checked here.
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  beforeEach(() => {
    const ctx2d = new Proxy({}, { get: (_t, k) => k === 'canvas' ? {} : () => undefined, set: () => true });
    vi.stubGlobal('OffscreenCanvas', class { constructor(public width: number, public height: number) {} getContext() { return ctx2d; } async convertToBlob() { return new Blob([JPEG], { type: 'image/jpeg' }); } });
  });
  afterEach(() => vi.unstubAllGlobals());
  const empty = () => createEditor(build({ tracks: [mkTrack('V1', 'video')], extra: { duration: 2000 } }));

  const IMAGE = { type: 'image', mimeType: 'image/jpeg', base64: Buffer.from(JPEG).toString('base64') };
  it('per frame, in order: one image block (image/jpeg, base64) then "Frame at <t>s" (RC 8.1 C5)', async () => {
    const e = empty();
    const r = await h('captureFrame', { timestamps: [0, 1] }, ctxOf(e.runtime));
    expect(r).toEqual({ success: true, content: [IMAGE, { type: 'text', text: 'Frame at 0s' }, IMAGE, { type: 'text', text: 'Frame at 1s' }] });
  });
  it('no timestamps: the user\'s playhead (ctx.ui) is the one frame captured', async () => {
    const e = empty();
    const r = await h('captureFrame', {}, ctxOf(e.runtime, { ui: () => ({ selection: [], playheadMs: 1500 }) }));
    expect(r.content).toEqual([IMAGE, { type: 'text', text: 'Frame at 1.5s' }]);
  });
  it('timestamps [] is the playhead, exactly as an absent field (lane R Q14: missing or length 0)', async () => { // T18 r2 B5 (rulings B5)
    const e = empty(), ctx = ctxOf(e.runtime, { ui: () => ({ selection: [], playheadMs: 1500 }) });
    const absent = await h('captureFrame', {}, ctx);
    expect(await h('captureFrame', { timestamps: [] }, ctx)).toEqual(absent);
    expect(absent.content).toEqual([IMAGE, { type: 'text', text: 'Frame at 1.5s' }]);
  });
  it('a time outside the composition: TIME_OUT_OF_RANGE with Xapp\'s text (en dash, 2-decimal end), no image', async () => {
    const e = createEditor(fixture()); // 12 s
    expect(await h('captureFrame', { timestamps: [1, 99] }, ctxOf(e.runtime))).toEqual({ success: false, code: 'TIME_OUT_OF_RANGE', error: 'Timestamps out of range (0–12.00s): 99' });
    // Every out-of-range time is listed, joined with ", ".
    expect(await h('captureFrame', { timestamps: [-1, 2, 99] }, ctxOf(e.runtime))).toEqual({ success: false, code: 'TIME_OUT_OF_RANGE', error: 'Timestamps out of range (0–12.00s): -1, 99' });
  });
  /** Each frame draws one canvas and reads one blob; `fail[i]` makes the i-th read-back throw with that text. */
  const failing = (fail: (string | undefined)[]) => {
    let n = 0;
    const ctx2d = new Proxy({}, { get: (_t, k) => k === 'canvas' ? {} : () => undefined, set: () => true });
    vi.stubGlobal('OffscreenCanvas', class { constructor(public width: number, public height: number) {} getContext() { return ctx2d; }
      async convertToBlob() { const m = fail[n++]; if (m) throw new Error(m); return new Blob([JPEG], { type: 'image/jpeg' }); } });
  };
  it('a frame that fails: success, the other frames kept, then "Frame at <t>s failed: <msg>" as a trailing block (RC 10.4 C2)', async () => {
    failing([undefined, 'b']);
    const r = await h('captureFrame', { timestamps: [0, 1] }, ctxOf(empty().runtime));
    expect(r).toEqual({ success: true, content: [IMAGE, { type: 'text', text: 'Frame at 0s' }, { type: 'text', text: 'Frame at 1s failed: b' }] });
  });
  it('every frame failing: CAPTURE_FAILED "All captures failed: <warnings joined by ; >"', async () => {
    failing(['a', 'b']);
    expect(await h('captureFrame', { timestamps: [0, 1] }, ctxOf(empty().runtime))).toEqual({ success: false, code: 'CAPTURE_FAILED', error: 'All captures failed: Frame at 0s failed: a; Frame at 1s failed: b' });
  });
  it('capture.ts: no timestamps gives requestedCount 1 (the playhead)', async () => {
    const e = empty(), { captureFrame } = await import('../apps/web/src/render/capture');
    const r = await captureFrame({ store: { row: async () => undefined, media: async () => undefined } as Any, doc: e.runtime.bus.doc, asset: id => e.runtime.assets.get(id), playheadMs: 500 }, {});
    expect(JSON.parse((r.content as Any)[0].text)).toMatchObject({ requestedCount: 1, capturedCount: 1, frames: [{ timestamp: 0.5 }] });
  });
  it('capture.ts: timestamps [] gives the same result as none, requestedCount 1 at the playhead', async () => { // T18 r2 B5 (rulings B5, lane R Q14)
    const e = empty(), { captureFrame } = await import('../apps/web/src/render/capture');
    const env = { store: { row: async () => undefined, media: async () => undefined } as Any, doc: e.runtime.bus.doc, asset: (id: string) => e.runtime.assets.get(id), playheadMs: 500 };
    const empty_ = await captureFrame(env, { timestamps: [] });
    expect(empty_).toEqual(await captureFrame(env, {}));
    expect(JSON.parse((empty_.content as Any)[0].text)).toMatchObject({ requestedCount: 1, capturedCount: 1, frames: [{ timestamp: 0.5 }] });
  });
  it('6 timestamps: the first 5 are captured, no refusal (RC 10.4 C2, RC 11.5 Q6: no maxItems)', async () => {
    const e = empty(), frames = (t: number[]) => t.flatMap(x => [IMAGE, { type: 'text', text: `Frame at ${x}s` }]);
    const r = await h('captureFrame', { timestamps: [0, 0.25, 0.5, 0.75, 1, 1.5] }, ctxOf(e.runtime));
    expect(r).toEqual({ success: true, content: frames([0, 0.25, 0.5, 0.75, 1]) });
    expect(r.content.filter((b: Any) => b.type === 'image')).toHaveLength(5);
    // The cut comes before the range check: an out-of-range 6th time is dropped, not refused.
    expect(await h('captureFrame', { timestamps: [0, 0.25, 0.5, 0.75, 1, 99] }, ctxOf(e.runtime))).toEqual({ success: true, content: frames([0, 0.25, 0.5, 0.75, 1]) });
  });
  it('no project: NO_PROJECT from the handler and from the executor', async () => {
    expect(await h('captureFrame', {}, ctxOf())).toEqual(NO_PROJECT);
    expect(group.noProject?.has('captureFrame')).toBe(false);
    const ex = new Executor({ storage: fakeStorage(), current: () => undefined, ui: () => ({ selection: [], playheadMs: 0 }) });
    expect(await ex.execute(call('captureFrame', {}))).toEqual(NO_PROJECT);
  });
  it('a project switched while the capture loads: NO_PROJECT, nothing captured into the old one', async () => {
    const e = empty();
    let live: Runtime | undefined = e.runtime;
    const ctx = ctxOf(undefined, { runtime: () => live, analysis: async () => { live = undefined; return { store: {} as Any, service: {} as Any }; } });
    expect(await h('captureFrame', {}, ctx)).toEqual(NO_PROJECT);
  });
});

describe('t18 reads: setStatus (results §2 setStatus; contracts §2 setStatus, §3h item 46)', () => {
  it('answers Xapp\'s ui STATUS event (RC 10.4 C3) and shows that line', async () => {
    expect(await h('setStatus', { label: 'Cutting the intro', detail: 'step 2 of 5' }, ctxOf())).toEqual({ success: true, ui: { event: 'STATUS', payload: { source: 'agent', label: 'Cutting the intro', detail: 'step 2 of 5', done: false } } });
    expect(agentStatus.state).toEqual({ label: 'Cutting the intro', detail: 'step 2 of 5', done: false });
    expect(await h('setStatus', { label: 'Only a label' }, ctxOf())).toEqual({ success: true, ui: { event: 'STATUS', payload: { source: 'agent', label: 'Only a label', detail: null, done: false } } });
  });
  it('replace-only: each call replaces the whole line (a new call without detail drops the old detail)', async () => {
    const seen: unknown[] = [];
    const off = agentStatus.subscribe(() => seen.push(agentStatus.state));
    await h('setStatus', { label: 'A', detail: 'a' }, ctxOf());
    await h('setStatus', { label: 'B' }, ctxOf());
    off();
    expect(agentStatus.state).toEqual({ label: 'B', done: false });
    expect(seen).toEqual([{ label: 'A', detail: 'a', done: false }, { label: 'B', done: false }]);
  });
  it('missing, empty or non-string label: INVALID_TOOL_INPUT in the header shape with the helper\'s entries (review r1 F6); the line is unchanged', async () => {
    await h('setStatus', { label: 'Keep' }, ctxOf());
    for (const [input, entry] of [
      [{}, { path: '$.label', code: 'REQUIRED', message: "must have required property 'label'" }],
      [{ label: '' }, { path: '$.label', code: 'MINLENGTH', message: 'must NOT have fewer than 1 characters' }],
      [{ label: 5 }, { path: '$.label', code: 'TYPE', message: 'must be string' }],
    ] as const) {
      const r = await h('setStatus', input, ctxOf());
      expect(r).toMatchObject({ success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for setStatus' });
      expect(r.details.errors[0]).toEqual(entry);
    }
    expect(agentStatus.state).toEqual({ label: 'Keep', done: false });
  });
  it('a blank label is accepted as given: no trim rule (review r1 F6)', async () => {
    expect(await h('setStatus', { label: '   ' }, ctxOf())).toEqual({ success: true, ui: { event: 'STATUS', payload: { source: 'agent', label: '   ', detail: null, done: false } } });
  });
  it(`done clears the line ${STATUS_DONE_MS} ms later; a newer line set meanwhile is not cleared`, async () => {
    vi.useFakeTimers();
    expect(STATUS_DONE_MS).toBe(4000);
    await h('setStatus', { label: 'Finished', done: true }, ctxOf());
    expect(agentStatus.state).toEqual({ label: 'Finished', done: true });
    vi.advanceTimersByTime(3999);
    expect(agentStatus.state).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(agentStatus.state).toBeNull();

    await h('setStatus', { label: 'Done again', done: true }, ctxOf());
    vi.advanceTimersByTime(2000);
    await h('setStatus', { label: 'New work' }, ctxOf());
    vi.advanceTimersByTime(10000);
    expect(agentStatus.state).toEqual({ label: 'New work', done: false });
  });
  it('UI state only: no runtime call, no journal entry, no history, no timelineChanges (also through the executor)', async () => {
    const e = createEditor(fixture()), before = JSON.stringify(e.doc);
    const ex = new Executor({ storage: fakeStorage(), current: () => e.runtime, ui: () => ({ selection: [], playheadMs: 0 }) });
    const r = await ex.execute(call('setStatus', { label: 'Working' }, { session: 's1' }));
    expect(r).toEqual({ success: true, ui: { event: 'STATUS', payload: { source: 'agent', label: 'Working', detail: null, done: false } } });
    expect(r).not.toHaveProperty('timelineChanges');
    expect(JSON.stringify(e.doc)).toBe(before);
    expect(e.journal).toHaveLength(0);
    expect(e.bus.undoStack).toHaveLength(0);
    // No stale-read refusal: setStatus is not a timeline write, so the never-read session passes.
    expect(r).not.toMatchObject({ code: 'STALE_READ_REFRESHED' });
    // The handler never touches the runtime or the agent attribution.
    const ctx = ctxOf(e.runtime);
    await h('setStatus', { label: 'x' }, ctx);
    expect(ctx.asAgent).not.toHaveBeenCalled();
  });
  it('answers with no project open', async () => {
    const ex = new Executor({ storage: fakeStorage(), current: () => undefined, ui: () => ({ selection: [], playheadMs: 0 }) });
    expect(await ex.execute(call('setStatus', { label: 'No project yet' }))).toEqual({ success: true, ui: { event: 'STATUS', payload: { source: 'agent', label: 'No project yet', detail: null, done: false } } });
  });
});

describe('t18 reads: getMotionGraphicCode / editMotionGraphicCode (contracts §3b item 5, §4; results §4 table)', () => {
  beforeAll(loadCompiler);
  beforeEach(() => useIds());
  afterEach(() => resetIds());
  const CODE = `export const Card = () => <AbsoluteFill style={{ backgroundColor: '#112233' }}><div style={{ color: '#fff' }}>Hello</div></AbsoluteFill>;`;
  const mgDoc = () => build({ tracks: [mkTrack('O1', 'overlay')], items: [mkItem('mg1', 'O1', 0, 5000, { type: 'motionGraphic', trim: { from: 0, to: 5000 }, sourceDuration: 5000, details: { name: 'Motion graphic', code: CODE }, metadata: { summary: 'A card.' } })] });
  const editor = () => createEditor(mgDoc(), { assets: assets(), links: links() });
  const codeOf = (e: ReturnType<typeof editor>) => (e.doc.items.find(i => i.id === 'mg1')!.details as Any).code as string;

  it('chat-only: both are dispatched by the group and kept out of SERVED_TOOLS', () => {
    expect([...CHAT_ONLY].sort()).toEqual(['editMotionGraphicCode', 'getMotionGraphicCode']);
    for (const name of CHAT_ONLY) { expect(SERVED_TOOLS).not.toContain(name); expect(group.handlers[name]).toBeTypeOf('function'); }
  });
  it('getMotionGraphicCode = editMotionGraphic view: same answer, document unchanged', async () => {
    const e = editor(), before = JSON.stringify(e.doc);
    const r = await h('getMotionGraphicCode', { itemId: 'mg1' }, ctxOf(e.runtime));
    expect(r).toEqual(e.call('editMotionGraphic', { itemId: 'mg1', action: 'view' }));
    expect(r.success).toBe(true);
    expect(JSON.stringify(r)).toContain('Hello');
    expect(JSON.stringify(e.doc)).toBe(before);
  });
  it('editMotionGraphicCode: the sandbox dry run sees the patched code first, then the patch is applied as the agent', async () => {
    const e = editor(), dryRun = vi.fn(async () => undefined), ctx = ctxOf(e.runtime, { dryRun });
    const r = await h('editMotionGraphicCode', { itemId: 'mg1', section: 'ignored', old_string: 'Hello', new_string: 'Hi there' }, ctx);
    expect(r).toMatchObject({ success: true, message: 'IGNORED updated successfully', replacedCount: 1 });
    expect(dryRun).toHaveBeenCalledTimes(1);
    expect((dryRun.mock.calls[0] as unknown[])[0]).toContain('Hi there');
    expect(ctx.asAgent).toHaveBeenCalledTimes(1);
    expect(codeOf(e)).toContain('Hi there');
    expect(codeOf(e)).not.toContain('Hello');
  });
  it('a patch whose old_string is not found fails STRING_NOT_FOUND (Cutframe improvement; Xapp answered success) and changes nothing', async () => {
    const e = editor(), before = JSON.stringify(e.doc), ctx = ctxOf(e.runtime);
    const r = await h('editMotionGraphicCode', { itemId: 'mg1', old_string: 'Not in the code', new_string: 'x' }, ctx);
    // RC 11.6: Xapp's miss, verbatim but for the section ("code" when not given); no `data`.
    expect(r).toEqual({ success: false, error: 'String not found', message: 'The text to replace was not found in the code. Make sure old_string matches exactly (character-for-character).',
      code: 'STRING_NOT_FOUND', details: { section: 'code', searchedFor: 'Not in the code' } });
    expect(JSON.stringify(e.doc)).toBe(before);
  });
  it('searchedFor: up to 100 characters as given, longer ones cut to 100 plus "..."; the section names the part', async () => {
    const e = editor(), miss = (old_string: string, extra: Record<string, unknown> = {}) => h('editMotionGraphicCode', { itemId: 'mg1', old_string, new_string: 'x', ...extra }, ctxOf(e.runtime));
    const at100 = 'q'.repeat(100), at101 = 'q'.repeat(101);
    expect((await miss(at100)).details.searchedFor).toBe(at100);
    expect((await miss(at101)).details.searchedFor).toBe(`${at100}...`);
    const html = await miss('Not in the code', { section: 'html' });
    expect(html.message).toBe('The text to replace was not found in the html. Make sure old_string matches exactly (character-for-character).');
    expect(html.details).toEqual({ section: 'html', searchedFor: 'Not in the code' });
  });
  it('a dry run that throws a compile error refuses the edit; nothing is applied', async () => {
    const e = editor(), before = JSON.stringify(e.doc);
    const dryRun = vi.fn(async () => { throw new MotionGraphicError('COMPILATION_ERROR', 'boom', {}); });
    const r = await h('editMotionGraphicCode', { itemId: 'mg1', old_string: 'Hello', new_string: 'Hi' }, ctxOf(e.runtime, { dryRun }));
    expect(r).toMatchObject({ success: false, code: 'COMPILATION_ERROR', error: 'boom' });
    expect(JSON.stringify(e.doc)).toBe(before);
  });
  // T18 r2 B2 (rulings B2, U6 plan T1–T5): the pair's own refusal for a missing / non-string old_string or new_string
  // (texts ours, D26: no source stores Xapp's), and no summary asked for (contracts §3b item 5; RC 10.6 E1/E3).
  const MISSING_OLD = { success: false, code: 'MISSING_PARAM', error: 'Missing old_string', message: "editMotionGraphicCode requires the 'old_string' parameter" };
  const MISSING_NEW = { success: false, code: 'MISSING_PARAM', error: 'Missing new_string', message: "editMotionGraphicCode requires the 'new_string' parameter" };
  const refusedPair = async (input: Record<string, unknown>, expected: Record<string, unknown>) => {
    const e = editor(), before = JSON.stringify(e.doc), ctx = ctxOf(e.runtime);
    expect(await h('editMotionGraphicCode', { itemId: 'mg1', ...input }, ctx)).toEqual(expected);
    expect(JSON.stringify(e.doc)).toBe(before);
    expect(ctx.dryRun).not.toHaveBeenCalled();
    expect(ctx.asAgent).not.toHaveBeenCalled();
  };
  it('T1: old_string missing: MISSING_PARAM "Missing old_string" (ours, D26); nothing runs', async () => { // T18 r2 B2 T1
    await refusedPair({ new_string: 'x' }, MISSING_OLD);
  });
  it('T2: new_string missing: MISSING_PARAM "Missing new_string" (ours, D26); nothing runs', async () => { // T18 r2 B2 T2
    await refusedPair({ old_string: 'Hello' }, MISSING_NEW);
  });
  it('T3: a non-string counts as missing; both missing names old_string first', async () => { // T18 r2 B2 T3
    await refusedPair({ old_string: 5, new_string: 'x' }, MISSING_OLD);
    await refusedPair({ old_string: null, new_string: 'x' }, MISSING_OLD);
    await refusedPair({ old_string: 'Hello', new_string: { a: 1 } }, MISSING_NEW);
    await refusedPair({}, MISSING_OLD);
  });
  const noSummary = () => { const d = mgDoc(); d.items[0].metadata = {}; return createEditor(d, { assets: assets(), links: links() }); };
  it('T4: a graphic with no stored summary is edited; no summary is asked for or added', async () => { // T18 r2 B2 T4
    const e = noSummary();
    const r = await h('editMotionGraphicCode', { itemId: 'mg1', old_string: 'Hello', new_string: 'Hi' }, ctxOf(e.runtime));
    expect(r).toMatchObject({ success: true, message: 'CODE updated successfully', replacedCount: 1 });
    expect(codeOf(e)).toContain('Hi');
    expect(codeOf(e)).not.toContain('Hello');
    expect((e.doc.items[0].metadata as Any).summary).toBeUndefined();
  });
  it('T5 (guard): editMotionGraphic patchCode on the same graphic still answers "Missing summary"', () => { // T18 r2 B2 T5 (lane A's condition)
    const e = noSummary();
    expect(e.call('editMotionGraphic', { itemId: 'mg1', action: 'patchCode', patches: [{ old_string: 'Hello', new_string: 'Hi' }] })).toMatchObject({ success: false, code: 'MISSING_PARAM', error: 'Missing summary' });
  });
  it('no project: NO_PROJECT for both', async () => {
    expect(await h('getMotionGraphicCode', { itemId: 'mg1' }, ctxOf())).toEqual(NO_PROJECT);
    expect(await h('editMotionGraphicCode', { itemId: 'mg1', old_string: 'a', new_string: 'b' }, ctxOf())).toEqual(NO_PROJECT);
  });
});
