// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2b in Chromium (plan §6.2; addendum 1 §4): the AI chat panel over the real streamProvider, against a mock server that
// streams OpenAI SSE (the chunks chat/stream.ts reads) and can hold a stream open until /release. The accessible names are the
// contract commit 7 builds the panel to (brief §1.1). Red until commit 7 (D115). Nothing leaves localhost.
// Slice 3 (plan v2: lane E scratch `t20-slice3-plan-v2.md` §8.3, U10-U12) adds the models route, the usage chunk and the record of
// each chat request's body; U1-U9 set none of them. U10-U12 are red until slice 3's commit 5.
import { test, expect, type Locator, type Page } from '@playwright/test';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { blurAll, guard, skipTour } from './t02-support';
import { docWith, liveIds, openProject, undoStack } from './t17-support';

test.use({ viewport: { width: 1400, height: 900 } });
const CHAT = '/openai/v1/chat/completions';
const MODELS = '/openai/v1/models';
const GREETING = 'Add footage to this project and I can help you edit it.';
/** One scripted reply: `now` is written at once; with `later`, the stream stays open until /release writes it and ends. */
type Reply = { now: string; later?: string };
let server: Server, origin = '', seen: string[] = [], script: Reply[] = [], held: { res: ServerResponse; later: string }[] = [];
/** Slice 3: the model ids MODELS answers with, or null for a 404 as before; each chat request's parsed body, in order. */
let models: string[] | null = null, bodies: unknown[] = [];

