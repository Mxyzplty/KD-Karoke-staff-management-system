// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 3b in Chromium (ticket rows 30, 41; lane E scratch `t20-slice3-plan-v2.md` §8.3, U13, U14; U15: lane A's reading of slice 3a): the chat panel against its
// own mock server, which answers a `stream: true` body with the next scripted reply and holds a `stream: false` body (the
// summary) until the test answers it. Red until slice 3b's last commit. Nothing leaves localhost.
import { test, expect, type Locator, type Page } from '@playwright/test';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SYSTEM_TEXT } from '../../apps/web/src/chat/system';
import { guard, skipTour } from './t02-support';
import { docWith, openProject } from './t17-support';

test.use({ viewport: { width: 1400, height: 900 } });
const CHAT = '/openai/v1/chat/completions', MODELS = '/openai/v1/models';
const GREETING = 'Add footage to this project and I can help you edit it.';
type Body = { stream: boolean; messages: { role: string; content: string }[] };
let server: Server, origin = '', seen: string[] = [], bodies: Body[] = [], replies: string[] = [], summaries: ServerResponse[] = [];

/** One whole SSE reply: its text, then its usage. */
const reply = (content: string, prompt: number, completion: number) => [
  { choices: [{ index: 0, delta: { content }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } }, '[DONE]',
].map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (part: Buffer) => { body += part; });
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
      seen.push(path);
      if (path === MODELS) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'gpt-mock' }, { id: 'gpt-other' }] })); return; }
      if (path !== CHAT) { res.statusCode = 404; res.end(); return; }
      const parsed = JSON.parse(body) as Body;
      bodies.push(parsed);
      if (!parsed.stream) { summaries.push(res); return; }
      const next = replies.shift();
      if (next === undefined) { res.statusCode = 404; res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(next);
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise(r => server.close(r)); });

const leaks = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => { seen = []; bodies = []; replies = []; summaries = []; leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => {
  for (const res of summaries.splice(0)) res.end();
  expect(leaks.get(page), 'requests that left localhost').toEqual([]);
});

/** A model with a stored window, so nothing is detected; a project with two clips; the AI tab open and mounted. */
async function setup(page: Page, window: number) {
  await page.goto('/');
  await page.evaluate(async ({ baseUrl, window }) => {
    const p = '/src/store/database.ts'; const { projectStore } = await import(p);
    await projectStore.putRow('settings', { id: 'providers', connections: [{ id: 'mock', label: 'Mock', protocol: 'openai', baseUrl }], fallback: { connection: 'mock', model: 'gpt-mock' }, jobs: {}, speech: 'local',
      windows: { [JSON.stringify(['mock', 'gpt-mock'])]: window } });
  }, { baseUrl: `${origin}/openai/v1`, window });
  await openProject(page, docWith(['clipA', 'clipB']), false, 'T20 compact');
  const left = page.getByRole('complementary', { name: 'Left panel' });
  await left.getByRole('tab', { name: 'AI' }).click();
  const chat = left.getByRole('region', { name: 'AI chat' });
  await expect(chat.getByText(GREETING, { exact: true })).toBeVisible();
  return chat;
}
const input = (chat: Locator) => chat.getByRole('textbox', { name: 'Message' });
async function send(chat: Locator, message: string) { await input(chat).fill(message); await input(chat).press('Enter'); }
const stopButton = (chat: Locator) => chat.getByRole('button', { name: 'Stop', exact: true });

test('U13 (row 41): over 80 % of the window the earlier messages are summarised first; the line shows above the new turn, and the chat request starts with the summary', async ({ page }) => {
  replies = [reply('First reply.', 100, 20), reply('Second reply.', 1500, 200), reply('Third reply.', 300, 20)];
  const chat = await setup(page, 2000);
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('First reply.', { exact: true })).toBeVisible();
  await expect(stopButton(chat)).toHaveCount(0);
  await send(chat, 'Add a title');
  await expect(chat.getByText('Second reply.', { exact: true })).toBeVisible();
  await expect(stopButton(chat)).toHaveCount(0);
  await send(chat, 'Add some music');
  await expect(chat.getByText('Summarising earlier messages…', { exact: true })).toBeVisible();
  await expect(chat.getByText('Add some music', { exact: true })).toBeVisible();
  await expect(stopButton(chat)).toBeVisible();
  await expect.poll(() => summaries.length).toBe(1);
  // T21's non-streaming answer (settings/protocols.ts, readAnswer).
  summaries.splice(0)[0].writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'The intro was trimmed.' } }], usage: { prompt_tokens: 50, completion_tokens: 8 } }));
  await expect(chat.getByText('Third reply.', { exact: true })).toBeVisible();
  await expect(chat.getByText('Summarising earlier messages…', { exact: true })).toHaveCount(0);
  await expect(chat.getByText('Earlier messages summarised', { exact: true })).toHaveCount(1);
  // Above the new turn's user bubble, and below the second turn's reply.
  await expect(chat).toContainText(/Second reply\.[\s\S]*Earlier messages summarised\s*Add some music[\s\S]*Third reply\./);
  expect(bodies.map(b => b.stream)).toEqual([true, true, false, true]);
  expect(bodies[2].messages.at(-1)?.content).toContain('Trim the intro');
  // Lane A, 23 Dec: the system text goes first.
  expect(bodies[3].messages[0]).toEqual({ role: 'system', content: SYSTEM_TEXT });
  expect(bodies[3].messages[1]).toEqual({ role: 'user', content: 'Summary of the earlier conversation:\nThe intro was trimmed.\n\nAdd a title' });
  await expect(chat.getByRole('group', { name: 'Context' })).toContainText('320 / 2,000 tokens · 16 %');
});

test('U14 (row 30): a message too long for the window shows the error, stays in the composer and sends nothing', async ({ page }) => {
  const chat = await setup(page, 1000), text = 'x'.repeat(10_000);
  await send(chat, text);
  await expect(chat.getByText('This message is too long for gpt-mock\'s context window (about 2,500 tokens; the window is 1,000). Shorten it or choose a model with a larger window.', { exact: true })).toBeVisible();
  await expect(input(chat)).toHaveValue(text);
  await expect(stopButton(chat)).toHaveCount(0);
  expect(seen).toEqual([]);
});

test('U15 (plan v2 §5.6): picking another model closes the window entry, and the number typed for the old model is not stored for the new one', async ({ page }) => {
  const chat = await setup(page, 10_000), context = chat.getByRole('group', { name: 'Context' });
  const field = context.getByRole('spinbutton', { name: 'Context window (tokens)' }), picker = chat.getByRole('combobox', { name: 'Model' });
  await context.getByRole('button', { name: 'Change', exact: true }).click();
  await field.fill('5000');
  await picker.focus();
  await expect(picker.locator('option')).toHaveText(['gpt-mock', 'gpt-other']);
  await picker.selectOption('gpt-other');
  await expect(picker).toHaveValue('gpt-other');
  await expect(field).toHaveCount(0);
  const windows = await page.evaluate(async () => { const p = '/src/store/database.ts'; const { projectStore } = await import(p); return (await projectStore.row('settings', 'providers')).windows as Record<string, number>; });
  expect(windows).toEqual({ [JSON.stringify(['mock', 'gpt-mock'])]: 10_000 });
});
