// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2b, the chat panel's headless controller (plan: lane E scratch `t20-slice2b-plan.md` §5 and §6.1, K1-K27, K17b, K19b, K26b and K27b; addendum 1 §4, K-L1-K-L11; ticket rows
// 1-5, 7-9, 11, 15, 16, 18, 28). Each test builds createChatController over fake-indexeddb and createEditor, with a scripted
// model as `deps.provider` and the chat's own Executor as `deps.executor`; the model comes from a providers row put with
// saveProviders. Each test's first failing assertion is one the inert stub of commit 3 cannot meet.
// K13 to K21 came after the bodies: K13 is red against commit 5 without `live.ended`, K14-K20 against commit 5's controller
// (the cold review's F2-F6 and the empty history title; commit 5b fixes them), and K21 is a pin that passes on both. K-L1 to K-L5, K-L7, K18's canDelete step and K22 are red against commit 6r
// (commit 5d fixes them); K-L6, K17b, K19b and the last steps of K14 and K19 are pins. K-L8 is red against commit 5d (commit 5d3 fixes it). K23's red is an uncommitted record (Q-R1-T (a));
// commit 5f fixes it. K24 and K25 are red against commit 7a (commit 7 fixes them); K-L9 to K-L11 and K26 are pins, each red only under its named mutation (an uncommitted record); K27 is red against commit 7c-red (commit 7c fixes it); K26b and K27b are pins, each red only under its named mutation (an uncommitted record).
// Slice 3 (plan v2: lane E scratch `t20-slice3-plan-v2.md` §8.1, K30-K43) is the last describe; each of its rows is red against
// slice 3's commit 1 stubs at an expect.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearHeld, createChatController, sendToChat,
  type ChatController, type ChatControllerDb, type ChatControllerDeps, type ChatState, type HistoryRow, type NotSentView, type TurnView,
} from '../apps/web/src/chat/controller';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import type { ChatRow } from '../apps/web/src/chat/loop';
import type { ChatProvider } from '../apps/web/src/chat/provider';
import { conversationKey, createChatStore, type Conversation, type ConversationRow, type StoredTurn } from '../apps/web/src/chat/store';
import type { TodoTask } from '../apps/web/src/chat/todo';
import { readProviders, saveProviders, type Connection, type ProviderSettings } from '../apps/web/src/settings/providers';
import { ProjectStore, type StoreName } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import type { Asset, AssetLink } from '../apps/web/src/store/model';
import { snapshot } from '../apps/web/src/timeline/bus';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

// The helpers below are copies of tests/t20-store.test.ts's (a test file is never imported: its tests would register here).
// LOCAL: t20-store.test.ts:28. world(): :31.
const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
/** The providers row: the chat job's own choice names the one connection, so modelFor(…, 'chat') is
 *  { connection: LOCAL, model: 'scripted' } (settings/providers.ts:68-71). */
const PROVIDERS: ProviderSettings = { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'scripted' } }, speech: 'local' };
/** For vi.waitFor on the controller's state: long enough on a loaded machine, well under the test timeout. */
const WAIT = { timeout: 5000 };

const world = () => build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] });

// setup(): t20-store.test.ts:34-42. A fresh database name per test.
const opened: ProjectStore[] = [];
function setup(name: string = crypto.randomUUID()) {
  const bytes = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { bytes.set(id, blob); }), read: vi.fn(async id => bytes.get(id)!),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') bytes.delete(id); }),
  };
  const db = new ProjectStore(name, () => Date.now(), media); opened.push(db); return db;
}

/** stored(): t20-store.test.ts:59-61. The conversation as stored, read raw. */
const stored = async (db: ProjectStore, projectId: string, conversationId: string): Promise<Conversation | undefined> =>
  (await db.row<ConversationRow>('settings', conversationKey(projectId, conversationId)))?.conversation;

/** readingProvider(): t20-store.test.ts:63-67. Awaits `before(n)` (n = the request's index, from 0) before the inner provider
 *  streams request n. */
function readingProvider(inner: ChatProvider, before: (n: number) => Promise<void>): ChatProvider {
  let n = 0;
  return { async *stream(request, signal) { await before(n++); yield* inner.stream(request, signal); } };
}

/** Yields the inner provider's events and waits for `pause` once, right after the first toolStart has been taken (K11). */
function pausingAtToolStart(inner: ChatProvider, pause: Promise<void>): ChatProvider {
  let paused = false;
  return {
    async *stream(request, signal) {
      for await (const event of inner.stream(request, signal)) {
        yield event;
        if (event.type === 'toolStart' && !paused) { paused = true; await pause; }
      }
    },
  };
}

/** A ChatControllerDb in the shape of test 17's wrapper (t20-store.test.ts:419-428): after arm(), the next conversation-row
 *  put throws once. */
function failingNext(db: ProjectStore) {
  let armed = false;
  const wrapped: ChatControllerDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
    rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: async <T>(store: StoreName, value: T) => {
      if (armed && (value as unknown as Partial<ConversationRow>).conversation) {
        armed = false;
        throw new Error('disk full');
      }
      await db.putRow(store, value);
    },
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
    projectAssets: (projectId: string) => db.projectAssets(projectId),
    library: () => db.library(),
  };
  return { db: wrapped, arm: () => { armed = true; }, armed: () => armed };
}

/** A ChatControllerDb in the shape of failingNext: after arm(), the next conversation-row put whose last turn has a stop
 *  (endTurn's write) waits for `gate` once; waiting() is true from then on (K13). */
function holdingEnd(db: ProjectStore, gate: Promise<void>) {
  let armed = false, waiting = false;
  const wrapped: ChatControllerDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
    rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: async <T>(store: StoreName, value: T) => {
      if (armed && (value as unknown as Partial<ConversationRow>).conversation?.turns.at(-1)?.stop !== undefined) {
        armed = false;
        waiting = true;
        await gate;
      }
      await db.putRow(store, value);
    },
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
    projectAssets: (projectId: string) => db.projectAssets(projectId),
    library: () => db.library(),
  };
  return { db: wrapped, arm: () => { armed = true; }, waiting: () => waiting };
}

/** A ChatControllerDb in the shape of holdingEnd: after arm(), the next before-row put (beginTurn's first write, store.ts:88)
 *  waits for `gate` once; waiting() is true from then on (K20). */
function holdingStart(db: ProjectStore, gate: Promise<void>) {
  let armed = false, waiting = false;
  const wrapped: ChatControllerDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
    rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: async <T>(store: StoreName, value: T) => {
      if (armed && (value as unknown as { before?: unknown }).before !== undefined) {
        armed = false;
        waiting = true;
        await gate;
      }
      await db.putRow(store, value);
    },
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
    projectAssets: (projectId: string) => db.projectAssets(projectId),
    library: () => db.library(),
  };
  return { db: wrapped, arm: () => { armed = true; }, waiting: () => waiting };
}

/** A ChatControllerDb in the shape of holdingEnd: after arm(), the next projectAssets (the greeting's first read,
 *  controller.ts:245) waits for `gate` once; waiting() is true from then on (K17). */
function holdingGreeting(db: ProjectStore, gate: Promise<void>) {
  let armed = false, waiting = false;
  const wrapped: ChatControllerDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
    rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: <T>(store: StoreName, value: T) => db.putRow(store, value),
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
    projectAssets: async (projectId: string) => {
      if (armed) {
        armed = false;
        waiting = true;
        await gate;
      }
      return db.projectAssets(projectId);
    },
    library: () => db.library(),
  };
  return { db: wrapped, arm: () => { armed = true; }, waiting: () => waiting };
}

type ChatExecutor = NonNullable<ChatControllerDeps['executor']>;
interface Panel<P extends ChatProvider = ChatProvider> {
  db: ProjectStore; controller: ChatController; executor: ChatExecutor; provider: P;
  /** `queued` at every call of the controller's subscribe listener: the "Queued" chips come and go inside a turn. */
  queued: string[][];
}

// Every gate a test holds is opened, and every controller is at rest and unmounted (its watcher's timer stopped), before the
// databases close: a write that lands on a closed database would fail the run, not the test.
const gates: (() => void)[] = [];
const mounted: Panel[] = [];
function hold() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  gates.push(open);
  return { promise, open };
}
const atRest = (p: Panel) => vi.waitFor(async () => {
  const state = p.controller.getState();
  expect(state.running).toBe(false);
  const row = state.conversationId ? await stored(p.db, 'p1', state.conversationId) : undefined;
  expect(row?.turns.every((t: StoredTurn) => t.stop !== undefined) ?? true).toBe(true);
}, WAIT);
beforeEach(() => useIds());
afterEach(async () => {
  for (const open of gates.splice(0)) open();
  for (const p of mounted.splice(0)) {
    await atRest(p).catch(() => {});
    p.controller.unmount();
    p.executor.watcher.stop();
  }
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.close();
  resetIds();
});

/** One mounted panel: the controller over `db` (default: a fresh one with the providers row), an editor on world(), the chat's
 *  own Executor built as t20-store.test.ts:50 builds it, and the scripted model `provider(controller)` makes: a reply's Step
 *  function can call the controller mid-turn, as queuedAtTheEnd does with the queue (t20-store.test.ts:89). */
async function panel<P extends ChatProvider = ScriptedProvider>(options: {
  db?: ProjectStore; over?: ChatControllerDb; providers?: boolean; mount?: boolean; now?: () => number; provider?: (controller: ChatController) => P;
} = {}): Promise<Panel<P>> {
  const db = options.db ?? setup();
  if (options.providers !== false) await saveProviders(db, PROVIDERS);
  const editor = createEditor(world());
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  let inner: ChatProvider = new ScriptedProvider([]);
  const controller = createChatController({
    projectId: 'p1', db: options.over ?? db, runtime: () => editor.runtime, executor, now: options.now,
    provider: { stream: (request, signal) => inner.stream(request, signal) },
  });
  if (options.provider) inner = options.provider(controller);
  const queued: string[][] = [];
  controller.subscribe(() => { queued.push(controller.getState().queued); });
  const p: Panel<P> = { db, controller, executor, provider: inner as P, queued };
  mounted.push(p);
  if (options.mount !== false) await controller.mount();
  return p;
}

/** Waits until the open conversation shows `turns` turns and the last one has its Revert link: it has a stop, no turn runs
 *  and no store call is pending (plan §4.5), so endTurn's write has landed. */
const done = (p: Panel, turns: number) => vi.waitFor(() => {
  const state = p.controller.getState();
  expect(state.turns).toHaveLength(turns);
  expect(state.turns.at(-1)?.canRevert).toBe(true);
}, WAIT);

const asset = (id: string, extra: Partial<Asset>): Asset => ({
  id, name: `${id}.mp4`, type: 'video', sizeBytes: 1000, mimeType: 'video/mp4', folderId: null,
  created_at: '2026-11-28T00:00:00Z', recorded_at: null, location: null, durationMs: 5000, ...extra,
});
const link = (assetId: string, n: number): AssetLink => ({
  id: `p1:${assetId}`, projectId: 'p1', assetId, agent_id: `video_${n}`, content_type: 'video', added_at: `2026-11-28T00:00:0${n}Z`, deleted_at: null,
});

