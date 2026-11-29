// SPDX-License-Identifier: AGPL-3.0-only
// T18 helper side: MCP `notifications/message` from the tab (the `logging` capability, session targeting, logging/setLevel),
// LONG_TOOLS against the 60 s tool time-out, read-only per call through the helper's mutating queue, the chat-only pair over
// MCP, and the two T18a review round 2 pairing items. Every test starts its own helper on a free port and temporary config.
// Oracles: agent tool contracts §3g item 39 (export completion is also pushed as `notifications/message`: T18 needs
// server-to-client notifications), §3a item 3 (read-only per call), §4 (getMotionGraphicCode / editMotionGraphicCode are
// chat-only, absent from the MCP catalogue), §3i item 57 / §2 importFromAllowedDir ("new asset ids, once their rows exist":
// an ingest has no upper bound), §2 addExternalToProject; results §4 rule 5 (mutating calls of one project one at a time,
// read-only calls may run in parallel); tickets T18 ("read-only is decided per call", "server-to-client notifications");
// T18a notes, "Review round 2 non-blocking items" (a) count a miss only while a code is waiting, (b) one terminal line per
// tab offer (owner T18). The notification defaults (level, logger) are U2's until lane R's G4, so they are read from
// NOTIFY_DEFAULTS, not written out. Raw ws tabs as in t18a-calls / t12-helper.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { DEFAULT_TOOL_TIMEOUT_MS, startHelper } from '../apps/helper/src/helper';
import type { Helper } from '../apps/helper/src/helper';
import { newToken } from '../apps/helper/src/store';
import { CHAT_ONLY, JOB_TOOLS, LONG_TOOLS, NOTIFY_DEFAULTS, NOTIFY_EVENT, PROTOCOL, TIMEOUT_ERROR } from '../apps/web/src/agent/protocol';

const ORIGIN = 'http://127.0.0.1:4173';
const OFFER_LINE = 'An editor tab is waiting to pair: type the 6-digit code the editor shows, then Enter.';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 't18-helper-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
async function start(options: Parameters<typeof startHelper>[0] = {}) {
  const lines: string[] = [];
  const helper: Helper = await startHelper({ port: 0, log: l => lines.push(l), configDir: tmp(), ...options });
  cleanups.push(() => helper.close());
  return { helper, lines };
}

/** A raw tab: a ws client with an ordered inbox. */
class RawTab {
  inbox: any[] = [];
  private wake?: () => void;
  private constructor(readonly ws: WebSocket) {
    ws.on('message', d => { this.inbox.push(JSON.parse(String(d))); this.wake?.(); });
    ws.on('error', () => {});
  }
  static async open(port: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/tab`, { origin: ORIGIN });
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    cleanups.push(() => ws.terminate());
    return new RawTab(ws);
  }
  send(m: unknown) { this.ws.send(JSON.stringify(m)); }
  async next(type?: string, ms = 10_000): Promise<any> {
    const end = Date.now() + ms;
    while (!this.inbox.length) {
      if (Date.now() > end) throw new Error(`no ${type ?? 'message'} within ${ms} ms`);
      await new Promise<void>(resolve => { this.wake = resolve; setTimeout(resolve, 20); });
    }
    const m = this.inbox.shift();
    if (type) expect(m.type, JSON.stringify(m)).toBe(type);
    return m;
  }
  /** Every call that has reached this tab so far, in order (other messages are kept). */
  calls() { const c = this.inbox.filter(m => m.type === 'call'); this.inbox = this.inbox.filter(m => m.type !== 'call'); return c; }
  answer(callId: string, result: unknown) { this.send({ type: 'result', callId, result }); }
  notify(data: unknown) { this.send({ type: 'event', name: NOTIFY_EVENT, data }); }
}
/** A tab paired by seeding the token file; returns it after its hello ack. */
async function pairedTab(helper: Helper, tabId = 'tab-a', extra: Record<string, unknown> = {}) {
  const token = newToken();
  helper.store.add(token, tabId);
  const tab = await RawTab.open(helper.port);
  tab.send({ type: 'hello', protocol: PROTOCOL, projectId: 'p1', tabId, token, ...extra });
  return tab;
}
async function activeTab(helper: Helper) {
  const tab = await pairedTab(helper);
  expect(await tab.next('hello')).toMatchObject({ paired: true, active: true });
  return tab;
}
async function mcpClient(helper: Helper) {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${helper.port}/mcp`));
  const client = new Client({ name: 't18', version: '0' });
  const notes: any[] = [];
  client.setNotificationHandler(LoggingMessageNotificationSchema, n => { notes.push(n.params); });
  await client.connect(transport);
  cleanups.push(() => client.close());
  // A notification outside any request travels on the client's standalone SSE stream, which opens after initialize: wait for it.
  await client.ping(); await sleep(150);
  return { client, transport, notes };
}
const until = async (check: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await sleep(20); } };

