// SPDX-License-Identifier: AGPL-3.0-only
// T20 rows 38 and 39 in Chromium: the interact cards in the chat panel, over a mock server that streams OpenAI SSE and serves the
// clips' pictures and files. The stock search itself is answered inside the page (`stockPage`), so nothing leaves localhost.
// Red until the cards' code (D115): with the stubs no card is drawn.
import { test, expect, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ffmpegAvailable, media } from '../media-fixtures';
import { blurAll, guard, skipTour } from './t02-support';
import { docWith, openProject, reopen, undoStack } from './t17-support';

test.use({ viewport: { width: 1400, height: 900 } });
const CHAT = '/openai/v1/chat/completions';
const GREETING = 'Add footage to this project and I can help you edit it.';
let server: Server, origin = '', script: string[] = [], bodies: any[] = [];
/** The mock server's files by path, the paths that answer 500 for now, and those that never answer. A path in none is a 404. */
const files = new Map<string, { type: string; body: Buffer }>(), failing = new Set<string>(), held = new Set<string>();

const data = (...events: unknown[]) => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const say = (content: string) => data(chunk({ content }), chunk({}, 'stop'), '[DONE]');
const call = (id: string, name: string, args: unknown) => data(chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, 'tool_calls'), '[DONE]');

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', part => parts.push(part));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0], file = files.get(path);
      res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
      if (held.has(path)) return;
      if (failing.has(path)) { res.statusCode = 500; res.end(); return; }
      if (file) { res.writeHead(200, { 'content-type': file.type }); res.end(file.body); return; }
      const body = Buffer.concat(parts).toString('utf8');
      // Only the chat's own requests take a scripted reply: another job (an import can start one) has no agentTodo tool.
      const reply = path === CHAT && body.includes('"agentTodo"') ? script.shift() : undefined;
      if (reply === undefined) { res.statusCode = 404; res.end(); return; }
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(reply);
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise(r => server.close(r)); });

