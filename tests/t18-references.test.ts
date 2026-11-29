// SPDX-License-Identifier: AGPL-3.0-only
// T18 reference video group (apps/web/src/agent/tools/references.ts), test writer TB. Oracles:
// - agent tool results §4 table (viewReferenceVideo with no reference: success, an empty result) and §4 rule 2
//   (viewReferenceFrame's code-less "No reference video found for this project.": the text is kept, our code is added);
// - results §2 viewReferenceVideo (Cutframe shape {referenceId, summary, sections[], segments[], page, hasMore, nextPage};
//   several attached and no id → {success:true, references:[{referenceId, filename, duration}]}) and §2 viewReferenceFrame
//   ({success, referenceId, frames:[{timestamp_s, width, height}]} + one image block per frame in the viewItemDetails
//   `_orderedContent` order; outside times in skipped[]; several and no id → REFERENCE_ID_REQUIRED with the list);
// - contracts §2 viewReferenceVideo / viewReferenceFrame (referenceId optional with one attached; page 1 holds the summary;
//   range mode at least 5 frames) and §3h item 50.
// - T18 r2 C1 (rulings C1, U5 plan T1–T6): no decodable frame puts every time in skipped[] (notes l.102), range mode lists
//   skipped too; a broken stream keeps its DECODE_ERROR.
// Where §4 and §2 disagree (§2 says NO_REFERENCE_ATTACHED for viewReferenceVideo with nothing attached), §4 wins.
// The frame decoder (media/probe, media/worker-client) is mocked; OffscreenCanvas and ImageData are stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const decode = vi.hoisted(() => ({ calls: [] as { times: number[]; box: number }[], drop: [] as number[], fail: null as null | Error }));
vi.mock('../apps/web/src/media/probe', () => ({ probeMedia: async () => ({ durationMs: null }) }));
vi.mock('../apps/web/src/media/worker-client', () => ({
  runWorker: async (msg: { times: number[]; box: number }) => {
    if (decode.fail) throw decode.fail;
    decode.calls.push({ times: msg.times, box: msg.box });
    const out = msg.times.filter(t => !decode.drop.includes(t)).map(t => ({ timestamp: t, width: 288, height: 512, data: new Uint8ClampedArray(288 * 512 * 4) }));
    // T18 r2 C1 (U5 plan): the real op throws when no asked time has a frame, as media/work.ts:110.
    if (!out.length) throw Object.assign(new Error('No frame could be decoded for analysis.'), { code: 'DECODE_ERROR' });
    return out;
  },
}));

import { group, MAX_FRAMES, NOT_FOUND_TEXT } from '../apps/web/src/agent/tools/references';
import type { ToolContext } from '../apps/web/src/agent/tools/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const NO_PROJECT = { success: false, code: 'PROJECT_UNAVAILABLE', error: 'No project is open in the connected editor tab. Open a project, then retry.' };
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

const ref = (id: string, projects: string[], extra: Record<string, unknown> = {}) => ({
  id, name: `${id}.mp4`, sizeBytes: 1000, mimeType: 'video/mp4', sha256: id, durationMs: 20000, created_at: `2026-10-0${id.length % 9 + 1}T00:00:00Z`,
  deleted_at: null, projects, analysis: { status: 'no-provider' }, ...extra,
});
let rows: unknown[] = [];
const readProxy = vi.fn(async (_key: string) => new Blob([new Uint8Array(8)], { type: 'video/mp4' }));
function ctxOf(projectId: string | null = 'p1', noRuntime = false): ToolContext {
  const runtime = noRuntime ? undefined : { projectId: projectId ?? undefined } as Any;
  return {
    session: 's1', runtime: () => runtime, asAgent: (fn => fn()) as ToolContext['asAgent'], markRead: vi.fn(),
    analysis: async () => ({ store: { rows: async (t: string) => t === 'references' ? rows : [], media: { readProxy } } as Any, service: {} as Any }),
    dryRun: async () => undefined, ui: () => ({ selection: [], playheadMs: 0 }),
  };
}
const h = (tool: string, input: Record<string, unknown>, ctx = ctxOf()): Promise<Any> => Promise.resolve(group.handlers[tool](input, ctx));

