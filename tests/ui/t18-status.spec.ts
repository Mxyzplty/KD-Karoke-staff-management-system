// SPDX-License-Identifier: AGPL-3.0-only
// T18 setStatus line and the shell agent badge in Chromium (test writer TB). Oracles: contracts §2 setStatus (one status line;
// each call replaces it; `done` marks the work finished and the line clears soon after), §3h item 46, results §2 setStatus
// (UI state only; RC 10.4 C3: Xapp's {success, ui:{event:'STATUS', payload:{source:'agent', label, detail|null, done}}}), and the
// T18a request R1 (the shell's agent badge
// wired to agent/link.ts: data-status follows the link). The clear delay is ours (reads.ts STATUS_DONE_MS, 4 s).
// Pattern from tests/ui/t18a-tools.spec.ts: a real helper, a paired tab, a real MCP client.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHelper } from '../../apps/helper/src/helper';
import { newToken } from '../../apps/helper/src/store';
import { createProject, guard, richDoc, skipTour } from './t02-support';

test.use({ viewport: { width: 1400, height: 900 } });
const LINK_KEY = 'cutframe:agent-link:v1';

const cleanups: (() => unknown | Promise<unknown>)[] = [];
const leaks = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => { leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => {
  while (cleanups.length) await cleanups.pop()!();
  expect(leaks.get(page), 'requests that left localhost').toEqual([]);
});

/** A paired tab on a fresh project, linked to a fresh helper, plus an MCP client on that helper. */
async function connected(page: Page) {
  const configDir = mkdtempSync(join(tmpdir(), 't18-status-'));
  const helper = await startHelper({ port: 0, log: () => {}, configDir, allowOrigins: [test.info().project.use.baseURL!] });
  cleanups.push(() => helper.close(), () => rmSync(configDir, { recursive: true, force: true }));
  const projectId = await createProject(page, richDoc(), 'T18 status');
  const token = newToken(); helper.store.add(token);
  await page.evaluate(t => new Promise<void>(resolve => {
    const open = indexedDB.open('cutframe-agent', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onsuccess = () => { const db = open.result, tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(t, 'token'); tx.oncomplete = () => { db.close(); resolve(); }; };
  }), token);
  await page.addInitScript(({ key, port }) => { try { localStorage.setItem(key, JSON.stringify({ port, auto: true })); } catch { /* storage unavailable */ } }, { key: LINK_KEY, port: helper.port });
  await page.goto(`/project/${projectId}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  const client = new Client({ name: 't18-status', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${helper.port}/mcp`)));
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { type: string; text: string }[] };
    return { isError: r.isError, body: JSON.parse(r.content[0].text) };
  };
  return { helper, projectId, call };
}

test('the shell agent badge follows the link: connected after pairing, the label names the state', async ({ page }) => {
  await connected(page);
  const badge = page.getByTestId('agent-link-badge');
  await expect(badge).toHaveAttribute('data-status', 'connected');
  await expect(badge).toContainText('Connected');
  await expect(badge).toHaveAccessibleName('Agent: Connected');
});

test('setStatus draws the status line; each call replaces it (label and quieter detail)', async ({ page }) => {
  const { call } = await connected(page);
  await expect(page.getByTestId('agent-status')).toHaveCount(0); // no line before the first call

  const first = await call('setStatus', { label: 'Cutting the intro', detail: 'step 2 of 5' });
  expect(first.body).toEqual({ success: true, ui: { event: 'STATUS', payload: { source: 'agent', label: 'Cutting the intro', detail: 'step 2 of 5', done: false } } });
  const line = page.getByTestId('agent-status');
  await expect(line).toBeVisible();
  await expect(page.getByTestId('agent-status-label')).toHaveText('Cutting the intro');
  await expect(page.getByTestId('agent-status-detail')).toHaveText('step 2 of 5');
  await expect(line).not.toHaveAttribute('data-done', /.*/);

  await call('setStatus', { label: 'Adding captions' });
  await expect(page.getByTestId('agent-status-label')).toHaveText('Adding captions');
  await expect(page.getByTestId('agent-status-detail')).toHaveCount(0); // replaced, not merged
  await expect(page.getByTestId('agent-status')).toHaveCount(1); // one line, not a log
});

test('done marks the line finished and it clears soon after', async ({ page }) => {
  const { call } = await connected(page);
  await call('setStatus', { label: 'All done', done: true });
  const line = page.getByTestId('agent-status');
  await expect(line).toHaveAttribute('data-done', 'true');
  await expect(page.getByTestId('agent-status-label')).toHaveText('All done');
  await expect(line).toHaveCount(0, { timeout: 8000 }); // STATUS_DONE_MS = 4000
});

test('an empty label is refused with INVALID_TOOL_INPUT and the shown line stays', async ({ page }) => {
  const { call } = await connected(page);
  await call('setStatus', { label: 'Keep me' });
  const r = await call('setStatus', { label: '' });
  expect(r.isError).toBe(true);
  expect(r.body).toMatchObject({ success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for setStatus' });
  await expect(page.getByTestId('agent-status-label')).toHaveText('Keep me');
});

test('UI state only: setStatus adds no undo step, and the status line also shows in the badge panel', async ({ page }) => {
  const { call } = await connected(page);
  const undo = page.locator('header').getByRole('button', { name: 'Undo', exact: true }); // the shell top bar's (timeline and graph have their own)
  const undoBefore = await undo.isEnabled().catch(() => false);
  const r = await call('setStatus', { label: 'Reviewing', detail: 'shots 1–4' });
  expect(r.body).not.toHaveProperty('timelineChanges');
  await expect(page.getByTestId('agent-status-label')).toHaveText('Reviewing');
  expect(await undo.isEnabled().catch(() => false)).toBe(undoBefore);
  await page.getByTestId('agent-link-badge').click();
  await expect(page.getByTestId('agent-panel-status-label')).toHaveText('Reviewing');
  await expect(page.getByTestId('agent-panel-status-detail')).toHaveText('shots 1–4');
});

test('opening another project clears the status line', async ({ page }) => {
  const { call } = await connected(page);
  await call('setStatus', { label: 'Working on project one' });
  await expect(page.getByTestId('agent-status-label')).toHaveText('Working on project one');
  const other = await createProject(page, richDoc(), 'T18 status 2');
  await page.goto(`/project/${other}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  await expect(page.getByTestId('agent-status')).toHaveCount(0);
});