describe('t18 helper: notifications/message (contracts §3g item 39)', () => {
  it('the server declares the logging capability', async () => {
    const { helper } = await start();
    const { client } = await mcpClient(helper);
    expect(client.getServerCapabilities()).toMatchObject({ logging: {} });
  });

  it('a notice with no sessions reaches every MCP session, with the default level and logger', async () => {
    const { helper } = await start();
    const tab = await activeTab(helper);
    const a = await mcpClient(helper), b = await mcpClient(helper);
    tab.notify({ data: { renderId: 'r1', status: 'completed' } });
    await until(() => a.notes.length > 0 && b.notes.length > 0);
    for (const n of [a.notes, b.notes]) expect(n).toEqual([{ level: NOTIFY_DEFAULTS.level, logger: NOTIFY_DEFAULTS.logger, data: { renderId: 'r1', status: 'completed' } }]);
  });

  it('`sessions` names the MCP sessions that get it; level and logger pass through', async () => {
    const { helper } = await start();
    const tab = await activeTab(helper);
    const a = await mcpClient(helper), b = await mcpClient(helper);
    expect(a.transport.sessionId).toBeTruthy();
    tab.notify({ sessions: [a.transport.sessionId], level: 'warning', logger: 'export', data: 'only a' });
    await until(() => a.notes.length > 0);
    await sleep(150);
    expect(a.notes).toEqual([{ level: 'warning', logger: 'export', data: 'only a' }]);
    expect(b.notes).toEqual([]);
  });

  it('an unknown level falls back to the default; a notice without data is dropped', async () => {
    const { helper } = await start();
    const tab = await activeTab(helper);
    const a = await mcpClient(helper);
    tab.notify({ level: 'loud' });
    tab.notify({ level: 'loud', data: 1 });
    await until(() => a.notes.length > 0);
    await sleep(150);
    expect(a.notes).toEqual([{ level: NOTIFY_DEFAULTS.level, logger: NOTIFY_DEFAULTS.logger, data: 1 }]);
  });

  it('logging/setLevel is honoured per session', async () => {
    const { helper } = await start();
    const tab = await activeTab(helper);
    const a = await mcpClient(helper), b = await mcpClient(helper);
    await a.client.setLoggingLevel('error');
    tab.notify({ level: 'info', data: 'info' });
    tab.notify({ level: 'error', data: 'error' });
    await until(() => a.notes.length > 0 && b.notes.length > 1);
    await sleep(150);
    expect(a.notes.map(n => n.data)).toEqual(['error']);
    expect(b.notes.map(n => n.data)).toEqual(['info', 'error']);
  });

  it('a notice from a tab that is not the active one is dropped', async () => {
    const { helper } = await start();
    await activeTab(helper);
    const other = await pairedTab(helper, 'tab-b'); // no takeover: TAB_ACTIVE_ELSEWHERE, tab-a stays active
    await other.next();
    const a = await mcpClient(helper);
    other.notify({ data: 'from b' });
    await sleep(200);
    expect(a.notes).toEqual([]);
  });
});