/** SSE frames; a string is sent as is ('[DONE]'). */
const data = (...events: unknown[]) => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const DONE = [chunk({}, 'stop'), '[DONE]'];
const text = (content: string) => chunk({ content });
const call = (id: string, name: string, args: unknown) => data(chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, 'tool_calls'), '[DONE]');
/** Slice 3: the usage chunk, sent unasked as a local server may (plan v2 §11: the mock's base gets no stream_options). */
const usage = (prompt: number, completion: number) => ({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } });

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (part: Buffer) => { body += part; });
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
      // The test's own release: not one of the app's requests.
      if (path === '/release') { for (const h of held.splice(0)) h.res.end(h.later); res.statusCode = 204; res.end(); return; }
      seen.push(path);
      if (path === CHAT) bodies.push(JSON.parse(body));
      if (path === MODELS && models) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: models.map(id => ({ id })) })); return; }
      const reply = path === CHAT ? script.shift() : undefined;
      if (!reply) { res.statusCode = 404; res.end(); return; }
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
test.beforeEach(async ({ page }) => { seen = []; script = []; held = []; models = null; bodies = []; leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => {
  for (const h of held.splice(0)) h.res.end();
  expect(leaks.get(page), 'requests that left localhost').toEqual([]);
});

const release = () => fetch(`${origin}/release`);
/** The providers row (settings/providers.ts), put before the editor opens; the page must be on the app origin. No key: a local baseUrl needs none. */
const connect = (page: Page, baseUrl: string) => page.evaluate(async baseUrl => {
  const p = '/src/store/database.ts'; const { projectStore } = await import(p);
  await projectStore.putRow('settings', { id: 'providers', connections: [{ id: 'mock', label: 'Mock', protocol: 'openai', baseUrl }], fallback: { connection: 'mock', model: 'gpt-mock' }, jobs: {}, speech: 'local' });
}, baseUrl);
/** clipA and clipB on the timeline, a model connected unless `model` is false, the AI tab open. Not "Untitled Project", so T19's auto-title never calls the mock. */
async function setup(page: Page, model = true) {
  await page.goto('/');
  if (model) await connect(page, origin + '/openai/v1');
  await openProject(page, docWith(['clipA', 'clipB']), false, 'T20 chat');
  const chat = await openChat(page);
  // mount() renders once, after the model and the conversation are set (controller.ts:365-372), so a first send never meets its refusal.
  if (model) await expect(chat.getByText(GREETING, { exact: true })).toBeVisible();
  return chat;
}
async function openChat(page: Page) {
  const left = page.getByRole('complementary', { name: 'Left panel' });
  await left.getByRole('tab', { name: 'AI' }).click();
  return left.getByRole('region', { name: 'AI chat' });
}
const input = (chat: Locator) => chat.getByRole('textbox', { name: 'Message' });
/** Sends by Enter (plan §6.2). The visibility check comes first, so a missing panel fails at an expect, not by the test timeout. */
async function send(chat: Locator, message: string) { await expect(input(chat)).toBeVisible(); await input(chat).fill(message); await input(chat).press('Enter'); }
const stopButton = (chat: Locator) => chat.getByRole('button', { name: 'Stop', exact: true });
const newChat = (chat: Locator) => chat.getByRole('button', { name: 'New chat', exact: true });
/** U1's turn: text, then a context read held until /release (the stale-read gate refuses a chat session's first write before a read: agent tool results §A0.2 item 3; t20-loop.test.ts:145); the second request is the deleteItems call; the third ends the turn with text. */
const deleteTurn = (): Reply[] => [{ now: data(text('On it: removing Clip A.')), later: call('c1', 'context', {}) }, { now: call('d1', 'deleteItems', { itemIds: ['clipA'] }) }, { now: data(text('Clip A is gone.'), ...DONE) }];

test('U1 (rows 1, 3, 5, 7, 18): a turn runs a tool call; Stop, guidance placeholder and New chat follow it; Revert after it', async ({ page }) => {
  script = deleteTurn();
  const chat = await setup(page);
  await send(chat, 'Delete the first clip');
  await expect(chat.getByText('Delete the first clip', { exact: true })).toBeVisible();
  await expect(stopButton(chat)).toBeVisible();
  await expect(input(chat)).toBeEnabled();
  await expect(input(chat)).toHaveAttribute('placeholder', 'Add guidance for this reply…');
  await expect(newChat(chat)).toBeDisabled();
  await expect(chat.getByText('On it: removing Clip A.', { exact: true })).toBeVisible();
  await release();
  await expect(chat.getByText('Deleted 1 item', { exact: true })).toBeVisible();
  await expect(chat.getByText('Clip A is gone.', { exact: true })).toBeVisible();
  await expect(stopButton(chat)).toHaveCount(0);
  await expect(chat.getByRole('button', { name: 'Revert' })).toBeVisible();
  await expect.poll(() => liveIds(page)).toEqual(['clipB']);
});

test('U2 (rows 18, 19): Revert with Yes restores the document as one user undo step; the greeting shows again; Ctrl+Z brings the delete back', async ({ page }) => {
  script = deleteTurn();
  const chat = await setup(page);
  await send(chat, 'Delete the first clip');
  await expect(chat.getByText('On it: removing Clip A.', { exact: true })).toBeVisible();
  await release();
  await expect(chat.getByRole('button', { name: 'Revert' })).toBeVisible();
  await expect.poll(() => liveIds(page)).toEqual(['clipB']);
  await chat.getByRole('button', { name: 'Revert' }).click();
  await expect(chat.getByText('Undo this and everything after?', { exact: true })).toBeVisible();
  await chat.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect.poll(() => liveIds(page)).toEqual(['clipA', 'clipB']);
  expect((await undoStack(page)).at(-1)).toEqual({ label: 'Revert AI turn', source: 'user' });
  await expect(chat.getByText(GREETING, { exact: true })).toBeVisible();
  await blurAll(page); await page.keyboard.press('Control+z');
  await expect.poll(() => liveIds(page)).toEqual(['clipB']);
});

test('U3 (rows 15, 16): a send during a turn is queued and clears the input; so is a second; left at the end each is not sent, and Delete removes one', async ({ page }) => {
  script = [{ now: data(text('Working on it.')), later: data(...DONE) }];
  const chat = await setup(page);
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('Working on it.', { exact: true })).toBeVisible();
  await send(chat, 'Also add a title');
  await expect(chat.getByText('Queued', { exact: true })).toBeVisible();
  await expect(input(chat)).toHaveValue('');
  await send(chat, 'And some music');
  await expect(input(chat)).toHaveValue('');
  await expect(chat.getByText('Queued', { exact: true })).toHaveCount(2);
  await release();
  await expect(chat.getByText('Not sent', { exact: true })).toHaveCount(2);
  await expect(chat.getByRole('button', { name: 'Resend', exact: true })).toHaveCount(2);
  await expect(chat.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(2);
  await chat.getByRole('button', { name: 'Delete', exact: true }).first().click();
  await expect(chat.getByText('Not sent', { exact: true })).toHaveCount(1);
  await expect(chat.getByText('And some music')).toBeVisible();
});

test('U4 (row 28): History lists two conversations newest first with their line; open the older one; delete the newest', async ({ page }) => {
  script = [{ now: data(text('First reply.'), ...DONE) }, { now: data(text('Second reply.'), ...DONE) }];
  const chat = await setup(page);
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('First reply.', { exact: true })).toBeVisible();
  await expect(newChat(chat)).toBeEnabled();
  await newChat(chat).click();
  // New chat's last render comes after `locked` is cleared (controller.ts:254-258).
  await expect(chat.getByText(GREETING, { exact: true })).toBeVisible();
  await send(chat, 'Add a title');
  await expect(chat.getByText('Second reply.', { exact: true })).toBeVisible();
  await expect(newChat(chat)).toBeEnabled();
  await chat.getByRole('button', { name: 'History' }).click();
  const history = page.getByRole('dialog', { name: 'Chat history' });
  await expect(history).toBeVisible();
  const rows = history.getByRole('button', { name: /^(Trim the intro|Add a title)$/ });
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAccessibleName('Add a title');
  await expect(rows.nth(1)).toHaveAccessibleName('Trim the intro');
  await expect(history.getByText('2 messages · just now')).toHaveCount(2);
  await history.getByRole('button', { name: 'Trim the intro', exact: true }).click();
  await expect(chat.getByText('First reply.', { exact: true })).toBeVisible();
  await expect(chat.getByText('Second reply.', { exact: true })).toHaveCount(0);
  await chat.getByRole('button', { name: 'History' }).click();
  await expect(history).toBeVisible();
  // The newest row's Delete (the list is newest first, plan §5.6).
  await history.getByRole('button', { name: 'Delete', exact: true }).nth(0).click();
  await expect(history.getByText('Delete this chat?', { exact: true })).toBeVisible();
  await history.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(history.getByRole('button', { name: 'Add a title', exact: true })).toHaveCount(0);
  await expect(history.getByRole('button', { name: 'Trim the intro', exact: true })).toBeVisible();
});

