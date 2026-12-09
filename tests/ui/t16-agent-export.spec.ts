// SPDX-License-Identifier: AGPL-3.0-only
// T16 W16 agent export (plan B2, R15, R35): exportProject / getExportStatus first through the tab's own handler (agent/executor.ts),
// then through a real helper and MCP client (T18a's harness, as tests/ui/t18a-tools.spec.ts). Oracles: "contract oracle" = agent tool
// contracts exportProject / getExportStatus and items #36–40 (format mp4 | webm, resolution without 480p, default original,
// no bitrate / range input, {status, downloadUrl?, error?}); "Author, 14 Nov" = the settings an agent export takes: the call's, else the
// last-used ones of this page load, else original / mp4 / "export_<ms>" / 20 Mbps / whole timeline; "ffprobe ground truth" = the file
// behind downloadUrl read back by ffprobe; "stored G-13" = Xapp's getExportStatus results (RC 5.7 §2); "RC 5.7 §3" = an agent export runs
// the UI export's job: top bar and leave warning, no save picker, no success modal. The MCP notifications/message push on completion is
// T18's (OQ4, D53): not tested here.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHelper } from '../../apps/helper/src/helper';
import { newToken } from '../../apps/helper/src/store';
import { ffmpegAvailable, media } from '../media-fixtures';
import { skipTour } from './t02-support';
import { formatOf, imageDoc, setup, streams } from './t16a-support';
import { confirmCancel } from './t16-cancel-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source media');
test.setTimeout(180_000);
test.use({ viewport: { width: 1400, height: 900 } });
const LINK_KEY = 'cutframe:agent-link:v1';
const TITLE = 'Agent Cut';
type Body = Record<string, any>;

const cleanups: (() => unknown | Promise<unknown>)[] = [];
test.beforeEach(async ({ page }) => { await skipTour(page); });
test.afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

/** A 2 s, 30 fps, 160×90 image project titled TITLE, open in the editor. */
const project = (page: Page, ms = 2000) => setup(page, imageDoc(ms, 30), { img: media('pattern.png') }, TITLE);
const barOf = (page: Page) => page.getByRole('status', { name: 'Export progress' });
const successOf = (page: Page) => page.getByRole('dialog', { name: 'Rendering Success!' });
/** True while a leave-page handler asks to cancel the unload (as t16-runtime.spec.ts). */
const leaveGuarded = (page: Page) => page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
/** The tab's own handler (agent/executor.ts), as the in-app agent reaches it. */
const inTab = (page: Page) => (toolName: string, input: Record<string, unknown>, key = randomUUID()) => page.evaluate(async c => {
  const l = '/src/agent/link.ts', { agentLink } = await import(l);
  return agentLink.executor.execute({ type: 'call', callId: c.key, executionKey: `mcp:test:${c.key}`, toolName: c.toolName, input: c.input });
}, { toolName, input, key }) as Promise<Body>;

