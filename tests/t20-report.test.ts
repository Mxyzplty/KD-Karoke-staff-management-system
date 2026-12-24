// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice "queue, Stop, cap, report" (ticket row 29): the file that "Report a problem" saves. The dialog and the download are
// in tests/ui/t20-queue-report.spec.ts.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../apps/web/src/chat/provider';
import { buildReport } from '../apps/web/src/chat/report';
import { conversationKey, type Conversation, type ConversationRow, type StoredTurn } from '../apps/web/src/chat/store';
import { saveKey } from '../apps/web/src/media/stock';
import { ELEVENLABS, keyId, saveProviders, SPEECH_KEY } from '../apps/web/src/settings/providers';
import { putSecret } from '../apps/web/src/settings/secrets';
import type { ProjectStore } from '../apps/web/src/store/database';
import { emptyDocument } from '../apps/web/src/store/model';
import { reportError } from '../apps/web/src/ui';
import { cleanUp, openDb, PROVIDERS } from './t20-chat-support';

beforeEach(() => {
  // Vite's define gives these two in the app (vite.config.ts); the rest is the browser's.
  vi.stubGlobal('__APP_VERSION__', '1.2.3'); vi.stubGlobal('__APP_COMMIT__', 'abc123');
  vi.stubGlobal('location', { pathname: '/project/p1' }); vi.stubGlobal('navigator', { onLine: false, language: 'en-SG' });
  vi.stubGlobal('document', { visibilityState: 'visible' }); vi.stubGlobal('innerWidth', 1400); vi.stubGlobal('innerHeight', 900);
});
afterEach(async () => { vi.unstubAllGlobals(); await cleanUp(); });

const turnOf = (user: string, messages: ChatMessage[] = [], stop: StoredTurn['stop'] = 'done'): StoredTurn =>
  ({ id: 't1', at: 1, user, messages: [{ role: 'user', text: user }, ...messages], rows: [{ kind: 'text', text: 'Done.' }], todo: { tasks: [] }, ...(stop ? { stop } : {}) });
/** Stores one conversation, c1 of project p1, as the chat stores it. */
async function store(db: ProjectStore, turn: StoredTurn) {
  const conversation: Conversation = { id: 'c1', projectId: 'p1', createdAt: 1, updatedAt: 2, notSent: [], turns: [turn] };
  await db.putRow<ConversationRow>('settings', { id: conversationKey('p1', 'c1'), conversation });
  return conversation;
}
const build = (db: ProjectStore, over: Partial<Parameters<typeof buildReport>[0]> = {}) =>
  buildReport({ db, projectId: 'p1', conversationId: 'c1', project: emptyDocument(), description: '', ...over });

