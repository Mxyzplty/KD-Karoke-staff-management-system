// SPDX-License-Identifier: AGPL-3.0-only
// T18 (U8) agent label on history in Chromium: the Undo / Redo tooltip (title) names the next step and tags an agent's edit
// "(agent edit)"; the accessible name stays "Undo" / "Redo" (tickets l.50, l.293; documented improvement; editor/commands.ts
// historyTitle). Both the top bar and the timeline toolbar pairs are checked. Pattern from tests/ui/t18-status.spec.ts:
// a real helper, a paired tab, a real MCP client.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHelper } from '../../apps/helper/src/helper';
import { newToken } from '../../apps/helper/src/store';
import { clip, createProject, guard, richDoc, skipTour } from './t02-support';

test.use({ viewport: { width: 1400, height: 900 } });
const LINK_KEY = 'cutframe:agent-link:v1';
const BOUNDS = { x: 100, y: 100, width: 300, height: 200 };

const cleanups: (() => unknown | Promise<unknown>)[] = [];
const leaks = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => { leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => {
  while (cleanups.length) await cleanups.pop()!();
  expect(leaks.get(page), 'requests that left localhost').toEqual([]);
});

/** A paired tab on a fresh project, linked to a fresh helper, plus an MCP client on that helper. */
async function connected(page: Page) {
  const configDir = mkdtempSync(join(tmpdir(), 't18-history-'));
  const helper = await startHelper({ port: 0, log: () => {}, configDir, allowOrigins: [test.info().project.use.baseURL!] });
  cleanups.push(() => helper.close(), () => rmSync(configDir, { recursive: true, force: true }));
  const projectId = await createProject(page, richDoc(), 'T18 history');
  const token = newToken(); helper.store.add(token);
  await page.evaluate(t => new Promise<void>(resolve => {
    const open = indexedDB.open('cutframe-agent', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onsuccess = () => { const db = open.result, tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(t, 'token'); tx.oncomplete = () => { db.close(); resolve(); }; };
  }), token);
  await page.addInitScript(({ key, port }) => { try { localStorage.setItem(key, JSON.stringify({ port, auto: true })); } catch { /* storage unavailable */ } }, { key: LINK_KEY, port: helper.port });
  await page.goto(`/project/${projectId}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  await expect(page.getByTestId('agent-link-badge')).toHaveAttribute('data-status', 'connected');
  const client = new Client({ name: 't18-history', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${helper.port}/mcp`)));
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { type: string; text: string }[] };
    return { isError: r.isError, body: JSON.parse(r.content[0].text) };
  };
  return { call };
}
/** The Undo / Redo pairs of the top bar and of the timeline toolbar, by their unchanged accessible names. */
const pairs = (page: Page) => [page.locator('.top-row.second'), page.getByRole('toolbar', { name: 'Timeline' })].map(scope => ({
  undo: scope.getByRole('button', { name: 'Undo', exact: true }), redo: scope.getByRole('button', { name: 'Redo', exact: true }) }));
async function expectTitles(page: Page, undo: string | null, redo: string | null) {
  for (const p of pairs(page)) {
    if (undo === null) await expect(p.undo).not.toHaveAttribute('title', /./); else await expect(p.undo).toHaveAttribute('title', undo);
    if (redo === null) await expect(p.redo).not.toHaveAttribute('title', /./); else await expect(p.redo).toHaveAttribute('title', redo);
    await expect(p.undo).toHaveAccessibleName('Undo'); await expect(p.redo).toHaveAccessibleName('Redo');
  }
}

test('after an agent edit the Undo tooltip names it and tags it "(agent edit)"; Redo keeps the tag after an undo', async ({ page }) => {
  const { call } = await connected(page);
  await expectTitles(page, null, null);
  expect((await call('context')).body.success).toBe(true); // a read first: the timeline gate
  const added = await call('addShape', { shape: 'rectangle', bounds: BOUNDS, trackId: 'o3', timelineStart: 1, duration: 2 });
  expect(added.isError, JSON.stringify(added.body).slice(0, 400)).toBeUndefined();
  await expectTitles(page, 'Undo Add items (agent edit)', null);
  await pairs(page)[0].undo.click();
  await expectTitles(page, null, 'Redo Add items (agent edit)');
  await pairs(page)[0].redo.click();
  await expectTitles(page, 'Undo Add items (agent edit)', null);
});

test('after a user edit the tooltip names it with no agent tag; an earlier agent edit is tagged again once it is next', async ({ page }) => {
  const { call } = await connected(page);
  expect((await call('context')).body.success).toBe(true);
  expect((await call('addShape', { shape: 'rectangle', bounds: BOUNDS, trackId: 'o3', timelineStart: 1, duration: 2 })).isError).toBeUndefined();
  await expectTitles(page, 'Undo Add items (agent edit)', null);
  await clip(page, 'clipA').click();
  await page.getByRole('toolbar', { name: 'Timeline' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expectTitles(page, 'Undo Delete items', null);
  await pairs(page)[1].undo.click();
  await expectTitles(page, 'Undo Add items (agent edit)', 'Redo Delete items');
});
