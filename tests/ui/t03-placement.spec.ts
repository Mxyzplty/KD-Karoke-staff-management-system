// SPDX-License-Identifier: AGPL-3.0-only
// T03 UI placement (deferred from T14, audit F-15 items 5 and 6; T14 acceptance l.80-81). Written-spec oracle: the click rule
// (the lowest unlocked video track that holds clips; append after its last clip) and the lane-drop rule (append at that lane's
// end), with T14's values 19,999.78 → 49,999.78 → 89,999.78 ms. Bounds |Δ| ≤ 1e-6 ms (float sums only). Stock providers are
// mocked as in t14-panels.spec.ts; footage assets are seeded through the real store as t02-footage F4 does, with exact durations.
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { ffmpegAvailable, media } from '../media-fixtures';
import { createProject, intents, notices, setViewState, skipTour, TINY_PNG, watchIntents } from './t02-support';
import { liveDoc, undoEntries } from './t03-support';
import { videoDoc } from './t15-support';

test.beforeEach(async ({ page }) => { await skipTour(page); await page.setViewportSize({ width: 1600, height: 900 }); });
const near = (actual: number, expected: number, what: string) => expect(Math.abs(actual - expected), `${what}: ${actual} vs ${expected}`).toBeLessThanOrEqual(1e-6);
const ADD = { label: 'Add items', source: 'user' };

async function openDoc(page: Page, doc: unknown, seed?: (id: string) => Promise<void>) {
  const id = await createProject(page, doc, 'T03 placement'); await seed?.(id);
  await page.goto(`/project/${id}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  return id;
}
/** Pexels video search and its downloads only (the t14-panels.spec.ts mock, reduced to what a video tile click needs). */
async function mockVideos(page: Page) {
  const png = readFileSync(media('still.png')), mp4 = readFileSync(media('h264-aac.mp4'));
  await page.route(url => /^(api\.pexels\.com|images\.pexels\.com|player\.example)$/.test(url.hostname), async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/v1/videos/search') return route.fulfill({ json: { videos: Array.from({ length: 15 }, (_, i) => ({ id: 100 + i, width: 320, height: 180, duration: 1, url: 'https://www.pexels.com/v', image: `https://images.pexels.com/v${i}.png`, user: { name: `Vid ${i}` }, video_files: [{ file_type: 'video/mp4', width: 320, height: 180, link: `https://player.example/v${100 + i}.mp4` }] })), next_page: 'n' } });
    if (/\.png$/.test(url.pathname)) return route.fulfill({ body: png, contentType: 'image/png' });
    return route.fulfill({ body: mp4, contentType: 'video/mp4' });
  });
}
/** Stores a video asset with an exact duration, ready (the state T14 preparation ends in, so ingest leaves it alone), linked to the project. */
async function addVideoAsset(page: Page, projectId: string, name: string, durationMs: number) {
  return page.evaluate(async ({ projectId, name, png, durationMs }) => {
    const p = '/src/store/database.ts'; const { projectStore } = await import(p);
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0)), asset = await projectStore.upload(new File([bytes], name, { type: 'video/mp4' }));
    await projectStore.updateAsset(asset.id, (a: any) => ({ ...a, durationMs, processing_status: 'ready', processing_steps: { ...a.processing_steps, probe: 'complete', thumbnails: 'complete' } }));
    await projectStore.attach(projectId, asset.id);
    return asset.id as string;
  }, { projectId, name, png: TINY_PNG, durationMs });
}

// Item 5 (T14 acceptance items 3 and 14): V1 empty, V2 holds one clip ending at E. The click rule skips the empty V1 and appends on V2.
test('F-15 stock-video tile click, V1 empty and one clip on V2 ending at E: one new item on V2 starting at E, nothing on V1, one "Add items" (written-spec oracle: click rule)', async ({ page }) => {
  test.skip(!ffmpegAvailable(), 'ffmpeg generates the mocked download');
  const E = 12345.67;
  await mockVideos(page);
  await openDoc(page, videoDoc([{ id: 'onV2', track: 'v2', from: 0, to: E, sourceDuration: E }], { duration: E }));
  const before = await liveDoc(page);
  expect(before.tracks.map((t: any) => t.id)).toEqual(['v1', 'v2']); expect(before.items.filter((i: any) => i.trackId === 'v1')).toEqual([]);
  await page.evaluate(async () => { const p = '/src/media/stock.ts', s = '/src/store/database.ts'; await (await import(p)).saveKey((await import(s)).projectStore, 'pexels', 'pk'); });
  await setViewState(page, { playheadMs: 10000 });
  await page.getByRole('tab', { name: 'Videos', exact: true }).click(); await page.getByLabel('Search videos').fill('sea'); await page.getByLabel('Search videos').press('Enter');
  const tiles = page.getByRole('list', { name: 'Video results' }).getByRole('listitem'); await expect(tiles).toHaveCount(15);
  await tiles.first().getByRole('button').click();
  await expect(notices(page)).toContainText('Video added to the project footage'); // download and store first, as t14-panels.spec.ts l.65
  await expect.poll(async () => (await liveDoc(page)).items.length).toBe(2);
  const doc = await liveDoc(page), added = doc.items.filter((i: any) => i.id !== 'onV2');
  expect(doc.tracks.map((t: any) => t.id), 'no new track').toEqual(['v1', 'v2']);
  expect(added).toHaveLength(1); expect(added[0].trackId).toBe('v2'); near(added[0].display.from, E, 'new item start');
  expect(doc.items.filter((i: any) => i.trackId === 'v1')).toEqual([]);
  expect(await undoEntries(page)).toEqual([ADD]);
});

