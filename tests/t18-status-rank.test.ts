// SPDX-License-Identifier: AGPL-3.0-only
// T18: upload and export progress win over the agent's status line (editor/status-line.tsx, AgentPanel). Oracle: agent tool contracts
// l.724, "Pipeline wins: upload and render status is shown automatically and overrides this line". The words "Uploading file 2 of 5" are
// our design (Xapp's are not stored). The real trackExport and uploadToProject run; only the export's end and the media writes are held.
// React is wrapped to read the client snapshot, as in tests/t16-cancel-confirm.test.ts. The page itself is tests/ui/t18-status.spec.ts.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn(), startExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);

import { AgentPanel } from '../apps/web/src/agent/AgentLink';
import { agentStatus } from '../apps/web/src/agent/tools/reads';
import { trackExport } from '../apps/web/src/editor/export-job';
import { StatusLine } from '../apps/web/src/editor/status-line';
import { mediaError } from '../apps/web/src/media/codes';
import { uploadToProject } from '../apps/web/src/media/ingest';
import { ProjectStore } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';

const AGENT = { label: 'Cutting the intro', detail: 'step 2 of 5', done: false };
const line = (projectId: string) => renderToStaticMarkup(createElement(StatusLine, { projectId }));
/** The whole markup: the upload's line and nothing beside it. */
const uploading = (at: number, total: number) => new RegExp(`^<p [^>]*data-testid="upload-progress"[^>]*>Uploading file ${at} of ${total}</p>$`);

const opened: ProjectStore[] = [];
/** A store where the media write of a held file waits until it is let go. */
function setup() {
  const files = new Map<string, Blob>(), holds = new Map<string, { reached: () => void; open: Promise<void> }>();
  const media: MediaStore = {
    write: async (id, blob) => { const h = holds.get((blob as File).name); h?.reached(); await h?.open; files.set(id, blob); },
    read: async id => { const b = files.get(id); if (!b) throw mediaError('WORKSPACE_FILE_MISSING'); return b; },
    remove: async (_kind, id) => { files.delete(id); }, list: async () => [...files.keys()],
    writeProxy: async () => {}, readProxy: async () => { throw mediaError('WORKSPACE_FILE_MISSING'); },
  };
  const store = new ProjectStore(crypto.randomUUID(), () => Date.now(), media); opened.push(store);
  /** writing resolves once the file's write has started. */
  const hold = (name: string) => {
    let reached!: () => void, letGo!: () => void;
    const writing = new Promise<void>(r => { reached = r; }), open = new Promise<void>(r => { letGo = r; });
    holds.set(name, { reached, open }); return { writing, letGo };
  };
  return { store, hold, upload: (projectId: string, files: File[]) => uploadToProject(store, projectId, files, { prepare: false }) };
}
// Different names and sizes: an upload waits for another one of the same name and size.
const file = (name: string, content: string) => new File([content], name);
/** Starts a tracked export; the returned function ends it (cancelled: no dialog) after trackExport has seen the end. */
function runExport(id: string) {
  let settle!: (s: ExportStatus) => void;
  const ended = new Promise<ExportStatus>(r => { settle = r; });
  exportApi.awaitExport.mockReturnValueOnce(ended); trackExport('Reel').start(id);
  return async () => { settle({ status: 'failed', error: { code: 'USER_CANCELLED', message: 'Export cancelled' } } as unknown as ExportStatus); await ended; };
}

beforeEach(() => { vi.stubGlobal('addEventListener', () => undefined); vi.stubGlobal('removeEventListener', () => undefined); });
afterEach(async () => { agentStatus.set(null); vi.useRealTimers(); vi.unstubAllGlobals(); for (const s of opened.splice(0)) await s.close(); });

it('S1 nothing runs: the agent line stands with its label and detail; with no line set, nothing', () => {
  expect(line('p')).toBe('');
  agentStatus.set(AGENT);
  expect(line('p')).toContain('data-testid="agent-status"'); expect(line('p')).toContain(AGENT.label); expect(line('p')).toContain(AGENT.detail);
});

