// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice "queue, Stop, cap, report" in Chromium: the queued chips in order (row 15), the "Report a problem" dialog and its
// file (row 29), the cap's field in Settings (row 32). The mock server is the one of t20-chat.spec.ts. Nothing leaves localhost.
import { test, expect, type Locator, type Page } from '@playwright/test';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { guard, skipTour } from './t02-support';
import { docWith, openProject } from './t17-support';

test.use({ viewport: { width: 1400, height: 900 } });
const CHAT = '/openai/v1/chat/completions', KEY = 'sk-report-0123456789';
const GREETING = 'Add footage to this project and I can help you edit it.';
/** One scripted reply: `now` is written at once; with `later`, the stream stays open until /release writes it and ends. */
type Reply = { now: string; later?: string };
let server: Server, origin = '', bodies: { messages: { role: string; content: unknown }[] }[] = [], script: Reply[] = [], held: { res: ServerResponse; later: string }[] = [];

const data = (...events: unknown[]) => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const DONE = [chunk({}, 'stop'), '[DONE]'];
const text = (content: string) => chunk({ content });
const call = (id: string, name: string, args: unknown) => data(chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, 'tool_calls'), '[DONE]');

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', part => { body += part; });
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
      if (path === '/release') { for (const h of held.splice(0)) h.res.end(h.later); res.statusCode = 204; res.end(); return; }
      const reply = path === CHAT ? script.shift() : undefined;
      if (!reply) { res.statusCode = 404; res.end(); return; }
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders();
      if (reply.later === undefined) { res.end(reply.now); return; }
      res.write(reply.now); held.push({ res, later: reply.later });
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise(r => server.close(r)); });

const leaks = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => { bodies = []; script = []; held = []; leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => {
  for (const h of held.splice(0)) h.res.end();
  expect(leaks.get(page), 'requests that left localhost').toEqual([]);
});

const release = () => fetch(`${origin}/release`);
/** The mock as the only connection, with a saved key; clipA and clipB on the timeline; the AI tab open. */
async function setup(page: Page) {
  await page.goto('/');
  await page.evaluate(async ({ origin, key }) => {
    const db = '/src/store/database.ts', secrets = '/src/settings/secrets.ts';
    await (await import(db)).projectStore.putRow('settings', { id: 'providers', connections: [{ id: 'mock', label: 'Mock', protocol: 'openai', baseUrl: `${origin}/openai/v1` }], fallback: { connection: 'mock', model: 'gpt-mock' }, jobs: {}, speech: 'local' });
    await (await import(secrets)).putSecret('model:mock', key, origin);
  }, { origin, key: KEY });
  await openProject(page, docWith(['clipA', 'clipB']), false, 'T20 chat');
  const left = page.getByRole('complementary', { name: 'Left panel' });
  await left.getByRole('tab', { name: 'AI' }).click();
  const chat = left.getByRole('region', { name: 'AI chat' });
  await expect(chat.getByText(GREETING, { exact: true })).toBeVisible();
  return chat;
}
const input = (chat: Locator) => chat.getByRole('textbox', { name: 'Message' });
async function send(chat: Locator, message: string) { await expect(input(chat)).toBeVisible(); await input(chat).fill(message); await input(chat).press('Enter'); }

test('QU1 (row 15): two messages sent during a turn show as two chips in order; at the next tool boundary the model gets both and the chips go', async ({ page }) => {
  script = [{ now: data(text('Looking.')), later: call('c1', 'context', {}) }, { now: data(text('Both noted.'), ...DONE) }];
  const chat = await setup(page);
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('Looking.', { exact: true })).toBeVisible();
  await send(chat, 'Also add a title');
  await send(chat, 'And some music');
  await expect(chat.getByText('Queued', { exact: true })).toHaveCount(2);
  await expect(chat.locator('div').filter({ hasText: /^Queued / })).toHaveText(['Queued Also add a title', 'Queued And some music']);
  await release();
  await expect(chat.getByText('Both noted.', { exact: true })).toBeVisible();
  await expect(chat.getByText('Queued', { exact: true })).toHaveCount(0);
  await expect(chat.getByText('Not sent', { exact: true })).toHaveCount(0);
  const last = JSON.stringify(bodies[1].messages);
  expect(last.indexOf('Also add a title')).toBeGreaterThan(0);
  expect(last.indexOf('And some music')).toBeGreaterThan(last.indexOf('Also add a title'));
});

test('QU2 (row 29): "Report a problem" says what the file holds; Cancel saves nothing; Save writes one file with the chat, the project and no key', async ({ page }) => {
  script = [{ now: data(text('First reply.'), ...DONE) }];
  // The report writes what the browser says. In the gate's container without a network Chromium says "offline", so this row fixes the value.
  await page.addInitScript(() => { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); });
  const chat = await setup(page);
  await send(chat, `My key is ${KEY}`);
  await expect(chat.getByText('First reply.', { exact: true })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'New chat', exact: true })).toBeEnabled();
  let files = 0; page.on('download', () => { files++; });
  const dialog = page.getByRole('dialog', { name: 'Report a problem' });
  await chat.getByRole('button', { name: 'Report a problem', exact: true }).click();
  await expect(dialog).toContainText('Nothing is sent.');
  await expect(dialog.getByRole('textbox', { name: 'What went wrong?' })).toHaveAttribute('maxlength', '5000');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await chat.getByRole('button', { name: 'Report a problem', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'What went wrong?' }).fill('The clip is gone.');
  const [download] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: 'Save', exact: true }).click()]);
  expect(download.suggestedFilename()).toMatch(/^cutframe-report-\d{4}-\d\d-\d\d\.json$/);
  const file = Buffer.concat(await (await download.createReadStream()).toArray()).toString('utf8'), report = JSON.parse(file);
  expect(file).not.toContain(KEY);
  expect(report).toMatchObject({ description: 'The clip is gone.', app: { version: expect.stringMatching(/^\d+\.\d+\.\d+/), commit: expect.stringMatching(/^([0-9a-f]{40}|unknown)$/) }, environment: { online: true, visibility: 'visible', viewport: { width: 1400, height: 900 } } });
  expect(report.conversation.turns[0].user).toBe('My key is [key removed]');
  expect(report.project.items.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining(['clipA', 'clipB']));
  await expect(dialog).toHaveCount(0);
  expect(files).toBe(1);
  // The chat's one request is the only one the mock saw: the report went nowhere.
  expect(bodies).toHaveLength(1);
});

test('QU3 (row 32): a saved limit of 1 stays after a reload and ends the next turn at one tool call; 0 is refused', async ({ page }) => {
  await page.goto('/settings#ai-services');
  const field = page.getByRole('spinbutton', { name: 'Tool calls per chat reply' }), save = page.getByRole('button', { name: 'Set limit', exact: true });
  await expect(field).toHaveValue('100');
  await field.fill('0'); await save.click();
  await expect(page.getByText('Use a whole number from 1 to 1,000. The saved limit did not change.', { exact: true })).toBeVisible();
  await field.fill('1'); await save.click();
  await expect(page.getByRole('button', { name: 'Dismiss Tool call limit saved.', exact: true })).toBeVisible();
  await page.reload();
  await expect(field).toHaveValue('1');
  script = [{ now: call('c1', 'context', {}) }, { now: call('c2', 'context', {}) }];
  const chat = await setup(page);
  await send(chat, 'Look twice');
  await expect(chat.getByText('Stopped after 1 tool call', { exact: true })).toBeVisible();
});