/** The file behind a downloadUrl (a blob URL of this tab), written to a temp file for ffprobe. */
async function download(page: Page, url: string) {
  const b64 = await page.evaluate(async u => {
    const bytes = new Uint8Array(await (await fetch(u)).arrayBuffer()); let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }, url);
  const dir = join(tmpdir(), 'cutframe-t16-agent'); mkdirSync(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.bin`); writeFileSync(file, Buffer.from(b64, 'base64'));
  return file;
}
/** The Library → Exports record of a render (every completed export writes one, T16 W5). */
const record = (page: Page, renderId: string) => page.evaluate(async id => {
  const s = '/src/store/database.ts', j = '/src/export/job.ts', { projectStore } = await import(s), { listExports } = await import(j);
  return (await listExports(projectStore)).find((r: { renderId: string }) => r.renderId === id) ?? null;
}, renderId);

/** Pairs the open tab with a fresh helper (token seeded, stored link, reload) and connects an MCP client over Streamable HTTP. */
async function connected(page: Page, projectId: string) {
  const configDir = mkdtempSync(join(tmpdir(), 't16-agent-'));
  const helper = await startHelper({ port: 0, log: () => {}, configDir, allowOrigins: [test.info().project.use.baseURL!] });
  cleanups.push(() => helper.close(), () => rmSync(configDir, { recursive: true, force: true }));
  const token = newToken(); helper.store.add(token);
  await page.evaluate(t => new Promise<void>(resolve => {
    const open = indexedDB.open('cutframe-agent', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onsuccess = () => { const db = open.result, tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(t, 'token'); tx.oncomplete = () => { db.close(); resolve(); }; };
  }), token);
  await page.addInitScript(({ key, port }) => { try { localStorage.setItem(key, JSON.stringify({ port, auto: true })); } catch { /* storage unavailable */ } }, { key: LINK_KEY, port: helper.port });
  await page.goto(`/project/${projectId}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  await expect(page.getByTestId('agent-link-badge')).toHaveAttribute('data-status', 'connected');
  const client = new Client({ name: 't16-agent', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${helper.port}/mcp`)));
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { type: string; text: string }[] };
    expect(r.content).toHaveLength(1); expect(r.content[0].type).toBe('text');
    return { isError: r.isError, body: JSON.parse(r.content[0].text) as Body };
  };
  return { client, call };
}
/** Polls getExportStatus through `status` until the export is no longer rendering; returns every body seen. */
async function poll(status: (renderId: string) => Promise<Body>, renderId: string) {
  const seen: Body[] = [];
  await expect.poll(async () => { const b = await status(renderId); seen.push(b); return b.status; }, { timeout: 120_000, intervals: [200] }).not.toBe('rendering');
  return seen;
}

test('in-tab handler: exportProject {} with no export yet in this page load renders the whole timeline as MP4 at the original size, named export_<ms>; getExportStatus ends completed with a downloadUrl, and the save picker is never called (contract oracle #36–40; Author, 14 Nov; RC 5.7 §3 / plan K2; ffprobe ground truth)', async ({ page }) => {
  await project(page); const execute = inTab(page);
  // RC 5.7 §3 / plan K2: an agent export never asks for a save file. A spy replaces the browser's picker (output.ts reads it at call time).
  await page.evaluate(() => { const w = window as unknown as { pickerCalls: number; showSaveFilePicker: () => Promise<never> }; w.pickerCalls = 0; w.showSaveFilePicker = async () => { w.pickerCalls++; throw new DOMException('spy', 'AbortError'); }; });
  const started = await execute('exportProject', {});
  // Stored G-13 M03: exactly 4 keys in this order, one fixed message; no warning while the tab is visible (RC 5.7).
  expect(started).toEqual({ success: true, renderId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/), status: 'started', message: expect.any(String) });
  expect(Object.keys(started)).toEqual(['success', 'renderId', 'status', 'message']);
  const seen = await poll(r => execute('getExportStatus', { renderId: r }), started.renderId), last = seen[seen.length - 1];
  const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d*[1-9])?\+00:00$/; // stored G-13: "+00:00", no trailing zeros
  for (const b of seen.slice(0, -1)) expect(b).toEqual({ success: true, status: 'rendering', downloadUrl: null, error: null, fileSizeBytes: null, durationSeconds: null, resolution: 'original', startedAt: expect.stringMatching(TIME), completedAt: null });
  expect(last).toEqual({ success: true, status: 'completed', downloadUrl: expect.stringMatching(/^blob:/), error: null, fileSizeBytes: expect.any(Number), durationSeconds: 2, resolution: '160x90', startedAt: expect.stringMatching(TIME), completedAt: expect.stringMatching(TIME) });
  const file = await download(page, last.downloadUrl), v = streams(file).find(s => s.codec_type === 'video');
  expect(formatOf(file).format_name).toContain('mp4');
  expect(v).toMatchObject({ codec_name: 'h264', width: 160, height: 90 });
  expect(Number(v.nb_frames)).toBe(60); // whole timeline: no range input (#38)
  expect(last.fileSizeBytes).toBe(Number(formatOf(file).size));
  const rec = await record(page, started.renderId); // Author, 14 Nov: no call value, no last-used one; never the project title (RC 5.7)
  expect(rec).toMatchObject({ filename: expect.stringMatching(/^export_\d+\.mp4$/), title: expect.stringMatching(/^export_\d+$/), frames: 60, width: 160, height: 90 });
  expect(rec.filename).toBe(`${rec.title}.mp4`); // the Library row's title is the file's base
  expect(await page.evaluate(() => (window as unknown as { pickerCalls: number }).pickerCalls)).toBe(0);
});

test('in-tab handler: the same execution key sent twice starts one export and answers the stored result (ledger, agent tool results A0.2)', async ({ page }) => {
  await project(page);
  const twice = await page.evaluate(async () => {
    const l = '/src/agent/link.ts', { agentLink } = await import(l), call = { type: 'call', callId: 'c1', executionKey: 'mcp:test:dup', toolName: 'exportProject', input: {} };
    const a = await agentLink.executor.execute(call), b = await agentLink.executor.execute(call);
    return { a, b };
  });
  expect(twice.b).toEqual(twice.a);
});

test('through the helper: exportProject {resolution 720p, filename} → renderId at once, polled getExportStatus over MCP ends completed; the file is 1280×720 H.264 named <filename>.mp4 (contract oracle; long-edge rule, ticket l.183; ffprobe ground truth)', async ({ page }) => {
  const { id } = await project(page), { call } = await connected(page, id);
  const started = await call('exportProject', { resolution: '720p', filename: 'clip' });
  expect(started.isError).toBeUndefined();
  expect(started.body).toEqual({ success: true, renderId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/), status: 'started', message: expect.any(String) });
  const seen = await poll(async r => (await call('getExportStatus', { renderId: r })).body, started.body.renderId), last = seen[seen.length - 1];
  expect(last).toMatchObject({ success: true, status: 'completed', downloadUrl: expect.stringMatching(/^blob:/), resolution: '1280x720' });
  const v = streams(await download(page, last.downloadUrl)).find(s => s.codec_type === 'video');
  expect(v).toMatchObject({ codec_name: 'h264', width: 1280, height: 720 });
  expect(await record(page, started.body.renderId)).toMatchObject({ filename: 'clip.mp4', title: 'clip' });
});

test('through the helper: format webm renders a WebM file (VP9 or AV1) (contract oracle #37; ticket l.182 beyond-parity WebM; ffprobe ground truth)', async ({ page }) => {
  const { id } = await project(page), { call } = await connected(page, id);
  const started = await call('exportProject', { format: 'webm' });
  expect(started.body).toMatchObject({ success: true, status: 'started' });
  const seen = await poll(async r => (await call('getExportStatus', { renderId: r })).body, started.body.renderId), last = seen[seen.length - 1];
  expect(last, JSON.stringify(last)).toMatchObject({ success: true, status: 'completed' });
  const file = await download(page, last.downloadUrl);
  expect(formatOf(file).format_name).toContain('webm');
  expect(['vp9', 'av1']).toContain(streams(file).find(s => s.codec_type === 'video').codec_name);
});

test('through the helper: refusals — 480p, a bitrate, a range and an unknown renderId (contract oracle #38, #40; results §4 rule 1 INVALID_TOOL_INPUT)', async ({ page }) => {
  const { id } = await project(page), { call } = await connected(page, id);
  for (const [args, path, code] of [[{ resolution: '480p' }, '$.resolution', 'ENUM'], [{ format: 'mov' }, '$.format', 'ENUM'], [{ bitrate: 20 }, '$.bitrate', 'ADDITIONALPROPERTIES'], [{ startSeconds: 0 }, '$.startSeconds', 'ADDITIONALPROPERTIES']] as const) {
    const r = await call('exportProject', args);
    expect(r.isError).toBe(true);
    expect(r.body).toMatchObject({ success: false, code: 'INVALID_TOOL_INPUT', details: { errors: [expect.objectContaining({ path, code })] } });
  }
  const unknown = await call('getExportStatus', { renderId: 'render_none' });
  expect(unknown.isError).toBe(true);
  expect(unknown.body).toEqual({ success: false, error: 'Unknown renderId', code: 'NOT_FOUND' }); // stored G-13 text; the code is TR rule 2
  expect((await call('getExportStatus', { renderId: 'not-a-uuid' })).body).toEqual({ success: false, error: 'Unknown renderId', code: 'NOT_FOUND' }); // one text for every id
});

test('RC 5.7 §3: an agent-started export shows the top bar ("Exporting N %", Cancel) and arms the leave-page warning; cancelling it ends it failed with "Export cancelled" for the agent', async ({ page }) => {
  await project(page, 60_000); const execute = inTab(page);
  expect(await leaveGuarded(page)).toBe(false); // baseline
  const started = await execute('exportProject', {});
  expect(started).toMatchObject({ success: true, status: 'started' });
  await expect(barOf(page)).toBeVisible(); await expect(page.getByTestId('export-progress')).toHaveText(/^Exporting \d+ %$/);
  expect(await leaveGuarded(page)).toBe(true);
  await expect(barOf(page).getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  // The top bar's Cancel gets a confirm step (another agent builds it); this case cancels the job the way that Cancel ends it.
  await page.evaluate(async id => { const x = '/src/export/index.ts', { cancelExport } = await import(x); cancelExport(id); }, started.renderId);
  await expect(barOf(page)).toHaveCount(0);
  expect(await leaveGuarded(page)).toBe(false); // removed once the job ends
  const seen = await poll(r => execute('getExportStatus', { renderId: r }), started.renderId);
  expect(seen[seen.length - 1]).toMatchObject({ success: true, status: 'failed', error: 'Export cancelled', downloadUrl: null });
});

test('RC 5.7 §3: an agent export that completes opens no "Rendering Success!" modal; the top bar and the leave warning are gone', async ({ page }) => {
  await project(page); const execute = inTab(page);
  const started = await execute('exportProject', {});
  const seen = await poll(r => execute('getExportStatus', { renderId: r }), started.renderId);
  expect(seen[seen.length - 1]).toMatchObject({ success: true, status: 'completed' });
  await expect(barOf(page)).toHaveCount(0);
  await page.waitForTimeout(500); await expect(successOf(page)).toHaveCount(0);
  expect(await leaveGuarded(page)).toBe(false);
});

test('Author, 14 Nov point 4: a UI export with a time range, then an agent export that gives no settings, uses the same range and resolution (last used in this page load)', async ({ page }) => {
  await project(page); const execute = inTab(page);
  const dialog = page.getByRole('dialog', { name: 'Export Video' });
  await page.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Resolution' }).selectOption('720p');
  await dialog.getByRole('slider', { name: 'Range end' }).focus(); await page.keyboard.press('PageDown'); // 2 s → 1 s
  await expect(dialog.getByTestId('range-end')).toHaveText('0:01.0');
  await dialog.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialog).toHaveCount(0);
  await expect(successOf(page)).toBeVisible({ timeout: 60_000 }); await successOf(page).getByRole('button', { name: 'Close', exact: true }).click();
  const started = await execute('exportProject', {});
  const seen = await poll(r => execute('getExportStatus', { renderId: r }), started.renderId), last = seen[seen.length - 1];
  expect(last).toMatchObject({ status: 'completed', resolution: '1280x720' });
  const v = streams(await download(page, last.downloadUrl)).find(s => s.codec_type === 'video');
  expect(Number(v.nb_frames)).toBe(30); // 0–1 s at 30 fps: the dialog's range, not the whole 2 s timeline
  expect(await record(page, started.renderId)).toMatchObject({ frames: 30, width: 1280, height: 720 });
});

test('RC 5.7: with the tab hidden when exportProject returns, the result has a 5th key, warning; getExportStatus never has one', async ({ page }) => {
  await project(page); const execute = inTab(page);
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }));
  const started = await execute('exportProject', {});
  expect(Object.keys(started)).toEqual(['success', 'renderId', 'status', 'message', 'warning']);
  expect(started.warning).toMatch(/background/);
  const seen = await poll(r => execute('getExportStatus', { renderId: r }), started.renderId);
  for (const b of seen) expect(b).not.toHaveProperty('warning');
});

// Needs W16 fix: USER_CANCELLED row error text 'Export cancelled' (agent/export.ts exportStatus; lane C applies it). WRITTEN, NOT RUN.
test('RC 5.7 §3 / lane A ruling 14 Nov: cancelling an agent export from the top bar (Cancel → confirm → Cancel export) ends it failed with "Export cancelled" for the agent', async ({ page }) => {
  await project(page, 60_000); const execute = inTab(page);
  const started = await execute('exportProject', {});
  expect(started).toMatchObject({ success: true, status: 'started' });
  await expect(barOf(page)).toBeVisible();
  await barOf(page).getByRole('button', { name: 'Cancel', exact: true }).click(); await confirmCancel(page);
  await expect(barOf(page)).toHaveCount(0); expect(await leaveGuarded(page)).toBe(false);
  const seen = await poll(r => execute('getExportStatus', { renderId: r }), started.renderId);
  expect(seen[seen.length - 1]).toMatchObject({ success: true, status: 'failed', error: 'Export cancelled', downloadUrl: null });
});