test('U5 (row 4): with no providers row the no-model line shows; Enter keeps the text and sends nothing', async ({ page }) => {
  const chat = await setup(page, false);
  await expect(chat.getByText('Connect a model to use the AI chat.', { exact: true })).toBeVisible();
  await send(chat, 'Trim the intro');
  await expect(input(chat)).toHaveValue('Trim the intro');
  expect(seen).toEqual([]);
});

test('U6 (addendum 1 §4; rows 5, 26): the reply goes on while the Footage tab is shown and is whole on return, not interrupted', async ({ page }) => {
  script = [{ now: data(text('Looking at the timeline.')), later: data(text(' Done.'), ...DONE) }];
  const chat = await setup(page);
  const left = page.getByRole('complementary', { name: 'Left panel' });
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('Looking at the timeline.', { exact: true })).toBeVisible();
  await left.getByRole('tab', { name: 'Footage', exact: true }).click();
  await expect(chat).toHaveCount(0);
  await left.getByRole('tab', { name: 'AI' }).click();
  await release();
  await expect(chat.getByText('Looking at the timeline. Done.', { exact: true })).toBeVisible();
  await expect(chat).not.toContainText('Response interrupted');
});

test('U7 (addendum 1 §4; rows 5, 9, 17, 18): leaving the project mid-turn stores the turn as stopped; opened again it shows the stop and its Revert', async ({ page }) => {
  // A silent hold: headers only, so no stream event reaches the turn; only the close path can stop it.
  script = [{ now: '', later: '' }];
  const chat = await setup(page);
  await send(chat, 'Trim the intro');
  await expect.poll(() => seen).toContain(CHAT);
  await page.getByRole('button', { name: 'Back to home' }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole('button', { name: 'T20 chat', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Saved locally');
  const again = await openChat(page);
  await expect(again.getByText('Response stopped by user', { exact: true })).toBeVisible();
  await expect(again.getByRole('button', { name: 'Revert' })).toBeVisible();
  await expect(again).not.toContainText('Response interrupted');
});

test('U8 (row 4; lane A Q-E6 (a)): the no-model line links to Settings inside the page, with no reload', async ({ page }) => {
  const chat = await setup(page, false);
  await expect(chat.getByText('Connect a model to use the AI chat.', { exact: true })).toBeVisible();
  const link = chat.getByRole('link', { name: 'Open Settings', exact: true });
  await expect(link).toHaveAttribute('href', '/settings#ai-services');
  // A reload would drop this mark.
  await page.evaluate(() => { (window as unknown as { t20Kept?: boolean }).t20Kept = true; });
  await link.click();
  await expect(page).toHaveURL(/\/settings#ai-services$/);
  await expect(page.getByRole('heading', { name: 'AI and services' })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { t20Kept?: boolean }).t20Kept)).toBe(true);
});

test('U9 (row 28; review F5; lane A 29 Nov, Q-E8 (a)): a Delete confirm left open when a turn starts is gone while the turn runs', async ({ page }) => {
  script = [{ now: data(text('First reply.'), ...DONE) }, { now: data(text('Adding a title.')), later: data(...DONE) }];
  const chat = await setup(page);
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('First reply.', { exact: true })).toBeVisible();
  await expect(newChat(chat)).toBeEnabled();
  await chat.getByRole('button', { name: 'History' }).click();
  const history = page.getByRole('dialog', { name: 'Chat history' });
  await expect(history.getByRole('button', { name: 'Trim the intro', exact: true })).toBeVisible();
  await history.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(history.getByText('Delete this chat?', { exact: true })).toBeVisible();
  await send(chat, 'Add a title');
  await expect(stopButton(chat)).toBeVisible();
  await expect(history.getByText('Delete this chat?', { exact: true })).toHaveCount(0);
  await expect(chat.getByText('Adding a title.', { exact: true })).toBeVisible();
  await release();
  await expect(stopButton(chat)).toHaveCount(0);
});

test('R1 (Author item 124): playing the clip does not draw the chat again; typing does, and a send after playback works', async ({ page }) => {
  // The marker is an agentTodo title: the loop answers that tool itself (chat/loop.ts), so the text never reaches the Executor's
  // ledger, the document, its history or autosave. Only a drawn tool row (its input and its result) or a new request stringifies it.
  const MARK = 'R1 marker task';
  script = [{ now: call('t1', 'agentTodo', { action: 'create', tasks: [{ title: MARK }] }) }, { now: data(text('The list is ready.'), ...DONE) }, { now: data(text('Still here.'), ...DONE) }];
  const chat = await setup(page);
  await send(chat, 'Make a list');
  await expect(chat.getByText('The list is ready.', { exact: true })).toBeVisible();
  await expect(chat.getByText('Created 1 task', { exact: true })).toBeVisible();
  // The turn's last draw: Revert shows only once no turn runs.
  await expect(chat.getByRole('button', { name: 'Revert' })).toBeVisible();
  await page.evaluate(mark => {
    const w = window as unknown as { t20Drawn: number }, real = JSON.stringify as (...args: unknown[]) => string | undefined;
    w.t20Drawn = 0;
    JSON.stringify = ((...args: unknown[]) => { const out = real(...args); if (out?.includes(mark)) w.t20Drawn++; return out; }) as typeof JSON.stringify;
  }, MARK);
  const counts = () => page.evaluate(async () => { const p = '/src/render/playback.ts'; return { drawn: (window as unknown as { t20Drawn: number }).t20Drawn, painted: (await import(p)).playbackStats.painted as number }; });
  // 1. The counter sees a redraw.
  await input(chat).press('x');
  await expect(input(chat)).toHaveValue('x');
  expect((await counts()).drawn, 'typing one letter draws the tool row again').toBeGreaterThan(0);
  // 2. Play over at least 10 frames (each painted frame moves the playhead to a new frame index), then pause.
  await page.evaluate(() => { (window as unknown as { t20Drawn: number }).t20Drawn = 0; });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(async () => (await counts()).painted, { timeout: 15_000 }).toBeGreaterThan(10);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  // 3. No tool row was drawn.
  const { drawn, painted } = await counts();
  expect(drawn, `tool row values stringified over ${painted} painted frames`).toBe(0);
  // 4. The chat still works.
  await send(chat, 'And now?');
  await expect(chat.getByText('Still here.', { exact: true })).toBeVisible();
});

// Slice 3 (plan v2 §8.3). The mock's base is local, so the billing line is the local text and usage comes unasked (plan v2 §11).
const picker = (chat: Locator) => chat.getByRole('combobox', { name: 'Model' });
const context = (chat: Locator) => chat.getByRole('group', { name: 'Context' });

test('U10 (rows 1, 14, promise 5): the Model picker lists the mock\'s models; a pick drives the next request, locks during the turn and survives a reload', async ({ page }) => {
  models = ['gpt-mock', 'gpt-mock-2'];
  script = [{ now: data(text('Using the second model.')), later: data(...DONE) }];
  const chat = await setup(page);
  await expect(picker(chat)).toHaveValue('gpt-mock');
  await expect(chat.getByText('Runs on your machine. No provider bills it.', { exact: true })).toBeVisible();
  await picker(chat).focus();
  await expect(picker(chat).locator('option')).toHaveText(['gpt-mock', 'gpt-mock-2']);
  await picker(chat).selectOption('gpt-mock-2');
  await expect(picker(chat)).toHaveValue('gpt-mock-2');
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('Using the second model.', { exact: true })).toBeVisible();
  await expect(picker(chat)).toBeDisabled();
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ model: 'gpt-mock-2' });
  await release();
  await expect(stopButton(chat)).toHaveCount(0);
  await expect(picker(chat)).toBeEnabled();
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved locally');
  const again = await openChat(page);
  await expect(again.getByText('Using the second model.', { exact: true })).toBeVisible();
  await expect(picker(again)).toHaveValue('gpt-mock-2');
});

