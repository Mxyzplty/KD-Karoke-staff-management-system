// SPDX-License-Identifier: AGPL-3.0-only
// T20 errors slice in Chromium (ticket rows 22, 23, 27): the chat panel over the real streamProvider, against a mock server on
// localhost. The helpers are copies of t20-chat.spec.ts's (a spec is never imported). Nothing leaves localhost.
import { test, expect, type Locator, type Page } from '@playwright/test';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { guard, skipTour } from './t02-support';
import { docWith, openProject } from './t17-support';

test.use({ viewport: { width: 1400, height: 900 } });
const CHAT = '/openai/v1/chat/completions';
const MODELS = '/openai/v1/models';
const GREETING = 'Add footage to this project and I can help you edit it.';
/** One scripted reply: its text; with `cut`, the stream stays open until /cut breaks the connection. */
type Reply = { now: string; cut?: boolean };
let server: Server, origin = '', requests: string[] = [], script: Reply[] = [], held: ServerResponse[] = [];

const data = (...events: unknown[]) => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const whole = (content: string) => data(chunk({ content }), chunk({}, 'stop'), '[DONE]');
const call = (id: string, name: string, args: unknown) => data(chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, 'tool_calls'), '[DONE]');

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', part => { body += part; });
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
      if (path === '/cut') { for (const h of held.splice(0)) h.destroy(); res.statusCode = 204; res.end(); return; }
      // Not counted: the window lookup that an opened panel sends by itself (`detect` in controller.ts; plan Q7 (a)).
      if (req.method !== 'GET' || path !== MODELS) requests.push(body);
      const reply = path === CHAT ? script.shift() : undefined;
      if (!reply) { res.statusCode = 404; res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders();
      if (reply.cut) { res.write(reply.now); held.push(res); } else res.end(reply.now);
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise(r => server.close(r)); });

const leaks = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => { requests = []; script = []; held = []; leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => {
  for (const h of held.splice(0)) h.end();
  expect(leaks.get(page), 'requests that left localhost').toEqual([]);
});

const connect = (page: Page, baseUrl: string) => page.evaluate(async baseUrl => {
  const p = '/src/store/database.ts'; const { projectStore } = await import(p);
  await projectStore.putRow('settings', { id: 'providers', connections: [{ id: 'mock', label: 'Mock', protocol: 'openai', baseUrl }], fallback: { connection: 'mock', model: 'gpt-mock' }, jobs: {}, speech: 'local' });
}, baseUrl);
async function setup(page: Page) {
  await page.goto('/');
  await connect(page, origin + '/openai/v1');
  await openProject(page, docWith(['clipA', 'clipB']), false, 'T20 errors');
  const left = page.getByRole('complementary', { name: 'Left panel' });
  await left.getByRole('tab', { name: 'AI' }).click();
  const chat = left.getByRole('region', { name: 'AI chat' });
  await expect(chat.getByText(GREETING, { exact: true })).toBeVisible();
  return chat;
}
async function send(chat: Locator, message: string) { const input = chat.getByRole('textbox', { name: 'Message' }); await input.fill(message); await input.press('Enter'); }
/** A request's messages without the system text, the first one, and the editor state that ends the last one (t20-system and t20-snapshot cover them). */
const messagesOf = (body: string) => JSON.parse(body).messages.slice(1).map((m: { content: string }) => ({ ...m, content: m.content.split('\n\nEditor state at this moment')[0] }));
const retry = (chat: Locator) => chat.getByRole('button', { name: 'Retry', exact: true });

test('UE1 (row 22): with the provider unreachable the message stays with an error row and Retry; Retry sends it once more in place of the turn', async ({ page }) => {
  const chat = await setup(page);
  await page.route(`${origin}${CHAT}`, route => route.abort('connectionrefused'), { times: 1 });
  script = [{ now: whole('Trimmed the intro.') }];
  await send(chat, 'Trim the intro');
  await expect(chat.getByText(/^No connection to the provider\./)).toBeVisible();
  await expect(chat.getByText('Trim the intro', { exact: true })).toHaveCount(1);
  expect(requests).toHaveLength(0);
  await retry(chat).click();
  await expect(chat.getByText('Trimmed the intro.', { exact: true })).toBeVisible();
  await expect(chat.getByText('Trim the intro', { exact: true })).toHaveCount(1);
  await expect(chat.getByText(/^No connection to the provider\./)).toHaveCount(0);
  await expect(retry(chat)).toHaveCount(0);
  expect(requests.map(messagesOf)).toEqual([[{ role: 'user', content: 'Trim the intro' }]]);
});

test('UE2 (row 23): when the connection breaks mid-reply the text so far stays, with "Response interrupted" and no Retry; the next message goes out', async ({ page }) => {
  script = [{ now: data(chunk({ content: 'I will start with' })), cut: true }, { now: whole('Going on.') }];
  const chat = await setup(page);
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('I will start with', { exact: true })).toBeVisible();
  await fetch(`${origin}/cut`);
  await expect(chat.getByText('Response interrupted', { exact: true })).toBeVisible();
  await expect(chat.getByText('I will start with', { exact: true })).toHaveCount(1);
  await expect(chat.getByRole('button', { name: 'Revert' })).toBeVisible();
  await expect(retry(chat)).toHaveCount(0);
  await send(chat, 'Go on');
  await expect(chat.getByText('Going on.', { exact: true })).toBeVisible();
  expect(messagesOf(requests[1])).toEqual([{ role: 'user', content: 'Trim the intro' }, { role: 'assistant', content: 'I will start with' }, { role: 'user', content: 'Go on' }]);
});

test('UE3 (row 27): a failed tool row shows its code and its message in one line', async ({ page }) => {
  script = [{ now: call('d1', 'deleteItems', {}) }, { now: whole('I need the ids.') }];
  const chat = await setup(page);
  await send(chat, 'Delete it');
  await expect(chat.getByRole('paragraph').filter({ hasText: /^INVALID_TOOL_INPUT: .*itemIds/ })).toBeVisible();
  await expect(chat.getByRole('paragraph').filter({ hasText: 'Invalid input for deleteItems' })).toHaveCount(0);
  await expect(chat.getByText('I need the ids.', { exact: true })).toBeVisible();
});
