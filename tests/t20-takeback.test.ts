// SPDX-License-Identifier: AGPL-3.0-only
// T20 ticket row 17 ("a call already executing finishes atomically or rolls back, never half-applied"; lane A, item 180 (6)): a call
// that a Stop leaves behind takes back the project links it made. B: addExternalToProject. C: addMedia with built-in elements, also
// when the add itself is refused. D: the timeline that keeps a link. A Stop hides the runtime from the call (chat/stop.ts `cut`); here
// `page.cut` does the same, always set inside a store call or an import, never by a timer.
// The store, the editor and the chat's executor are real. No download: the stock items are in the library before the call.
// C uses two stickers: a sound cannot share an addMedia call with an element (MIXED_MEDIA_KINDS, refused before any import).
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NO_PROJECT, type ToolResult } from '../apps/web/src/agent/protocol';
import { remember } from '../apps/web/src/agent/tools/media';
import { linkCatalogueAsset } from '../apps/web/src/catalogue/assets';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { addStockToProject, type StockItem } from '../apps/web/src/media/stock';
import { projectStore as db } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import type { Asset } from '../apps/web/src/store/model';
import { createEditor, type EditorHarness } from '../apps/web/src/timeline/harness';
import { installRuntime } from '../apps/web/src/timeline/runtime';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage } from './t20-mock';

// agent/tools/media.ts imports the page's own store, so that one is the test's database: a real ProjectStore with the bytes in memory.
vi.mock('../apps/web/src/store/database', async original => {
  const real = await original<typeof import('../apps/web/src/store/database')>(), bytes = new Map<string, Blob>();
  const media: MediaStore = { write: async (id, blob) => { bytes.set(id, blob); }, read: async id => bytes.get(id)!, remove: async (_kind, id) => { bytes.delete(id); } };
  return { ...real, projectStore: new real.ProjectStore('takeback', undefined, media) };
});
vi.mock('../apps/web/src/media/prepare', async original => ({ ...await original<typeof import('../apps/web/src/media/prepare')>(), prepareAsset: async () => 'prepared' as const }));
vi.mock('../apps/web/src/ui', async original => ({ ...await original<typeof import('../apps/web/src/ui')>(), notify: () => {} }));

// A new, empty database for each test.
beforeEach(() => { db.name = crypto.randomUUID(); useIds(); });
afterEach(async () => { vi.restoreAllMocks(); await db.close(); resetIds(); });

const MAY_HAVE_RUN = { ...NO_PROJECT, operationMayHaveRun: true };
const STAR = 'element:sticker-star', HEART = 'element:sticker-heart';
const ADD = { trackId: 'V2', items: [{ assetId: STAR }, { assetId: HEART }] };
const svg = async () => new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' });
const png = async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });

/** An asset by its provider id: '1' for stock photo 1, 'element:sticker-star' for the star. */
const nameOf = async (assetId: string) => (await db.row<Asset>('assets', assetId))?.source?.providerId ?? assetId;
const linked = async (project = 'p1') => (await Promise.all((await db.projectAssets(project)).map(l => nameOf(l.assetId)))).sort();
const photo = (n: string): StockItem => ({
  provider: 'pexels', provider_id: n, type: 'image', name: `Photo ${n}`, thumbnail_url: '', preview_url: '', duration_ms: null, width: 1920, height: 1080,
  attribution: 'Photo by Ada on Pexels', author: 'Ada', licence: 'Pexels License', page_url: `https://pages.example/${n}`, download_url: `https://files.example/${n}.jpg`, tags: [],
});
/** Stock photos that are in the library already (`stock-<n>`), as items of addExternalToProject. */
async function photos(...names: string[]) {
  const items: { candidateId: string; type: 'image' }[] = [];
  for (const n of names) {
    const asset: Asset = { id: `stock-${n}`, name: `photo-${n}.jpg`, type: 'image', sizeBytes: 1000, mimeType: 'image/jpeg', folderId: null, created_at: '2026-12-25T00:00:00Z', recorded_at: null, location: null, durationMs: null,
      source: { kind: 'stock', provider: 'pexels', providerId: n } };
    await db.putRow('assets', asset);
    items.push({ candidateId: remember(photo(n)), type: 'image' });
  }
  return items;
}
/** Runs `then` when the link of `name` is in the store and the call still waits for it, also until `then` has ended; `others` does the
 *  same for more names. Gives the names in the order they were linked. */