test('U11 (rows 13, 28, G7b): the Context meter shows the usage, takes an entered window, survives a reload and hides its number after New chat', async ({ page }) => {
  script = [{ now: data(text('Counted.'), chunk({}, 'stop'), usage(1000, 200), '[DONE]') }];
  const chat = await setup(page);
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('Counted.', { exact: true })).toBeVisible();
  await expect(context(chat)).toContainText('1,200 tokens');
  await expect(context(chat).getByRole('meter')).toHaveCount(0);
  await chat.getByRole('button', { name: 'Set context window', exact: true }).click();
  await chat.getByRole('spinbutton', { name: 'Context window (tokens)' }).fill('10000');
  await chat.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(context(chat)).toContainText('1,200 / 10,000 tokens · 12 %');
  await expect(context(chat).getByRole('meter')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved locally');
  const again = await openChat(page);
  await expect(context(again)).toContainText('1,200 / 10,000 tokens · 12 %');
  await expect(context(again).getByRole('meter')).toBeVisible();
  await expect(newChat(again)).toBeEnabled();
  await newChat(again).click();
  await expect(again.getByText(GREETING, { exact: true })).toBeVisible();
  await expect(context(again)).not.toContainText('tokens');
  await expect(context(again).getByRole('meter')).toHaveCount(0);
  await expect(again.getByRole('button', { name: 'Change', exact: true })).toBeVisible();
});