beforeEach(() => {
  rows = []; decode.calls = []; decode.drop = []; decode.fail = null; readProxy.mockClear();
  vi.stubGlobal('ImageData', class { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} });
  vi.stubGlobal('OffscreenCanvas', class { constructor(public width: number, public height: number) {} getContext() { return { putImageData: () => undefined }; } async convertToBlob() { return new Blob([JPEG], { type: 'image/jpeg' }); } });
});
afterEach(() => vi.unstubAllGlobals());

describe('t18 references: no reference attached (results §4)', () => {
  // RC 10.5 D3 (D35, D36): Xapp's no-reference result, exactly.
  const NO_REFERENCE = { success: true, hasReference: false, message: 'No reference video in this project.' };
  it('viewReferenceVideo succeeds with hasReference false (§4 wins over §2\'s NO_REFERENCE_ATTACHED; RC 10.5 D3)', async () => {
    const r = await h('viewReferenceVideo', {});
    expect(r).toEqual(NO_REFERENCE);
    expect(r).not.toHaveProperty('code');
    // Deleted, pending and other projects' references do not count as attached.
    rows = [ref('gone', ['p1'], { deleted_at: '2026-10-02T00:00:00Z' }), ref('pend', ['p1'], { pending: true }), ref('other', ['p2'])];
    expect(await h('viewReferenceVideo', {})).toEqual(NO_REFERENCE);
  });
  it('viewReferenceFrame fails with Xapp\'s text "No reference video found for this project." plus our code', async () => {
    expect(NOT_FOUND_TEXT).toBe('No reference video found for this project.');
    expect(await h('viewReferenceFrame', { timestamps: [1] })).toEqual({ success: false, code: 'NO_REFERENCE_ATTACHED', error: 'No reference video found for this project.' });
  });
  it('a named id with nothing attached: viewReferenceVideo still answers hasReference false (D36, RC 11.5 Q5); viewReferenceFrame refuses', async () => {
    expect(await h('viewReferenceVideo', { referenceId: 'nope' })).toEqual(NO_REFERENCE);
    expect(await h('viewReferenceFrame', { referenceId: 'nope', timestamps: [1] })).toEqual({ success: false, code: 'NO_REFERENCE_ATTACHED', error: 'No reference video found for this project.' });
  });
  it('no project: NO_PROJECT; not in noProject', async () => {
    expect(group.noProject?.has('viewReferenceVideo') ?? false).toBe(false);
    expect(await h('viewReferenceVideo', {}, ctxOf('p1', true))).toEqual(NO_PROJECT);
    expect(await h('viewReferenceFrame', { timestamps: [1] }, ctxOf('p1', true))).toEqual(NO_PROJECT);
  });
});