function onLinked(name: string, then: () => void | Promise<void>, others: Record<string, () => Promise<void>> = {}): string[] {
  const attach = db.attach.bind(db), log: string[] = [];
  vi.spyOn(db, 'attach').mockImplementation(async (project, id) => {
    const link = await attach(project, id), is = await nameOf(id);
    log.push(is);
    if (is === name) await then();
    await others[is]?.();
    return link;
  });
  return log;
}
/** Every unlink in order, as `<project> <name>`. The one of `failing` is refused by the store. `during` runs before each one is made. */
function unlinks(failing?: string, during?: (name: string) => void): string[] {
  const detach = db.detach.bind(db), log: string[] = [];
  vi.spyOn(db, 'detach').mockImplementation(async (project, id) => {
    const name = await nameOf(id);
    log.push(`${project} ${name}`);
    if (name === failing) throw new Error('disk full');
    during?.(name);
    await detach(project, id);
  });
  return log;
}
/** The store refuses one read of the project's links: the first one after `next` is set. */
function refusedRead() {
  const read = db.projectAssets.bind(db), refuse = { next: false };
  vi.spyOn(db, 'projectAssets').mockImplementation(async project => {
    if (refuse.next) { refuse.next = false; throw new Error('disk full'); }
    return read(project);
  });
  return refuse;
}
/** A promise that a test ends with `open`. */
function gate() {
  let open!: () => void;
  const passed = new Promise<void>(resolve => { open = resolve; });
  return { open, passed };
}

/** The chat's executor on an open project p1 whose timeline the chat has read. `page` is what a test changes during a call: `cut` (the
 *  Stop), the open editor, and `during`, which runs when an import has made its link. `chat` makes one more executor on the same page, as
 *  the chat does after a Stop: it has its own `cut`, and it gives its own `run`. */