describe('t18 helper: LONG_TOOLS against the tool time-out', () => {
  it('the tool time-out is 60 s; LONG_TOOLS holds the mask jobs and the two ingests', () => {
    expect(DEFAULT_TOOL_TIMEOUT_MS).toBe(60_000);
    for (const name of ['trackSmartMask', 'removeBackground', 'importFromAllowedDir', 'addExternalToProject']) expect(LONG_TOOLS.has(name), name).toBe(true);
  });

  // T18 (C8 assertion-only edit): review r1 F4 (lane G ruling, ticket l.293): the ingests keep the time-out exemption but run in the mutating chain;
  // only JOB_TOOLS (the mask jobs) bypass it.
  it('JOB_TOOLS is exactly the 2 mask jobs; LONG_TOOLS keeps its 4 names', () => {
    expect([...JOB_TOOLS].sort()).toEqual(['removeBackground', 'trackSmartMask']);
    expect(LONG_TOOLS.size).toBe(4);
  });

  // T18 r2 N3 (a) (C8: lane A 23:31 allows it, every assertion, expected value and sleep unchanged): toolTimeoutMs 300 → 500, so the
  // ingest's new queue clock (receipt + toolTimeoutMs) keeps a wide margin over its ~200 ms wait behind moveItem; sleep(700) still outlasts it.
  for (const [tool, input] of [['importFromAllowedDir', { paths: ['Footage/a.mp4'] }], ['addExternalToProject', { items: [{ candidateId: 'pexels:1', type: 'video' }] }]] as const)
    it(`${tool} waits in the chain behind an unanswered moveItem, then outlasts the 500 ms tool time-out`, async () => {
      const { helper } = await start({ toolTimeoutMs: 500 });
      const tab = await activeTab(helper);
      const move = helper.call('moveItem', { itemId: 'v1', by: 1 }, 's');
      await until(() => tab.inbox.some(m => m.type === 'call'));
      const [moveCall] = tab.calls();
      const long = helper.call(tool, input, 's');
      await sleep(200);
      expect(tab.calls()).toEqual([]); // held behind moveItem
      tab.answer(moveCall.callId, { success: true });
      await expect(move).resolves.toMatchObject({ success: true });
      await until(() => tab.inbox.some(m => m.type === 'call'));
      const [longCall] = tab.calls();
      expect(longCall).toMatchObject({ toolName: tool, input });
      let settled = false;
      long.then(() => { settled = true; });
      await sleep(700); // well past the 500 ms tool time-out
      expect(settled).toBe(false);
      tab.answer(longCall.callId, { success: true, data: { agentIds: ['video_9'] } });
      await expect(long).resolves.toEqual({ success: true, data: { agentIds: ['video_9'] } });
    });

  // T18 r2 N3 (a): TOOL_TIMEOUT and its clocks are ours (error codes l.19; RC 10.7 G6: the MCP per-tool limit is not stored [N]);
  // ruling P2 / lane A 23:31: a queue clock of toolTimeoutMs runs from the helper's receipt of a mutating call and stops at transmit;
  // the transmit clock is today's (helper.ts:197), a fresh toolTimeoutMs. Closest Xapp fact (lane R RC 17.1, chat path): a call
  // the server timed out while queued is skipped and never runs.
  const INGEST = { paths: ['Footage/a.mp4'] };
  it('N3 (a)(i): a moveItem queued behind an unanswered importFromAllowedDir is TOOL_TIMEOUT at receipt + toolTimeoutMs, operationMayHaveRun false, and is never sent', async () => {
    const { helper } = await start({ toolTimeoutMs: 300 });
    const tab = await activeTab(helper);
    const ingest = helper.call('importFromAllowedDir', INGEST, 's');
    await until(() => tab.inbox.some(m => m.type === 'call'));
    const [ingestCall] = tab.calls();
    const t0 = Date.now();
    const move = helper.call('moveItem', { itemId: 'v1', by: 1 }, 's');
    const r = await Promise.race([move, sleep(1500).then(() => 'still queued after 1500 ms')]); // today: no clock runs before transmit
    const elapsed = Date.now() - t0;
    expect(r).toEqual({ success: false, code: 'TOOL_TIMEOUT', error: TIMEOUT_ERROR, operationMayHaveRun: false });
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(1000);
    tab.answer(ingestCall.callId, { success: true, data: { agentIds: ['video_9'] } });
    await expect(ingest).resolves.toEqual({ success: true, data: { agentIds: ['video_9'] } });
    await sleep(300);
    expect(tab.calls()).toEqual([]); // skipped when its turn came
  });
  // Guard against variant (b) (one budget from receipt): green today and after.
  it('N3 (a)(ii): a queued moveItem transmitted before its queue clock expires gets a fresh toolTimeoutMs from transmit, operationMayHaveRun true', async () => {
    const { helper } = await start({ toolTimeoutMs: 500 });
    const tab = await activeTab(helper);
    const ingest = helper.call('importFromAllowedDir', INGEST, 's');
    await until(() => tab.inbox.some(m => m.type === 'call'));
    const [ingestCall] = tab.calls();
    const t0 = Date.now();
    let settledAt = 0;
    const move = helper.call('moveItem', { itemId: 'v1', by: 1 }, 's');
    void move.then(() => { settledAt = Date.now(); });
    await sleep(250);
    tab.answer(ingestCall.callId, { success: true, data: { agentIds: ['video_9'] } });
    await expect(ingest).resolves.toEqual({ success: true, data: { agentIds: ['video_9'] } });
    await until(() => tab.inbox.some(m => m.type === 'call'));
    const sentAt = Date.now();
    expect(tab.calls()).toMatchObject([{ toolName: 'moveItem', input: { itemId: 'v1', by: 1 } }]);
    expect(await move).toEqual({ success: false, code: 'TOOL_TIMEOUT', error: TIMEOUT_ERROR, operationMayHaveRun: true }); // the tab stays silent
    expect(settledAt - sentAt).toBeGreaterThanOrEqual(450); // a full budget from transmit (sentAt is read up to one 20 ms poll late)
    expect(settledAt - t0).toBeGreaterThanOrEqual(700); // not receipt + 500
  });
});