const leaks = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => { script = []; bodies = []; files.clear(); failing.clear(); held.clear(); leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(({ page }) => { expect(leaks.get(page), 'requests that left localhost').toEqual([]); });

async function openChat(page: Page) {
  const left = page.getByRole('complementary', { name: 'Left panel' });
  await left.getByRole('tab', { name: 'AI' }).click();
  return left.getByRole('region', { name: 'AI chat' });
}
/** A project with two clips and a connected model, the AI tab open. */
async function setup(page: Page) {
  await page.goto('/');
  await page.evaluate(async baseUrl => {
    const p = '/src/store/database.ts'; const { projectStore } = await import(p);
    await projectStore.putRow('settings', { id: 'providers', connections: [{ id: 'mock', label: 'Mock', protocol: 'openai', baseUrl }], fallback: { connection: 'mock', model: 'gpt-mock' }, jobs: {}, speech: 'local' });
  }, origin + '/openai/v1');
  const id = await openProject(page, docWith(['clipA', 'clipB']), false, 'T20 cards'), chat = await openChat(page);
  await expect(chat.getByText(GREETING, { exact: true })).toBeVisible();
  return { id, chat };
}
async function send(chat: Locator, message: string) { const input = chat.getByRole('textbox', { name: 'Message' }); await input.fill(message); await input.press('Enter'); }
const cardOf = (chat: Locator, prompt: string) => chat.getByRole('group', { name: prompt, exact: true });
const button = (card: Locator, name: string) => card.getByRole('button', { name, exact: true });
/** The text of the last user message the model got. */
const lastUser = () => String(bodies.at(-1).messages.filter((m: any) => m.role === 'user').at(-1).content);
const linkCount = (page: Page, id: string) => page.evaluate(async id => { const p = '/src/store/database.ts'; return (await (await import(p)).projectStore.projectAssets(id)).length as number; }, id);

/** Two stock videos of 1 s on the mock server: the second one's picture is a 404. */
function stockFiles() {
  files.set('/sea-1.png', { type: 'image/png', body: readFileSync(media('still.png')) });
  for (const n of [1, 2]) files.set(`/sea-${n}.mp4`, { type: 'video/mp4', body: readFileSync(media('h264-aac.mp4')) });
}
/** The page answers its own Pexels search with the two stock videos. */
async function stockPage(page: Page) {
  const videos = [1, 2].map(n => ({ id: n, width: 320, height: 180, duration: 1, url: 'https://www.pexels.com/v', image: `${origin}/sea-${n}.png`, user: { name: 'Vid' }, video_files: [{ file_type: 'video/mp4', width: 320, height: 180, link: `${origin}/sea-${n}.mp4` }] }));
  await page.addInitScript(videos => {
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => String(input).startsWith('https://api.pexels.com/') ? Promise.resolve(new Response(JSON.stringify({ videos }), { headers: { 'content-type': 'application/json' } })) : real(input, init);
  }, videos);
}
const savePexelsKey = (page: Page) => page.evaluate(async () => { const p = '/src/media/stock.ts', s = '/src/store/database.ts'; await (await import(p)).saveKey((await import(s)).projectStore, 'pexels', 'pk'); });
const PROMPT = 'Which sea clips?';
const clipReplies = () => [
  call('s1', 'searchExternalMedia', { query: 'sea', type: 'video', count: 2 }),
  call('k1', 'interact', { type: 'clips', prompt: PROMPT, selection: { mode: 'multiple', allowTrim: true }, options: [
    { externalId: 'pexels-video-1', label: 'Sea one', range: { start: 0, end: 1 }, reason: 'Calm water' },
    { externalId: 'pexels-video-2', label: 'Sea two', range: { start: 0.2, end: 0.8 } },
  ] }),
];

test('C1 (row 38): a font card shows each option in its own font, takes a pick by keyboard, starts a turn, and is read-only after a reload', async ({ page }) => {
  script = [call('k1', 'interact', { type: 'fonts', prompt: 'Which title font?', sampleText: 'Harbour lights', options: [
    { family: 'Roboto', postScriptName: 'Roboto-Regular', reason: 'Quiet' }, { family: 'Roboto', postScriptName: 'Roboto-Bold', reason: 'Strong' },
  ] }), say('Bold it is.')];
  const { id, chat } = await setup(page);
  await send(chat, 'Pick a title font');
  const card = cardOf(chat, 'Which title font?'), samples = card.locator('[data-ready]'), use = button(card, 'Use font');
  const regular = card.getByRole('radio', { name: 'Roboto Regular', exact: true }), bold = card.getByRole('radio', { name: 'Roboto Bold', exact: true });
  await expect(card).toBeVisible();
  await expect(samples).toHaveText(['Harbour lights', 'Harbour lights']);
  for (const [i, weight] of ['400', '700'].entries()) {
    await expect(samples.nth(i)).toHaveAttribute('data-ready', 'true');
    await expect(samples.nth(i)).toHaveCSS('font-family', /Roboto/); await expect(samples.nth(i)).toHaveCSS('font-weight', weight);
  }
  await expect(card.getByText('Strong')).toBeVisible();
  await expect(button(card, 'Skip')).toHaveCount(0);
  await expect(card.getByText('0 selected', { exact: true })).toBeVisible();
  await expect(use).toBeDisabled();
  // Keyboard only: Space picks, an arrow moves the pick, Tab leaves the radio group for the button.
  await regular.focus(); await page.keyboard.press('Space');
  await expect(regular).toBeChecked();
  await page.keyboard.press('ArrowDown');
  await expect(bold).toBeChecked(); await expect(regular).not.toBeChecked();
  await expect(card.getByText('1 selected', { exact: true })).toBeVisible();
  await page.keyboard.press('Tab'); await expect(use).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(chat.getByText('Which title font? — Roboto Bold', { exact: true })).toBeVisible();
  await expect(chat.getByText('Bold it is.', { exact: true })).toBeVisible();
  expect(lastUser()).toContain('Which title font? — Roboto Bold\n\nCard answer: '); expect(lastUser()).toContain('"selected":["option-2"]');
  expect(await undoStack(page)).toEqual([]);
  const readOnly = async (card: Locator) => {
    await expect(card.getByText('Your choice: Roboto Bold', { exact: true })).toBeVisible();
    await expect(card.getByRole('radio', { name: 'Roboto Bold', exact: true })).toBeChecked();
    for (const radio of await card.getByRole('radio').all()) await expect(radio).toBeDisabled();
    await expect(card.getByRole('button')).toHaveCount(0);
  };
  await readOnly(card);
  await reopen(page, id);
  const again = cardOf(await openChat(page), 'Which title font?');
  await readOnly(again);
  await expect(again.locator('[data-ready="true"]')).toHaveCount(2);
});

test('C2 (row 39): a clip carousel with a counter, a trim and a picture that does not load; the submit imports only the chosen clip, as one undo step', async ({ page }) => {
  test.skip(!ffmpegAvailable(), 'ffmpeg generates the clips');
  stockFiles(); await stockPage(page);
  script = [...clipReplies(), say('Placing Sea one.')];
  const { id, chat } = await setup(page), before = await linkCount(page, id);
  await savePexelsKey(page);
  await send(chat, 'Find sea clips');
  const card = cardOf(chat, PROMPT), tiles = card.getByRole('listitem'), use = button(card, 'Use selected');
  const one = card.getByRole('checkbox', { name: 'Sea one', exact: true }), two = card.getByRole('checkbox', { name: 'Sea two', exact: true });
  await expect(tiles).toHaveCount(2);
  await expect.poll(() => tiles.first().locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(tiles.nth(1).getByText('▷', { exact: true })).toBeVisible(); await expect(tiles.nth(1).locator('img')).toHaveCount(0);
  await expect(tiles.first().getByLabel('Duration 0:01')).toBeVisible();
  await expect(tiles.first()).toContainText('0 – 1 s'); await expect(tiles.first()).toContainText('Calm water'); await expect(tiles.nth(1)).toContainText('0.2 – 0.8 s');
  await expect(use).toBeDisabled(); await expect(button(card, 'AI picks')).toBeEnabled(); await expect(button(card, 'Skip')).toBeEnabled();
  await one.focus(); await page.keyboard.press('Space'); await two.check();
  await expect(card.getByText('2 selected', { exact: true })).toBeVisible();
  await two.uncheck();
  await expect(card.getByText('1 selected', { exact: true })).toBeVisible();
  await expect(card.getByLabel('End of Sea two in seconds')).toHaveCount(0);
  await card.getByLabel('End of Sea one in seconds').fill('0.6');
  await expect(tiles.first()).toContainText('0 – 0.6 s');
  // The search and the card took nothing into the project.
  expect(await linkCount(page, id)).toBe(before); expect(await undoStack(page)).toEqual([]);
  await use.click();
  await expect(chat.getByText('Placing Sea one.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(card.getByText('Your choice: Sea one', { exact: true })).toBeVisible();
  await expect(one).toBeDisabled(); await expect(card.getByRole('button')).toHaveCount(0);
  expect(lastUser()).toContain('"selected":["option-1"]'); expect(lastUser()).toContain('"trims":{"option-1":{"start":0,"end":0.6}}'); expect(lastUser()).toContain('"assets":{"option-1":"');
  expect(await linkCount(page, id)).toBe(before + 1);
  await expect.poll(() => undoStack(page)).toEqual([{ label: 'Add media', source: 'user' }]);
  await blurAll(page); await page.keyboard.press('Control+z');
  await expect.poll(() => linkCount(page, id)).toBe(before);
  await expect(card.getByText('Your choice: Sea one', { exact: true })).toBeVisible();
});

test('C3 (row 39): an open card is still open after a reload; a failed import starts no turn and names the clip; the second try works', async ({ page }) => {
  test.skip(!ffmpegAvailable(), 'ffmpeg generates the clips');
  stockFiles(); await stockPage(page);
  script = [...clipReplies(), say('Both are in.')];
  const { id, chat } = await setup(page), before = await linkCount(page, id);
  await savePexelsKey(page);
  await send(chat, 'Find sea clips');
  await expect(cardOf(chat, PROMPT)).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await reopen(page, id);
  const again = await openChat(page), card = cardOf(again, PROMPT), use = button(card, 'Use selected');
  for (const name of ['Sea one', 'Sea two']) await card.getByRole('checkbox', { name, exact: true }).check();
  failing.add('/sea-2.mp4');
  await use.click();
  await expect(card.getByRole('alert')).toHaveText(/^Could not add: Sea two \(.+\)\. Try again\.$/, { timeout: 20_000 });
  expect(bodies).toHaveLength(2); expect(await linkCount(page, id)).toBe(before); expect(await undoStack(page)).toEqual([]);
  failing.clear();
  await expect(use).toBeEnabled(); await use.click();
  await expect(again.getByText('Both are in.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(card.getByText('Your choice: Sea one, Sea two', { exact: true })).toBeVisible();
  expect(await linkCount(page, id)).toBe(before + 2);
  await expect.poll(() => undoStack(page)).toEqual([{ label: 'Add media', source: 'user' }]);
});

test('C4 (rows 38, 39): a choice card, then Stop during an import whose download never ends: the card is open again, with no error and no turn', async ({ page }) => {
  await stockPage(page);
  script = [call('k0', 'interact', { type: 'choice', prompt: 'Which length?', options: [{ label: '30 s', detail: 'Short' }, { label: '60 s' }] }), ...clipReplies()];
  const { id, chat } = await setup(page), before = await linkCount(page, id), stop = chat.getByRole('button', { name: 'Stop', exact: true });
  await savePexelsKey(page);
  await send(chat, 'Make a trailer');
  const lengths = cardOf(chat, 'Which length?'), choose = button(lengths, 'Choose');
  await expect(lengths.getByRole('radio')).toHaveCount(2);
  await expect(lengths.getByText('Short', { exact: true })).toBeVisible();
  await expect(choose).toBeDisabled(); await expect(button(lengths, 'AI picks')).toHaveCount(0); await expect(button(lengths, 'Skip')).toHaveCount(0);
  await lengths.getByRole('radio', { name: '60 s', exact: true }).check();
  await choose.click();
  await expect(chat.getByText('Which length? — 60 s', { exact: true })).toBeVisible();
  await expect(lengths.getByText('Your choice: 60 s', { exact: true })).toBeVisible();
  // The answer's turn searches and asks with the clip card.
  const card = cardOf(chat, PROMPT), use = button(card, 'Use selected'), one = card.getByRole('checkbox', { name: 'Sea one', exact: true });
  await one.check();
  await expect(use).toBeEnabled(); await expect(stop).toHaveCount(0);
  expect(lastUser()).toContain('"selected":["option-2"]');
  held.add('/sea-1.mp4');
  await use.click();
  await expect(card.getByRole('status')).toHaveText(/Adding the clips to the project/);
  await stop.click();
  await expect(card.getByRole('status')).toHaveCount(0); await expect(stop).toHaveCount(0);
  await expect(card.getByRole('alert')).toHaveCount(0);
  await expect(one).toBeChecked(); await expect(use).toBeEnabled();
  expect(bodies).toHaveLength(3); expect(await linkCount(page, id)).toBe(before); expect(await undoStack(page)).toEqual([]);
});