async function rig() {
  const imported: string[] = [];
  const editorOf = async (project: string): Promise<EditorHarness> => {
    await db.putRow('projects', { id: project });
    const editor = createEditor(build({ tracks: [mkTrack('V1', 'video'), mkTrack('V2', 'video')], items: [video('v1', 'V1', 0, 4000), video('v2', 'V1', 4000, 8000)] }), { options: {
      projectId: project,
      loadAssets: async () => { const all = await db.library(); return { assets: all.assets, links: all.links.filter(l => l.projectId === project) }; },
      linkAsset: async (id, on) => { await (on ? db.attach(project, id) : db.detach(project, id)); },
      addCatalogue: async id => {
        imported.push(`${project} ${id}`);
        const made = await linkCatalogueAsset(db, project, id, svg, png);
        page.during(id, project);
        return made;
      },
    } });
    await editor.runtime.reloadAssets();
    return editor;
  };
  const page = { cut: false, editor: await editorOf('p1'), during: (_id: string, _project: string): void => {} };
  let calls = 0;
  const chat = async (stop: { cut: boolean }) => {
    const executor = createChatExecutor({ current: () => stop.cut ? undefined : page.editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
    const run = (toolName: string, input: Record<string, unknown>): Promise<ToolResult> => {
      const id = `k${++calls}`;
      return executor.execute({ type: 'call', callId: id, executionKey: `chat:t:${id}`, toolName, input, session: 'chat:c' });
    };
    expect((await run('context', {})).success).toBe(true);
    return run;
  };
  return { page, run: await chat(page), chat, imported, editorOf, editor: page.editor };
}
const itemIds = (editor: EditorHarness) => editor.doc.items.map(i => i.id);

describe('addExternalToProject takes its links back when its project is gone (row 17)', () => {
  it('B1: a Stop during item 2 of 3: both links are taken back, last first, and item 3 is never linked', async () => {
    const items = await photos('1', '2', '3'), { page, run, editor } = await rig();
    const back = unlinks(), made = onLinked('2', () => { page.cut = true; });
    expect(await run('addExternalToProject', { items })).toEqual(NO_PROJECT);
    expect(await linked()).toEqual([]);
    expect(made).toEqual(['1', '2']);
    expect(back).toEqual(['p1 2', 'p1 1']);
    expect((await db.library()).assets.map(a => a.id).sort(), 'the library copies stay').toEqual(['stock-1', 'stock-2', 'stock-3']);
    // By stored id the index holds the whole library, so only the project's own ids can go.
    expect([...editor.runtime.assets.keys()].filter(key => key.startsWith('image_'))).toEqual([]);
  });

  it('B2: an item that was in the project before the call keeps its link', async () => {
    const items = await photos('1', '2'), { page, run, editor } = await rig();
    await db.attach('p1', 'stock-1');
    const back = unlinks();
    onLinked('2', () => { page.cut = true; });
    expect(await run('addExternalToProject', { items })).toEqual(NO_PROJECT);
    expect(await linked()).toEqual(['1']);
    expect(back).toEqual(['p1 2']);
    expect([...editor.runtime.assets.keys()].filter(key => key.startsWith('image_'))).toEqual(['image_1']);
  });

  it('B3: a take-back that fails does not stop the next one, and the answer says that the call may have run', async () => {
    const items = await photos('1', '2'), { page, run } = await rig();
    const back = unlinks('2');
    onLinked('2', () => { page.cut = true; });
    expect(await run('addExternalToProject', { items })).toEqual(MAY_HAVE_RUN);
    expect(back).toEqual(['p1 2', 'p1 1']);
    expect(await linked()).toEqual(['2']);
  });

  it('B4: an item that is on the timeline by the end of the call keeps its link, and the answer says that the call may have run', async () => {
    const items = await photos('1', '2'), { page, run, editor } = await rig();
    const back = unlinks(), placed: boolean[] = [];
    onLinked('2', () => { placed.push(editor.call('addMedia', { assetId: 'stock-1', trackId: 'V2' }).success); page.cut = true; });
    expect(await run('addExternalToProject', { items })).toEqual(MAY_HAVE_RUN);
    expect(placed).toEqual([true]);
    expect(back).toEqual(['p1 2']);
    expect(await linked()).toEqual(['1']);
  });

  it('B5: a Stop after the last item, before the agent ids are read: every link is taken back', async () => {
    const items = await photos('1', '2'), { page, run } = await rig();
    const back = unlinks(), read = db.projectAssets.bind(db);
    let all = false;
    onLinked('2', () => { all = true; });
    // The next read of the links after the last one was made is the one for the agent ids.
    vi.spyOn(db, 'projectAssets').mockImplementation(project => { if (all) page.cut = true; return read(project); });
    expect(await run('addExternalToProject', { items })).toEqual(NO_PROJECT);
    expect(back).toEqual(['p1 2', 'p1 1']);
    expect(await linked()).toEqual([]);
  });

  it('B6: with no Stop, an unknown candidate fails on its own and the other two stay linked', async () => {
    const [one, two] = await photos('1', '2'), { run } = await rig(), back = unlinks();
    const added = (n: string) => ({ candidateId: `pexels-image-${n}`, title: `Photo ${n}`, agent_id: `image_${n}`, project_asset_id: `stock-${n}`, source: 'pexels', type: 'image', already_in_project: false });
    expect(await run('addExternalToProject', { items: [one, { candidateId: 'pexels-image-404', type: 'image' }, two] })).toEqual({
      success: true, added: [added('1'), added('2')], failed: [{ candidate_id: 'pexels-image-404', error: 'candidate not found or expired', code: 'CANDIDATE_NOT_FOUND' }],
    });
    expect(back).toEqual([]);
    expect(await linked()).toEqual(['1', '2']);
  });

  // A link goes only when the last running call that asked for it is stopped: the next turn runs while the call that a Stop left behind
  // still downloads, and an outside agent works in the same tab with its own executor (B12 to B16).
  it('B7: an item that a later call has answered as in the project stays linked when the first call takes its links back', async () => {
    const [one, two] = await photos('1', '2'), { page, run, chat } = await rig(), next = await chat({ cut: false }), later: ToolResult[] = [];
    const back = unlinks();
    onLinked('2', async () => { later.push(await next('addExternalToProject', { items: [one] })); page.cut = true; });
    const result = await run('addExternalToProject', { items: [one, two] });
    expect(later).toMatchObject([{ success: true, added: [{ candidateId: 'pexels-image-1', already_in_project: true }] }]);
    expect(back).toEqual(['p1 2']);
    expect(result).toEqual(NO_PROJECT);
    expect(await linked()).toEqual(['1']);
  });

  it('B8: a later call that still runs takes an item over from the first one, and takes it back when it is cut too', async () => {
    const [one, two, three] = await photos('1', '2', '3'), { page, run, chat } = await rig(), stop = { cut: false }, next = await chat(stop);
    const reached = gate(), held = gate(), later: Promise<ToolResult>[] = [];
    onLinked('2', async () => { later.push(next('addExternalToProject', { items: [one, three] })); await reached.passed; page.cut = true; },
      { '3': () => { reached.open(); return held.passed; } });
    try {
      expect(await run('addExternalToProject', { items: [one, two] })).toEqual(NO_PROJECT);
      expect(await linked()).toEqual(['1', '3']);
      stop.cut = true; held.open();
      expect(await later[0]).toEqual(NO_PROJECT);
      expect(await linked()).toEqual([]);
    } finally { held.open(); await later[0]; } // also after a red: the held call has the lock of item 3
  });

  it('B9: an item that the user adds while the call still downloads it stays linked', async () => {
    const items = await photos('1', '2'), { page, run } = await rig(), user: Promise<unknown>[] = [];
    const back = unlinks();
    onLinked('2', () => { if (!user.length) user.push(addStockToProject(db, 'p1', photo('2'), { prepare: false })); page.cut = true; });
    const result = await run('addExternalToProject', { items });
    await user[0];
    // The unlinks come first: without the rule the user's add can still find no link and make it again, by luck.
    expect(back).toEqual(['p1 1']);
    expect(result).toEqual(NO_PROJECT);
    expect(await linked()).toEqual(['2']);
  });

  it('B10: another project is opened during item 2: the first project\'s links are taken back and the second one gets none', async () => {
    const items = await photos('1', '2'), { page, run, editorOf } = await rig(), second = await editorOf('p2'), back = unlinks();
    onLinked('2', () => { page.editor = second; });
    expect(await run('addExternalToProject', { items })).toEqual(NO_PROJECT);
    expect(back).toEqual(['p1 2', 'p1 1']);
    expect([await linked('p1'), await linked('p2')]).toEqual([[], []]);
  });

  it('B11: the link of a call that ended well is not the later call\'s to take back', async () => {
    const [one, two] = await photos('1', '2'), { page, run } = await rig(), back = unlinks();
    expect((await run('addExternalToProject', { items: [one] })).success).toBe(true);
    onLinked('2', () => { page.cut = true; });
    expect(await run('addExternalToProject', { items: [one, two] })).toEqual(NO_PROJECT);
    expect(back).toEqual(['p1 2']);
    expect(await linked()).toEqual(['1']);
  });

  it('B12: a later call that is cut leaves the item that the first call still counts on, and the first call ends well', async () => {
    const [one, two, three] = await photos('1', '2', '3'), { run, chat } = await rig(), stop = { cut: false }, next = await chat(stop);
    const back = unlinks(), later: ToolResult[] = [], between: string[][] = [];
    onLinked('2', async () => { later.push(await next('addExternalToProject', { items: [one, three] })); between.push(await linked()); },
      { '3': async () => { stop.cut = true; } });
    const result = await run('addExternalToProject', { items: [one, two] });
    expect(later).toEqual([NO_PROJECT]);
    expect(between, 'after the later call, while the first one still runs').toEqual([['1', '2']]);
    expect(back).toEqual(['p1 3']);
    expect(result).toMatchObject({ success: true, added: [{ candidateId: 'pexels-image-1' }, { candidateId: 'pexels-image-2' }], failed: [] });
    expect(await linked()).toEqual(['1', '2']);
  });

  it('B13: the link of a call that ended by a throw is not the later call\'s to take back', async () => {
    const [one, two] = await photos('1', '2'), { run, chat } = await rig(), stop = { cut: false }, back = unlinks(), refuse = refusedRead();
    // As in B5: the next read of the links after item 1 was linked is the one for the agent ids.
    onLinked('1', () => { refuse.next = true; }, { '2': async () => { stop.cut = true; } });
    expect(await run('addExternalToProject', { items: [one] })).toMatchObject({ operationMayHaveRun: true });
    const next = await chat(stop);
    expect(await next('addExternalToProject', { items: [one, two] })).toEqual(NO_PROJECT);
    expect(back).toEqual(['p1 2']);
    expect(await linked()).toEqual(['1']);
  });

  it('B14: when both calls are cut, the item goes with the last one that ends', async () => {
    const [one, two, three] = await photos('1', '2', '3'), { page, run, chat } = await rig(), stop = { cut: false }, next = await chat(stop);
    const back = unlinks(), later: ToolResult[] = [], between: string[][] = [];
    onLinked('2', async () => { later.push(await next('addExternalToProject', { items: [one, three] })); between.push(await linked()); page.cut = true; },
      { '3': async () => { stop.cut = true; } });
    const result = await run('addExternalToProject', { items: [one, two] });
    expect(later).toEqual([NO_PROJECT]);
    expect(between, 'after the later call, while the first one still runs').toEqual([['1', '2']]);
    expect(result).toEqual(NO_PROJECT);
    expect(back).toEqual(['p1 3', 'p1 2', 'p1 1']);
    expect(await linked()).toEqual([]);
  });

  it('B15: a call that ends by a throw leaves the item to the later call that still runs, and that one takes it back when it is cut', async () => {
    const [one, two, three] = await photos('1', '2', '3'), { run, chat } = await rig(), stop = { cut: false }, next = await chat(stop);
    const back = unlinks(), refuse = refusedRead(), reached = gate(), held = gate(), later: Promise<ToolResult>[] = [];
    // The later call is held in the link of item 3 when the read is refused, so the refused read is the first call's.
    onLinked('2', async () => { later.push(next('addExternalToProject', { items: [one, three] })); await reached.passed; refuse.next = true; },
      { '3': () => { reached.open(); return held.passed; } });
    try {
      expect(await run('addExternalToProject', { items: [one, two] })).toMatchObject({ operationMayHaveRun: true });
      expect(await linked()).toEqual(['1', '2', '3']);
      stop.cut = true; held.open();
      expect(await later[0]).toEqual(NO_PROJECT);
      expect(back).toEqual(['p1 3', 'p1 1']);
      expect(await linked(), 'the thrown call keeps its own link, as before').toEqual(['2']);
    } finally { held.open(); await later[0]; } // also after a red: the held call has the lock of item 3
  });

  it('B16: a call that is cut and then throws while it takes its links back leaves the other items to the later call too', async () => {
    const [one, two, three] = await photos('1', '2', '3'), { page, run, chat } = await rig(), stop = { cut: false }, next = await chat(stop);
    const refuse = refusedRead(), reached = gate(), held = gate(), later: Promise<ToolResult>[] = [];
    // The next read of the links after the unlink of item 2 is the one that asks whether the link is still there.
    const back = unlinks(undefined, name => { if (name === '2') refuse.next = true; });
    onLinked('2', async () => { later.push(next('addExternalToProject', { items: [one, three] })); await reached.passed; page.cut = true; },
      { '3': () => { reached.open(); return held.passed; } });
    try {
      expect(await run('addExternalToProject', { items: [one, two] })).toMatchObject({ operationMayHaveRun: true });
      expect(await linked()).toEqual(['1', '3']);
      stop.cut = true; held.open();
      expect(await later[0]).toEqual(NO_PROJECT);
      expect(back).toEqual(['p1 2', 'p1 3', 'p1 1']);
      expect(await linked()).toEqual([]);
    } finally { held.open(); await later[0]; } // also after a red: the held call has the lock of item 3
  });
});

describe('addMedia with built-in elements takes its links back when nothing is added (row 17)', () => {
  it('C1: refused because the user edited during the import: both links are taken back, last first, and the answer is the plain refusal', async () => {
    const { page, run, editor } = await rig(), back = unlinks();
    let edited = '';
    page.during = id => { if (id === HEART) { editor.intent({ type: 'deleteItems', itemIds: ['v2'], ripple: false }); edited = JSON.stringify(editor.doc); } };
    const result = await run('addMedia', ADD);
    expect(result).toMatchObject({ success: false, code: 'STALE_READ_REFRESHED' });
    expect(result).not.toHaveProperty('operationMayHaveRun');
    expect(itemIds(editor)).toEqual(['v1']);
    expect(JSON.stringify(editor.doc)).toBe(edited);
    expect(back).toEqual([`p1 ${HEART}`, `p1 ${STAR}`]);
    expect(await linked()).toEqual([]);
  });

  it('C2: a Stop during the first import: the second element is never imported and the first is taken back', async () => {
    const { page, run, imported } = await rig(), back = unlinks();
    page.during = () => { page.cut = true; };
    expect(await run('addMedia', ADD)).toEqual(NO_PROJECT);
    expect(imported).toEqual([`p1 ${STAR}`]);
    expect(back).toEqual([`p1 ${STAR}`]);
    expect(await linked()).toEqual([]);
  });

  it('C3: a Stop during the last import: both are taken back', async () => {
    const { page, run, editor } = await rig(), back = unlinks();
    page.during = id => { page.cut = id === HEART; };
    expect(await run('addMedia', ADD)).toEqual(NO_PROJECT);
    expect(back).toEqual([`p1 ${HEART}`, `p1 ${STAR}`]);
    expect(await linked()).toEqual([]);
    expect(itemIds(editor)).toEqual(['v1', 'v2']);
  });

  it('C4: an element that was in the project before the call keeps its link', async () => {
    const { page, run } = await rig();
    await linkCatalogueAsset(db, 'p1', STAR, svg, png);
    const back = unlinks();
    page.during = id => { page.cut = id === HEART; };
    expect(await run('addMedia', ADD)).toEqual(NO_PROJECT);
    expect(back).toEqual([`p1 ${HEART}`]);
    expect(await linked()).toEqual([STAR]);
  });

  it('C5: a take-back that fails does not stop the next one, and the answer says that the call may have run', async () => {
    const { page, run } = await rig(), back = unlinks(HEART);
    page.during = id => { page.cut = id === HEART; };
    expect(await run('addMedia', ADD)).toEqual(MAY_HAVE_RUN);
    expect(back).toEqual([`p1 ${HEART}`, `p1 ${STAR}`]);
    expect(await linked()).toEqual([HEART]);
  });

  // The next turn can put the same element on the timeline while the call that the Stop left behind still imports.
  it('C6: an element that is on the timeline by the end of the call keeps its link and its place in the index', async () => {
    const { page, run, editor } = await rig(), back = unlinks(), placed: boolean[] = [];
    page.during = id => { if (id === HEART) { placed.push(editor.call('addMedia', { assetId: STAR, trackId: 'V2' }).success); page.cut = true; } };
    expect(await run('addMedia', ADD)).toEqual(NO_PROJECT);
    expect(placed).toEqual([true]);
    expect(back).toEqual([`p1 ${HEART}`]);
    expect(await linked()).toEqual([STAR]);
    const { assets } = editor.runtime;
    expect([assets.has(STAR), assets.has(editor.doc.items.at(-1)!.metadata.assetId), assets.has(HEART)]).toEqual([true, true, false]);
  });

  // The second project has the same document, so the chat's read still counts and the call succeeds there.
  it('C7: another project is opened during the import: the first project\'s links are taken back and the second one\'s result is returned', async () => {
    const { page, run, imported, editor, editorOf } = await rig(), second = await editorOf('p2'), back = unlinks();
    page.during = (id, project) => { if (project === 'p1' && id === HEART) page.editor = second; };
    const result = await run('addMedia', ADD);
    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty('operationMayHaveRun');
    expect(imported).toEqual([`p1 ${STAR}`, `p1 ${HEART}`, `p2 ${STAR}`, `p2 ${HEART}`]);
    expect(back).toEqual([`p1 ${HEART}`, `p1 ${STAR}`]);
    expect([await linked('p1'), await linked('p2')]).toEqual([[], [HEART, STAR]]);
    expect([editor.doc.items.length, second.doc.items.length]).toEqual([2, 4]);
  });

  it('C8: with no Stop, both elements are linked and on the timeline, and nothing is taken back', async () => {
    const { run, editor } = await rig(), back = unlinks();
    expect((await run('addMedia', ADD)).success).toBe(true);
    expect(back).toEqual([]);
    expect(await linked()).toEqual([HEART, STAR]);
    const added = editor.doc.items.filter(i => i.trackId === 'V2');
    expect(await Promise.all(added.map(i => nameOf(i.metadata.assetId)))).toEqual([STAR, HEART]);
  });

  it('C9: the second import fails and so does the take-back of the first: the answer says that the call may have run', async () => {
    const { page, run } = await rig();
    unlinks(STAR);
    page.during = () => { vi.spyOn(db, 'attach').mockRejectedValue(new Error('disk full')); }; // from the first link on
    expect(await run('addMedia', ADD)).toMatchObject({ success: false, operationMayHaveRun: true });
    expect(await linked()).toEqual([STAR]);
  });
});

describe('an asset that the timeline uses keeps its link (row 17)', () => {
  it('D1: the same project is open again with item 1 on its timeline: the call that the Stop left behind takes only item 2 back', async () => {
    const items = await photos('1', '2'), { page, run } = await rig(), back = unlinks(), listeners = { addEventListener: () => {}, removeEventListener: () => {} };
    const document = build({ tracks: [mkTrack('V1', 'video')], items: [{ ...video('v1', 'V1', 0, 4000), metadata: { assetId: 'stock-1' } }] });
    let uninstall = () => {};
    onLinked('2', () => {
      vi.stubGlobal('document', { ...listeners, visibilityState: 'visible' });
      vi.stubGlobal('window', listeners);
      uninstall = installRuntime({ document, update: () => {}, subscribe: () => () => {} } as never, db, 'p1');
      page.cut = true;
    });
    try {
      expect(await run('addExternalToProject', { items })).toEqual(MAY_HAVE_RUN);
      expect(back).toEqual(['p1 2']);
      expect(await linked()).toEqual(['1']);
    } finally { uninstall(); vi.unstubAllGlobals(); }
  });

  it('D2: an asset that is placed while the one before it is unlinked keeps its link', async () => {
    await photos('1', '2');
    const { editor } = await rig(), placed: boolean[] = [];
    await db.attach('p1', 'stock-1'); await db.attach('p1', 'stock-2');
    await editor.runtime.reloadAssets();
    const back = unlinks(undefined, name => { if (name === '1') placed.push(editor.call('addMedia', { assetId: 'stock-2', trackId: 'V2' }).success); });
    await editor.runtime.relink(['stock-1', 'stock-2'], false);
    expect(placed).toEqual([true]);
    expect(back).toEqual(['p1 1']);
    expect(await linked()).toEqual(['2']);
  });
});