describe('t18 helper: read-only per call skips the mutating queue (results §4 rule 5)', () => {
  it('editMotionGraphic view reaches the tab while a mutating call is outstanding; patchCode waits for it', async () => {
    const { helper } = await start();
    const tab = await activeTab(helper);
    const move = helper.call('moveItem', { itemId: 'v1', by: 1 }, 's');
    await until(() => tab.inbox.some(m => m.type === 'call'));
    const [moveCall] = tab.calls();
    const view = helper.call('editMotionGraphic', { itemId: 'm1' }, 's');
    await until(() => tab.inbox.some(m => m.type === 'call'));
    const [viewCall] = tab.calls();
    expect(viewCall).toMatchObject({ toolName: 'editMotionGraphic', input: { itemId: 'm1' } });
    const patch = helper.call('editMotionGraphic', { itemId: 'm1', action: 'patchCode', patches: [{ old_string: 'a', new_string: 'b' }] }, 's');
    await sleep(150);
    expect(tab.calls()).toEqual([]); // held behind moveItem
    tab.answer(viewCall.callId, { success: true });
    await expect(view).resolves.toMatchObject({ success: true });
    tab.answer(moveCall.callId, { success: true });
    await until(() => tab.inbox.some(m => m.type === 'call'));
    const [patchCall] = tab.calls();
    expect(patchCall).toMatchObject({ toolName: 'editMotionGraphic', input: { action: 'patchCode' } });
    tab.answer(patchCall.callId, { success: true });
    await expect(patch).resolves.toMatchObject({ success: true });
    await expect(move).resolves.toMatchObject({ success: true });
  });

  it('a read-only group tool reaches the tab while a mutating group call (setStatus) is outstanding', async () => {
    const { helper } = await start();
    const tab = await activeTab(helper);
    const status = helper.call('setStatus', { label: 'x' }, 's');
    await until(() => tab.inbox.some(m => m.type === 'call'));
    const [statusCall] = tab.calls();
    const read = helper.call('listEffects', {}, 's');
    await until(() => tab.inbox.some(m => m.type === 'call'));
    const [readCall] = tab.calls();
    expect(readCall.toolName).toBe('listEffects');
    tab.answer(readCall.callId, { success: true });
    tab.answer(statusCall.callId, { success: true });
    await expect(Promise.all([status, read])).resolves.toEqual([{ success: true }, { success: true }]);
  });
});