describe('t18 references: viewReferenceVideo (results §2; contracts §2)', () => {
  it('several attached and no id: success with references [{referenceId, filename, duration}]', async () => {
    rows = [ref('a', ['p1']), ref('bb', ['p1'], { durationMs: null }), ref('c', ['p2'])];
    const r = await h('viewReferenceVideo', {});
    expect(r.success).toBe(true);
    expect(r.references).toEqual(expect.arrayContaining([{ referenceId: 'a', filename: 'a.mp4', duration: 20 }, { referenceId: 'bb', filename: 'bb.mp4', duration: null }]));
    expect(r.references).toHaveLength(2);
  });
  it('an unknown id with references attached: REFERENCE_NOT_FOUND, Xapp\'s text', async () => {
    rows = [ref('a', ['p1'])];
    expect(await h('viewReferenceVideo', { referenceId: 'zzz' })).toEqual({ success: false, code: 'REFERENCE_NOT_FOUND', error: NOT_FOUND_TEXT });
  });
  it('one attached, no id: the read model; page 1 holds the summary field; no frames without a range', async () => {
    rows = [ref('a', ['p1'])];
    const r = await h('viewReferenceVideo', {});
    expect(r).toMatchObject({ success: true, referenceId: 'a', filename: 'a.mp4', duration: 20, summary: null, sections: [], segments: [], page: 1, hasMore: false, nextPage: null });
    expect(r).not.toHaveProperty('content');
    expect(decode.calls).toHaveLength(0);
    const p2 = await h('viewReferenceVideo', { referenceId: 'a', page: 2 });
    expect(p2).toMatchObject({ success: true, page: 2 });
    expect(p2).not.toHaveProperty('summary');
  });
  it('range mode: at least 5 evenly spaced frames, text + per-frame text and image blocks', async () => {
    rows = [ref('a', ['p1'])];
    const r = await h('viewReferenceVideo', { start: 2, end: 4 });
    expect(r.success).toBe(true);
    expect(r.range).toEqual({ start: 2, end: 4 });
    expect(r.frames).toHaveLength(5);
    expect(r.frames.map((f: Any) => f.timestamp_s)).toEqual([2.2, 2.6, 3, 3.4, 3.8]);
    expect(r.content.map((b: Any) => b.type)).toEqual(['text', ...Array(5).fill(['text', 'image']).flat()]);
    expect(r.content[2]).toEqual({ type: 'image', mimeType: 'image/jpeg', base64: Buffer.from(JPEG).toString('base64') });
    expect(JSON.parse(r.content[1].text)).toEqual(r.frames[0]);
    expect(JSON.parse(r.content[0].text)).not.toHaveProperty('frames');
    expect(readProxy).toHaveBeenCalledWith('ref-a');
  });
  it(`range mode: never more than ${MAX_FRAMES} frames; end clamps to the duration; one bound defaults the other`, async () => {
    rows = [ref('a', ['p1'])];
    expect((await h('viewReferenceVideo', { start: 0, end: 500 })).frames).toHaveLength(MAX_FRAMES);
    expect((await h('viewReferenceVideo', { start: 0, end: 500 })).range).toEqual({ start: 0, end: 20 });
    expect((await h('viewReferenceVideo', { start: 15 })).range).toEqual({ start: 15, end: 20 });
    expect((await h('viewReferenceVideo', { end: 5 })).range).toEqual({ start: 0, end: 5 });
  });
  it('start ≥ end or start < 0: INVALID_RANGE, nothing decoded', async () => {
    rows = [ref('a', ['p1'])];
    for (const input of [{ start: 5, end: 5 }, { start: 6, end: 2 }, { start: -1, end: 2 }])
      expect(await h('viewReferenceVideo', input)).toMatchObject({ success: false, code: 'INVALID_RANGE' });
    expect(decode.calls).toHaveLength(0);
  });
});