describe('send and the queue (ticket rows 3, 15)', () => {
  it('K1 (rows 3, 15): an idle send starts a turn and clears the composer; every send during the turn is queued and clears it', async () => {
    const mid: { running?: boolean; second?: boolean; third?: boolean } = {};
    const p = await panel({
      provider: c => new ScriptedProvider([[say('Working.'), () => {
        mid.running = c.getState().running;
        mid.second = c.send('Also trim the end.');
        mid.third = c.send('And the middle.');
      }, stop('end')]]),
    });
    expect(p.controller.send('Trim the start.')).toBe(true);
    await done(p, 1);
    expect(mid).toEqual({ running: true, second: true, third: true });
    expect(p.queued).toContainEqual(['Also trim the end.']);
    expect(p.queued).toContainEqual(['Also trim the end.', 'And the middle.']);
    await vi.waitFor(() => expect(p.controller.getState().notSent.map((n: NotSentView) => n.text)).toEqual(['Also trim the end.', 'And the middle.']), WAIT);
    expect(p.controller.getState().queued).toEqual([]);
    expect(p.controller.getState().running).toBe(false);
    expect(p.provider.requests).toHaveLength(1);
  });

  it('K2 (row 15): the queued text is taken at the next tool boundary: the chip clears and the turn\'s rows hold a user row with that text', async () => {
    const sent: boolean[] = [];
    const p = await panel({
      provider: c => new ScriptedProvider([
        [...toolCall('c1', 'context', {}), () => { sent.push(c.send('Count the titles too.')); }, stop('tool_calls')],
        [say('One clip and no titles.'), stop('end')],
      ]),
    });
    expect(p.controller.send('How many clips?')).toBe(true);
    await done(p, 1);
    expect(sent).toEqual([true]);
    expect(p.queued).toContainEqual(['Count the titles too.']);
    const state: ChatState = p.controller.getState(), rows: ChatRow[] = state.turns[0].rows;
    const tool = rows.findIndex((row: ChatRow) => row.kind === 'tool');
    expect(state.queued).toEqual([]);
    expect(tool).toBeGreaterThanOrEqual(0);
    expect(rows[tool + 1]).toEqual({ kind: 'user', text: 'Count the titles too.' });
    expect(state.notSent).toEqual([]);
    expect(p.provider.requests[1]?.messages.at(-1)).toEqual({ role: 'user', text: 'Count the titles too.' });
  });

  it('K13 (lane A 29 Nov 00:27, Q1 (c)): a send while the turn\'s last write is pending is refused: nothing is queued, started or stored for its text', async () => {
    const db = setup(), gate = hold(), held = holdingEnd(db, gate.promise);
    const p = await panel({ db, over: held.db, provider: () => new ScriptedProvider([[say('Trimmed the start.'), stop('end')]]) });
    held.arm();
    expect(p.controller.send('Trim the start.')).toBe(true);
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    // endTurn has taken the queue and its write is held: a text queued now would be in no turn and in no not-sent entry.
    expect(p.controller.send('Also trim the end.')).toBe(false);
    expect(p.controller.getState().queued).toEqual([]);
    expect(p.queued.flat()).not.toContain('Also trim the end.');
    gate.open();
    await done(p, 1);
    const state: ChatState = p.controller.getState();
    expect(state.turns).toHaveLength(1);
    expect(state.notSent).toEqual([]);
    const row = await stored(p.db, 'p1', state.conversationId ?? '');
    expect(row?.turns).toHaveLength(1);
    expect(row?.notSent).toEqual([]);
    expect(p.provider.requests).toHaveLength(1);
  });

  it('K20 (review F6; lane A 29 Nov 01:49; rows 15, 16): a send before the turn\'s first write has landed is refused: nothing is queued, started or stored for its text', async () => {
    const db = setup(), gate = hold(), held = holdingStart(db, gate.promise);
    const p = await panel({ db, over: held.db, provider: () => new ScriptedProvider([[say('Trimmed the start.'), stop('end')]]) });
    held.arm();
    expect(p.controller.send('Trim the start.')).toBe(true);
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    // beginTurn is held at its first put, the before row: the turn does not exist yet. If its write then failed, a text queued
    // now would be in no turn, in no not-sent entry and not in the composer.
    expect(p.controller.send('Also trim the end.')).toBe(false);
    expect(p.controller.getState().queued).toEqual([]);
    expect(p.queued.flat()).not.toContain('Also trim the end.');
    gate.open();
    await done(p, 1);
    const state: ChatState = p.controller.getState();
    expect(state.turns).toHaveLength(1);
    expect(state.notSent).toEqual([]);
    const row = await stored(p.db, 'p1', state.conversationId ?? '');
    expect(row?.turns).toHaveLength(1);
    expect(row?.notSent).toEqual([]);
    expect(p.provider.requests).toHaveLength(1);
  });

  it('K22 (lane A 29 Nov 04:2x, Q-E (a); a Cutframe design choice): an empty or whitespace-only send is refused: no request, no turn and no stored conversation', async () => {
    const p = await panel({ provider: () => new ScriptedProvider([[say('Done.'), stop('end')]]) });
    const sent: boolean[] = [p.controller.send(''), p.controller.send(' \n ')];
    // Before 5d a turn starts here: it ends at the scripted reply, so the checks run at rest and no write lands later.
    await atRest(p);
    expect(sent).toEqual([false, false]);
    expect(p.provider.requests).toHaveLength(0);
    expect(p.controller.getState().turns).toEqual([]);
    expect(await createChatStore(p.db).list('p1')).toEqual([]);
  });
});

describe('not-sent chips (ticket row 16)', () => {
  it('K3 (row 16): a message left at the turn\'s end shows as not-sent; Resend is hidden while a turn runs; Resend when idle starts a turn and drops the entry; Delete removes an entry', async () => {
    let duringTurn: boolean[] | undefined;
    const p = await panel({
      provider: c => new ScriptedProvider([
        [say('Trimmed the start.'), () => { c.send('Also trim the end.'); }, stop('end')],
        [say('Added a title.'), () => { duringTurn = c.getState().notSent.map((n: NotSentView) => n.canResend); c.send('Use the blue title.'); }, stop('end')],
        [say('Trimmed the end.'), stop('end')],
      ]),
    });
    const notSent = (): NotSentView[] => p.controller.getState().notSent;
    expect(p.controller.send('Trim the start.')).toBe(true);
    await done(p, 1);
    await vi.waitFor(() => expect(notSent()).toEqual([{ id: expect.any(String), text: 'Also trim the end.', canResend: true }]), WAIT);
    expect(p.controller.send('Add a title.')).toBe(true);
    await done(p, 2);
    expect(duringTurn).toEqual([false]);
    await vi.waitFor(() => expect(notSent().map((n: NotSentView) => [n.text, n.canResend])).toEqual([['Also trim the end.', true], ['Use the blue title.', true]]), WAIT);
    const [first, second]: NotSentView[] = notSent();
    expect(p.controller.resend(first.id)).toBe(true);
    await done(p, 3);
    expect(p.controller.getState().turns.at(-1)?.user).toBe('Also trim the end.');
    expect(p.provider.requests.at(-1)?.messages.at(-1)).toEqual({ role: 'user', text: 'Also trim the end.' });
    await vi.waitFor(() => expect(notSent().map((n: NotSentView) => n.text)).toEqual(['Use the blue title.']), WAIT);
    await p.controller.deleteNotSent(second.id);
    await vi.waitFor(() => expect(notSent()).toEqual([]), WAIT);
    const conversationId: string = p.controller.getState().conversationId ?? '';
    await vi.waitFor(async () => expect((await stored(p.db, 'p1', conversationId))?.notSent).toEqual([]), WAIT);
    expect(p.controller.getState().deleteError).toBeNull();
  });
});

