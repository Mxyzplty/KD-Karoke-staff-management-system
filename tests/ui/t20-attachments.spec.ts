// SPDX-License-Identifier: AGPL-3.0-only
// T20 rows 12 and 31 in Chromium: a file goes from the chat's file input to the request body, next to the editor state, and its
// name is still shown after a reload; a file over the limit is refused. The mock server keeps each request's body. Nothing leaves localhost.
import { test, expect, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { guard, setViewState, skipTour } from './t02-support';
import { docWith, openProject } from './t17-support';

test.use({ viewport: { width: 1400, height: 900 } });
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
let server: Server, origin = '', bodies: any[] = [];

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', part => parts.push(part));
    req.on('end', () => {
      res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] ?? '*'); res.setHeader('access-control-allow-methods', 'POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
      if (req.url !== '/openai/v1/chat/completions') { res.statusCode = 404; res.end(); return; }
      bodies.push(JSON.parse(Buffer.concat(parts).toString('utf8')));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end([{ choices: [{ index: 0, delta: { content: 'I see it.' }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }].map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n');
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise(r => server.close(r)); });

const leaks = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => { bodies = []; leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => { expect(leaks.get(page), 'requests that left localhost').toEqual([]); });

async function openChat(page: Page) {
  const left = page.getByRole('complementary', { name: 'Left panel' });
  await left.getByRole('tab', { name: 'AI' }).click();
  return left.getByRole('region', { name: 'AI chat' });
}
async function setup(page: Page) {
  await page.goto('/');
  await page.evaluate(async baseUrl => {
    const p = '/src/store/database.ts'; const { projectStore } = await import(p);
    await projectStore.putRow('settings', { id: 'providers', connections: [{ id: 'mock', label: 'Mock', protocol: 'openai', baseUrl }], fallback: { connection: 'mock', model: 'gpt-mock' }, jobs: {}, speech: 'local' });
  }, origin + '/openai/v1');
  await openProject(page, docWith(['clipA', 'clipB']), false, 'T20 attachments');
  const chat = await openChat(page);
  await expect(chat.getByText('Add footage to this project and I can help you edit it.', { exact: true })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Attach a file', exact: true })).toBeEnabled();
  return chat;
}

test('UA1 (rows 12, 31): a picture goes out as an image part with the editor state; its name shows in the message, after a reload too', async ({ page }) => {
  const chat = await setup(page);
  await setViewState(page, { playheadMs: 500 });
  await chat.locator('input[type=file]').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(PNG, 'base64') });
  await expect(chat.getByRole('list', { name: 'Attached files' })).toContainText('dot.png');
  await chat.getByRole('textbox', { name: 'Message' }).fill('What is this?');
  await chat.getByRole('textbox', { name: 'Message' }).press('Enter');
  await expect(chat.getByText('I see it.', { exact: true })).toBeVisible();
  await expect(chat.getByRole('list', { name: 'Attached files' })).toHaveCount(0);
  await expect(chat.getByRole('list', { name: 'Attachments', exact: true })).toHaveText('dot.png');
  expect(bodies).toHaveLength(1);
  const content = bodies[0].messages.at(-1).content;
  expect(content.slice(0, 2)).toEqual([{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } }, { type: 'text', text: 'What is this?' }]);
  expect(content).toHaveLength(3);
  expect(JSON.parse(content[2].text.split('\n')[1]).playheadSeconds).toBe(0.5);
  // The turn's last draw comes after its last store write.
  await expect(chat.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved locally');
  const again = await openChat(page);
  await expect(again.getByRole('list', { name: 'Attachments', exact: true })).toHaveText('dot.png');
});

test('UA2 (row 31): a file of one byte over 16 MB is refused with a clear text, and nothing is sent', async ({ page }) => {
  const chat = await setup(page);
  await chat.locator('input[type=file]').setInputFiles({ name: 'long.txt', mimeType: 'text/plain', buffer: Buffer.alloc(16 * 1024 * 1024 + 1, 97) });
  await expect(chat.getByText("long.txt wasn't added: the files of one message can be 16 MB together.", { exact: true })).toBeVisible();
  await expect(chat.getByRole('list', { name: 'Attached files' })).toHaveCount(0);
  expect(bodies).toEqual([]);
});

test('UA3 (row 31): when a file can\'t be stored, the text and the file are back in the composer and nothing is sent', async ({ page }) => {
  const chat = await setup(page);
  await page.evaluate(async () => {
    const p = '/src/store/database.ts'; const { projectStore } = await import(p), put = projectStore.putRow.bind(projectStore);
    projectStore.putRow = async (store: string, value: { id: string }) => { if (value.id.startsWith('chatfile:')) throw new Error('disk full'); await put(store, value); };
  });
  await chat.locator('input[type=file]').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(PNG, 'base64') });
  await expect(chat.getByRole('list', { name: 'Attached files' })).toContainText('dot.png');
  await chat.getByRole('textbox', { name: 'Message' }).fill('What is this?');
  await chat.getByRole('textbox', { name: 'Message' }).press('Enter');
  await expect(chat.getByText("Your message couldn't be saved, so it wasn't sent. Try again.", { exact: true })).toBeVisible();
  await expect(chat.getByRole('textbox', { name: 'Message' })).toHaveValue('What is this?');
  await expect(chat.getByRole('list', { name: 'Attached files' })).toContainText('dot.png');
  expect(bodies).toEqual([]);
});
