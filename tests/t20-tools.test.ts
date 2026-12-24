// SPDX-License-Identifier: AGPL-3.0-only
// T20, the chat's whole tool list: every tool has a handler, the chat's own three tools (contracts §4), the guide tools in their chat form,
// notes read again in a later conversation, and a chat edit reaching the connected helper. Turns run through runTurn / sendTurn with a scripted
// model. Network: global fetch is a fake of the three stock providers; no real request is made.
import 'fake-indexeddb/auto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type GuideCall = { tool: string; channel: string; projectId: string | null };
const secrets = vi.hoisted(() => ({ keys: {} as Record<string, string> }));
const runs = vi.hoisted(() => ({ run: vi.fn() }));
/** `open`: the project the editor has open, which a guide call without a context of its own would use. */
const guides = vi.hoisted(() => ({ open: null as string | null, calls: [] as GuideCall[] }));
vi.mock('../apps/web/src/settings/secrets', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/web/src/settings/secrets')>()), getSecret: async (id: string) => secrets.keys[id] ?? null,
}));
vi.mock('../apps/web/src/settings/meter', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/web/src/settings/meter')>()), countRequest: () => undefined, countExport: () => undefined,
}));
vi.mock('../apps/web/src/media/ingest', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/web/src/media/ingest')>()),
  uploadToProject: async (_store: unknown, _projectId: string, files: File[]) => ({ assets: files.map((f, i) => ({ id: `asset-${i + 1}`, name: f.name, type: 'image' })), failed: [], preparing: [] }),
}));
vi.mock('../apps/web/src/export/pipeline', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/web/src/export/pipeline')>()), runExport: runs.run,
}));
vi.mock('../apps/web/src/mg/index', () => ({ createMotionGraphicRenderer: () => ({ compile: async () => undefined, render: async () => undefined, dispose: () => undefined }) }));
vi.mock('../apps/web/src/agent/guides/tools', async importOriginal => {
  const real = await importOriginal<typeof import('../apps/web/src/agent/guides/tools')>();
  return { ...real, guideTool: async (tool: string, input: Record<string, unknown>, ctx?: Parameters<typeof real.guideTool>[2]) => {
    const { projectStore } = await import('../apps/web/src/store/database');
    const context = ctx ?? { store: projectStore, projectId: guides.open, channel: 'mcp' as const };
    guides.calls.push({ tool, channel: context.channel, projectId: context.projectId });
    return real.guideTool(tool, input, context);
  } };
});

