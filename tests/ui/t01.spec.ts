// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, type Page } from '@playwright/test';

async function createProject(page: Page, title = 'Browser fixture') {
  return page.evaluate(async title => { const path = '/src/store/database.ts'; const { projectStore } = await import(path); return (await projectStore.create(title)).id as string; }, title);
}
async function edit(page: Page, fps: number) {
  await page.evaluate(async fps => { const path = '/src/editor.tsx'; const { activeSession } = await import(path); activeSession.update({ ...activeSession.document, fps }); await activeSession.flush(); }, fps);
}
// T17: a clean tab now refetches another tab's save (cross-tab channel); a tab with an unsaved change shows the conflict instead.
async function dirty(page: Page, fps: number) {
  await page.evaluate(async fps => { const path = '/src/editor.tsx'; const { activeSession } = await import(path); activeSession.update({ ...activeSession.document, fps }); }, fps);
}
test('empty wizard creates exactly one schema-4 empty project and navigates without a message handover or provider', async ({ page }) => {
  const external: string[] = []; page.on('request', r => { if (!['127.0.0.1', 'localhost'].includes(new URL(r.url()).hostname)) external.push(r.url()); });
  await page.goto('/'); await page.getByRole('button', { name: '＋ New Video', exact: true }).click();
  await expect(page.getByLabel('Step 1 of 2')).toBeVisible(); await expect(page.getByRole('heading', { name: 'Project Setup', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue', exact: true }).click(); await expect(page.getByLabel('Step 2 of 2')).toBeVisible();
  await page.getByRole('button', { name: 'Create Project', exact: true }).click(); await expect(page).toHaveURL(/\/project\/[^/]+$/); await expect(page.getByRole('status')).toHaveText('Saved locally');
  const result = await page.evaluate(async () => { const path = '/src/store/database.ts'; const { projectStore } = await import(path); const projects = await projectStore.list(); return { projects, saved: await projectStore.read(projects[0].id), keys: Object.keys(sessionStorage) }; });
  expect(result.projects).toHaveLength(1); expect(result.projects[0].title).toBe('Untitled Project');
  expect(result.saved.document).toEqual({ schemaVersion: 4, rev: 0, layerOrder: [], groups: {}, duration: 1000, fps: 30, size: { width: 1080, height: 1920 }, background: { type: 'color', value: 'transparent' }, tracks: [], items: [], transitions: [], markers: [] });
  expect(result.keys.some((key: string) => /message|model|chat/i.test(key))).toBe(false); expect(external).toEqual([]);
});
/** Every stored record of the page as "place key" → JSON text: all IndexedDB databases and stores, localStorage and sessionStorage. */
const storedRecords = (page: Page) => page.evaluate(async () => {
  const done = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  const records: Record<string, string> = {};
  for (const { name } of await indexedDB.databases()) {
    const db = await done(indexedDB.open(name!));
    for (const store of db.objectStoreNames) {
      const table = db.transaction(store).objectStore(store), [keys, values] = await Promise.all([done(table.getAllKeys()), done(table.getAll())]);
      keys.forEach((key, i) => { records[`${name}/${store} ${JSON.stringify(key)}`] = JSON.stringify(values[i]); });
    }
    db.close();
  }
  for (const [place, storage] of [['localStorage', localStorage], ['sessionStorage', sessionStorage]] as const) for (const key of Object.keys(storage)) records[`${place} ${key}`] = JSON.stringify(storage.getItem(key));
  return records;
});
// T01 audit L5. The chat store does not exist yet (T20): every database, store and key is read, so a chat record in a new place fails here too.
test('T01 audit L5: Create Project sends nothing and stores only the project and its document, so no chat message', async ({ page }) => {
  await page.goto('/'); await page.getByRole('button', { name: '＋ New Video', exact: true }).click();
  await page.getByRole('button', { name: 'Continue', exact: true }).click(); await expect(page.getByLabel('Step 2 of 2')).toBeVisible();
  const before = await storedRecords(page), sent: string[] = [];
  // The dev server's own Vite WebSocket opened with the page, before these listeners.
  page.on('request', r => { if (r.method() !== 'GET') sent.push(`${r.method()} ${r.url()}`); }); page.on('websocket', ws => sent.push(`WebSocket ${ws.url()}`));
  await page.getByRole('button', { name: 'Create Project', exact: true }).click(); await expect(page).toHaveURL(/\/project\/[^/]+$/); await expect(page.getByRole('status')).toHaveText('Saved locally');
  // Longer than the 3 s autosave debounce (store/autosave.ts), so a message put into the document when the editor opens is stored before the second snapshot.
  await page.waitForTimeout(4000); await expect(page.getByRole('status')).toHaveText('Saved locally');
  const after = await storedRecords(page), id = new URL(page.url()).pathname.split('/')[2];
  expect(Object.keys(before).filter(key => !(key in after)), 'removed records').toEqual([]);
  // The whole records, so a message inside the project or its document fails too.
  const changed = Object.fromEntries(Object.entries(after).filter(([key, value]) => before[key] !== value).map(([key, value]) => [key, JSON.parse(value)]));
  expect(changed).toEqual({
    [`cutframe/projects "${id}"`]: { id, title: 'Untitled Project', project_type: 'editing', processing_status: 'ready', template_id: null, style_id: null, is_demo: false, created_at: expect.any(String), updated_at: expect.any(String), last_accessed_at: expect.any(String), title_source: 'default' },
    [`cutframe/documents "${id}"`]: { projectId: id, document: { schemaVersion: 4, rev: 0, layerOrder: [], groups: {}, duration: 1000, fps: 30, size: { width: 1080, height: 1920 }, background: { type: 'color', value: 'transparent' }, tracks: [], items: [], transitions: [], markers: [] } },
  });
  expect(sent).toEqual([]);
});
test('two real Chromium pages and IndexedDB show conflict, preserve the first write, and support Keep mine and Reload', async ({ page, context }) => {
  await page.goto('/'); const id = await createProject(page); const other = await context.newPage();
  await Promise.all([page.goto(`/project/${id}`), other.goto(`/project/${id}`)]);
  await expect(page.getByRole('status')).toHaveText('Saved locally'); await expect(other.getByRole('status')).toHaveText('Saved locally');
  await dirty(other, 60); await edit(page, 24); await edit(other, 60);
  await expect(other.getByRole('group', { name: 'Resolve project conflict' })).toBeVisible();
  expect(await page.evaluate(async id => { const path = '/src/store/database.ts'; return (await (await import(path)).projectStore.read(id)).document; }, id)).toMatchObject({ fps: 24, rev: 1 });
  await dirty(page, 25); await other.getByRole('button', { name: 'Keep mine', exact: true }).click(); await expect(other.getByTestId('project-rev')).toHaveText('Saved revision: 2');
  await edit(page, 25); await expect(page.getByRole('group', { name: 'Resolve project conflict' })).toBeVisible();
  await page.getByRole('button', { name: 'Reload', exact: true }).click(); await expect(page.getByTestId('project-rev')).toHaveText('Saved revision: 2');
  await page.reload(); await expect(page.getByTestId('project-rev')).toHaveText('Saved revision: 2'); await expect(page.getByText('1080 × 1920 · 60 fps · 0 items')).toBeVisible();
});
test('unknown route redirects home with toast and notification shortcut; missing id is a full-screen failure', async ({ page }) => {
  await page.goto('/unknown-route'); await expect(page).toHaveURL('/'); await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('Page not found');
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('button')).toHaveCount(1);
  await page.keyboard.press('Alt+n'); await expect(page.getByRole('region', { name: 'Notifications' })).toBeFocused();
  await page.goto('/project/missing-id'); await expect(page.getByRole('heading', { name: 'Failed to load project' })).toBeVisible(); await expect(page.getByText('Project not found.', { exact: true })).toBeVisible(); await expect(page.locator('header')).toHaveCount(0);
  await page.getByRole('button', { name: '‹ Back to home' }).click(); await expect(page).toHaveURL('/');
});
test('storage open failure has a separate Retry route', async ({ page }) => {
  await page.addInitScript(() => { const open = IDBFactory.prototype.open; let fail = true; IDBFactory.prototype.open = function (...args) { if (fail) { fail = false; throw new DOMException('Blocked storage', 'SecurityError'); } return open.apply(this, args); }; });
  await page.goto('/project/some-id'); await expect(page.getByText('Couldn’t open this project. Browser storage could not be read.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click(); await expect(page.getByText('Project not found.', { exact: true })).toBeVisible();
});
test('theme cycles through all three saved states; help and later-ticket entry points are explicit', async ({ page }) => {
  await page.goto('/'); await page.getByRole('button', { name: 'Theme: system' }).click(); await page.reload(); await expect(page.getByRole('button', { name: 'Theme: light' })).toBeVisible();
  await page.getByRole('button', { name: 'Theme: light' }).click(); await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark'); await page.getByRole('button', { name: 'Theme: dark' }).click();
  for (const route of ['/assets', '/settings', '/costs']) { await page.goto(route); await page.getByRole('button', { name: 'Help & Resources' }).click(); await expect(page.getByRole('menuitem', { name: 'Agent-setup guide' })).toBeVisible(); }
  await page.getByRole('menuitem', { name: 'Community' }).click(); await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('No community space has been set up yet.');
  await page.goto('/'); await page.getByRole('button', { name: '＋ New Video', exact: true }).click(); await page.getByRole('button', { name: 'From your library', exact: true }).click();
  // T14 built the reference library: an empty store shows "0 saved" and the empty state (T14 tests the filled library).
  await expect(page.getByText('0 saved', { exact: true })).toBeVisible(); await expect(page.getByText('No reference videos yet.', { exact: true })).toBeVisible();
});
test('project and media quota errors surface STORAGE_QUOTA visibly, with failed writes rolled back', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page); await page.goto(`/project/${id}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  await page.evaluate(() => { const put = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function (...args) { if (this.name === 'documents') throw new DOMException('full', 'QuotaExceededError'); return put.apply(this, args); }; });
  await edit(page, 60); await expect(page.getByRole('alert')).toContainText('STORAGE_QUOTA'); await expect(page.getByRole('alert')).toContainText('Free disk space');
  await page.goto('/assets'); await page.evaluate(() => { FileSystemFileHandle.prototype.createWritable = async () => { throw new DOMException('full', 'QuotaExceededError'); }; });
  await page.getByLabel('Upload media').setInputFiles({ name: 'quota.png', mimeType: 'image/png', buffer: Buffer.from('test') });
  await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('STORAGE_QUOTA'); await expect(page.getByRole('tab', { name: 'Assets (0)', exact: true })).toBeVisible();
});
test('library UI persists OPFS bytes, nested folders, move, rename, usage warning and deletion across reload', async ({ page }) => {
  await page.goto('/assets');
  await page.getByRole('button', { name: 'New folder', exact: true }).click(); await page.getByLabel('Folder name').fill('Outer'); await page.getByLabel('Folder name').press('Enter');
  await page.getByRole('button', { name: 'Open folder Outer' }).click(); await page.getByRole('button', { name: 'New folder', exact: true }).click(); await page.getByLabel('Folder name').fill('Inner'); await page.getByLabel('Folder name').press('Enter');
  await page.getByLabel('Upload media').setInputFiles({ name: 'tiny.png', mimeType: 'image/png', buffer: Buffer.from([137, 80, 78, 71]) });
  await expect(page.getByText('tiny.png', { exact: true })).toBeVisible(); await expect.poll(() => page.evaluate(async () => { const path = '/src/store/database.ts'; return (await (await import(path)).projectStore.library()).assets[0]?.processing_status ?? 'uploading'; })).not.toBe('uploading'); await page.reload(); await page.getByRole('button', { name: 'Open folder Outer' }).click();
  await page.getByText('tiny.png', { exact: true }).dblclick(); await page.getByLabel('Asset name', { exact: true }).fill('renamed.png'); await page.getByLabel('Asset name', { exact: true }).press('Enter');
  await page.getByLabel('Select renamed.png', { exact: true }).check(); await page.getByRole('button', { name: 'Move', exact: true }).click(); await page.getByRole('group', { name: 'Move to', exact: true }).getByRole('button', { name: 'Outer / Inner', exact: true }).click();
  await page.getByRole('button', { name: 'Open folder Inner' }).click(); await expect(page.getByText('renamed.png', { exact: true })).toBeVisible();
  const fixture = await page.evaluate(async () => { const path = '/src/store/database.ts'; const { projectStore } = await import(path); const a = (await projectStore.library()).assets[0]; const p = await projectStore.create('Usage fixture'); await projectStore.attach(p.id, a.id); return { bytes: Array.from(new Uint8Array(await (await projectStore.media.read(a.id)).arrayBuffer())), id: a.id }; });
  expect(fixture.bytes).toEqual([137, 80, 78, 71]);
  await page.getByText('renamed.png', { exact: true }).click({ button: 'right' }); await page.getByRole('menuitem', { name: 'Delete (1)' }).click();
  await expect(page.getByRole('dialog', { name: 'Delete 1 asset(s)' })).toContainText('Used in 1 project(s)'); await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click(); await expect(page.getByText('renamed.png', { exact: true })).toHaveCount(0);
  await page.reload(); expect(await page.evaluate(async () => { const path = '/src/store/database.ts'; return (await (await import(path)).projectStore.library()).assets.length; })).toBe(0);
});
test('home UI shows scripted five-project order and updated-date labels with an injected clock', async ({ page }) => {
  const now = new Date('2026-10-27T12:00:00Z'); await page.clock.setFixedTime(now); await page.goto('/');
  await page.evaluate(async timestamp => {
    const path = '/src/store/database.ts'; const { ProjectStore } = await import(path); let clock = timestamp;
    const store = new ProjectStore('cutframe', () => clock), records = [];
    for (let n = 0; n < 5; n++) { clock = timestamp - n * 86400000; records.push(await store.create(`Fixture ${n}`)); }
    for (const [i, n] of [2, 0, 4, 1, 3].entries()) { clock = timestamp + i * 1000; await store.openProject(records[n].id); }
    await store.close();
  }, now.getTime());
  await page.reload(); const rows = page.locator('.project-list li');
  await expect(rows.locator('.project-title')).toHaveText(['Fixture 3', 'Fixture 1', 'Fixture 4', 'Fixture 0', 'Fixture 2']); await expect(rows.locator('time')).toHaveText(['3d ago', '1d ago', '4d ago', 'Today', '2d ago']);
  await rows.first().hover(); await page.getByRole('button', { name: 'Actions for Fixture 3' }).click(); await page.getByRole('menuitem', { name: 'Rename' }).click(); await page.getByLabel('Project title').fill('   '); await page.getByLabel('Project title').press('Enter'); await expect(rows.first().locator('.project-title')).toHaveText('Fixture 3');
});
test('folder-only deletion moves children up; deleting everything removes the nested tree through the UI', async ({ page }) => {
  await page.goto('/assets');
  await page.getByRole('button', { name: 'New folder', exact: true }).click(); await page.getByLabel('Folder name').fill('Cancelled'); await page.getByLabel('Folder name').press('Escape');
  await expect(page.getByRole('button', { name: 'Open folder Cancelled' })).toHaveCount(0);
  await page.evaluate(async () => { const path = '/src/store/database.ts'; const { projectStore } = await import(path); const outer = await projectStore.createFolder('Outer'); await projectStore.createFolder('Inner', outer.id); await projectStore.upload(new File(['a'], 'in-tree.png', { type: 'image/png' }), outer.id); });
  await page.reload(); await page.getByRole('button', { name: 'Actions for folder Outer' }).click(); await page.getByRole('menuitem', { name: 'Delete folder', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Delete folder', exact: true })).toContainText('1 assets and 1 subfolders'); await page.getByRole('button', { name: 'Delete folder only', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open folder Inner' })).toBeVisible(); await expect(page.getByText('in-tree.png', { exact: true })).toBeVisible();
  await page.getByLabel('Select in-tree.png', { exact: true }).check(); await page.getByRole('button', { name: 'Move', exact: true }).click(); await expect(page.getByRole('group', { name: 'Move to', exact: true }).getByRole('button', { name: 'All assets', exact: true })).toBeDisabled(); await page.getByRole('group', { name: 'Move to', exact: true }).getByRole('button', { name: 'Inner', exact: true }).click();
  await page.getByRole('button', { name: 'Actions for folder Inner' }).click(); await page.getByRole('menuitem', { name: 'Delete folder', exact: true }).click(); await page.getByRole('button', { name: 'Delete everything', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Delete folder', exact: true })).toHaveCount(0); await expect(page.getByRole('tab', { name: 'Assets (0)', exact: true })).toBeVisible();
  await page.reload(); await expect(page.getByRole('button', { name: 'Open folder Inner' })).toHaveCount(0); await expect(page.getByRole('tab', { name: 'Assets (0)', exact: true })).toBeVisible();
});
test('library view and sorting survive the Exports subtab and reset after navigation; filters apply and clear; search runs the T19 footage search', async ({ page }) => {
  await page.goto('/assets'); await page.getByRole('button', { name: 'List', exact: true }).click(); await page.getByLabel('Sort field').selectOption('recorded'); await page.getByRole('button', { name: 'DESC', exact: true }).click();
  await page.getByRole('tab', { name: 'Exports', exact: true }).click(); await page.getByRole('tab', { name: 'Assets (0)', exact: true }).click(); await expect(page.getByRole('button', { name: 'List', exact: true })).toHaveAttribute('aria-pressed', 'true'); await expect(page.getByLabel('Sort field')).toHaveValue('recorded'); await expect(page.getByRole('button', { name: 'ASC', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Filters', exact: true }).click(); await page.getByLabel('Location', { exact: true }).fill('Singapore'); await page.getByRole('button', { name: 'Apply Filters' }).click(); await expect(page.getByRole('button', { name: 'Filters active', exact: true })).toBeVisible(); await page.getByRole('button', { name: 'Clear', exact: true }).click();
  // T19 (was: an explicit stub): the search runs; UI runs have no models, so the service answers with no rows here (T19's own specs cover results).
  await page.evaluate(async () => { const p = '/src/analysis/service.ts'; const { analysisService } = await import(p); analysisService.search = async (_store: unknown, request: { query: string }) => ({ query: request.query, results: [], metadata: { totalResults: 0, sources: { embedding: 0, filename: 0 } } }); });
  await page.getByLabel('Search media', { exact: true }).fill('Footage'); await page.getByLabel('Search media', { exact: true }).press('Enter'); await expect(page.getByRole('button', { name: 'New folder', exact: true })).toHaveCount(0); await expect(page.getByRole('heading', { name: 'No assets match your search' })).toBeVisible(); await page.getByRole('button', { name: 'Show clips', exact: true }).click(); await expect(page.getByRole('heading', { name: 'No clips match your search' })).toBeVisible();
  await page.getByRole('link', { name: 'Settings', exact: true }).click(); await page.getByRole('link', { name: 'Library', exact: true }).click(); await expect(page.getByRole('button', { name: 'Grid', exact: true })).toHaveAttribute('aria-pressed', 'true'); await expect(page.getByLabel('Sort field')).toHaveValue('uploaded'); await expect(page.getByRole('button', { name: 'DESC', exact: true })).toBeVisible();
});
test('identical two-tab edits resolve visibly with Keep mine without increasing the saved revision', async ({ page, context }) => {
  await page.goto('/'); const id = await createProject(page); const other = await context.newPage();
  await Promise.all([page.goto(`/project/${id}`), other.goto(`/project/${id}`)]);
  await expect(page.getByRole('status')).toHaveText('Saved locally'); await expect(other.getByRole('status')).toHaveText('Saved locally');
  await dirty(other, 24); await edit(page, 24); await edit(other, 24); await expect(other.getByRole('group', { name: 'Resolve project conflict' })).toBeVisible();
  await other.getByRole('button', { name: 'Keep mine', exact: true }).click();
  await expect(other.getByRole('status')).toHaveText('Saved locally'); await expect(other.getByRole('group', { name: 'Resolve project conflict' })).toHaveCount(0);
  await expect(other.getByRole('alert')).toHaveCount(0); await expect(other.getByTestId('project-rev')).toHaveText('Saved revision: 1');
  await other.reload(); await expect(other.getByTestId('project-rev')).toHaveText('Saved revision: 1');
});
test('real IndexedDB reload/edit/flush cannot silently revert the edit on a later unrelated save', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const storePath = '/src/store/database.ts', sessionPath = '/src/store/autosave.ts', modelPath = '/src/store/model.ts';
    const { ProjectStore } = await import(storePath), { AutosaveSession } = await import(sessionPath), { emptyDocument } = await import(modelPath);
    const store = new ProjectStore(`reload-race-${crypto.randomUUID()}`), project = await store.create(), session = new AutosaveSession(store, project.id, emptyDocument());
    try {
      const reloading = session.reload(); session.update({ ...session.document, fps: 60 }); const saving = session.flush(); await Promise.all([reloading, saving]);
      const before = { local: structuredClone(session.document), stored: (await store.read(project.id)).document, state: session.state };
      session.update({ ...session.document, duration: 2000 }); await session.flush();
      const after = { local: structuredClone(session.document), stored: (await store.read(project.id)).document, state: session.state };
      await session.keepMine(); session.update({ ...session.document, duration: 3000 }); await session.flush();
      return { before, after, resolved: { local: session.document, stored: (await store.read(project.id)).document, state: session.state } };
    } finally { await store.close(); }
  });
  expect(result.before).toMatchObject({ local: { fps: 60 }, stored: { fps: 30, rev: 0 }, state: 'conflict' });
  expect(result.after).toMatchObject({ local: { fps: 60, duration: 2000 }, stored: { fps: 30, duration: 1000, rev: 0 }, state: 'conflict' });
  expect(result.resolved.state).toBe('saved'); expect(result.resolved.stored).toMatchObject({ fps: 60, duration: 3000, rev: 2 }); expect(result.resolved.local).toEqual(result.resolved.stored);
});
test('Move menu stays clickable with a persistent upload notice and the notice can still be dismissed', async ({ page }) => {
  await page.goto('/assets'); await page.getByLabel('Upload media').setInputFiles({ name: 'notice.png', mimeType: 'image/png', buffer: Buffer.from([137, 80, 78, 71]) });
  const notices = page.getByRole('region', { name: 'Notifications' }); await expect(notices).toContainText('Media stored locally');
  await page.getByLabel('Select notice.png', { exact: true }).check(); await page.getByRole('button', { name: 'Move', exact: true }).click();
  const menu = page.getByRole('group', { name: 'Move to', exact: true });
  await menu.getByRole('button', { name: 'New folder…', exact: true }).click({ timeout: 3000 }); await page.getByLabel('Destination folder name', { exact: true }).press('Escape');
  await expect(notices).toContainText('Media stored locally'); await menu.getByRole('button', { name: 'Cancel', exact: true }).click({ timeout: 3000 });
  await expect(menu).toHaveCount(0); await notices.getByRole('button').click(); await expect(notices.getByRole('button')).toHaveCount(0);
});
// T01 audit F1: media timing is repaired before each editor save and an unrepairable timeline is not saved (findings part 3
// §45.2 line 293; error codes line 348). The repair is the export one: trim.to past sourceDuration is clamped to it
// (apps/web/src/export/prep.ts:28). Both cases go through the session editor.tsx builds (activeSession), not a hand-made one.
async function saveTrim(page: Page, to: number) {
  return page.evaluate(async to => {
    const editorPath = '/src/editor.tsx', storePath = '/src/store/database.ts';
    const { activeSession } = await import(editorPath), { projectStore } = await import(storePath);
    activeSession.update({ ...activeSession.document, tracks: [{ id: 'v1', kind: 'video', name: 'V1' }], layerOrder: [{ type: 'track', id: 'v1' }],
      items: [{ id: 'i1', type: 'video', trackId: 'v1', display: { from: 0, to: 1000 }, trim: { from: 0, to }, sourceDuration: 4000, playbackRate: 1 }] });
    await activeSession.flush();
    const stored = (await projectStore.read(activeSession.projectId)).document;
    return { state: activeSession.state as string, rev: stored.rev as number, storedTo: stored.items[0]?.trim.to ?? null };
  }, to);
}
test('T01 audit F1: an editor save clamps trim.to past sourceDuration to sourceDuration before it is stored', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page); await page.goto(`/project/${id}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  expect(await saveTrim(page, 5000)).toEqual({ state: 'saved', rev: 1, storedTo: 4000 });
});
test('T01 audit F1: an editor save with a non-finite trim is refused with the error state and nothing is stored', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page); await page.goto(`/project/${id}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  expect(await saveTrim(page, NaN)).toEqual({ state: 'error', rev: 0, storedTo: null });
});
// T01 audit F3: a failed save shows a notice (findings part 3 §45.2 line 293); STORAGE_QUOTA is the code for a full disk
// (error codes line 341). Leaving with "Back to home" (shell.tsx:119) inside the 3 s debounce must not drop that notice.
test('T01 audit F3: a final save that fails with QuotaExceededError on in-app leave shows a STORAGE_QUOTA notice', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page); await page.goto(`/project/${id}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  await page.evaluate(() => { const put = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function (...args) { if (this.name === 'documents') throw new DOMException('full', 'QuotaExceededError'); return put.apply(this, args); }; });
  await dirty(page, 60); await page.getByRole('button', { name: 'Back to home', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('STORAGE_QUOTA');
});
// T01 audit F1, stricter: the refused save carries the timing-check issue record (error codes §12 table after l.348).
test('T01 audit F1: a refused editor save carries the TRIM_TO_INVALID issue record', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page); await page.goto(`/project/${id}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  expect(await saveTrim(page, NaN)).toEqual({ state: 'error', rev: 0, storedTo: null });
  const issues = await page.evaluate(async () => { const editorPath = '/src/editor.tsx'; const { activeSession } = await import(editorPath); return (activeSession.error as { issues?: unknown }).issues ?? null; });
  expect(issues).toEqual([{ itemId: 'i1', code: 'TRIM_TO_INVALID', message: 'i1 has invalid trim.to (NaN)' }]);
});
// T01 fix review R1: the status line and the alert print session.error.message (shell.tsx:141, :143); a timing refusal shows
// no issue text there (the records stay on error.issues, checked above).
test('T01 review R1: a refused editor save shows no issue text in the status line or the alert', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page); await page.goto(`/project/${id}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  expect(await saveTrim(page, NaN)).toEqual({ state: 'error', rev: 0, storedTo: null });
  await expect(page.getByRole('alert')).toBeVisible();
  for (const role of ['status', 'alert'] as const) { await expect(page.getByRole(role)).not.toContainText('trim.to'); await expect(page.getByRole(role)).not.toContainText('i1'); }
});
// T01 fix review R3 (lane A ruling): findings part 3 §45.2 line 293 gives the refusal toast only "the latest change may not
// be saved"; the retry sentence belongs to failed saves. The dismiss label repeats the toast text, so an exact name is an
// exact text check.
test('T01 review R3: a timing refusal toast reads exactly "The latest change may not be saved."', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page); await page.goto(`/project/${id}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  expect(await saveTrim(page, NaN)).toEqual({ state: 'error', rev: 0, storedTo: null });
  const notices = page.getByRole('region', { name: 'Notifications' });
  await expect(notices.getByRole('button', { name: 'Dismiss The latest change may not be saved.', exact: true })).toBeVisible();
});
test('T01 review R3: a failed save toast keeps the retry sentence', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page); await page.goto(`/project/${id}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  await page.evaluate(() => { const put = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function (...args) { if (this.name === 'documents') throw new DOMException('full', 'QuotaExceededError'); return put.apply(this, args); }; });
  await edit(page, 60);
  const notices = page.getByRole('region', { name: 'Notifications' });
  await expect(notices).toContainText('STORAGE_QUOTA'); await expect(notices).toContainText('The latest change may not be saved. Saving will retry after the next change.');
});
// T01 audit F3b (lane A ruling, a documented Cutframe addition; the sources leave this case open): when the final flush of an
// in-app leave meets CONFLICT after teardown, a notice says so, without the retry sentence (saves are skipped in the conflict
// state). This tab's channel is closed first (t17-crosstab "REQUIRED (a)"), so the flush's own conditional write meets CONFLICT.
test('T01 audit F3b: a final save that meets CONFLICT on in-app leave shows the CONFLICT notice', async ({ page, context }) => {
  await page.goto('/'); const id = await createProject(page); const other = await context.newPage();
  await Promise.all([page.goto(`/project/${id}`), other.goto(`/project/${id}`)]);
  await expect(page.getByRole('status')).toHaveText('Saved locally'); await expect(other.getByRole('status')).toHaveText('Saved locally');
  await page.evaluate(async () => { const p = '/src/versions/crosstab.ts'; const { activeChannel } = await import(p); activeChannel.close(); });
  await edit(other, 24); await dirty(page, 60); await expect(page.getByRole('status')).toHaveText('Unsaved changes');
  await page.getByRole('button', { name: 'Back to home', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('button', { name: 'Dismiss CONFLICT: Another tab changed this project. The latest change may not be saved.', exact: true })).toBeVisible();
});
// T01 audit L2: one case per Home and Library flow that had no UI test. Each reads the stored state (or the downloaded file)
// after the click. projectStore here is the page's own module, so read() goes to the same IndexedDB as the UI.
const stored = (page: Page, id: string) => page.evaluate(async id => { const path = '/src/store/database.ts'; return (await import(path)).projectStore.read(id); }, id);
test('T01 audit L2: New Project with a typed name stores one empty project with that title and opens it', async ({ page }) => {
  await page.goto('/'); await page.getByRole('button', { name: '＋ New Project', exact: true }).click();
  await page.getByLabel('Project name', { exact: true }).fill('Typed name'); await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/project\/[^/]+$/); await expect(page.getByRole('status')).toHaveText('Saved locally');
  const id = new URL(page.url()).pathname.split('/')[2], result = await stored(page, id);
  expect(result.record).toMatchObject({ id, title: 'Typed name', title_source: 'user' }); expect(result.document).toMatchObject({ rev: 0, tracks: [], items: [], transitions: [] });
  expect(await page.evaluate(async () => { const path = '/src/store/database.ts'; return (await (await import(path)).projectStore.list()).length; })).toBe(1);
});
test('T01 audit L2: renaming a project on Home stores the new title', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page, 'Old title'); await page.reload();
  const row = page.locator('.project-list li'); await row.hover(); await page.getByRole('button', { name: 'Actions for Old title', exact: true }).click(); await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await page.getByLabel('Project title', { exact: true }).fill('New title'); await page.getByLabel('Project title', { exact: true }).press('Enter');
  await expect(row.locator('.project-title')).toHaveText('New title'); expect((await stored(page, id)).record).toMatchObject({ id, title: 'New title', title_source: 'user' });
});
test('T01 audit L2: deleting a project on Home shows "Project deleted." and removes only that project from storage', async ({ page }) => {
  await page.goto('/'); const gone = await createProject(page, 'Delete me'), kept = await createProject(page, 'Keep me'); await page.reload();
  const rows = page.locator('.project-list li'); await expect(rows).toHaveCount(2); await rows.filter({ hasText: 'Delete me' }).hover();
  await page.getByRole('button', { name: 'Actions for Delete me', exact: true }).click(); await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByRole('dialog', { name: 'Delete project', exact: true }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('button', { name: 'Dismiss Project deleted.', exact: true })).toBeVisible();
  await expect(rows.locator('.project-title')).toHaveText(['Keep me']); expect(await stored(page, gone)).toBeNull(); expect((await stored(page, kept)).record).toMatchObject({ id: kept, title: 'Keep me' });
});
test('T01 audit L2: Retry loading projects lists the stored project once storage opens again', async ({ page }) => {
  await page.goto('/'); const id = await createProject(page, 'Still here');
  // Every open fails (Home, the start-up sweeps, StrictMode's second effect) until the test allows it again.
  await page.addInitScript(() => { const open = IDBFactory.prototype.open; IDBFactory.prototype.open = function (...args) { if (!('storageWorks' in window)) throw new DOMException('Blocked storage', 'SecurityError'); return open.apply(this, args); }; });
  await page.reload(); const retry = page.getByRole('button', { name: 'Retry loading projects', exact: true }); await expect(retry).toBeVisible(); await expect(page.locator('.project-list li')).toHaveCount(0);
  await page.evaluate(() => { Object.assign(window, { storageWorks: true }); }); await retry.click();
  await expect(page.locator('.project-list .project-title')).toHaveText(['Still here']); await expect(retry).toHaveCount(0); expect((await stored(page, id)).record).toMatchObject({ id, title: 'Still here' });
});
test('T01 audit L2: Undo move puts the moved assets back in the folder they came from', async ({ page }) => {
  await page.goto('/assets');
  // The start folder is not the root, so an undo that always moves to "All assets" fails here.
  const folder = await page.evaluate(async () => {
    const path = '/src/store/database.ts'; const { projectStore } = await import(path); const source = await projectStore.createFolder('Source'), target = await projectStore.createFolder('Target');
    for (const name of ['one.png', 'two.png']) await projectStore.upload(new File(['a'], name, { type: 'image/png' }), source.id);
    return { source: source.id as string, target: target.id as string };
  });
  const places = () => page.evaluate(async () => { const path = '/src/store/database.ts'; return Object.fromEntries((await (await import(path)).projectStore.library()).assets.map((a: { name: string; folderId: string | null }) => [a.name, a.folderId])); });
  await page.reload(); await page.getByRole('button', { name: 'Open folder Source', exact: true }).click();
  await page.getByLabel('Select one.png', { exact: true }).check(); await page.getByLabel('Select two.png', { exact: true }).check(); await page.getByRole('button', { name: 'Move', exact: true }).click();
  await page.getByRole('group', { name: 'Move to', exact: true }).getByRole('button', { name: 'Target', exact: true }).click();
  const undo = page.getByRole('button', { name: 'Undo move', exact: true }); await expect(undo).toBeVisible(); expect(await places()).toEqual({ 'one.png': folder.target, 'two.png': folder.target });
  await undo.click(); await expect(undo).toHaveCount(0); expect(await places()).toEqual({ 'one.png': folder.source, 'two.png': folder.source });
  await expect(page.getByText('one.png', { exact: true })).toBeVisible(); await expect(page.getByText('two.png', { exact: true })).toBeVisible();
});
test('T01 audit L2: Download gives a file with the asset’s name and its stored bytes', async ({ page }) => {
  const bytes = [137, 80, 78, 71, 0, 255, 13, 10];
  await page.goto('/assets'); await page.evaluate(async bytes => { const path = '/src/store/database.ts'; await (await import(path)).projectStore.upload(new File([new Uint8Array(bytes)], 'keep my bytes.png', { type: 'image/png' })); }, bytes); await page.reload();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download keep my bytes.png', exact: true }).click()]);
  expect(download.suggestedFilename()).toBe('keep my bytes.png'); expect(Array.from(Buffer.concat(await (await download.createReadStream()).toArray()))).toEqual(bytes);
});
// T01 audit L9: the lossless acceptance (t01-store.test.ts, fake IndexedDB, one item) again in real Chromium. The document holds
// only JSON values and a save keeps the key order, so equal JSON text means equal fields and floats.
test('T01 audit L9: 1,000 save/close/reopen/read cycles in real IndexedDB keep a document with several item types and a transition', async ({ page }) => {
  const original = {
    schemaVersion: 4, rev: 0, layerOrder: [{ type: 'track', id: 'A1' }, { type: 'track', id: 'V1' }, { type: 'track', id: 'O1' }, { type: 'track', id: 'C1' }], groups: {}, duration: 1000, fps: 29.97,
    size: { width: 1080, height: 1920 }, background: { type: 'color', value: 'transparent' },
    tracks: [{ id: 'A1', kind: 'audio', name: 'Sound' }, { id: 'V1', kind: 'video', name: 'Main' }, { id: 'O1', kind: 'overlay', name: 'Text' }, { id: 'C1', kind: 'caption', name: 'Captions' }],
    items: [
      { id: 'clip', type: 'video', trackId: 'V1', display: { from: 0.123, to: 900.456 }, trim: { from: 10.25, to: 910.583 }, sourceDuration: 4000.1, playbackRate: 1, metadata: { assetId: 'asset-1' }, properties: { opacity: { defaultValue: 0.9, keyframes: [{ id: 'k1', time: 5.5, value: 0.1 + 0.2, easing: 'linear' }] } } },
      { id: 'still', type: 'image', trackId: 'V1', display: { from: 900.456, to: 2000 }, properties: { positionX: -0.5, scale: 1 / 3 } },
      { id: 'sound', type: 'audio', trackId: 'A1', display: { from: 0, to: 2000 }, trim: { from: 0, to: 2000 }, playbackRate: 1.25 },
      { id: 'title', type: 'text', trackId: 'O1', display: { from: 100, to: 700 }, details: { text: 'Café – 漢字 🎬', custom: ['keep', 0, false, null, ''] } },
      { id: 'caption', type: 'caption', trackId: 'C1', display: { from: 0, to: 900 }, captionSourceItemId: 'clip', metadata: { captionMode: 'detached' } },
    ],
    transitions: [{ id: 'cut', trackId: 'V1', fromId: 'clip', toId: 'still', kind: 'slide', durationMs: 333.3, alignment: 0.5, direction: 'from-top' }],
    markers: [{ id: 'mark', timeMs: 100.125, label: 'A' }], userFonts: [{ family: 'Our font' }],
  };
  await page.goto('/');
  const result = await page.evaluate(async original => {
    const path = '/src/store/database.ts'; const { ProjectStore } = await import(path); const store = new ProjectStore(`cycles-${crypto.randomUUID()}`);
    let opens = 0; const open = IDBFactory.prototype.open; IDBFactory.prototype.open = function (...args) { if (args[0] === store.name) opens++; return open.apply(this, args); };
    try {
      const started = performance.now(), project = await store.create('Lossless', original); let doc = original, equal = 0, firstDifference: string | null = null;
      for (let n = 1; n <= 1000; n++) {
        const expected = JSON.stringify({ ...original, duration: 1000 + n / 7, rev: n });
        doc = await store.save(project.id, { ...doc, duration: 1000 + n / 7 }, n - 1); await store.close();
        const read = JSON.stringify((await store.read(project.id)).document); if (read === expected) equal++; else firstDifference ??= `cycle ${n}: ${read}`;
      }
      return { equal, firstDifference, opens, ms: Math.round(performance.now() - started) };
    } finally { IDBFactory.prototype.open = open; await store.close(); }
  }, original);
  console.log(`L9: 1,000 cycles in ${result.ms} ms`);
  // One open for the create, then one per cycle: every read went through a new connection.
  expect(result).toMatchObject({ equal: 1000, firstDifference: null, opens: 1001 });
});
test.describe('Library calendar date filters in America/New_York', () => {
  test.use({ timezoneId: 'America/New_York' });
  for (const fixture of [
    { day: '2026-03-08', start: '2026-03-08T05:00:00Z', last: '2026-03-09T03:59:59.999Z', next: '2026-03-09T04:00:00Z' },
    { day: '2026-11-01', start: '2026-11-01T04:00:00Z', last: '2026-11-02T04:59:59.999Z', next: '2026-11-02T05:00:00Z' },
  ]) test(`includes exactly the calendar day across DST on ${fixture.day}`, async ({ page }) => {
    await page.goto('/assets');
    const result = await page.evaluate(async fixture => {
      const path = '/src/store/model.ts'; const { queryAssets } = await import(path);
      const assets = Object.entries({ before: new Date(Date.parse(fixture.start) - 1).toISOString(), start: fixture.start, last: fixture.last, next: fixture.next }).map(([id, recorded_at]) => ({
        id, name: id, type: 'video', sizeBytes: 1, mimeType: 'video/mp4', folderId: null, created_at: fixture.start, recorded_at, location: null, durationMs: null,
      }));
      return { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ids: queryAssets(assets, { folderId: null, from: fixture.day, to: fixture.day }).map((a: { id: string }) => a.id).sort() };
    }, fixture);
    expect(result.timezone).toBe('America/New_York'); expect(result.ids).toEqual(['last', 'start']);
  });
});
