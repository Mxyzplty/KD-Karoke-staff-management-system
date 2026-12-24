// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 3a, the fixes after its review, in Chromium (lane E scratch `t20-3a-fix-brief (C).md`, points 5-7): a customise text
// is never lost without a notice, and a number the window field can't read never removes the stored window. Each row is red
// against f539f25a. No model answers here: the rows need none, and C3's connection points at a port with no server.
import { test, expect, type Page } from '@playwright/test';
import { guard, notices, skipTour, viewState } from './t02-support';
import { docWith, liveIds, openProject } from './t17-support';

test.use({ viewport: { width: 1400, height: 900 } });
const leaks = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => { leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => { expect(leaks.get(page), 'requests that left localhost').toEqual([]); });

const aiChat = (page: Page) => page.getByRole('complementary', { name: 'Left panel' }).getByRole('region', { name: 'AI chat' });
const message = (page: Page) => aiChat(page).getByRole('textbox', { name: 'Message' });
const openAi = async (page: Page) => { await page.getByRole('complementary', { name: 'Left panel' }).getByRole('tab', { name: 'AI' }).click(); await expect(message(page)).toBeVisible(); };
/** Fills §31's dialog for `name` and adds the graphic. */
async function addWith(page: Page, name: string, text: string) {
  const dialog = page.getByRole('dialog', { name: `Add "${name}"`, exact: true });
  await dialog.getByRole('textbox', { name: 'Customise', exact: true }).fill(text);
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(notices(page)).toContainText(`Applied "${name}" — 1 item(s)`);
}

test('C1 (point 5): below 1024 px the graphic is placed and one notice names the text that was not sent; nothing waits for a wider window', async ({ page }) => {
  await page.goto('/');
  await openProject(page, docWith(['clipA', 'clipB']), false, 'T20 composer');
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.getByRole('navigation', { name: 'Editor panels' }).getByRole('tab', { name: 'Motion' }).click();
  await page.getByRole('group', { name: 'Built-in presets (10)' }).getByRole('button', { name: 'Title Wipe', exact: true }).click();
  await addWith(page, 'Title Wipe', 'make it red');
  await expect.poll(async () => (await liveIds(page)).length).toBe(3);
  await expect(notices(page).getByText('window at least 1024 px wide')).toHaveCount(1);
  await expect(notices(page).getByText('window at least 1024 px wide')).toContainText('Customise the "Title Wipe" preset: make it red');
  expect(await viewState(page, v => v.left)).toBe('footage');
  await page.setViewportSize({ width: 1400, height: 900 });
  await openAi(page);
  await expect(aiChat(page).getByText('Connect a model to use the AI chat.', { exact: true })).toBeVisible();
  await expect(message(page)).toHaveValue('');
});

test('C2 (point 6): a refused text leaves the composer\'s draft and a notice names it, at most 500 characters; with the draft erased it goes to the composer', async ({ page }) => {
  await page.goto('/');
  await openProject(page, docWith(['clipA', 'clipB']), false, 'T20 composer');
  await openAi(page);
  await message(page).fill('My draft');
  const styles = async (text: string) => {
    await page.getByRole('navigation', { name: 'Tools' }).getByRole('tab', { name: 'Style presets', exact: true }).click();
    await page.getByRole('group', { name: 'Presets', exact: true }).getByRole('button', { name: 'Side Panel', exact: true }).click();
    await addWith(page, 'Side Panel', text);
  };
  await styles(`make it red ${'x'.repeat(600)}`);
  const sent = `Customise the "Side Panel" preset: make it red ${'x'.repeat(600)}`;
  await expect(notices(page).getByText('Not sent')).toHaveCount(1);
  await expect(notices(page).getByText('Not sent')).toContainText(sent.slice(0, 500));
  await expect(notices(page).getByText('Not sent')).not.toContainText(sent.slice(0, 501));
  await expect(message(page)).toHaveValue('My draft');
  await message(page).fill('');
  await styles('make it blue');
  await expect(message(page)).toHaveValue('Customise the "Side Panel" preset: make it blue');
  await expect(notices(page).getByText('Not sent')).toHaveCount(1);
});

test('C3 (point 7): text the window field can\'t read shows the error and keeps the stored window; the error goes with the field', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const p = '/src/store/database.ts'; const { projectStore } = await import(p);
    await projectStore.putRow('settings', { id: 'providers', connections: [{ id: 'mock', label: 'Mock', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1' }], fallback: { connection: 'mock', model: 'gpt-mock' }, jobs: {}, speech: 'local', windows: { [JSON.stringify(['mock', 'gpt-mock'])]: 10000 } });
  });
  const windows = () => page.evaluate(async () => { const p = '/src/store/database.ts'; const { projectStore } = await import(p); return (await projectStore.row('settings', 'providers')).windows as Record<string, number>; });
  const key = JSON.stringify(['mock', 'gpt-mock']);
  await openProject(page, docWith(['clipA', 'clipB']), false, 'T20 composer');
  await openAi(page);
  const context = aiChat(page).getByRole('group', { name: 'Context' }), field = context.getByRole('spinbutton', { name: 'Context window (tokens)' });
  const error = aiChat(page).getByText('Enter a whole number of tokens.', { exact: true });
  await context.getByRole('button', { name: 'Change', exact: true }).click();
  await expect(field).toHaveValue('10000');
  // Typed, not filled: Playwright's fill() refuses a number field's unreadable text.
  await field.press('ControlOrMeta+a');
  await field.pressSequentially('12e');
  await context.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(error).toBeVisible();
  await expect(field).toBeVisible();
  expect(await windows()).toEqual({ [key]: 10000 });
  await context.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(error).toHaveCount(0);
  await context.getByRole('button', { name: 'Change', exact: true }).click();
  await expect(field).toHaveValue('10000');
  await expect(error).toHaveCount(0);
  await field.fill('20000');
  await context.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(field).toHaveCount(0);
  expect(await windows()).toEqual({ [key]: 20000 });
});