import { TOOLS } from '../apps/helper/src/schemas';
import type { Call } from '../apps/web/src/agent/executor';
import type { ExportDeps } from '../apps/web/src/agent/export';
import { AgentLink } from '../apps/web/src/agent/link';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import { clearMemory, listMemory, setMemoryEnabled, writeMemory } from '../apps/web/src/agent/workspace/memory';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { runTurn, type ToolExecutor } from '../apps/web/src/chat/loop';
import type { ChatMessage } from '../apps/web/src/chat/provider';
import { sendTurn } from '../apps/web/src/chat/session';
import { createChatStore } from '../apps/web/src/chat/store';
import { CHAT_TOOLS, checkInput } from '../apps/web/src/chat/tools';
import { startExport } from '../apps/web/src/export';
import type { Connection } from '../apps/web/src/settings/providers';
import { projectStore } from '../apps/web/src/store/database';
import { createEditor } from '../apps/web/src/timeline/harness';
import type { Runtime } from '../apps/web/src/timeline/runtime';
import { build, fixture, mkItem, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
type Input = Record<string, unknown>;
/** The 64 tools of the reference inventory: 49 run in the browser, 15 on its server. */
const NAMES = [
  'addCaptions', 'addExternalToProject', 'addLayout', 'addMedia', 'addMotionGraphic', 'addShape', 'addText', 'applyPreset', 'applyTransition', 'captureFrame', 'changeTrack',
  'cloneItem', 'consolidateTracks', 'context', 'createMask', 'deleteItems', 'editAllCaptionStyles', 'editLayout', 'editMaskProperties', 'editMotionGraphic', 'editProperties',
  'exportProject', 'fonts', 'getEffectDetails', 'importFromAllowedDir', 'listAllowedDir', 'listCaptionTemplates', 'listEffects', 'manageTrack', 'manageTrackGroup', 'moveItem',
  'previewSmartMask', 'removeBackground', 'removeMask', 'reorderItems', 'resizeCanvas', 'setTimeRemap', 'slipItem', 'splitItem', 'syncAndSwap', 'trackSmartMask', 'transformItem',
  'trimItem', 'viewItemDetails', 'viewMaskFrame', 'writeEffects', 'writeKeyframes', 'writeMaskPoints', 'writeShapePoints',
  'getAgentOverview', 'getHelpSection', 'searchHelpDocs', 'loadSkill', 'workspace', 'setStatus', 'viewProjectAssets', 'searchProjectAssets', 'searchUserLibrary',
  'viewReferenceVideo', 'viewReferenceFrame', 'searchExternalMedia', 'addAssetToProject', 'browsePresets', 'getExportStatus',
];
const LOCAL = ['getMotionGraphicCode', 'editMotionGraphicCode', 'searchStockMedia'];

const LOCAL_SERVER: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const CHAT_MODEL: { connection: Connection; model: string } = { connection: LOCAL_SERVER, model: 'scripted' };
const chatOn = (current: () => Runtime | undefined, storage = memoryStorage()) => createChatExecutor({ current, storage, ui: () => ({ selection: [], playheadMs: 0 }) });
const callOf = (toolName: string, input: Input, id = 'x1'): Call => ({ type: 'call', callId: id, executionKey: `chat:turn-1:${id}`, toolName, input, session: 'chat:conv-1' });
/** A scripted turn: the calls in one reply, then a closing text. */
const script = (...calls: [id: string, tool: string, input: Input][]) =>
  new ScriptedProvider([[...calls.flatMap(([id, tool, input]): Step[] => toolCall(id, tool, input)), stop('tool_calls')], [say('Done.'), stop('end')]]);
const turn = (provider: ScriptedProvider, executor: ToolExecutor, turnId = 'turn-1') => runTurn({
  model: CHAT_MODEL, provider, executor, tools: CHAT_TOOLS, conversationId: 'conv-1', turnId, messages: [{ role: 'user', text: 'Go.' }],
});
const resultOf = (messages: ChatMessage[], id: string): Any => messages.flatMap(m => m.role === 'tool' && m.id === id ? [m.result] : [])[0];

// ---- the three stock providers: pools of n hits, served in pages as each API does.
const pools = { photos: 0, splash: 0, videos: 0, sounds: 0 }, down = new Set<string>();
const pexelsPhoto = (n: number) => ({ id: n, alt: `Photo ${n}`, width: 4000, height: 3000, photographer: 'Ann', url: `https://www.pexels.com/photo/${n}`, src: { original: `https://images.pexels.com/${n}.jpg`, large: 'l', medium: 'm' } });
const unsplashPhoto = (n: number) => ({ id: `u${n}`, alt_description: `Splash ${n}`, width: 3000, height: 2000, user: { name: 'Bo' }, urls: { full: `https://images.unsplash.com/u${n}.jpg`, regular: 'r', small: 's' }, links: { html: 'h', download_location: 'd' } });
const pexelsVideo = (n: number) => ({ id: n, width: 1920, height: 1080, duration: 12, url: 'v', image: 'i', user: { name: 'Cy' }, video_files: [{ file_type: 'video/mp4', width: 1920, height: 1080, link: `https://videos.pexels.com/${n}.mp4` }] });
const sound = (n: number) => ({ id: n, name: `Sound ${n}`, duration: 2.5, username: 'Di', license: 'CC0', url: 's', tags: [], previews: { 'preview-hq-mp3': `https://cdn.freesound.org/${n}.mp3` } });
const pageOf = <T>(make: (n: number) => T, total: number, page: number, per: number) => Array.from({ length: Math.max(0, Math.min(per, total - (page - 1) * per)) }, (_, i) => make((page - 1) * per + i + 1));
const fetchMock = vi.fn(async (input: unknown): Promise<Any> => {
  const url = new URL(String(input)), page = Number(url.searchParams.get('page')), per = Number(url.searchParams.get('per_page') ?? url.searchParams.get('page_size'));
  const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body, blob: async () => new Blob([new Uint8Array(4)], { type: 'image/jpeg' }) });
  if (down.has(url.hostname)) return { ok: false, status: 500, json: async () => ({}) };
  const more = (total: number) => page * per < total;
  if (url.pathname === '/v1/search') return answer({ photos: pageOf(pexelsPhoto, pools.photos, page, per), ...(more(pools.photos) ? { next_page: 'n' } : {}) });
  if (url.pathname === '/v1/videos/search') return answer({ videos: pageOf(pexelsVideo, pools.videos, page, per), ...(more(pools.videos) ? { next_page: 'n' } : {}) });
  if (url.pathname === '/search/photos') return answer({ results: pageOf(unsplashPhoto, pools.splash, page, per), total_pages: Math.ceil(pools.splash / per) });
  if (url.pathname === '/apiv2/search/') return answer({ results: pageOf(sound, pools.sounds, page, per), next: more(pools.sounds) ? 'n' : null });
  if (url.hostname === 'images.pexels.com') return answer(null);
  throw new Error(`unexpected fetch ${url.origin}`);
});
const pagesAsked = () => fetchMock.mock.calls.map(([url]) => Number(new URL(String(url)).searchParams.get('page')));