describe('a not-sent Delete beside a change of the open conversation (review F4; lane A 29 Nov 01:49)', () => {
  it('K17 (review F4; Q8 "stored at its first turn"): a Delete on an old chip while a new chat opens is refused: the new, never-stored conversation is not written', async () => {
    const db = setup(), gate = hold(), held = holdingGreeting(db, gate.promise);
    const p = await panel({
      db, over: held.db,
      provider: c => new ScriptedProvider([[say('Added a title.'), () => { c.send('Use the blue title.'); }, stop('end')]]),
    });
    expect(p.controller.send('Add a title.')).toBe(true);
    await done(p, 1);
    await vi.waitFor(() => expect(p.controller.getState().notSent.map((n: NotSentView) => n.text)).toEqual(['Use the blue title.']), WAIT);
    const [entry]: NotSentView[] = p.controller.getState().notSent;
    const old: string = p.controller.getState().conversationId ?? '';
    held.arm();
    // newChat() runs to the greeting's read, which is held: the controller is locked, and show() has already made the new,
    // never-stored conversation the open one, while the old chip is still on screen.
    const opening = p.controller.newChat();
    expect(held.waiting()).toBe(true);
    await p.controller.deleteNotSent(entry.id);
    // Read while the new chat is still opening, and checked once it has opened: a failure then leaves no read pending.
    const listed = await createChatStore(db).list('p1');
    gate.open();
    await opening;
    expect(listed).toEqual([expect.objectContaining({ id: old })]);
  });

  it('K18 (review F4; plan §3.5, §5.6): a remove of the open conversation while a not-sent Delete\'s write is pending is refused: the conversation stays open and stored', async () => {
    const db = setup(), gate = hold(), held = holdingEnd(db, gate.promise);
    const p = await panel({
      db, over: held.db,
      provider: c => new ScriptedProvider([[say('Added a title.'), () => { c.send('Use the blue title.'); }, stop('end')]]),
    });
    expect(p.controller.send('Add a title.')).toBe(true);
    await done(p, 1);
    await vi.waitFor(() => expect(p.controller.getState().notSent.map((n: NotSentView) => n.text)).toEqual(['Use the blue title.']), WAIT);
    const [entry]: NotSentView[] = p.controller.getState().notSent;
    const open: string = p.controller.getState().conversationId ?? '';
    // Armed only now: endTurn's put has landed, so the next conversation-row put whose last turn has a stop is removeNotSent's.
    held.arm();
    const removal = p.controller.deleteNotSent(entry.id);
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    await p.controller.removeConversation(open);
    // Read while the Delete's write is still held, and checked once it has landed: a failure then leaves no write pending.
    const during: string | null = p.controller.getState().conversationId;
    // R2 (lane A 29 Nov 04:2x, Q-R2 (a)): the open row has no Delete either. store.list is not on the store chain
    // (store.ts:65), so listHistory resolves while the put is held.
    await p.controller.listHistory();
    const deletable: boolean | undefined = p.controller.getState().history.find((h: HistoryRow) => h.id === open)?.canDelete;
    gate.open();
    await removal;
    expect(during).toBe(open);
    expect(deletable).toBe(false);
    expect(p.controller.getState().conversationId).toBe(open);
    expect(p.controller.getState().notSent).toEqual([]);
    expect(p.controller.getState().deleteError).toBeNull();
    const row = await stored(db, 'p1', open);
    expect(row?.turns).toHaveLength(1);
    expect(row?.notSent).toEqual([]);
  });

  it('K17b (pin; review R3 row 3; lane A 29 Nov 04:2x, Q-R3 (a)): a Delete on an old chip while a stored conversation opens is refused: the opening conversation is not written', async () => {
    const db = setup(), gate = hold(), held = holdingGreeting(db, gate.promise);
    const p = await panel({
      db, over: held.db,
      provider: c => new ScriptedProvider([[say('Added a title.'), () => { c.send('Use the blue title.'); }, stop('end')]]),
    });
    expect(p.controller.send('Add a title.')).toBe(true);
    await done(p, 1);
    await vi.waitFor(() => expect(p.controller.getState().notSent.map((n: NotSentView) => n.text)).toEqual(['Use the blue title.']), WAIT);
    const [entry]: NotSentView[] = p.controller.getState().notSent;
    // B: stored with a stop on its last turn, so load doesn't write it on read; its own clock, so any later write differs.
    const earlier = createChatStore(db, { now: () => 1 }), other = earlier.create('p1');
    const turn = await earlier.beginTurn(other, 'Trim the start.', snapshot(world()));
    await earlier.endTurn(other, turn,
      { stop: 'done', rows: [{ kind: 'text', text: 'Done.' }], messages: [{ role: 'assistant', text: 'Done.', calls: [] }], todo: { tasks: [] } }, []);
    held.arm();
    // open(B) awaits store.load before show(B): once the greeting's read is held, B is the open conversation and the
    // controller is locked, while A's chip is still on screen.
    const opening = p.controller.open(other.id);
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    await p.controller.deleteNotSent(entry.id);
    // Read while B is still opening, and checked once it has opened: a failure then leaves no read pending.
    const updatedAt = (await stored(db, 'p1', other.id))?.updatedAt;
    gate.open();
    await opening;
    expect(updatedAt).toBe(1);
  });

  it('K23 (review R1; lane A 29 Nov, Q-R1 (a) and Q-A4 (b)): after New chat, a remove of the conversation whose not-sent Delete\'s write is pending leaves it removed: neither its row nor its turn\'s before row is stored, and History has no row for it', async () => {
    const db = setup(), gate = hold(), held = holdingEnd(db, gate.promise);
    const p = await panel({
      db, over: held.db,
      provider: c => new ScriptedProvider([[say('Added a title.'), () => { c.send('Use the blue title.'); }, stop('end')]]),
    });
    expect(p.controller.send('Add a title.')).toBe(true);
    await done(p, 1);
    await vi.waitFor(() => expect(p.controller.getState().notSent.map((n: NotSentView) => n.text)).toEqual(['Use the blue title.']), WAIT);
    const [entry]: NotSentView[] = p.controller.getState().notSent;
    const a: string = p.controller.getState().conversationId ?? '', turnId: string = p.controller.getState().turns[0].id;
    expect(await createChatStore(db).before('p1', a, turnId)).toBeDefined();
    // K18's hold: the next conversation-row put whose last turn has a stop is removeNotSent's.
    held.arm();
    const removal = p.controller.deleteNotSent(entry.id);
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    // New chat doesn't wait for the Delete, so A is no longer the open conversation and its remove is not refused.
    await p.controller.newChat();
    const fresh: string | null = p.controller.getState().conversationId;
    const removing = p.controller.removeConversation(a);
    gate.open();
    await Promise.all([removal, removing]);
    expect(fresh).not.toBe(a);
    expect(await stored(db, 'p1', a)).toBeUndefined();
    expect(await createChatStore(db).before('p1', a, turnId)).toBeUndefined();
    // Listed again once both have settled, so a row stored again after the remove's own list would show here.
    await p.controller.listHistory();
    expect(p.controller.getState().history.map((h: HistoryRow) => h.id)).not.toContain(a);
  });
});

describe('no model (ticket row 4, plan §5.7)', () => {
  it('K4 (row 4): with no providers row the no-model message is in state on mount; send returns false, the model gets no request and no conversation is stored', async () => {
    const p = await panel({ providers: false });
    await vi.waitFor(() => expect(p.controller.getState().noModel).toBe('Connect a model to use the AI chat.'), WAIT);
    expect(p.controller.send('Trim the start.')).toBe(false);
    expect(p.controller.getState().noModel).toBe('Connect a model to use the AI chat.');
    expect(p.controller.getState().turns).toEqual([]);
    expect(p.controller.getState().pending).toBeNull();
    expect(p.controller.getState().running).toBe(false);
    expect(p.provider.requests).toHaveLength(0);
    expect(await createChatStore(p.db).list('p1')).toEqual([]);
  });
});

describe('failed writes (plan §5.7, lane A Q4 (a) and Q9 (a))', () => {
  it('K5 (Q4 (a)): a turn-start write that fails drops the pending bubble, sets the error text and hands the text back', async () => {
    const db = setup(), failing = failingNext(db);
    const p = await panel({ db, over: failing.db });
    failing.arm();
    expect(p.controller.send('Trim the start.')).toBe(true);
    await vi.waitFor(() => {
      const state: ChatState = p.controller.getState();
      expect(state.sendError).toBe('Your message couldn\'t be saved, so it wasn\'t sent. Try again.');
      expect(state.returnedText).toBe('Trim the start.');
      expect(state.pending).toBeNull();
      expect(state.running).toBe(false);
    }, WAIT);
    expect(failing.armed()).toBe(false);
    expect(p.controller.getState().turns).toEqual([]);
    expect(p.provider.requests).toHaveLength(0);
    expect(await createChatStore(db).list('p1')).toEqual([]);
  });

  it('K6 (Q9 (a)): a not-sent Delete whose write fails drops the chip and sets the delete error text', async () => {
    const db = setup(), failing = failingNext(db);
    const p = await panel({
      db, over: failing.db,
      provider: c => new ScriptedProvider([[say('Added a title.'), () => { c.send('Use the blue title.'); }, stop('end')]]),
    });
    expect(p.controller.send('Add a title.')).toBe(true);
    await done(p, 1);
    await vi.waitFor(() => expect(p.controller.getState().notSent.map((n: NotSentView) => n.text)).toEqual(['Use the blue title.']), WAIT);
    const [entry]: NotSentView[] = p.controller.getState().notSent;
    failing.arm();
    // Whether deleteNotSent itself rejects is not fixed by the plan: the state is what the panel shows.
    await p.controller.deleteNotSent(entry.id).catch(() => {});
    await vi.waitFor(() => expect(p.controller.getState().deleteError).toBe('This message couldn\'t be deleted. It may come back after a reload.'), WAIT);
    expect(failing.armed()).toBe(false);
    expect(p.controller.getState().notSent).toEqual([]);
  });

  it('K16 (review F3; plan §5.7): a Resend whose turn-start write fails sets the error text and hands no text back: the not-sent entry still holds it', async () => {
    const db = setup(), failing = failingNext(db);
    const p = await panel({
      db, over: failing.db,
      provider: c => new ScriptedProvider([[say('Trimmed the start.'), () => { c.send('Also trim the end.'); }, stop('end')]]),
    });
    expect(p.controller.send('Trim the start.')).toBe(true);
    await done(p, 1);
    await vi.waitFor(() => expect(p.controller.getState().notSent.map((n: NotSentView) => n.text)).toEqual(['Also trim the end.']), WAIT);
    const [entry]: NotSentView[] = p.controller.getState().notSent;
    failing.arm();
    expect(p.controller.resend(entry.id)).toBe(true);
    await vi.waitFor(() => {
      const state: ChatState = p.controller.getState();
      expect(state.sendError).toBe('Your message couldn\'t be saved, so it wasn\'t sent. Try again.');
      expect(state.pending).toBeNull();
      expect(state.running).toBe(false);
    }, WAIT);
    expect(failing.armed()).toBe(false);
    // The chip still holds the text: handed back to the composer as well, the same message could be sent twice.
    expect(p.controller.getState().returnedText).toBeNull();
    expect(p.controller.getState().notSent).toEqual([entry]);
    expect((await stored(db, 'p1', p.controller.getState().conversationId ?? ''))?.notSent).toEqual([expect.objectContaining({ id: entry.id, text: 'Also trim the end.' })]);
    expect(p.controller.getState().turns).toHaveLength(1);
    expect(p.provider.requests).toHaveLength(1);
  });
});

describe('history (ticket row 28, plan §5.6)', () => {
  it('K7 (row 28): the rows show "2 messages · 5m ago" on the injected clock, a 70-character title is cut to 60 plus "…", and the running conversation\'s row has no delete', async () => {
    // Two stored conversations from an earlier session: their updatedAt comes from this store's own counting clock, so the
    // ages on the controller's injected clock don't depend on which clock the controller's store uses.
    const db = setup();
    let clock = 0, made = 0;
    const earlier = createChatStore(db, { now: () => ++clock, id: () => `seed-${++made}` });
    const seed = async (text: string): Promise<Conversation> => {
      const conversation = earlier.create('p1'), turn = await earlier.beginTurn(conversation, text, snapshot(world()));
      await earlier.endTurn(conversation, turn,
        { stop: 'done', rows: [{ kind: 'text', text: 'Done.' }], messages: [{ role: 'assistant', text: 'Done.', calls: [] }], todo: { tasks: [] } }, []);
      return conversation;
    };
    const title = 'Trim the intro. '.repeat(5).slice(0, 70);
    const short = await seed('Trim the start.'), long = await seed(title);
    const gate = hold();
    let reached = false;
    const p = await panel({
      db, now: () => short.updatedAt + 5 * 60_000 + 20_000,
      provider: () => readingProvider(new ScriptedProvider([[say('Shorter now.'), stop('end')]]), async () => { reached = true; await gate.promise; }),
    });
    const history = (): HistoryRow[] => p.controller.getState().history;
    await p.controller.listHistory();
    await vi.waitFor(() => expect(history().map((h: HistoryRow) => h.meta)).toEqual(['2 messages · 5m ago', '2 messages · 5m ago']), WAIT);
    expect(history().map((h: HistoryRow) => h.id)).toEqual([long.id, short.id]);
    expect(title).toHaveLength(70);
    expect(history().map((h: HistoryRow) => h.title)).toEqual([`${title.slice(0, 60)}…`, 'Trim the start.']);
    expect(history().map((h: HistoryRow) => h.canDelete)).toEqual([true, true]);
    // The newest conversation is the open one (plan §5.8); a turn runs in it.
    expect(p.controller.getState().conversationId).toBe(long.id);
    expect(p.controller.send('Make it shorter.')).toBe(true);
    await vi.waitFor(() => expect(reached).toBe(true), WAIT);
    await p.controller.listHistory();
    await vi.waitFor(() => expect(history().find((h: HistoryRow) => h.id === long.id)?.canDelete).toBe(false), WAIT);
    gate.open();
    await done(p, 2);
  });

  it('K15 (lane A 29 Nov 01:49, Q7; a Cutframe design choice): a conversation that a Revert left with no turns has the history title "New chat"', async () => {
    const p = await panel({ provider: () => new ScriptedProvider([[say('Trimmed the start.'), stop('end')]]) });
    expect(p.controller.send('Trim the start.')).toBe(true);
    await done(p, 1);
    p.controller.askRevert(p.controller.getState().turns[0].id);
    await p.controller.confirmRevert();
    const state: ChatState = p.controller.getState();
    expect(state.turns).toEqual([]);
    expect(state.greeting).toBe('Add footage to this project and I can help you edit it.');
    await p.controller.listHistory();
    const history: HistoryRow[] = p.controller.getState().history;
    // The conversation stays stored with no turns (R1, R4, R6), so its row has no first user message to show.
    expect(history.map((h: HistoryRow) => h.id)).toEqual([state.conversationId]);
    expect(history[0].title).toBe('New chat');
  });
});

