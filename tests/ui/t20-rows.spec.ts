// SPDX-License-Identifier: AGPL-3.0-only
// T20 in Chromium, ticket rows 2, 4, 8, 11, 16, 17, 18, 19, 21, 26 and 42: the clicks, the keys and the reloads that the unit tests cannot
// reach (tests/t20-display.test.ts, tests/t20-rows.test.ts). The mock server is the one of t20-chat.spec.ts. Nothing leaves localhost.
import { test, expect, type Locator, type Page } from '@playwright/test';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { addAsset, blurAll, clip, createProject, guard, skipTour } from './t02-support';
import { docWith, flushNow, liveIds, reopen, undoStack } from './t17-support';

test.use({ viewport: { width: 1400, height: 900 } });
const CHAT = '/openai/v1/chat/completions';
const MODELS = '/openai/v1/models';
const EMPTY = 'Add footage to this project and I can help you edit it.';
/** One scripted reply: `now` is written at once; with `later`, the stream stays open until /release writes it and ends. */
type Reply = { now: string; later?: string };
let server: Server, origin = '', seen: string[] = [], script: Reply[] = [], held: { res: ServerResponse; later: string }[] = [];

/** SSE frames; a string is sent as is ('[DONE]'). */
const data = (...events: unknown[]) => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const DONE = [chunk({}, 'stop'), '[DONE]'];
const text = (content: string) => chunk({ content });
const call = (id: string, name: string, args: unknown) => data(chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, 'tool_calls'), '[DONE]');