beforeEach(async () => {
  useIds();
  secrets.keys = { 'stock:pexels': 'k1', 'stock:unsplash': 'k2', 'stock:freesound': 'k3' };
  Object.assign(pools, { photos: 12, splash: 7, videos: 23, sounds: 4 }); down.clear(); fetchMock.mockClear();
  guides.open = null; guides.calls = [];
  runs.run.mockReset().mockImplementation(() => new Promise(() => undefined)); // an export that never ends
  vi.stubGlobal('fetch', fetchMock);
  await clearMemory(projectStore); await setMemoryEnabled(true, projectStore);
});
afterEach(() => { resetIds(); vi.unstubAllGlobals(); });
afterAll(() => projectStore.close());

describe('the list and its handlers', () => {
  it('holds the 64 inventory names, manageMarkers, the three local tools and agentTodo once each, and no name twice', () => {
    const listed = CHAT_TOOLS.map(t => t.name);
    expect(NAMES).toHaveLength(64);
    expect([...NAMES, 'manageMarkers', ...LOCAL, 'agentTodo'].filter(name => listed.filter(n => n === name).length !== 1)).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
    for (const t of CHAT_TOOLS) expect(t, t.name).toMatchObject({ description: expect.stringMatching(/\S/), inputSchema: { type: 'object' } });
    expect(structuredClone(CHAT_TOOLS)).toEqual(CHAT_TOOLS); // plain data: a request is cloned
  });

  it('workspace tells the chat where notes of earlier conversations are; the served description stays as it was', () => {
    const served = TOOLS.find(t => t.name === 'workspace')!, own = CHAT_TOOLS.find(t => t.name === 'workspace')!;
    expect(own.description).toMatch(/earlier conversations/i);
    expect(own.description).toContain('memory/overview.md');
    expect(own.description.startsWith(served.description)).toBe(true);
    expect(served.description).not.toMatch(/earlier conversations/i);
    expect(own.inputSchema).toEqual(served.inputSchema);
  });

  it('every tool reaches a handler: no answer says the tool is unknown or not implemented', async () => {
    const editor = createEditor(fixture(), { options: { projectId: 'p1' } }), chat = chatOn(() => editor.runtime), unhandled: string[] = [];
    vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
    // context first: the gated tools answer a stale read before they reach their handler. exportProject has its own test below.
    for (const name of ['context', 'manageMarkers', ...LOCAL, ...NAMES].filter(n => n !== 'exportProject')) {
      const result: ToolResult = await chat.execute(callOf(name, name === 'searchHelpDocs' ? { query: '' } : {}, `h-${name}`)).catch(e => ({ success: false, error: String(e) }));
      if (['UNKNOWN_TOOL', 'NOT_IMPLEMENTED'].includes(String(result.code)) || /unknown tool/i.test(String(result.error))) unhandled.push(name);
    }
    expect(unhandled).toEqual([]);
  });

  it('exportProject starts one job; the same call again starts none; getExportStatus answers in the next turn', async () => {
    const editor = createEditor(fixture(), { options: { projectId: 'p1' } }), start = vi.fn<NonNullable<ExportDeps['start']>>(o => startExport(o));
    const options = { current: () => editor.runtime, storage: memoryStorage(), exportDeps: async () => ({ store: projectStore, start }) };
    const chat = createChatExecutor(options), calls: Call[] = [];
    const first = await turn(script(['e1', 'exportProject', { filename: 'Cut', format: 'mp4' }]), { execute: call => { calls.push(call); return chat.execute(call); } });
    expect(start).toHaveBeenCalledTimes(1);
    const started = resultOf(first.messages, 'e1');
    expect(started).toMatchObject({ success: true, status: 'started', renderId: expect.any(String) });
    expect(await chat.execute(calls[0])).toEqual(started);
    expect(start).toHaveBeenCalledTimes(1);
    const second = await turn(script(['s1', 'getExportStatus', { renderId: started.renderId }]), chat, 'turn-2');
    expect(resultOf(second.messages, 's1')).toMatchObject({ success: true, status: 'rendering' });
  });

  it('the code pair: view, one exact replacement as one undo entry, and the refusal of a text that is not there', async () => {
    const CODE = `export const Card = () => <AbsoluteFill style={{ backgroundColor: '#112233' }}><div style={{ color: '#fff' }}>Hello</div></AbsoluteFill>;`;
    const editor = createEditor(build({ tracks: [mkTrack('O1', 'overlay')], items: [mkItem('mg1', 'O1', 0, 5000, { type: 'motionGraphic', trim: { from: 0, to: 5000 }, sourceDuration: 5000,
      details: { name: 'Motion graphic', code: CODE }, metadata: { summary: 'A card.' } })] }), { options: { projectId: 'p1' } });
    const provider = script(['g1', 'getMotionGraphicCode', { itemId: 'mg1' }], ['p1', 'editMotionGraphicCode', { itemId: 'mg1', old_string: 'Hello', new_string: 'Welcome' }],
      ['p2', 'editMotionGraphicCode', { itemId: 'mg1', section: 'code', old_string: 'Goodbye', new_string: 'x' }]);
    const { messages, stop: end } = await turn(provider, chatOn(() => editor.runtime));
    expect(provider.requests[0].tools.map(t => t.name)).toEqual(expect.arrayContaining(['getMotionGraphicCode', 'editMotionGraphicCode']));
    expect(end).toBe('done');
    expect(JSON.stringify(resultOf(messages, 'g1'))).toContain('Hello');
    expect(resultOf(messages, 'p1')).toMatchObject({ success: true, replacedCount: 1 });
    expect(resultOf(messages, 'p2')).toMatchObject({ success: false, code: 'STRING_NOT_FOUND', error: 'String not found' });
    expect(editor.doc.items[0].details.code).toBe(CODE.replace('Hello', 'Welcome'));
    expect(editor.bus.undoStack).toHaveLength(1);
  });

  it('checks the input of the three local tools in the shape of the served ones', () => {
    const refused = (tool: string, input: Input, path: string, code: string) => {
      const refusal = checkInput(tool, input) as Any;
      expect(refusal, `${tool} ${path}`).toMatchObject({ success: false, code: 'INVALID_TOOL_INPUT', error: `Invalid input for ${tool}`, message: expect.any(String) });
      expect(refusal.details.errors).toContainEqual({ path, code, message: expect.any(String) });
    };
    refused('getMotionGraphicCode', {}, '$.itemId', 'REQUIRED');
    refused('editMotionGraphicCode', { itemId: 'mg1', old_string: 'a' }, '$.new_string', 'REQUIRED');
    refused('editMotionGraphicCode', { itemId: 'mg1', old_string: 'a', new_string: 'b', all: true }, '$.all', 'ADDITIONALPROPERTIES');
    refused('searchStockMedia', { query: 'sea', type: 'gif' }, '$.type', 'ENUM');
    refused('searchStockMedia', { query: 'sea', type: 'image', page: 0 }, '$.page', 'MINIMUM');
    expect(checkInput('getMotionGraphicCode', { itemId: 'mg1' })).toBeNull();
    expect(checkInput('editMotionGraphicCode', { itemId: 'mg1', section: 'code', old_string: 'a', new_string: '' })).toBeNull();
    expect(checkInput('searchStockMedia', { query: 'sea', type: 'video', page: 2, actionRequired: true })).toBeNull();
  });
});