describe('t18 helper: the chat-only pair over MCP (contracts §4)', () => {
  it('tools/list never lists them, and a call is UNKNOWN_TOOL before any schema check', async () => {
    const { helper } = await start();
    const { client } = await mcpClient(helper);
    const names = (await client.listTools()).tools.map(t => t.name);
    for (const name of CHAT_ONLY) {
      expect(names, name).not.toContain(name);
      const r = await client.callTool({ name, arguments: { itemId: 'm1' } });
      expect(r.isError, name).toBe(true);
      expect(JSON.parse((r.content as any)[0].text), name).toEqual({ success: false, error: `Unknown tool '${name}'`, code: 'UNKNOWN_TOOL' });
    }
  });
});

describe('t18 helper: pairing, T18a review round 2 items', () => {
  it('(a) wrong codes while no code waits answer PAIRING_CODE_INVALID and do not count: no lock, a new code still pairs', async () => {
    const { helper } = await start({ codeTtlMs: 50 });
    const tab = await RawTab.open(helper.port);
    tab.send({ type: 'hello', protocol: PROTOCOL, projectId: 'p1', tabId: 'tab-a' });
    await tab.next('hello');
    await sleep(120); // the start-up code has expired
    expect(helper.pairing).toBe(false);
    for (let n = 0; n < 8; n++) { tab.send({ type: 'pair', code: '000000' }); expect(await tab.next('error'), `miss ${n + 1}`).toMatchObject({ code: 'PAIRING_CODE_INVALID' }); }
    expect(helper.locked).toBe(false);
    const code = helper.newCode();
    tab.send({ type: 'pair', code });
    await tab.next('paired');
  });

  it('(a) misses while a code waits still count: the fifth locks pairing', async () => {
    const { helper } = await start();
    const tab = await RawTab.open(helper.port);
    tab.send({ type: 'hello', protocol: PROTOCOL, projectId: 'p1', tabId: 'tab-a' });
    await tab.next('hello');
    const wrong = helper.pairingCode === '000000' ? '111111' : '000000';
    for (let n = 0; n < 4; n++) { tab.send({ type: 'pair', code: wrong }); expect(await tab.next('error')).toMatchObject({ code: 'PAIRING_CODE_INVALID' }); }
    tab.send({ type: 'pair', code: wrong });
    expect(await tab.next('error')).toMatchObject({ code: 'PAIRING_LOCKED' });
    expect(helper.locked).toBe(true);
  });

  it('(b) repeated offers from one tab log one line while its offer lives; after it expires the next offer logs again', async () => {
    const { helper, lines } = await start({ codeTtlMs: 300 });
    const tab = await RawTab.open(helper.port);
    tab.send({ type: 'hello', protocol: PROTOCOL, projectId: 'p1', tabId: 'tab-a' });
    await tab.next('hello');
    for (let n = 0; n < 5; n++) tab.send({ type: 'pair', code: String(424240 + n), offer: true });
    await sleep(150);
    expect(lines.filter(l => l === OFFER_LINE)).toHaveLength(1);
    await sleep(300); // the last offer has expired
    tab.send({ type: 'pair', code: '515151', offer: true });
    await until(() => lines.filter(l => l === OFFER_LINE).length === 2);
  });

  it('(b) a second tab\'s offer gets its own line', async () => {
    const { helper, lines } = await start();
    for (const tabId of ['tab-a', 'tab-b']) {
      const tab = await RawTab.open(helper.port);
      tab.send({ type: 'hello', protocol: PROTOCOL, projectId: 'p1', tabId });
      await tab.next('hello');
      tab.send({ type: 'pair', code: tabId === 'tab-a' ? '424242' : '434343', offer: true });
    }
    await until(() => lines.filter(l => l === OFFER_LINE).length === 2);
  });
});
