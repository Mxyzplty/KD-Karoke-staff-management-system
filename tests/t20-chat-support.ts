// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice "queue, Stop, cap, report": one mounted chat controller for its three unit test files. The shapes are those of
// tests/t20-panel.test.ts, but the controller builds its own executor, as in the app, so a Stop can cut it off.
import { expect, vi } from 'vitest';
import { createChatController, type ChatController } from '../apps/web/src/chat/controller';
import type { ChatProvider } from '../apps/web/src/chat/provider';
import { conversationKey, type Conversation, type ConversationRow } from '../apps/web/src/chat/store';
import { saveProviders, type Connection, type ProviderSettings } from '../apps/web/src/settings/providers';
import { ProjectStore } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { createEditor } from '../apps/web/src/timeline/harness';
import type { RuntimeOptions } from '../apps/web/src/timeline/runtime';
import { build, mkTrack, resetIds, video } from './t03-fixtures';

const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
export const PROVIDERS: ProviderSettings = { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'scripted' } }, speech: 'local' };
/** For vi.waitFor on the controller's state: long enough on a loaded machine, well under the test timeout. */
export const WAIT = { timeout: 5000 };

const opened: ProjectStore[] = [], gates: (() => void)[] = [], controllers: ChatController[] = [];
export function openDb() {
  const bytes = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { bytes.set(id, blob); }), read: vi.fn(async id => bytes.get(id)!),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') bytes.delete(id); }),
  };
  const db = new ProjectStore(crypto.randomUUID(), () => Date.now(), media); opened.push(db); return db;
}
/** A gate that cleanUp() opens if the test did not. */
export function hold() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  gates.push(open);
  return { promise, open };
}
export const stored = async (db: ProjectStore, conversationId: string): Promise<Conversation | undefined> =>
  (await db.row<ConversationRow>('settings', conversationKey('p1', conversationId)))?.conversation;

/** A mounted controller on an editor with one clip, v1, an empty track V2, and the model `provider(controller)` makes: a reply's function step can
 *  call the controller in the middle of a turn. */
export async function chat<P extends ChatProvider>(provider: (controller: ChatController) => P, options: { db?: ProjectStore; runtime?: RuntimeOptions } = {}) {
  const db = options.db ?? openDb();
  await saveProviders(db, PROVIDERS);
  const editor = createEditor(build({ tracks: [mkTrack('V1', 'video'), mkTrack('V2', 'video')], items: [video('v1', 'V1', 0, 4000)] }), { options: options.runtime });
  const inner: { provider?: P } = {};
  const controller = createChatController({ projectId: 'p1', db, runtime: () => editor.runtime, provider: { stream: (request, signal) => inner.provider!.stream(request, signal) } });
  inner.provider = provider(controller);
  controllers.push(controller);
  await controller.mount();
  return { db, editor, controller, provider: inner.provider };
}
/** Waits until the conversation shows `turns` turns and the last one is stored. */
export const done = (controller: ChatController, turns: number) => vi.waitFor(() => {
  const state = controller.getState();
  expect(state.turns).toHaveLength(turns);
  expect(state.turns.at(-1)?.canRevert).toBe(true);
}, WAIT);

/** For afterEach. Every gate opens and every turn settles before the databases close: a write that lands on a closed database would fail the run, not the test. */
export async function cleanUp() {
  for (const open of gates.splice(0)) open();
  for (const controller of controllers.splice(0)) { await vi.waitFor(() => expect(controller.getState().running).toBe(false), WAIT).catch(() => {}); controller.unmount(); }
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.close();
  resetIds();
}