test('U12 (row 6): a reply\'s markdown renders as elements with no markers left; a held **bo shows raw until the stream closes it', async ({ page }) => {
  const sample = ['Some **bold** text.', '', '- one', '- two', '', 'Run `npm test` first.', '', '```', 'fenced line', '```', '', '| A | B |', '|---|---|', '| x | y |'].join('\n');
  script = [{ now: data(text('Say **bo')), later: data(text('ld**'), ...DONE) }, { now: data(text(sample), ...DONE) }];
  const chat = await setup(page);
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('Say **bo', { exact: true })).toBeVisible();
  await release();
  await expect(chat.getByRole('strong')).toHaveText('bold');
  await expect(chat).not.toContainText('**');
  await expect(stopButton(chat)).toHaveCount(0);
  await send(chat, 'Show me everything');
  await expect(chat.getByText('fenced line', { exact: true })).toBeVisible();
  await expect(chat.getByRole('strong')).toHaveText(['bold', 'bold']);
  await expect(chat.getByRole('listitem')).toHaveText(['one', 'two']);
  await expect(chat.getByRole('code').filter({ hasText: 'npm test' })).toBeVisible();
  await expect(chat.getByRole('table')).toBeVisible();
  await expect(chat.getByRole('cell', { name: 'x', exact: true })).toBeVisible();
  await expect(chat).not.toContainText('**');
  await expect(chat).not.toContainText('|---');
});