describe('Report a problem (ticket row 29)', () => {
  it('R1: the file holds the conversation, the version and commit, the project, the description and the environment', async () => {
    const db = openDb(), conversation = await store(db, turnOf('Trim the start.')), project = { ...emptyDocument(), rev: 7 };
    const report = JSON.parse(await build(db, { project, description: 'The clip is gone.' }));
    expect(report).toMatchObject({ app: { version: '1.2.3', commit: 'abc123' }, description: 'The clip is gone.', conversation, project });
    expect(report.environment).toEqual({ path: '/project/p1', online: false, visibility: 'visible', language: 'en-SG', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, viewport: { width: 1400, height: 900 } });
    expect(Math.abs(Date.now() - Date.parse(report.createdAt))).toBeLessThan(60_000);
  });

  it('R2: no saved key is in the file, also when a message, an error or the project repeats it', async () => {
    const db = openDb(), keys = { model: 'sk-model-0123456789', speech: 'el-speech-0123456789', stock: 'px-stock-0123456789' };
    await saveProviders(db, PROVIDERS);
    await putSecret(keyId('local'), keys.model, 'http://localhost:1234');
    await putSecret(SPEECH_KEY, keys.speech, ELEVENLABS.origin);
    await saveKey(db, 'pexels', keys.stock);
    await store(db, turnOf(`My key is ${keys.model}.`, [{ role: 'tool', id: 'x', result: { success: false, error: `bad key ${keys.speech}` } }]));
    reportError(new Error(`The provider refused "${keys.model}"`));
    const text = await build(db, { project: { ...emptyDocument(), markers: [{ id: 'm', label: keys.stock }] }, description: `I typed ${keys.speech}` });
    const report = JSON.parse(text);
    expect(report.conversation.turns[0].user).toBe('My key is [key removed].');
    expect(report.errors.at(-1).text).toBe('The provider refused "[key removed]"');
    expect(report.project.markers[0].label).toBe('[key removed]');
    expect(report.description).toBe('I typed [key removed]');
    for (const key of Object.values(keys)) expect(text).not.toContain(key);
  });

  it('R3: no media bytes are in the file: image blocks, data URLs and long base64 text are replaced by their length', async () => {
    const db = openDb(), long = 'QUJD'.repeat(500);
    const content = [{ type: 'text', text: 'Frame at 1s' }, { type: 'image', mimeType: 'image/jpeg', base64: 'c2hvcnQ=' }, { type: 'image', mimeType: 'image/jpeg', base64: long }];
    await store(db, turnOf('Look at this.', [{ role: 'tool', id: 'x', result: { success: true, content, raw: `before ${long} after`, url: 'url(data:image/png;base64,iVBORw0KGgo=)' } }]));
    const text = await build(db), { content: kept, raw, url } = JSON.parse(text).conversation.turns[0].messages[1].result;
    expect(kept).toEqual([{ type: 'text', text: 'Frame at 1s' }, { type: 'image', mimeType: 'image/jpeg', base64: '[8 characters of media removed]' }, { type: 'image', mimeType: 'image/jpeg', base64: '[2000 characters of media removed]' }]);
    expect(raw).toBe('before [2000 characters of media removed] after');
    expect(url).toBe('url([34 characters of media removed])');
  });

  it('R4: the last 20 errors that the app showed, each with its time and text', async () => {
    const db = openDb();
    for (let n = 1; n <= 25; n++) reportError(new Error(`Error number ${n}`));
    const { errors } = JSON.parse(await build(db)) as { errors: { at: string; text: string }[] };
    expect(errors.map(e => e.text)).toEqual(Array.from({ length: 20 }, (_, i) => `Error number ${i + 6}`));
    for (const e of errors) expect(Math.abs(Date.now() - Date.parse(e.at))).toBeLessThan(60_000);
  });

  it('R5: the description ends at 5,000 characters', async () => {
    expect(JSON.parse(await build(openDb(), { description: 'word '.repeat(1200) })).description).toHaveLength(5000);
  });

  it('R6: a chat with no stored turn has no conversation in the file', async () => {
    expect(JSON.parse(await build(openDb())).conversation).toBeNull();
  });

  it('R7: a report during a turn leaves the stored conversation as it is: the turn is not marked interrupted', async () => {
    const db = openDb(), conversation = await store(db, turnOf('Trim the start.', [], undefined));
    const report = JSON.parse(await build(db));
    expect(report.conversation).toEqual(conversation);
    expect((await db.row<ConversationRow>('settings', conversationKey('p1', 'c1')))?.conversation).toEqual(conversation);
  });

  it('R8: a very short key is taken out of the texts, but the file keeps its field names', async () => {
    const db = openDb();
    await saveProviders(db, PROVIDERS);
    await putSecret(keyId('local'), 'a', 'http://localhost:1234');
    await store(db, turnOf('Trim it.'));
    const report = JSON.parse(await build(db, { description: 'a clip' }));
    expect(report).toMatchObject({ app: { version: '1.2.3' }, description: '[key removed] clip', environment: { language: 'en-SG' } });
    expect(report.conversation.turns).toHaveLength(1);
  });

  it('R9: a key that the 5,000 limit cuts goes too, and a whole key at the end whose own end is like its start goes whole', async () => {
    const db = openDb(), key = 'sk-model-0123456789-sk-model-';
    await saveProviders(db, PROVIDERS);
    await putSecret(keyId('local'), key, 'http://localhost:1234');
    const description = async (text: string) => JSON.parse(await build(db, { description: text })).description;
    expect(await description('x '.repeat(2495) + key)).toBe(`${'x '.repeat(2495)}[key removed]`);
    expect(await description(`My key is ${key}`)).toBe('My key is [key removed]');
  });
});