describe('t18 references: viewReferenceFrame (results §2; contracts §2)', () => {
  it('several attached and no id: REFERENCE_ID_REQUIRED with the list', async () => {
    rows = [ref('a', ['p1']), ref('bb', ['p1'])];
    const r = await h('viewReferenceFrame', { timestamps: [1] });
    expect(r).toMatchObject({ success: false, code: 'REFERENCE_ID_REQUIRED' });
    expect(r.references).toHaveLength(2);
  });
  it('one attached: frames [{timestamp_s, width, height}] and the ordered content; duplicates dropped', async () => {
    rows = [ref('a', ['p1'])];
    const r = await h('viewReferenceFrame', { timestamps: [1, 1, 2.5] });
    expect(r).toMatchObject({ success: true, referenceId: 'a', frames: [{ timestamp_s: 1, width: 288, height: 512 }, { timestamp_s: 2.5, width: 288, height: 512 }] });
    expect(r).not.toHaveProperty('skipped');
    expect(r.content.map((b: Any) => b.type)).toEqual(['text', 'text', 'image', 'text', 'image']);
    expect(decode.calls[0]).toEqual({ times: [1, 2.5], box: 512 });
  });
  it('times outside [0, duration], past the first 10, or not decoded go to skipped[]', async () => {
    rows = [ref('a', ['p1'])];
    decode.drop = [3];
    const times = [-1, 25, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    const r = await h('viewReferenceFrame', { referenceId: 'a', timestamps: times });
    expect(r.success).toBe(true);
    expect(r.frames.map((f: Any) => f.timestamp_s)).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9]);
    expect([...r.skipped].sort((x: number, y: number) => x - y)).toEqual([-1, 3, 10, 11, 25]);
  });
  it('an unknown id: REFERENCE_NOT_FOUND with Xapp\'s text', async () => {
    rows = [ref('a', ['p1'])];
    expect(await h('viewReferenceFrame', { referenceId: 'zzz', timestamps: [1] })).toEqual({ success: false, code: 'REFERENCE_NOT_FOUND', error: NOT_FOUND_TEXT });
  });
  it('a read or decode error: the error\'s own code, else REFERENCE_UNAVAILABLE', async () => {
    rows = [ref('a', ['p1'])];
    decode.fail = new Error('decoder crashed');
    expect(await h('viewReferenceFrame', { timestamps: [1] })).toMatchObject({ success: false, code: 'REFERENCE_UNAVAILABLE' });
    decode.fail = Object.assign(new Error('bytes missing'), { code: 'MEDIA_FILE_MISSING' });
    expect(await h('viewReferenceFrame', { timestamps: [1] })).toMatchObject({ success: false, code: 'MEDIA_FILE_MISSING', error: 'bytes missing' });
  });
});

describe('t18 references: no frame decodes (T18 r2 C1, U5 plan)', () => {
  beforeEach(() => { rows = [ref('a', ['p1'])]; });
  it('T1: the one asked time has no frame: success, skipped [3], frames [] (notes l.102)', async () => { // T18 r2 C1 T1
    decode.drop = [3];
    expect(await h('viewReferenceFrame', { timestamps: [3] })).toEqual({ success: true, referenceId: 'a', skipped: [3], frames: [],
      content: [{ type: 'text', text: '{"success":true,"referenceId":"a","skipped":[3]}' }] });
  });
  it('T2: out-of-range times first, then the undecoded ones in asked order, a duplicate once', async () => { // T18 r2 C1 T2
    decode.drop = [3, 4];
    const r = await h('viewReferenceFrame', { timestamps: [-1, 3, 4, 4] });
    expect(r).toMatchObject({ success: true, frames: [], skipped: [-1, 3, 4] });
    expect(decode.calls[0].times).toEqual([3, 4]);
  });
  it('T3 (guard): a broken stream keeps its DECODE_ERROR refusal', async () => { // T18 r2 C1 T3
    decode.fail = Object.assign(new Error('Decoding failed: bad stream'), { code: 'DECODE_ERROR' });
    expect(await h('viewReferenceFrame', { timestamps: [1] })).toEqual({ success: false, code: 'DECODE_ERROR', error: 'Decoding failed: bad stream' });
  });
  it('T4: range mode with no frame: success, frames [], skipped [1, 3, 5, 7, 9], one text block', async () => { // T18 r2 C1 T4
    decode.drop = [1, 3, 5, 7, 9];
    const r = await h('viewReferenceVideo', { start: 0, end: 10 });
    expect(r).toMatchObject({ success: true, range: { start: 0, end: 10 }, frames: [], skipped: [1, 3, 5, 7, 9] });
    expect(r.content.map((b: Any) => b.type)).toEqual(['text']);
  });
  it('T5 (C1b): range mode lists the one time it could not decode in skipped', async () => { // T18 r2 C1 T5
    decode.drop = [3];
    const r = await h('viewReferenceVideo', { start: 0, end: 10 });
    expect(r.frames.map((f: Any) => f.timestamp_s)).toEqual([1, 5, 7, 9]);
    expect(r.skipped).toEqual([3]);
  });
  it('T6 (guard): range mode with every frame decoded has no skipped key', async () => { // T18 r2 C1 T6
    const r = await h('viewReferenceVideo', { start: 0, end: 10 });
    expect(r.frames).toHaveLength(5);
    expect(r).not.toHaveProperty('skipped');
  });
});