describe('searchStockMedia', () => {
  const search = (input: Input, chat = chatOn(() => undefined)): Promise<Any> => chat.execute(callOf('searchStockMedia', input));
  const idsOf = (result: Any): string[] => result.results.map((r: Any) => r.candidateId);

  it('photos: 10 places per page over both providers, no hit twice and none skipped; no project and no ledger entry', async () => {
    const storage = memoryStorage(), chat = chatOn(() => undefined, storage), at = (page: number) => search({ query: 'sea', type: 'image', page }, chat);
    const first = await search({ query: 'sea', type: 'image' }, chat);
    expect(first).toMatchObject({ success: true, page: 1, hasNextPage: true, count: 10, partial: false, providersSucceeded: ['pexels', 'unsplash'] });
    expect(idsOf(first)).toEqual([1, 2, 3, 4, 5].flatMap(n => [`pexels-image-${n}`, `unsplash-image-u${n}`]));
    expect(first.results[0]).toEqual({ candidateId: 'pexels-image-1', provider: 'pexels', providerId: '1', type: 'image', name: 'Photo 1', duration: null, dimensions: '4000x3000' });
    expect(await at(1)).toEqual(first);
    const second = await at(2), third = await at(3);
    expect(second).toMatchObject({ page: 2, hasNextPage: true, count: 7 });
    expect(third).toMatchObject({ page: 3, hasNextPage: false, count: 2 });
    const all = [first, second, third].flatMap(idsOf);
    expect([...all].sort()).toEqual([...Array.from({ length: 12 }, (_, i) => `pexels-image-${i + 1}`), ...Array.from({ length: 7 }, (_, i) => `unsplash-image-u${i + 1}`)].sort());
    expect(storage.data.size).toBe(0);
  });

  it('videos and sounds: 10 per page out of provider pages of 15, with the duration and the dimensions', async () => {
    const pages: Any[] = [];
    for (const page of [1, 2, 3]) pages.push(await search({ query: 'sea', type: 'video', page }));
    expect(pages.map(p => p.count)).toEqual([10, 10, 3]);
    expect(pages.flatMap(idsOf)).toEqual(Array.from({ length: 23 }, (_, i) => `pexels-video-${i + 1}`));
    expect(pages.map(p => p.hasNextPage)).toEqual([true, true, false]);
    expect(pagesAsked()).toEqual([1, 1, 2, 2]); // page 2 (places 11 to 20) needs both provider pages
    expect(pages[0].results[0]).toMatchObject({ duration: '12.0s', dimensions: '1920x1080' });
    expect((await search({ query: 'sea', type: 'audio' })).results[0]).toMatchObject({ provider: 'freesound', name: 'Sound 1', duration: '2.5s', dimensions: null });
  });

  it('one provider down: a partial answer whose hits keep their places, so the next page repeats nothing', async () => {
    down.add('api.pexels.com');
    const first = await search({ query: 'sea', type: 'image' });
    expect(first).toMatchObject({ success: true, partial: true, providersSucceeded: ['unsplash'], providerErrors: [{ provider: 'pexels' }] });
    expect(idsOf(first)).toEqual([1, 2, 3, 4, 5].map(n => `unsplash-image-u${n}`));
    down.clear();
    expect(idsOf(await search({ query: 'sea', type: 'image', page: 2 }))).toEqual(['pexels-image-6', 'unsplash-image-u6', 'pexels-image-7', 'unsplash-image-u7', 'pexels-image-8', 'pexels-image-9', 'pexels-image-10']);
  });

  it('one provider down: the message says that the page may be incomplete and can be asked for again; a whole page does not', async () => {
    down.add('api.pexels.com');
    const page = await search({ query: 'sea', type: 'image', page: 2 });
    expect(page.message).toMatch(/may be incomplete.*again/);
    expect(page).toMatchObject({ partial: true, hasNextPage: false, count: 2 }); // Pexels has more, but nobody can say so
    down.clear();
    expect((await search({ query: 'sea', type: 'image', page: 2 })).message).not.toMatch(/incomplete/);
  });

  it('without a query or a type it is refused with the recorded text, before any request', async () => {
    for (const input of [{ type: 'image' }, { query: 'sea' }, {}, { query: '  ', type: 'image' }])
      expect(checkInput('searchStockMedia', input), JSON.stringify(input)).toMatchObject({ success: false, code: 'INVALID_TOOL_INPUT', message: 'query and type are required' });
    const { messages } = await turn(script(['s1', 'searchStockMedia', { type: 'image' }]), chatOn(() => undefined));
    expect(resultOf(messages, 's1')).toMatchObject({ message: 'query and type are required' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no key set up, or every provider down: the refusals of searchExternalMedia', async () => {
    const chat = chatOn(() => undefined), input = { query: 'sea', type: 'image' };
    secrets.keys = {};
    const noKey = await search(input, chat);
    expect(noKey).toMatchObject({ success: false, code: 'STOCK_PROVIDER_NOT_CONFIGURED' });
    expect(noKey).toEqual(await chat.execute(callOf('searchExternalMedia', input, 'x2')));
    secrets.keys = { 'stock:pexels': 'k1', 'stock:unsplash': 'k2' };
    down.add('api.pexels.com').add('api.unsplash.com');
    const failed = await search(input, chat);
    expect(failed).toMatchObject({ success: false, code: 'STOCK_SEARCH_FAILED', providersSucceeded: [] });
    expect(failed).toEqual(await chat.execute(callOf('searchExternalMedia', input, 'x3')));
  });

  it('actionRequired adds the step to offer the hits as clips with interact; without it there is no such step', async () => {
    const asked = await search({ query: 'sea', type: 'video', actionRequired: true });
    expect(asked.success).toBe(true);
    for (const word of ['interact', 'clips', 'externalId', 'candidateId']) expect(asked.nextStep).toContain(word);
    expect(await search({ query: 'sea', type: 'video' })).not.toHaveProperty('nextStep');
  });

  it('addExternalToProject takes a candidate id of any page', async () => {
    const project = await projectStore.create('Trip'), editor = createEditor(fixture(), { options: { projectId: project.id } }), chat = chatOn(() => editor.runtime);
    const found = await search({ query: 'sea', type: 'image', page: 2 }, chat);
    expect(found.success).toBe(true);
    const added: Any = await chat.execute(callOf('addExternalToProject', { items: [{ candidateId: found.results[0].candidateId, type: 'image' }] }, 'x2'));
    expect(added).toMatchObject({ success: true, added: [{ candidateId: 'pexels-image-6', source: 'pexels', type: 'image' }], failed: [] });
  });
});

describe('the guide tools in a chat turn', () => {
  const NOTE = 'The client wants blue titles.';
  const write = (text: string) => ({ command: 'write', path: 'memory/overview.md', text }), view = { command: 'view', path: 'memory/overview.md' };
  const opened = async () => { const { id } = await projectStore.create('Trip'); return { id, editor: createEditor(fixture(), { options: { projectId: id } }) }; };

  it('loadSkill, getAgentOverview and workspace answer in the chat form', async () => {
    const { id, editor } = await opened(), chat = chatOn(() => editor.runtime);
    guides.open = id;
    await writeMemory('overview.md', NOTE, projectStore);
    const { messages } = await turn(script(['l1', 'loadSkill', { skillName: 'transitions' }], ['w1', 'workspace', view], ['o1', 'getAgentOverview', {}]), chat);
    expect(resultOf(messages, 'l1')).toMatchObject({ success: true, content: expect.any(String) });
    expect(resultOf(messages, 'w1')).toMatchObject({ success: true, text: NOTE });
    expect(resultOf(messages, 'o1')).toMatchObject({ success: true });
    expect(guides.calls).toEqual(['loadSkill', 'workspace', 'getAgentOverview'].map(tool => ({ tool, channel: 'chat', projectId: id })));
  });

  it('after a project switch the running turn never works on the other project', async () => {
    const { id, editor } = await opened(), other = await projectStore.create('Other');
    let runtime: Runtime | undefined = editor.runtime;
    const chat = chatOn(() => runtime);
    // Switched during the call: it stays on the project it started on.
    const running = chat.execute(callOf('workspace', view, 'w1'));
    runtime = undefined; guides.open = other.id;
    await running;
    expect(guides.calls.map(c => c.projectId)).toEqual([id]);
    // Switched before the call: the chat gives its turn no runtime then, so there is no project to write in.
    expect(await chat.execute(callOf('workspace', write('wrong place'), 'w2'))).toMatchObject({ success: false, code: 'WORKSPACE_UNAVAILABLE' });
    expect(await listMemory(projectStore)).toEqual([]);
  });

  it('a workspace write runs once per call; a read is never answered from the ledger', async () => {
    const { editor } = await opened(), chat = chatOn(() => editor.runtime);
    const written: Any = await chat.execute(callOf('workspace', write(NOTE), 'w1'));
    expect(written).toMatchObject({ success: true, file: { version: 1 } });
    expect(await chat.execute(callOf('workspace', write(NOTE), 'w1'))).toEqual(written);
    expect((await listMemory(projectStore)).map(f => f.version)).toEqual([1]);
    expect(await chat.execute(callOf('workspace', view, 'r1'))).toMatchObject({ text: NOTE });
    await writeMemory('overview.md', 'Changed in Settings.', projectStore);
    expect(await chat.execute(callOf('workspace', view, 'r1'))).toMatchObject({ text: 'Changed in Settings.' });
  });

  it('a note of conversation 1 is read in conversation 2, whose first request holds nothing of conversation 1', async () => {
    const { id, editor } = await opened(), store = createChatStore(projectStore), executor = chatOn(() => editor.runtime);
    const send = (provider: ScriptedProvider, text: string) => sendTurn({ store, conversation: store.create(id), text, doc: () => editor.doc, model: CHAT_MODEL, provider, executor, tools: CHAT_TOOLS });
    const first = await send(script(['w1', 'workspace', write(NOTE)]), 'Remember the titles.');
    expect(resultOf(first.messages, 'w1')).toMatchObject({ success: true });
    const provider = script(['r1', 'workspace', view]), second = await send(provider, 'Which titles?');
    expect(provider.requests[0].messages).toEqual([{ role: 'user', text: 'Which titles?' }]);
    expect(JSON.stringify(provider.requests[0])).not.toContain(NOTE);
    expect(resultOf(second.messages, 'r1')).toMatchObject({ success: true, text: NOTE });
  });
});

it('a chat edit reaches the connected helper as stateChanged with the changed parts; a reading call sends nothing', async () => {
  const editor = createEditor(build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] }), { options: { projectId: 'p1' } }), chat = chatOn(() => editor.runtime);
  const sent: Any[] = [], link = new AgentLink();
  vi.stubGlobal('WebSocket', { OPEN: 1 });
  link.state = { ...link.state, status: 'connected' };
  link['ws'] = { readyState: 1, send: (m: string) => { sent.push(JSON.parse(m)); } } as unknown as WebSocket;
  link.executor.watcher['current'] = () => editor.runtime;
  link.executor.watcher.sync(); // the baseline, as the link takes it when it connects
  try {
    await turn(script(['c1', 'context', {}]), chat);
    expect(sent).toEqual([]);
    await turn(script(['d1', 'deleteItems', { itemIds: ['v1'] }]), chat, 'turn-2');
    expect(editor.doc.items).toEqual([]);
    expect(sent).toEqual([{ type: 'event', name: 'stateChanged', data: { parts: expect.arrayContaining(['items']) } }]);
  } finally { link.executor.watcher.stop(); }
});