test.beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
      // The test's own release: not one of the app's requests.
      if (path === '/release') { for (const h of held.splice(0)) h.res.end(h.later); res.statusCode = 204; res.end(); return; }
      // Not counted: the window lookup that an opened panel sends by itself (`detect` in controller.ts; plan Q7 (a)).
      if (req.method !== 'GET' || path !== MODELS) seen.push(path);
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
test.beforeEach(async ({ page }) => { seen = []; script = []; held = []; leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => {
  for (const h of held.splice(0)) h.res.end();
  expect(leaks.get(page), 'requests that left localhost').toEqual([]);
});

const release = () => fetch(`${origin}/release`);
/** The providers row (settings/providers.ts), put before the editor opens. No key: a local baseUrl needs none. */
const connect = (page: Page) => page.evaluate(async baseUrl => {
  const p = '/src/store/database.ts'; const { projectStore } = await import(p);
  await projectStore.putRow('settings', { id: 'providers', connections: [{ id: 'mock', label: 'Mock', protocol: 'openai', baseUrl }], fallback: { connection: 'mock', model: 'gpt-mock' }, jobs: {}, speech: 'local' });
}, origin + '/openai/v1');
/** clipA and clipB on the timeline, a model connected unless `model` is false, media in the project with `media`, the AI tab open. */
async function setup(page: Page, { model = true, media = false } = {}) {
  const id = await createProject(page, docWith(['clipA', 'clipB']), 'T20 rows');
  if (model) await connect(page);
  if (media) await addAsset(page, id);
  await reopen(page, id);
  const chat = await openChat(page);
  // A visible greeting means that mount() is done, so a first send never meets its refusal (t20-chat.spec.ts, setup).
  await expect(chat.getByText(media ? /^I can see 1 clip\. / : EMPTY)).toBeVisible();
  return { id, chat };
}
async function openChat(page: Page) {
  const left = page.getByRole('complementary', { name: 'Left panel' });
  await left.getByRole('tab', { name: 'AI' }).click();
  return left.getByRole('region', { name: 'AI chat' });
}
const input = (chat: Locator) => chat.getByRole('textbox', { name: 'Message' });
async function send(chat: Locator, message: string) { await expect(input(chat)).toBeVisible(); await input(chat).fill(message); await input(chat).press('Enter'); }
const button = (chat: Locator, name: string) => chat.getByRole('button', { name, exact: true });
/** Deletes a clip as the user does: a click on it, then the Delete key. */
async function deleteByHand(page: Page, id: string) { await clip(page, id).click(); await blurAll(page); await page.keyboard.press('Delete'); }
const undoKey = async (page: Page) => { await blurAll(page); await page.keyboard.press('Control+z'); };
/** A turn that deletes one clip: the read that the stale-read gate wants first, the call, the final text. */
const deleteTurn = (n: number, itemId: string, last: string): Reply[] => [{ now: call(`c${n}`, 'context', {}) }, { now: call(`d${n}`, 'deleteItems', { itemIds: [itemId] }) }, { now: data(text(last), ...DONE) }];
/** The row of the delete of clipA that worked, by its input and its result (as in row 8), not by its label. */
const doneRow = (chat: Locator) => chat.locator('details').filter({ hasText: '{"itemIds":["clipA"]}' }).filter({ hasText: '"success":true' });
/** Runs deleteTurn's reply to its end: Revert shows only once no turn runs. */
async function deleteClip(chat: Locator, message: string, last: string, reverts: number) {
  await send(chat, message);
  await expect(chat.getByText(last, { exact: true })).toBeVisible();
  await expect(button(chat, 'Revert')).toHaveCount(reverts);
}

test('row 2: a project with media greets with its clip count, and the greeting asks no model', async ({ page }) => {
  await setup(page, { media: true });
  expect(seen).toEqual([]);
});

test('row 4: with no model the user still deletes a clip and undoes it by keyboard, and nothing is sent', async ({ page }) => {
  const { chat } = await setup(page, { model: false });
  await expect(chat.getByText('Connect a model to use the AI chat.', { exact: true })).toBeVisible();
  await deleteByHand(page, 'clipA');
  await expect.poll(() => liveIds(page)).toEqual(['clipB']);
  await undoKey(page);
  await expect.poll(async () => (await liveIds(page)).sort()).toEqual(['clipA', 'clipB']);
  expect(seen).toEqual([]);
});

test('row 8: a click on a failed row opens the call\'s input and result, and a second click folds them', async ({ page }) => {
  script = deleteTurn(1, 'gone', 'That clip is not there.');
  const { chat } = await setup(page);
  await deleteClip(chat, 'Delete the missing clip', 'That clip is not there.', 1);
  await expect(chat.getByText(/^ITEM_NOT_FOUND: /)).toBeVisible();
  // By its input, not by its label: the label of a failed call is finding F1.
  const details = chat.locator('details').filter({ hasText: '{"itemIds":["gone"]}' }), folded = details.locator('pre');
  await expect(details).not.toHaveAttribute('open');
  await details.locator('summary').click();
  await expect(details).toHaveAttribute('open');
  await expect(folded).toBeVisible();
  await expect(folded).toContainText('"code":"ITEM_NOT_FOUND"');
  await details.locator('summary').click();
  await expect(details).not.toHaveAttribute('open');
  expect((await liveIds(page)).sort()).toEqual(['clipA', 'clipB']);
});

test('row 11: the task pill opens to its tasks and the started task is a heading; a Revert takes both away', async ({ page }) => {
  script = [{ now: call('t1', 'agentTodo', { action: 'create', tasks: [{ title: 'Trim the intro' }, { title: 'Add captions' }] }) }, { now: call('t2', 'agentTodo', { action: 'start', index: 0 }) }, { now: data(text('Started.'), ...DONE) }];
  const { chat } = await setup(page);
  await send(chat, 'Clean it up');
  await expect(chat.getByText('Started.', { exact: true })).toBeVisible();
  const pill = chat.getByText('Trim the intro 0/2', { exact: true }), heading = chat.getByRole('heading', { name: 'Trim the intro', exact: true });
  // From `page`, not `chat`: the inner locator is looked up inside each details.
  const tasks = chat.locator('details').filter({ has: page.getByText('Trim the intro 0/2', { exact: true }) });
  await expect(heading).toBeVisible();
  await expect(tasks).not.toHaveAttribute('open');
  await pill.click();
  await expect(tasks).toHaveAttribute('open');
  await expect(tasks.getByRole('listitem').filter({ hasText: /^Add captions$/ })).toBeVisible();
  await button(chat, 'Revert').click();
  await button(chat, 'Yes').click();
  await expect(chat.getByText(EMPTY, { exact: true })).toBeVisible();
  await expect(pill).toHaveCount(0);
  await expect(heading).toHaveCount(0);
});

test('row 16: Resend sends the message that was not sent as a new turn', async ({ page }) => {
  script = [{ now: data(text('Working on it.')), later: data(...DONE) }, { now: data(text('Title added.'), ...DONE) }];
  const { chat } = await setup(page);
  await send(chat, 'Trim the intro');
  await expect(chat.getByText('Working on it.', { exact: true })).toBeVisible();
  await send(chat, 'Also add a title');
  await expect(input(chat)).toHaveValue('');
  await release();
  await expect(chat.getByText('Not sent', { exact: true })).toBeVisible();
  await button(chat, 'Resend').click();
  await expect(chat.getByText('Title added.', { exact: true })).toBeVisible();
  await expect(chat.getByText('Not sent', { exact: true })).toHaveCount(0);
  await expect(chat.getByText('Also add a title', { exact: true })).toBeVisible();
  await expect(button(chat, 'Revert')).toHaveCount(2);
  expect(seen).toEqual([CHAT, CHAT]);
});

test('row 17: Stop ends a streaming reply within 1 s; the text and the finished delete stay, the half-sent delete never runs, and the next message is sent', async ({ page }) => {
  const args = (id: string | undefined, part: string) => chunk({ tool_calls: [{ index: 0, ...(id && { id, type: 'function' }), function: { ...(id && { name: 'deleteItems' }), arguments: part } }] });
  script = [...deleteTurn(1, 'clipA', '').slice(0, 2), { now: data(text('Now the second one.'), args('d2', '{"itemIds":["cl')), later: data(args(undefined, 'ipB"]}'), chunk({}, 'tool_calls'), '[DONE]') }];
  const { chat } = await setup(page);
  await send(chat, 'Delete both clips');
  await expect(chat.getByText('Now the second one.', { exact: true })).toBeVisible();
  await expect.poll(() => liveIds(page)).toEqual(['clipB']);
  await expect(button(chat, 'Stop')).toBeVisible();
  await button(chat, 'Stop').click();
  await expect(chat.getByText('Response stopped by user', { exact: true })).toBeVisible({ timeout: 1000 });
  await expect(button(chat, 'Stop')).toHaveCount(0);
  await expect(button(chat, 'Revert')).toHaveCount(1);
  // The tool row is looked at only here: its state while the turn runs is not this row's subject.
  await expect(doneRow(chat)).toBeVisible();
  await expect(chat.getByText('Now the second one.', { exact: true })).toBeVisible();
  // The app closed the stream: nothing is released yet, so the server did not end it.
  await expect.poll(() => held[0].res.destroyed && !held[0].res.writableEnded).toBe(true);
  await release();
  // Nothing to wait for when all is well, so a wrong late call gets a moment to show.
  await page.waitForTimeout(500);
  expect(await liveIds(page)).toEqual(['clipB']);
  expect(seen).toEqual([CHAT, CHAT, CHAT]);
  // The stopped turn blocks nothing: the next message is one request more. Scripted only now, so a stray request above gets no reply.
  script.push({ now: data(text('Still here.'), ...DONE) });
  await send(chat, 'Are you there?');
  await expect(chat.getByText('Still here.', { exact: true })).toBeVisible();
  expect(seen).toEqual([CHAT, CHAT, CHAT, CHAT]);
});

test('row 18: every ended turn has its Revert after a reload, none has it while a turn runs, and the first one takes all of them back', async ({ page }) => {
  script = [...deleteTurn(1, 'clipA', 'The first is gone.'), ...deleteTurn(2, 'clipB', 'The second is gone.'), { now: data(text('Looking.')), later: data(...DONE) }];
  const { id, chat } = await setup(page);
  await deleteClip(chat, 'Delete the first clip', 'The first is gone.', 1);
  await deleteClip(chat, 'Delete the second clip', 'The second is gone.', 2);
  await expect.poll(() => liveIds(page)).toEqual([]);
  await flushNow(page);
  await reopen(page, id);
  const again = await openChat(page);
  await expect(button(again, 'Revert')).toHaveCount(2);
  await send(again, 'What is left?');
  await expect(again.getByText('Looking.', { exact: true })).toBeVisible();
  await expect(button(again, 'Revert')).toHaveCount(0);
  await release();
  await expect(button(again, 'Revert')).toHaveCount(3);
  await button(again, 'Revert').first().click();
  await button(again, 'Yes').click();
  await expect.poll(async () => (await liveIds(page)).sort()).toEqual(['clipA', 'clipB']);
  await expect(again.getByText(EMPTY, { exact: true })).toBeVisible();
  // Row 19, no "updated elsewhere" conflict: the reverted document is saved over the earlier autosaves.
  await flushNow(page);
  await reopen(page, id);
  expect((await liveIds(page)).sort()).toEqual(['clipA', 'clipB']);
});

test('row 19: No keeps the turn; a Revert whose write fails says why and changes nothing, and the next try works', async ({ page }) => {
  script = deleteTurn(1, 'clipA', 'Clip A is gone.');
  const { chat } = await setup(page);
  await deleteClip(chat, 'Delete the first clip', 'Clip A is gone.', 1);
  await button(chat, 'Revert').click();
  await button(chat, 'No').click();
  await expect(chat.getByText('Undo this and everything after?', { exact: true })).toHaveCount(0);
  await expect(chat.getByText('Clip A is gone.', { exact: true })).toBeVisible();
  expect(await liveIds(page)).toEqual(['clipB']);
  // The next write of the conversation row fails once.
  await page.evaluate(async () => {
    const p = '/src/store/database.ts'; const { projectStore } = await import(p), real = projectStore.putRow;
    projectStore.putRow = async function (store: string, value: { conversation?: unknown }) {
      if (!value.conversation) return real.call(projectStore, store, value);
      projectStore.putRow = real;
      throw new Error('disk full');
    };
  });
  await button(chat, 'Revert').click();
  await button(chat, 'Yes').click();
  await expect(chat.getByText('disk full', { exact: true })).toBeVisible();
  expect(await liveIds(page)).toEqual(['clipB']);
  await button(chat, 'Revert').click();
  await button(chat, 'Yes').click();
  await expect.poll(async () => (await liveIds(page)).sort()).toEqual(['clipA', 'clipB']);
  await expect(chat.getByText('disk full', { exact: true })).toHaveCount(0);
});

test('row 21: Ctrl+Z after an agent turn takes back the agent\'s command', async ({ page }) => {
  script = deleteTurn(1, 'clipA', 'Clip A is gone.');
  const { chat } = await setup(page);
  await deleteClip(chat, 'Delete the first clip', 'Clip A is gone.', 1);
  expect(await undoStack(page)).toEqual([{ label: 'Delete items', source: 'agent' }]);
  await undoKey(page);
  await expect.poll(async () => (await liveIds(page)).sort()).toEqual(['clipA', 'clipB']);
  expect(await undoStack(page)).toEqual([]);
  await expect(chat.getByText('Clip A is gone.', { exact: true })).toBeVisible();
});

test('row 26: a reload in the middle of a turn keeps its finished step and marks it interrupted; a new turn starts at once, and the Revert takes both back', async ({ page }) => {
  script = [...deleteTurn(1, 'clipA', '').slice(0, 2), { now: data(text('Now the second one.')), later: data(...DONE) }, { now: data(text('Ready again.'), ...DONE) }];
  const { chat } = await setup(page);
  await send(chat, 'Delete both clips');
  // The third reply is asked for only after the delete's step, so its text means that the step is over.
  await expect(chat.getByText('Now the second one.', { exact: true })).toBeVisible();
  await flushNow(page);
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved locally');
  const again = await openChat(page);
  await expect(again.getByText('Response interrupted', { exact: true })).toBeVisible();
  // The reload asks the model nothing by itself: these are the first turn's requests.
  expect(seen).toEqual([CHAT, CHAT, CHAT]);
  await expect(doneRow(again)).toBeVisible();
  expect(await liveIds(page)).toEqual(['clipB']);
  await expect(button(again, 'Stop')).toHaveCount(0);
  await send(again, 'Are you there?');
  await expect(again.getByText('Ready again.', { exact: true })).toBeVisible();
  await expect(button(again, 'Revert')).toHaveCount(2);
  await button(again, 'Revert').first().click();
  await button(again, 'Yes').click();
  await expect.poll(async () => (await liveIds(page)).sort()).toEqual(['clipA', 'clipB']);
});

test('row 42: the user deletes a clip while a turn runs; the agent\'s next write is refused once and its second try works, all in one undo history', async ({ page }) => {
  const remove = (id: string) => call(id, 'deleteItems', { itemIds: ['clipA'] });
  script = [{ now: call('c1', 'context', {}) }, { now: data(text('On it: removing Clip A.')), later: remove('d1') }, { now: remove('d2') }, { now: data(text('Both are gone.'), ...DONE) }];
  const { chat } = await setup(page);
  await send(chat, 'Delete the first clip');
  await expect(chat.getByText('On it: removing Clip A.', { exact: true })).toBeVisible();
  await deleteByHand(page, 'clipB');
  await expect.poll(() => liveIds(page)).toEqual(['clipA']);
  await expect(button(chat, 'Stop')).toBeVisible();
  await release();
  await expect(chat.getByText('Both are gone.', { exact: true })).toBeVisible();
  await expect(chat.getByText(/^STALE_READ_REFRESHED: /)).toHaveCount(1);
  expect(await liveIds(page)).toEqual([]);
  expect(await undoStack(page)).toEqual([{ label: 'Delete items', source: 'user' }, { label: 'Delete items', source: 'agent' }]);
});