describe('the task pill and heading lines (ticket row 11)', () => {
  it('K8 (row 11): with a task in progress the pill shows "<title> 1/3"; after all are done it shows "3/3 tasks"; a merged agentTodo row with one start gives one heading line', async () => {
    const tasks = [{ title: 'Trim the intro' }, { title: 'Add captions' }, { title: 'Export the cut' }];
    const p = await panel({
      provider: () => new ScriptedProvider([
        [...toolCall('t1', 'agentTodo', { action: 'create', tasks }), ...toolCall('t2', 'agentTodo', { action: 'complete', index: 0 }),
          ...toolCall('t3', 'agentTodo', { action: 'start', index: 1 }), stop('tool_calls')],
        [say('Trimmed the intro. Captions are next.'), stop('end')],
        [...toolCall('u1', 'agentTodo', { action: 'complete', index: 1 }), ...toolCall('u2', 'agentTodo', { action: 'complete', index: 2 }), stop('tool_calls')],
        [say('All done.'), stop('end')],
      ]),
    });
    expect(p.controller.send('Plan the edit and start it.')).toBe(true);
    await done(p, 1);
    await vi.waitFor(() => expect(p.controller.getState().pill?.line).toBe('Add captions 1/3'), WAIT);
    expect(p.controller.getState().pill?.tasks.map((t: TodoTask) => t.status)).toEqual(['completed', 'in_progress', 'pending']);
    const turn: TurnView = p.controller.getState().turns[0];
    const row = turn.rows.findIndex((r: ChatRow) => r.kind === 'tool');
    expect(turn.rows[row]).toMatchObject({ kind: 'tool', tool: 'agentTodo', callIds: ['t1', 't2', 't3'] });
    expect(turn.rows.filter((r: ChatRow) => r.kind === 'tool')).toHaveLength(1);
    expect(turn.headings).toEqual([{ afterRow: row, title: 'Add captions' }]);
    expect(p.controller.send('Finish the list.')).toBe(true);
    await done(p, 2);
    await vi.waitFor(() => expect(p.controller.getState().pill?.line).toBe('3/3 tasks'), WAIT);
    expect(p.controller.getState().pill?.tasks.map((t: TodoTask) => t.status)).toEqual(['completed', 'completed', 'completed']);
    expect(p.controller.getState().turns[1].headings).toEqual([]);
  });

  it('K19 (review F5; lane A 29 Nov 01:49): a stored turn in which a call id repeats does not stop the panel: mount() resolves and the turn shows its rows as stored', async () => {
    // The turn as the loop stores it when a model repeats a call id: step 1 calls agentTodo create (id a) and start 0 (id x),
    // step 2 calls agentTodo start 9 with the id x again, step 3 is text. Nothing rejects the repeat: the adapters take a
    // provider's id as it is (chat/stream.ts:141, :164, :194), the loop keeps it (loop.ts:71) and answers agentTodo itself,
    // so the call never reaches the executor's ledger (loop.ts:83-85).
    const db = setup(), earlier = createChatStore(db), conversation = earlier.create('p1');
    // applyTodo's results (todo.ts:15, :20-23): create leaves the task pending, start 0 sets it in progress, start 9 is
    // refused with the list unchanged, so the turn's todo is the started list.
    const tasks: TodoTask[] = [{ id: 'task-1', title: 'Trim the intro', description: '', activeLabel: 'Trim the intro', status: 'in_progress' }];
    const created = { success: true, tasks: [{ ...tasks[0], status: 'pending' }], done: 0, total: 1 };
    const started = { success: true, tasks, done: 0, total: 1 };
    const refused = { success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for agentTodo: index 9 is not a task position (the list has 1 tasks)' };
    // The rows (addRow, labels.ts:19-27; flushed before step 3's text, loop.ts:74): a and the first x merge into one done row,
    // and the refused x is its own failed row.
    const rows: ChatRow[] = [
      { kind: 'tool', callId: 'a', callIds: ['a', 'x'], tool: 'agentTodo', label: 'Used agentTodo (2×)', count: 2, status: 'done' },
      { kind: 'tool', callId: 'x', callIds: ['x'], tool: 'agentTodo', label: 'Used agentTodo', count: 1, status: 'failed' },
      { kind: 'text', text: 'Started the first task.' },
    ];
    const turn = await earlier.beginTurn(conversation, 'Plan the edit and start it.', snapshot(world()));
    // The messages: each step's assistant message (loop.ts:75), then one tool message per call (loop.ts:92). endTurn puts the
    // user message before them (store.ts:45).
    await earlier.endTurn(conversation, turn, {
      stop: 'done', rows, todo: { tasks },
      messages: [
        { role: 'assistant', text: '', calls: [{ id: 'a', name: 'agentTodo', input: { action: 'create', tasks: [{ title: 'Trim the intro' }] } }, { id: 'x', name: 'agentTodo', input: { action: 'start', index: 0 } }] },
        { role: 'tool', id: 'a', result: created },
        { role: 'tool', id: 'x', result: started },
        { role: 'assistant', text: '', calls: [{ id: 'x', name: 'agentTodo', input: { action: 'start', index: 9 } }] },
        { role: 'tool', id: 'x', result: refused },
        { role: 'assistant', text: 'Started the first task.', calls: [] },
      ],
    }, []);
    const p = await panel({ db, mount: false });
    // The view keys inputs and results by call id (controller.ts:196-200), so the first row's x reads start 9 and the refused
    // result, which has no tasks. A throw there is inside render: as a rejected mount() it fails here, at an expect.
    await expect(p.controller.mount()).resolves.toBeUndefined();
    const state: ChatState = p.controller.getState();
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0].rows).toEqual(rows);
    expect(state.turns[0].headings).toEqual([]);
  });

  it('K19b (pin; review R3 row 1 (1); lane A 29 Nov 04:2x, Q-R3 (a)): K19\'s turn cut before its last tool result: mount() resolves and the turn has no heading line', async () => {
    // K19's turn with its messages up to the second assistant message: the result kept for x is now the started list (1 task)
    // and its input is start 9, so the guarded title reads past the list's end.
    const db = setup(), earlier = createChatStore(db), conversation = earlier.create('p1');
    const tasks: TodoTask[] = [{ id: 'task-1', title: 'Trim the intro', description: '', activeLabel: 'Trim the intro', status: 'in_progress' }];
    const rows: ChatRow[] = [
      { kind: 'tool', callId: 'a', callIds: ['a', 'x'], tool: 'agentTodo', label: 'Used agentTodo (2×)', count: 2, status: 'done' },
      { kind: 'tool', callId: 'x', callIds: ['x'], tool: 'agentTodo', label: 'Used agentTodo', count: 1, status: 'failed' },
      { kind: 'text', text: 'Started the first task.' },
    ];
    const turn = await earlier.beginTurn(conversation, 'Plan the edit and start it.', snapshot(world()));
    await earlier.endTurn(conversation, turn, {
      stop: 'done', rows, todo: { tasks },
      messages: [
        { role: 'assistant', text: '', calls: [{ id: 'a', name: 'agentTodo', input: { action: 'create', tasks: [{ title: 'Trim the intro' }] } }, { id: 'x', name: 'agentTodo', input: { action: 'start', index: 0 } }] },
        { role: 'tool', id: 'a', result: { success: true, tasks: [{ ...tasks[0], status: 'pending' }], done: 0, total: 1 } },
        { role: 'tool', id: 'x', result: { success: true, tasks, done: 0, total: 1 } },
        { role: 'assistant', text: '', calls: [{ id: 'x', name: 'agentTodo', input: { action: 'start', index: 9 } }] },
      ],
    }, []);
    const p = await panel({ db, mount: false });
    await expect(p.controller.mount()).resolves.toBeUndefined();
    expect(p.controller.getState().turns[0].headings).toEqual([]);
  });
});

describe('the greeting (ticket row 2, plan §5.5)', () => {
  it('K9 (row 2): the greeting names what the project holds: no media, media not analysed, analysed media', async () => {
    const empty = await panel();
    await vi.waitFor(() => expect(empty.controller.getState().greeting).toBe('Add footage to this project and I can help you edit it.'), WAIT);
    // The `assets` and `links` rows are put directly, as P1 does (t20-revert.test.ts).
    const raw = setup();
    for (const [n, id] of ['asset-a', 'asset-b'].entries()) {
      await raw.putRow('assets', asset(id, { processing_status: 'processing', processing_steps: { transcription: 'pending' } }));
      await raw.putRow('links', link(id, n + 1));
    }
    const fresh = await panel({ db: raw });
    await vi.waitFor(() => expect(fresh.controller.getState().greeting).toBe('I can see 2 clips. Ask me for an edit.'), WAIT);
    const ready = setup();
    for (const [n, id] of ['asset-a', 'asset-b'].entries()) {
      await ready.putRow('assets', asset(id, { processing_status: 'ready', processing_steps: { transcription: 'complete', beats: 'skipped' } }));
      await ready.putRow('links', link(id, n + 1));
    }
    const analysed = await panel({ db: ready });
    await vi.waitFor(() => expect(analysed.controller.getState().greeting).toBe('I can see 2 clips. I can make a first cut, add captions or sync to music.'), WAIT);
    expect(empty.provider.requests.length + fresh.provider.requests.length + analysed.provider.requests.length).toBe(0);
  });

  // A pin, not red first: commit 5's greeting already has the real plural (controller.ts:249), and K9 reads only "2 clips".
  it('K21 (pin; lane A 28 Nov 23:15): with one linked asset the greeting says "1 clip", not analysed and analysed', async () => {
    const raw = setup();
    await raw.putRow('assets', asset('asset-a', { processing_status: 'processing', processing_steps: { transcription: 'pending' } }));
    await raw.putRow('links', link('asset-a', 1));
    const fresh = await panel({ db: raw });
    expect(fresh.controller.getState().greeting).toBe('I can see 1 clip. Ask me for an edit.');
    const ready = setup();
    await ready.putRow('assets', asset('asset-a', { processing_status: 'ready', processing_steps: { transcription: 'complete', beats: 'skipped' } }));
    await ready.putRow('links', link('asset-a', 1));
    const analysed = await panel({ db: ready });
    expect(analysed.controller.getState().greeting).toBe('I can see 1 clip. I can make a first cut, add captions or sync to music.');
  });
});