// Item 6 (T14 acceptance item 21): click appends after V1's last clip; a lane drop appends at the lane's end whatever the drop time.
test('F-15 footage placement 19,999.78 → 49,999.78 → 89,999.78 ms: a 30 s thumbnail click, then a 40 s asset dropped on V1 at 5 s, each append on V1 as one "Add items" (written-spec oracle: click and lane-drop rules)', async ({ page }) => {
  const END = 19999.78; let a30 = '', a40 = '';
  await openDoc(page, videoDoc([{ id: 'base', from: 0, to: END, sourceDuration: END }], { duration: END }), async id => {
    a30 = await addVideoAsset(page, id, 'thirty.mp4', 30000); a40 = await addVideoAsset(page, id, 'forty.mp4', 40000);
  });
  await watchIntents(page); await setViewState(page, { playheadMs: 10000 });
  const footage = page.getByRole('region', { name: 'Footage', exact: true });
  expect((await liveDoc(page)).items).toHaveLength(1);
  await footage.getByRole('button', { name: 'Add thirty.mp4 to the timeline' }).click();
  await expect.poll(async () => (await liveDoc(page)).items.length).toBe(2);
  let doc = await liveDoc(page); const first = doc.items.filter((i: any) => i.metadata?.assetId === a30);
  expect(first).toHaveLength(1); expect(first[0].trackId).toBe('v1'); expect(doc.tracks.map((t: any) => t.id), 'no new track').toEqual(['v1']);
  near(first[0].display.from, 19999.78, '30 s item start'); near(first[0].display.to, 49999.78, '30 s item end');
  expect(await undoEntries(page)).toEqual([ADD]);
  // The drop lands on the V1 lane at the x of 5 s (timeline.tsx msAt: (clientX − lanes left) / zoom).
  const zoom = await footage.getByRole('button', { name: 'Add forty.mp4 to the timeline' }).evaluate(async thumb => {
    const p = '/src/editor/view.ts'; const { view } = await import(p); const zoom = view().zoom as number;
    const data = new DataTransfer(); thumb.dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, bubbles: true }));
    const lanes = document.querySelector('.ruler-lanes')!.getBoundingClientRect(), lane = document.querySelector('.lane[data-track-id="v1"]')!, b = lane.getBoundingClientRect();
    const init = { dataTransfer: data, bubbles: true, cancelable: true, clientX: lanes.left + 5000 * zoom, clientY: b.top + 5 };
    lane.dispatchEvent(new DragEvent('dragover', init)); lane.dispatchEvent(new DragEvent('drop', init));
    return zoom;
  });
  await expect.poll(async () => (await liveDoc(page)).items.length).toBe(3);
  const log = await intents(page), drop = log[log.length - 1];
  expect(drop.intent).toMatchObject({ type: 'drop', trackId: 'v1', below: false, payload: { kind: 'assets', items: [{ assetId: a40 }] } }); expect(drop.outcome).toEqual({ ok: true });
  expect(Math.abs(drop.intent.timeMs - 5000), 'the drop time is 5 s, within one pixel').toBeLessThanOrEqual(1 / zoom);
  doc = await liveDoc(page); const second = doc.items.filter((i: any) => i.metadata?.assetId === a40);
  expect(second).toHaveLength(1); expect(second[0].trackId).toBe('v1'); expect(doc.tracks.map((t: any) => t.id), 'no new track').toEqual(['v1']);
  near(second[0].display.from, 49999.78, '40 s item start'); near(second[0].display.to, 89999.78, '40 s item end');
  expect(await undoEntries(page)).toEqual([ADD, ADD]);
});