it('S2 an export runs: no agent line and no upload line; it ends: the same line is back', async () => {
  agentStatus.set(AGENT); const shown = line('p'), end = runExport('s2');
  try { expect(line('p')).toBe(''); } finally { await end(); }
  expect(line('p')).toBe(shown);
});

it('S3 the second of three files uploads, after a refused one: "Uploading file 2 of 3" in place of the agent line, which is back after the end', async () => {
  const { store, hold, upload } = setup(), p = (await store.create()).id, second = hold('2.mp4');
  agentStatus.set(AGENT); const shown = line(p), run = upload(p, [file('1.mp4', ''), file('2.mp4', 'two'), file('3.mp4', 'three')]);
  try { await second.writing; expect(line(p)).toMatch(uploading(2, 3)); } finally { second.letGo(); await run; }
  expect((await run).failed.map(f => f.file.name)).toEqual(['1.mp4']); // the empty file was refused and still counted
  expect(line(p)).toBe(shown);
});

it('S4 the same with no agent line set: the progress shows, and nothing after the end', async () => {
  const { store, hold, upload } = setup(), p = (await store.create()).id, second = hold('2.mp4');
  const run = upload(p, [file('1.mp4', ''), file('2.mp4', 'two'), file('3.mp4', 'three')]);
  try { await second.writing; expect(line(p)).toMatch(uploading(2, 3)); } finally { second.letGo(); await run; }
  expect(line(p)).toBe('');
});

it('S5 an upload into another project leaves the agent line, with no progress', async () => {
  const { store, hold, upload } = setup(), p = (await store.create()).id, other = (await store.create()).id, one = hold('1.mp4');
  agentStatus.set(AGENT); const shown = line(p), run = upload(other, [file('1.mp4', 'one')]);
  try { await one.writing; expect(line(p)).toBe(shown); } finally { one.letGo(); await run; }
});

it('S6 two uploads into the open project at once are counted together: file 3 of 4 with one done in each, then 2 of 2 when one has ended', async () => {
  const { store, hold, upload } = setup(), p = (await store.create()).id, a = hold('a2.mp4'), b = hold('b2.mp4');
  const runA = upload(p, [file('a1.mp4', 'a'), file('a2.mp4', 'aa')]), runB = upload(p, [file('b1.mp4', 'bbb'), file('b2.mp4', 'bbbb')]);
  try {
    await a.writing; await b.writing;
    expect(line(p)).toMatch(uploading(3, 4));
    a.letGo(); await runA;
    expect(line(p)).toMatch(uploading(2, 2));
  } finally { a.letGo(); b.letGo(); await runA; await runB; }
  expect(line(p)).toBe('');
});

it('S7 an export and an upload together: the upload shows; it ends first: nothing; the export ends: the agent line is back', async () => {
  const { store, hold, upload } = setup(), p = (await store.create()).id, one = hold('1.mp4');
  agentStatus.set(AGENT); const shown = line(p), end = runExport('s7'), run = upload(p, [file('1.mp4', 'one')]);
  try {
    await one.writing;
    expect(line(p)).toMatch(uploading(1, 1));
    one.letGo(); await run;
    expect(line(p)).toBe('');
  } finally { one.letGo(); await run; await end(); }
  expect(line(p)).toBe(shown);
});

it('S8 a done line hidden by an export is kept, cleared after 4 s all the same, and does not come back when the export ends', async () => {
  vi.useFakeTimers(); agentStatus.set({ ...AGENT, done: true }); const end = runExport('s8');
  try {
    expect(line('p')).toBe('');
    vi.advanceTimersByTime(3999); expect(agentStatus.state).not.toBeNull();
    vi.advanceTimersByTime(1); expect(agentStatus.state).toBeNull();
  } finally { await end(); }
  expect(line('p')).toBe('');
});

it('S9 AgentPanel draws the agent line, and with hideStatus it draws none', () => {
  agentStatus.set(AGENT);
  expect(renderToStaticMarkup(createElement(AgentPanel))).toContain('data-testid="agent-panel-status"');
  const hidden = renderToStaticMarkup(createElement(AgentPanel, { hideStatus: true }));
  expect(hidden).toContain('data-testid="agent-link-panel"'); expect(hidden).not.toContain('agent-panel-status');
});