describe('the header and Revert while a turn runs (ticket rows 1, 5, 18)', () => {
  it('K10 (rows 1, 5, 18): during a turn new chat is disabled, history is enabled, Stop shows and no turn has a Revert; after it Stop is hidden and every turn has a Revert', async () => {
    const mid: { running?: boolean; canNewChat?: boolean; canOpenHistory?: boolean; reverts?: boolean[] } = {};
    const p = await panel({
      provider: c => new ScriptedProvider([
        [say('Trimmed the start.'), stop('end')],
        [say('Working.'), () => {
          const state: ChatState = c.getState();
          Object.assign(mid, { running: state.running, canNewChat: state.canNewChat, canOpenHistory: state.canOpenHistory, reverts: state.turns.map((t: TurnView) => t.canRevert) });
        }, stop('end')],
      ]),
    });
    expect(p.controller.send('Trim the start.')).toBe(true);
    await done(p, 1);
    expect(p.controller.send('Add a title.')).toBe(true);
    await done(p, 2);
    expect(mid.running).toBe(true);
    expect(mid.canNewChat).toBe(false);
    expect(mid.canOpenHistory).toBe(true);
    // The finished first turn is on screen during the second, with no Revert link.
    expect(mid.reverts?.[0]).toBe(false);
    expect(mid.reverts).not.toContain(true);
    const state: ChatState = p.controller.getState();
    expect(state.running).toBe(false);
    expect(state.canNewChat).toBe(true);
    expect(state.canOpenHistory).toBe(true);
    expect(state.turns.map((t: TurnView) => [t.stop, t.canRevert])).toEqual([['done', true], ['done', true]]);
  });

  it('K14 (review F2; lane A 29 Nov 01:49; plan §4.5, row 18): a turn start drops the Revert confirm: it is gone while the turn runs and after it', async () => {
    const p = await panel({
      provider: c => new ScriptedProvider([
        [say('Trimmed the start.'), stop('end')], [say('Added a title.'), () => { c.send('Use the blue title.'); }, stop('end')], [say('Made it blue.'), stop('end')],
      ]),
    });
    expect(p.controller.send('Trim the start.')).toBe(true);
    await done(p, 1);
    const [first]: TurnView[] = p.controller.getState().turns;
    p.controller.askRevert(first.id);
    expect(p.controller.getState().revertConfirm).toEqual({ turnId: first.id, text: 'Undo this and everything after?' });
    expect(p.controller.send('Add a title.')).toBe(true);
    // send() has rendered: the turn runs and Stop shows, so no Revert control may show.
    expect(p.controller.getState().running).toBe(true);
    expect(p.controller.getState().revertConfirm).toBeNull();
    await done(p, 2);
    expect(p.controller.getState().revertConfirm).toBeNull();
    // A Resend is a turn start too (`start` serves both; review R3 row 2; lane A 29 Nov 04:2x, Q-R3 (a)): a pin.
    await vi.waitFor(() => expect(p.controller.getState().notSent.map((n: NotSentView) => n.text)).toEqual(['Use the blue title.']), WAIT);
    const [entry]: NotSentView[] = p.controller.getState().notSent;
    p.controller.askRevert(p.controller.getState().turns[1].id);
    expect(p.controller.getState().revertConfirm).not.toBeNull();
    expect(p.controller.resend(entry.id)).toBe(true);
    expect(p.controller.getState().revertConfirm).toBeNull();
    await done(p, 3);
  });
});

describe('tool rows and loop events (ticket rows 7, 8, 9)', () => {
  it('K11 (rows 7, 8, 9): a running row appears at toolStart; a failed call\'s row shows its code and message; a merged row lists the input and result of each call; a stopped turn ends with "Response stopped by user"', async () => {
    const gate = hold();
    const p = await panel({
      provider: c => pausingAtToolStart(new ScriptedProvider([
        // deleteItems with no itemIds fails the input check (t20-loop.test.ts:131): a failed row, whatever the timeline holds.
        [...toolCall('d1', 'deleteItems', {}), stop('tool_calls')],
        [...toolCall('c1', 'context', {}), ...toolCall('c2', 'context', {}), stop('tool_calls')],
        // Stop: the provider throws at its next step if it has the signal, else the loop throws before it runs z1.
        [say('Working.'), () => { c.stop(); }, ...toolCall('z1', 'context', {}), stop('tool_calls')],
      ]), gate.promise),
    });
    expect(p.controller.send('Delete the clip.')).toBe(true);
    await vi.waitFor(() => expect(p.controller.getState().turns.at(-1)?.running).toEqual({ callId: 'd1', label: 'Deleting items' }), WAIT);
    gate.open();
    await done(p, 1);
    const turn: TurnView = p.controller.getState().turns[0];
    expect(turn.running).toBeNull();
    expect(turn.rows[0]).toMatchObject({ kind: 'tool', tool: 'deleteItems', status: 'failed', callIds: ['d1'] });
    expect(turn.calls.d1).toEqual({ input: {}, result: expect.objectContaining({ success: false, code: 'INVALID_TOOL_INPUT', error: expect.any(String) }) });
    expect(turn.rows[1]).toMatchObject({ kind: 'tool', tool: 'context', status: 'done', count: 2, callIds: ['c1', 'c2'] });
    for (const id of ['c1', 'c2']) expect(turn.calls[id]).toEqual({ input: {}, result: expect.objectContaining({ success: true }) });
    expect(turn.stop).toBe('stopped');
    expect(turn.rows.at(-1)).toEqual({ kind: 'event', text: 'Response stopped by user' });
    expect(p.controller.getState().running).toBe(false);
  });
});

describe('the executor\'s watcher (notes l.67)', () => {
  it('K12 (notes l.67): mount() starts the executor\'s watcher once and unmount() stops it once', async () => {
    const p = await panel({ mount: false });
    const started = vi.spyOn(p.executor.watcher, 'start'), stopped = vi.spyOn(p.executor.watcher, 'stop');
    await p.controller.mount();
    expect(started).toHaveBeenCalledTimes(1);
    expect(stopped).not.toHaveBeenCalled();
    p.controller.unmount();
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(started).toHaveBeenCalledTimes(1);
  });
});

describe('the controller\'s lifetime (addendum 1)', () => {
  /** A turn whose first model request waits for `gate`: beginTurn has resolved and the turn is stored with no stop. */
  const heldTurn = async (gate: Promise<void>) => {
    let reached = false;
    const p = await panel({
      provider: () => readingProvider(new ScriptedProvider([[say('Trimmed the start.'), stop('end')]]), async () => { reached = true; await gate; }),
    });
    expect(p.controller.send('Trim the start.')).toBe(true);
    await vi.waitFor(() => expect(reached).toBe(true), WAIT);
    return p;
  };

  it('K-L1 (rule 2; lane A 29 Nov 00:27, Q2): an unmount() before mount() settles: the watcher\'s start is never called', async () => {
    const p = await panel({ mount: false });
    const started = vi.spyOn(p.executor.watcher, 'start');
    const mounting = p.controller.mount();
    p.controller.unmount();
    await mounting;
    expect(started).not.toHaveBeenCalled();
  });

  it('K-L2 (rule 2): two mount() calls in flight start the watcher once and read the conversation row once', async () => {
    // A stored conversation whose last turn has a stop, in K7's shape: load reads it and doesn't write it.
    const db = setup(), earlier = createChatStore(db), conversation = earlier.create('p1');
    const turn = await earlier.beginTurn(conversation, 'Trim the start.', snapshot(world()));
    await earlier.endTurn(conversation, turn,
      { stop: 'done', rows: [{ kind: 'text', text: 'Done.' }], messages: [{ role: 'assistant', text: 'Done.', calls: [] }], todo: { tasks: [] } }, []);
    const p = await panel({ db, mount: false });
    const started = vi.spyOn(p.executor.watcher, 'start'), row = vi.spyOn(db, 'row');
    await Promise.all([p.controller.mount(), p.controller.mount()]);
    expect(started).toHaveBeenCalledTimes(1);
    expect(row.mock.calls.filter(([, key]) => key === conversationKey('p1', conversation.id))).toHaveLength(1);
    expect(p.controller.getState().conversationId).toBe(conversation.id);
  });

  it('K-L3 (rules 2, 3): unmount() then mount() while a turn runs: the turn goes on and is not marked interrupted; it ends done, on the screen and in the store', async () => {
    const gate = hold(), p = await heldTurn(gate.promise);
    p.controller.unmount();
    await p.controller.mount();
    const id: string = p.controller.getState().conversationId ?? '';
    expect(p.controller.getState().running).toBe(true);
    expect((await stored(p.db, 'p1', id))?.turns.at(-1)?.rows).not.toContainEqual({ kind: 'event', text: 'Response interrupted' });
    gate.open();
    await done(p, 1);
    const [turn]: TurnView[] = p.controller.getState().turns;
    expect(turn.stop).toBe('done');
    expect(turn.rows).toContainEqual({ kind: 'text', text: 'Trimmed the start.' });
    const row = await stored(p.db, 'p1', id);
    expect(row?.turns.map((t: StoredTurn) => t.stop)).toEqual(['done']);
    expect(row?.turns[0].rows).toEqual([{ kind: 'text', text: 'Trimmed the start.' }]);
  });

  it('K-L4 (rule 3): unmount() while a turn runs leaves the watcher running; the turn\'s end stops it once', async () => {
    const gate = hold(), p = await heldTurn(gate.promise);
    const stopped = vi.spyOn(p.executor.watcher, 'stop');
    p.controller.unmount();
    expect(stopped).not.toHaveBeenCalled();
    gate.open();
    await done(p, 1);
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1), WAIT);
  });

  it('K-L5 (rule 4): a turn whose runtime is replaced mid-turn ends stopped: no call reaches the executor and the other editor\'s document is unchanged', async () => {
    const db = setup();
    await saveProviders(db, PROVIDERS);
    // Two editors at once, as K9 holds three panels: each createEditor keeps its own document (timeline/harness.ts:15-17).
    // `current` stands for activeRuntime, which the app's runtime and executor both read (addendum 1 §1).
    const home = createEditor(world()), other = createEditor(world()), untouched = other.doc;
    let current = home.runtime;
    const executor = createChatExecutor({ current: () => current, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
    const execute = vi.spyOn(executor, 'execute');
    // The project changes before the model's first event. context first: deleteItems is refused on an unread timeline
    // (TIMELINE_GATED), and with the read it runs (t20-loop.test.ts:42-58).
    const provider = new ScriptedProvider([
      [() => { current = other.runtime; }, ...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [say('Deleted the clip.'), stop('end')],
    ]);
    const controller = createChatController({ projectId: 'p1', db, runtime: () => current, executor, provider });
    const p: Panel = { db, controller, executor, provider, queued: [] };
    mounted.push(p);
    await controller.mount();
    expect(controller.send('Delete the clip.')).toBe(true);
    await done(p, 1);
    expect(controller.getState().turns[0].stop).toBe('stopped');
    expect(execute).not.toHaveBeenCalled();
    expect(other.doc).toBe(untouched);
  });

  // A pin, not red first: commit 6r's mount() already reads the providers again.
  it('K-L6 (pin; rule 2): a providers row saved after the first mount() is read by the next one: noModel is null', async () => {
    const p = await panel({ providers: false });
    expect(p.controller.getState().noModel).toBe('Connect a model to use the AI chat.');
    await saveProviders(p.db, PROVIDERS);
    p.controller.unmount();
    await p.controller.mount();
    expect(p.controller.getState().noModel).toBeNull();
  });

  it('K-L7 (rule 2; lane A 29 Nov 05:3x, (c)): mount(), unmount() and mount() in flight, as StrictMode runs a first mount (main.tsx:48): the watcher starts once and runs at the end', async () => {
    const p = await panel({ mount: false });
    const started = vi.spyOn(p.executor.watcher, 'start'), stopped = vi.spyOn(p.executor.watcher, 'stop');
    const first = p.controller.mount();
    p.controller.unmount();
    const second = p.controller.mount();
    await Promise.all([first, second]);
    expect(started).toHaveBeenCalledTimes(1);
    // Running at the end: by spy order, the watcher's last call is start.
    expect(Math.max(0, ...stopped.mock.invocationCallOrder)).toBeLessThan(started.mock.invocationCallOrder[0]);
  });

  it('K-L8 (rule 4; lane A 29 Nov 05:4x, Q-R4 (a)): a runtime switch during the step write after a call: the next call is refused, the turn ends stopped, and nothing is stored for the refused call, as after a Stop', async () => {
    const db = setup();
    await saveProviders(db, PROVIDERS);
    // K-L5's two editors, and `current` for activeRuntime.
    const home = createEditor(world()), other = createEditor(world()), untouched = other.doc;
    let current = home.runtime;
    const executor = createChatExecutor({ current: () => current, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
    const execute = vi.spyOn(executor, 'execute');
    // During c1's own execute, a switch is caught by the wrapped saveStep's left() and then loop.ts:80, so d1 never reaches the wrapped execute; only a switch during this write reaches it.
    const put = db.putRow.bind(db);
    vi.spyOn(db, 'putRow').mockImplementation(async (store, value) => {
      // saveStep's write of c1's result (store.ts:106): the row's last turn has c1's tool message. Switches once: later writes find `current` switched.
      if (current === home.runtime && (value as unknown as Partial<ConversationRow>)?.conversation?.turns.at(-1)?.messages.some(m => m.role === 'tool' && m.id === 'c1')) current = other.runtime;
      return put(store, value);
    });
    const provider = new ScriptedProvider([
      [...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [say('Deleted the clip.'), stop('end')],
    ]);
    const controller = createChatController({ projectId: 'p1', db, runtime: () => current, executor, provider });
    const p: Panel = { db, controller, executor, provider, queued: [] };
    mounted.push(p);
    await controller.mount();
    expect(controller.send('Delete the clip.')).toBe(true);
    await done(p, 1);
    expect(controller.getState().turns[0].stop).toBe('stopped');
    expect(execute.mock.calls.map(([call]) => call.callId)).toEqual(['c1']);
    expect(other.doc).toBe(untouched);
    const row = await stored(db, 'p1', controller.getState().conversationId ?? '');
    expect(row?.turns[0].messages.find(m => m.role === 'tool' && m.id === 'd1')).toBeUndefined();
    expect(row?.turns[0].rows.find(r => r.kind === 'tool' && r.callIds.includes('d1'))).toBeUndefined();
  });

  it('K-L9 (pin; rule 2; review F4; lane A 29 Nov, Q-E5 (a)): two mount() calls in flight, the first one held at the greeting: the second call resolves only once the first has loaded, with conversationId set and the history list read once', async () => {
    const db = setup(), gate = hold(), held = holdingGreeting(db, gate.promise);
    const p = await panel({ db, over: held.db, mount: false });
    const listed = vi.spyOn(db, 'rowsIn');
    held.arm();
    const first = p.controller.mount(), second = p.controller.mount();
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    gate.open();
    await second;
    // Read once only the second call has resolved, and checked once the first has too: a failure then leaves no read pending.
    const id: string | null = p.controller.getState().conversationId;
    await first;
    expect(id).not.toBeNull();
    expect(listed.mock.calls.filter(([, lower]) => lower === 'chat:p1:')).toHaveLength(1);
  });

  it('K-L10 (pin; rule 3; review F5; lane A 29 Nov, Q-E5 (a)): a turn that ends while the panel is mounted leaves the watcher running: its end doesn\'t stop it', async () => {
    const p = await panel({ provider: () => new ScriptedProvider([[say('Trimmed the start.'), stop('end')]]) });
    const stopped = vi.spyOn(p.executor.watcher, 'stop');
    expect(p.controller.send('Trim the start.')).toBe(true);
    await done(p, 1);
    expect(stopped).not.toHaveBeenCalled();
  });

  it('K-L11 (pin; rule 4; review F5; lane A 29 Nov, Q-E5 (a)): a runtime switch inside the only call\'s execute: the next model request starts with its signal already aborted, and the turn ends stopped', async () => {
    const db = setup();
    await saveProviders(db, PROVIDERS);
    // K-L5's two editors, and `current` for activeRuntime.
    const home = createEditor(world()), other = createEditor(world());
    let current = home.runtime;
    const inner = createChatExecutor({ current: () => current, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
    // The switch comes once the call has run, so the wrapped execute's check has passed and only the wrapped saveStep's check sees it before the next request.
    const executor: ChatExecutor = { watcher: inner.watcher, execute: async call => { const result = await inner.execute(call); current = other.runtime; return result; } };
    const scripted = new ScriptedProvider([[...toolCall('c1', 'context', {}), stop('tool_calls')], [say('Counted.'), stop('end')]]);
    // The signal as each request starts, before the controller's tee sees an event. Not the request count: ScriptedProvider
    // records a request before its abort check (t20-mock.ts:16, :20), so a second request is recorded either way.
    const aborted: (boolean | undefined)[] = [];
    const provider: ChatProvider = { async *stream(request, signal) { aborted.push(signal?.aborted); yield* scripted.stream(request, signal); } };
    const controller = createChatController({ projectId: 'p1', db, runtime: () => current, executor, provider });
    const p: Panel = { db, controller, executor, provider, queued: [] };
    mounted.push(p);
    await controller.mount();
    expect(controller.send('How many clips?')).toBe(true);
    await done(p, 1);
    // A Stop now ends the turn at once (chat/stop.ts), while the aborted request starts only after the editor state is read.
    await vi.waitFor(() => expect(aborted).toEqual([false, true]), WAIT);
    expect(controller.getState().turns[0].stop).toBe('stopped');
  });
});

describe('one store and one end for the page (lane A 29 Nov, Q-E2 (a), Q-E3 (a))', () => {
  /** A ChatControllerDb in holdingEnd's shape: after arm(), the next conversation-row put whose last turn has a stop (endTurn's
   *  write) waits for `gate` once, and every later put goes straight through. `atGate` resolves when that put waits, and
   *  `readIssued` when a conversation row (a `chat:` key) is read after arm() (K24). */
  function holdingEndRead(db: ProjectStore, gate: Promise<void>) {
    let armed = false, reading = false, enter!: () => void, read!: () => void;
    const atGate = new Promise<void>(resolve => { enter = resolve; });
    const readIssued = new Promise<void>(resolve => { read = resolve; });
    const wrapped: ChatControllerDb = {
      row: <T>(store: StoreName, key: string) => { if (reading && key.startsWith('chat:')) read(); return db.row<T>(store, key); },
      rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
      putRow: async <T>(store: StoreName, value: T) => {
        if (armed && (value as unknown as Partial<ConversationRow>).conversation?.turns.at(-1)?.stop !== undefined) {
          armed = false;
          enter();
          await gate;
        }
        await db.putRow(store, value);
      },
      deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
      projectAssets: (projectId: string) => db.projectAssets(projectId),
      library: () => db.library(),
    };
    return { db: wrapped, atGate, readIssued, arm: () => { armed = true; reading = true; } };
  }

  it('K24 (Q-E2 (a); addendum 1 rule 1; row 26): a second controller on the page\'s store, mounted while the first one\'s stopped turn is still being stored, shows that turn stopped, and the stored row has no interrupted mark', async () => {
    const db = setup(), gate = hold(), held = holdingEndRead(db, gate.promise);
    await saveProviders(db, PROVIDERS);
    const editor = createEditor(world()), page = createChatStore(held.db);
    // A controller on `store`, with its own Executor, registered for afterEach as panel() does.
    const make = (store: typeof page, provider: ChatProvider): Panel => {
      const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
      const controller = createChatController({ projectId: 'p1', db: held.db, store, runtime: () => editor.runtime, executor, provider });
      const p: Panel = { db, controller, executor, provider, queued: [] };
      mounted.push(p);
      return p;
    };
    // A's reply stops its own turn partway, as K11's Stop does, so the loop ends it `stopped` (loop.ts:110).
    const a: Panel = make(page, new ScriptedProvider([[say('Working.'), () => { a.controller.stop(); }, stop('end')]]));
    await a.controller.mount();
    held.arm();
    expect(a.controller.send('Trim the start.')).toBe(true);
    await held.atGate;
    // B's load on the page's store, seen apart from A's own calls.
    let loadCalled!: () => void;
    const loading = new Promise<void>(resolve => { loadCalled = resolve; });
    const b = make({ ...page, load: (...args: Parameters<typeof page.load>) => { loadCalled(); return page.load(...args); } }, new ScriptedProvider([]));
    const mounting = b.controller.mount();
    // B's read of the row before the release (a store of its own, off A's chain) or its load queued on the page's chain behind
    // the held put: either one settles the race, so nothing waits on a gate the test has not opened.
    await Promise.race([held.readIssued, loading]);
    gate.open();
    await mounting;
    await atRest(a);
    const last: TurnView | undefined = b.controller.getState().turns.at(-1);
    expect(last?.stop).toBe('stopped');
    expect(last?.rows).not.toContainEqual({ kind: 'event', text: 'Response interrupted' });
    const row = await stored(db, 'p1', b.controller.getState().conversationId ?? '');
    expect(row?.turns.at(-1)?.stop).toBe('stopped');
    expect(row?.turns.at(-1)?.rows).not.toContainEqual({ kind: 'event', text: 'Response interrupted' });
  });

  it('K25 (Q-E3 (a)): settled() resolves only once a turn stopped during a tool call has stored its stop: the stored turn is stopped and ends with "Response stopped by user"', async () => {
    const db = setup(), gate = hold();
    await saveProviders(db, PROVIDERS);
    const editor = createEditor(world());
    const inner = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
    let reached!: () => void;
    const atExecute = new Promise<void>(resolve => { reached = resolve; });
    // The call waits at the gate inside execute, which doesn't race the abort: the loop waits at loop.ts:88 and issues the
    // turn's last writes only once the call settles.
    const executor: ChatExecutor = { watcher: inner.watcher, execute: async call => { reached(); await gate.promise; return inner.execute(call); } };
    const provider = new ScriptedProvider([[...toolCall('c1', 'context', {}), stop('tool_calls')], [say('Counted.'), stop('end')]]);
    const controller = createChatController({ projectId: 'p1', db, runtime: () => editor.runtime, executor, provider });
    mounted.push({ db, controller, executor, provider, queued: [] });
    await controller.mount();
    const id: string = controller.getState().conversationId ?? '';
    expect(controller.send('How many clips?')).toBe(true);
    await atExecute;
    controller.stop();
    const atSettle = controller.settled().then(() => stored(db, 'p1', id));
    gate.open();
    const row = await atSettle;
    expect(row?.turns.at(-1)?.stop).toBe('stopped');
    expect(row?.turns.at(-1)?.rows.at(-1)).toEqual({ kind: 'event', text: 'Response stopped by user' });
  });

  it('K26 (pin; Q-E3 (a); review F3; lane A 29 Nov, Q-E8 (a)): after a first turn has ended, settled() resolves only once a second turn stopped during a tool call has stored its stop: the stored row has both turns, the last one stopped and ending with "Response stopped by user"', async () => {
    const db = setup(), gate = hold();
    await saveProviders(db, PROVIDERS);
    const editor = createEditor(world());
    const inner = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
    let reached!: () => void;
    const atExecute = new Promise<void>(resolve => { reached = resolve; });
    // K25's gated executor; only the second turn makes a call.
    const executor: ChatExecutor = { watcher: inner.watcher, execute: async call => { reached(); await gate.promise; return inner.execute(call); } };
    const provider = new ScriptedProvider([[say('Trimmed the start.'), stop('end')], [...toolCall('c1', 'context', {}), stop('tool_calls')], [say('Counted.'), stop('end')]]);
    const controller = createChatController({ projectId: 'p1', db, runtime: () => editor.runtime, executor, provider });
    mounted.push({ db, controller, executor, provider, queued: [] });
    await controller.mount();
    const id: string = controller.getState().conversationId ?? '';
    expect(controller.send('Trim the start.')).toBe(true);
    await controller.settled();
    expect(controller.send('How many clips?')).toBe(true);
    await atExecute;
    controller.stop();
    const atSettle = controller.settled().then(() => stored(db, 'p1', id));
    gate.open();
    const row = await atSettle;
    expect(row?.turns).toHaveLength(2);
    expect(row?.turns.at(-1)?.stop).toBe('stopped');
    expect(row?.turns.at(-1)?.rows.at(-1)).toEqual({ kind: 'event', text: 'Response stopped by user' });
  });
});

describe('the History list after a stored turn (lane A 29 Nov, Q-E7 (a))', () => {
  it('K27 (Q-E7 (a); review F4; row 28): a History list read before a conversation\'s first turn holds it once that turn is stored, and a New chat\'s first stored turn adds its row first', async () => {
    const db = setup();
    await saveProviders(db, PROVIDERS);
    const editor = createEditor(world());
    const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
    const provider = new ScriptedProvider([[say('Trimmed the start.'), stop('end')], [say('Added a title.'), stop('end')]]);
    // A counting clock on the controller's store, so the two conversations' updatedAt never tie and newest first is one order.
    let clock = 0;
    const controller = createChatController({ projectId: 'p1', db, store: createChatStore(db, { now: () => ++clock }), runtime: () => editor.runtime, executor, provider });
    mounted.push({ db, controller, executor, provider, queued: [] });
    const ids = (): string[] => controller.getState().history.map((h: HistoryRow) => h.id);
    // Lane A 29 Nov 10:4x: the re-read's transaction is created after an await (database.ts:51), so its order against the turn's
    // last write is not proved from the code. At most 20 macrotasks, no clock; the loop ends as soon as the row shows.
    const drain = async (id: string) => { for (let n = 0; n < 20 && !ids().includes(id); n++) await new Promise<void>(resolve => setImmediate(resolve)); };
    await controller.mount();
    await controller.listHistory();
    expect(controller.getState().history).toEqual([]);
    const first: string = controller.getState().conversationId ?? '';
    expect(controller.send('Trim the start.')).toBe(true);
    await controller.settled();
    await drain(first);
    expect(ids()).toEqual([first]);
    await controller.newChat();
    const second: string = controller.getState().conversationId ?? '';
    expect(controller.send('Add a title.')).toBe(true);
    await controller.settled();
    await drain(second);
    expect(ids()).toEqual([second, first]);
  });
});

describe('the c7cd review\'s pins (lane A 29 Nov, Q-E14 (a))', () => {
  it('K26b (pin; Q-E3 (a); review c7cd F2): after a first turn has ended, settled() for a second turn stopped during a tool call stays pending while that turn\'s stop write is held, and resolves once it lands: the stored row has both turns, the last one stopped and ending with "Response stopped by user"', async () => {
    const db = setup(), gate = hold(), endGate = hold(), held = holdingEnd(db, endGate.promise);
    await saveProviders(db, PROVIDERS);
    const editor = createEditor(world());
    const inner = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
    let reached!: () => void;
    const atExecute = new Promise<void>(resolve => { reached = resolve; });
    // K26's gated executor; only the second turn makes a call.
    const executor: ChatExecutor = { watcher: inner.watcher, execute: async call => { reached(); await gate.promise; return inner.execute(call); } };
    const provider = new ScriptedProvider([[say('Trimmed the start.'), stop('end')], [...toolCall('c1', 'context', {}), stop('tool_calls')], [say('Counted.'), stop('end')]]);
    const controller = createChatController({ projectId: 'p1', db: held.db, runtime: () => editor.runtime, executor, provider });
    mounted.push({ db, controller, executor, provider, queued: [] });
    await controller.mount();
    const id: string = controller.getState().conversationId ?? '';
    expect(controller.send('Trim the start.')).toBe(true);
    await controller.settled();
    // Lane A 29 Nov 22:3x, Q-E16 (a): `live` is cleared only after the put lands (controller.ts:310), so wait until running is false.
    await vi.waitFor(() => expect(controller.getState().running).toBe(false), WAIT);
    // Armed only now: no beginTurn or saveStep put has a stop on its last turn, so the held put is turn 2's endTurn.
    held.arm();
    expect(controller.send('How many clips?')).toBe(true);
    await atExecute;
    controller.stop();
    let flag = false;
    const atSettle = controller.settled().then(() => { flag = true; });
    gate.open();
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    // At most 20 macrotasks, no clock (Q-E14 (a)): a settled() that resolves at the endTurn call fails the expect below, never hangs.
    for (let n = 0; n < 20; n++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(flag).toBe(false);
    endGate.open();
    await atSettle;
    const row = await stored(db, 'p1', id);
    expect(row?.turns).toHaveLength(2);
    expect(row?.turns.at(-1)?.stop).toBe('stopped');
    expect(row?.turns.at(-1)?.rows.at(-1)).toEqual({ kind: 'event', text: 'Response stopped by user' });
  });

  it('K27b (pin; Q-E7 (a); review c7cd F1): while a conversation\'s first turn is held at its first request, an open History list already holds the stored conversation', async () => {
    const db = setup(), gate = hold();
    await saveProviders(db, PROVIDERS);
    const editor = createEditor(world());
    const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
    let reached!: () => void;
    const atRequest = new Promise<void>(resolve => { reached = resolve; });
    // Request 0 waits at the gate. sendTurn starts it only once beginTurn has resolved (session.ts:20-21), and the wrapper issues
    // the re-read before it returns (controller.ts:287), so the read is in flight while the turn is held.
    const provider = readingProvider(new ScriptedProvider([[say('Trimmed the start.'), stop('end')]]), n => { if (n) return Promise.resolve(); reached(); return gate.promise; });
    let clock = 0;
    const controller = createChatController({ projectId: 'p1', db, store: createChatStore(db, { now: () => ++clock }), runtime: () => editor.runtime, executor, provider });
    mounted.push({ db, controller, executor, provider, queued: [] });
    const ids = (): string[] => controller.getState().history.map((h: HistoryRow) => h.id);
    // Lane A 29 Nov 22:1x, Q-E14 (a): bounded, so a late or missing re-read fails at the expect below, never hangs. The read lands
    // within about 3 fake-indexeddb tasks; at most 20 macrotasks, no clock; the loop ends as soon as the row shows.
    const drain = async (id: string) => { for (let n = 0; n < 20 && !ids().includes(id); n++) await new Promise<void>(resolve => setImmediate(resolve)); };
    await controller.mount();
    await controller.listHistory();
    expect(controller.getState().history).toEqual([]);
    const first: string = controller.getState().conversationId ?? '';
    expect(controller.send('Trim the start.')).toBe(true);
    await atRequest;
    await drain(first);
    expect(ids()).toEqual([first]);
    gate.open();
    await controller.settled();
  });
});

// ---- slice 3 (plan v2 §3-§5, §7.6, §8.1) ----
// Each test builds the controller as K27b does, with only the slice 3 seams it needs (§8: the seams are off by default).
const KEY = JSON.stringify(['local', 'scripted']);
const usage = (input: number, output: number): Step => ({ type: 'usage', input, output });
/** At most 20 macrotasks, no clock (Q-E14 (a)), for a check that something did not happen. */
const drain = async () => { for (let n = 0; n < 20; n++) await new Promise<void>(resolve => setImmediate(resolve)); };
/** One controller built as panel() builds it, plus the slice 3 seams; `providers: null` puts no providers row. */
async function slice3(options: {
  db?: ProjectStore; over?: ChatControllerDb; providers?: ProviderSettings | null; provider?: ChatProvider; replies?: Step[][];
  seams?: Pick<ChatControllerDeps, 'listModels' | 'detectWindow' | 'count'>; mount?: boolean;
} = {}): Promise<Panel> {
  const db = options.db ?? setup();
  if (options.providers !== null) await saveProviders(db, options.providers ?? PROVIDERS);
  const editor = createEditor(world());
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const provider = options.provider ?? new ScriptedProvider(options.replies ?? []);
  const controller = createChatController({ projectId: 'p1', db: options.over ?? db, runtime: () => editor.runtime, executor, provider, ...options.seams });
  const p: Panel = { db, controller, executor, provider, queued: [] };
  mounted.push(p);
  if (options.mount !== false) await controller.mount();
  return p;
}
const meter = (p: Panel) => p.controller.getState().meter;

describe('slice 3: the model picker, billing, the meter and the window, the presets hook (plan v2 §3-§5, §7.6)', () => {
  // sendToChat's held text is module state: no test leaves one for the next.
  afterEach(() => { clearHeld(); });

  it('K30 (rows 1, 14): with a model the picker is enabled; it is disabled while a turn runs and while a change of the open conversation is pending; New chat\'s rule is unchanged', async () => {
    const db = setup(), greet = hold(), gate = hold(), held = holdingGreeting(db, greet.promise);
    const p = await slice3({ db, over: held.db, provider: readingProvider(new ScriptedProvider([[say('Trimmed the start.'), stop('end')]]), () => gate.promise) });
    const picker = () => { const s: ChatState = p.controller.getState(); return { model: s.model, canPickModel: s.canPickModel, canNewChat: s.canNewChat, canOpenHistory: s.canOpenHistory }; };
    const model = { connection: 'local', model: 'scripted' };
    expect(picker()).toEqual({ model, canPickModel: true, canNewChat: true, canOpenHistory: true });
    expect(p.controller.send('Trim the start.')).toBe(true);
    expect(picker()).toEqual({ model, canPickModel: false, canNewChat: false, canOpenHistory: true });
    gate.open();
    await done(p, 1);
    // newChat() runs to the greeting's read, which is held, so the controller is locked (as in K17).
    held.arm();
    const opening = p.controller.newChat();
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    expect(picker()).toEqual({ model, canPickModel: false, canNewChat: true, canOpenHistory: true });
    greet.open();
    await opening;
    expect(picker()).toEqual({ model, canPickModel: true, canNewChat: true, canOpenHistory: true });
  });

  it('K31 (row 14): listModels() calls the seam once with the chat model and fills the list; a second call while the list is ready sends nothing', async () => {
    const gate = hold(), calls: unknown[] = [];
    const p = await slice3({ seams: { listModels: async model => { calls.push(model); await gate.promise; return [{ model: 'scripted', window: null }, { model: 'm2', window: 8000 }]; } } });
    expect(p.controller.getState().models).toEqual({ state: 'idle', names: [], error: null });
    const listing = p.controller.listModels();
    expect(p.controller.getState().models).toEqual({ state: 'loading', names: [], error: null });
    expect(calls).toEqual([{ connection: LOCAL, model: 'scripted' }]);
    gate.open();
    await listing;
    expect(p.controller.getState().models).toEqual({ state: 'ready', names: ['scripted', 'm2'], error: null });
    await p.controller.listModels();
    expect(calls).toHaveLength(1);
  });

  it('K32 (row 14): a rejected list sets the error text "Couldn\'t list models: <message>" and keeps the model', async () => {
    const p = await slice3({ seams: { listModels: async () => { throw new Error('https://api.openai.com answered 403: Missing bearer authentication.'); } } });
    await p.controller.listModels();
    const state: ChatState = p.controller.getState();
    expect(state.models).toEqual({ state: 'error', names: [], error: 'Couldn\'t list models: https://api.openai.com answered 403: Missing bearer authentication.' });
    expect(state.model).toEqual({ connection: 'local', model: 'scripted' });
  });

  it('K33 (row 14): pickModel writes the chat job\'s choice and the state follows; while a turn runs it writes nothing', async () => {
    const gate = hold();
    const p = await slice3({ provider: readingProvider(new ScriptedProvider([[say('Trimmed the start.'), stop('end')]]), () => gate.promise) });
    await p.controller.pickModel('m2');
    expect((await readProviders(p.db)).jobs.chat).toEqual({ connection: 'local', model: 'm2' });
    expect(p.controller.getState().model).toEqual({ connection: 'local', model: 'm2' });
    expect(p.controller.send('Trim the start.')).toBe(true);
    await p.controller.pickModel('m3');
    expect((await readProviders(p.db)).jobs.chat).toEqual({ connection: 'local', model: 'm2' });
    expect(p.controller.getState().model).toEqual({ connection: 'local', model: 'm2' });
    gate.open();
    await done(p, 1);
  });

  it('K34 (row 14, promise 5): billing names the OpenAI preset with its pricing page, nobody on a local server, and a custom remote server by its label', async () => {
    const billing = async (connection: Connection) => (await slice3({
      providers: { connections: [connection], fallback: null, jobs: { chat: { connection: connection.id, model: 'm' } }, speech: 'local' },
    })).controller.getState().billing;
    expect(await billing({ id: 'oa', label: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1' })).toEqual({ billedBy: 'OpenAI', pricing: 'https://openai.com/api/pricing/' });
    expect(await billing(LOCAL)).toEqual({ billedBy: null });
    expect(await billing({ id: 'team', label: 'Team server', protocol: 'openai', baseUrl: 'https://llm.example.com/v1' })).toEqual({ billedBy: 'Team server' });
  });

  it('K35 (row 13, G7b): before the first turn the number is hidden; after a turn the meter shows input + output; with a stored window of 1000 it shows 12 %', async () => {
    const p = await slice3({ replies: [[say('Trimmed the start.'), usage(100, 20), stop('end')]] });
    expect(meter(p)).toEqual({ used: null, window: null, percent: null });
    expect(p.controller.send('Trim the start.')).toBe(true);
    await done(p, 1);
    expect(meter(p)).toEqual({ used: 120, window: null, percent: null });
    // A later mount() reads the providers again (plan 2b §5.8), so it reads the stored window.
    await saveProviders(p.db, { ...PROVIDERS, windows: { [KEY]: 1000 } });
    await p.controller.mount();
    expect(meter(p)).toEqual({ used: 120, window: 1000, percent: 12 });
  });

  it('K36 (rows 13, 28): a new controller over the same database shows the same meter; New chat hides the number; a Revert of the last turn gives the previous figure, and of the only turn hides it', async () => {
    const db = setup();
    const p = await slice3({ db, replies: [[say('One.'), usage(100, 20), stop('end')], [say('Two.'), usage(300, 50), stop('end')]] });
    expect(p.controller.send('First.')).toBe(true);
    await done(p, 1);
    expect(p.controller.send('Second.')).toBe(true);
    await done(p, 2);
    expect(meter(p)).toEqual({ used: 350, window: null, percent: null });
    const again = await slice3({ db, providers: null });
    expect(meter(again)).toEqual({ used: 350, window: null, percent: null });
    await again.controller.newChat();
    expect(meter(again)).toEqual({ used: null, window: null, percent: null });
    p.controller.askRevert(p.controller.getState().turns[1].id);
    await p.controller.confirmRevert();
    expect(meter(p)).toEqual({ used: 120, window: null, percent: null });
    p.controller.askRevert(p.controller.getState().turns[0].id);
    await p.controller.confirmRevert();
    expect(meter(p)).toEqual({ used: null, window: null, percent: null });
  });

  it('K37 (row 13): during a turn the meter follows each step\'s usage, after request 1 and then after request 2', async () => {
    const gate = hold();
    const scripted = new ScriptedProvider([[...toolCall('c1', 'context', {}), usage(100, 10), stop('tool_calls')], [say('One clip.'), usage(150, 20), stop('end')]]);
    const p = await slice3({ provider: readingProvider(scripted, n => n === 1 ? gate.promise : Promise.resolve()) });
    expect(p.controller.send('How many clips?')).toBe(true);
    await vi.waitFor(() => expect(meter(p)).toEqual({ used: 110, window: null, percent: null }), WAIT);
    expect(p.controller.getState().running).toBe(true);
    gate.open();
    await done(p, 1);
    expect(meter(p)).toEqual({ used: 170, window: null, percent: null });
  });

  it('K38 (G7b): setWindow stores a whole number of tokens under the model\'s key; 0, 1.5 and NaN are refused and store nothing; null removes it', async () => {
    const p = await slice3();
    await p.controller.setWindow(1000);
    expect((await readProviders(p.db)).windows).toEqual({ [KEY]: 1000 });
    expect(meter(p)).toEqual({ used: null, window: 1000, percent: null });
    expect(p.controller.getState().windowError).toBeNull();
    for (const refused of [0, 1.5, NaN]) {
      await p.controller.setWindow(refused);
      expect(p.controller.getState().windowError).toBe('Enter a whole number of tokens.');
      expect((await readProviders(p.db)).windows).toEqual({ [KEY]: 1000 });
    }
    await p.controller.setWindow(null);
    expect((await readProviders(p.db)).windows).toEqual({});
    expect(meter(p)).toEqual({ used: null, window: null, percent: null });
    expect(p.controller.getState().windowError).toBeNull();
  });

  it('K39 (G7b, Q7 (a)): mount() with no stored window calls detectWindow once and stores its number; a stored value means no call; a null result stores nothing', async () => {
    const calls: unknown[] = [];
    const p = await slice3({ seams: { detectWindow: async model => { calls.push(model); return 32000; } } });
    await vi.waitFor(async () => expect((await readProviders(p.db)).windows).toEqual({ [KEY]: 32000 }), WAIT);
    expect(calls).toEqual([{ connection: LOCAL, model: 'scripted' }]);
    await vi.waitFor(() => expect(meter(p)).toEqual({ used: null, window: 32000, percent: null }), WAIT);
    const later: unknown[] = [];
    await slice3({ db: p.db, providers: null, seams: { detectWindow: async model => { later.push(model); return 64000; } } });
    await drain();
    expect(later).toEqual([]);
    const none: unknown[] = [];
    const q = await slice3({ seams: { detectWindow: async model => { none.push(model); return null; } } });
    await vi.waitFor(() => expect(none).toHaveLength(1), WAIT);
    await drain();
    expect((await readProviders(q.db)).windows).toBeUndefined();
  });

  it('K40 (row 17, Q6 (a)): count runs once per model request with its last usage; a stream stopped after its usage event still counts', async () => {
    const counted: [string, number, number][] = [];
    let c!: ChatController;
    const p = await slice3({
      replies: [
        [...toolCall('c1', 'context', {}), usage(100, 5), usage(100, 10), stop('tool_calls')],
        [say('One clip.'), usage(150, 20), stop('end')],
        [say('Partly'), usage(200, 7), () => { c.stop(); }, say(' more')],
      ],
      seams: { count: (connection, input, output) => { counted.push([connection, input, output]); } },
    });
    c = p.controller;
    expect(p.controller.send('How many clips?')).toBe(true);
    await done(p, 1);
    expect(counted).toEqual([['local', 100, 10], ['local', 150, 20]]);
    expect(p.controller.send('Write a summary.')).toBe(true);
    await done(p, 2);
    expect(p.controller.getState().turns[1].stop).toBe('stopped');
    expect(counted).toEqual([['local', 100, 10], ['local', 150, 20], ['local', 200, 7]]);
  });

  it('K41 (§7.6): sendToChat with no mounted controller holds the text; the next mount() with a model starts a turn with it; clearHeld drops it', async () => {
    const text = 'Customise the "Side Panel" preset: make it red';
    const scripted = new ScriptedProvider([[say('Made it red.'), stop('end')]]);
    const p = await slice3({ provider: scripted, mount: false });
    expect(sendToChat(text)).toBe(false);
    await p.controller.mount();
    const state: ChatState = p.controller.getState();
    expect(state.running).toBe(true);
    expect(state.pending ?? state.turns.at(-1)?.user).toBe(text);
    await done(p, 1);
    expect(scripted.requests[0].messages.at(-1)).toEqual({ role: 'user', text });
    // closeChat calls clearHeld (commit 5): a held text never reaches the next mounted chat.
    p.controller.unmount();
    expect(sendToChat('Make it blue.')).toBe(false);
    clearHeld();
    const q = await slice3({ db: p.db, providers: null });
    expect(q.controller.getState()).toMatchObject({ running: false, pending: null, returnedText: null });
  });

  it('K42 (§7.6): a mounted controller with no model refuses sendToChat and hands the text to the composer', async () => {
    const text = 'Customise the "Side Panel" preset: make it red';
    const scripted = new ScriptedProvider([]);
    const p = await slice3({ providers: null, provider: scripted });
    expect(p.controller.getState().noModel).toBe('Connect a model to use the AI chat.');
    expect(sendToChat(text)).toBe(false);
    const state: ChatState = p.controller.getState();
    expect(state.returnedText).toBe(text);
    expect(state.running).toBe(false);
    expect(scripted.requests).toHaveLength(0);
  });

  it('K43 (§7.6; lane A 05:14, item 6 (i)): the same text returned twice keeps returnedText and raises returnedCount by 2', async () => {
    const p = await slice3({ providers: null });
    const returned = () => { const s: ChatState = p.controller.getState(); return [s.returnedText, s.returnedCount]; };
    expect(returned()).toEqual([null, 0]);
    expect(sendToChat('X')).toBe(false);
    expect(returned()).toEqual(['X', 1]);
    expect(sendToChat('X')).toBe(false);
    expect(returned()).toEqual(['X', 2]);
  });
});
