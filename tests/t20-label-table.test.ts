// SPDX-License-Identifier: AGPL-3.0-only
// T20, the label table (findings part 3 §43.5): each tool's words while it runs and after it, with the object, count, range, query,
// property, shift or BPM the call holds. The examples of the first test are the recorded ones; every other text is Cutframe's own.
import { describe, expect, it } from 'vitest';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import { LABELS } from '../apps/web/src/chat/label-table';
import { addRow, doneLabel, runningLabel, type ToolRow } from '../apps/web/src/chat/labels';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';

type Input = Record<string, unknown>;
const ok: ToolResult = { success: true };
const picture = { type: 'image', mimeType: 'image/jpeg', base64: 'AAAA' };
/** The rows after these calls, in order. */
const rowsOf = (...calls: [tool: string, input: Input, result?: ToolResult][]) =>
  calls.reduce<ToolRow[]>((rows, [tool, input, result = ok], i) => addRow(rows, { callId: `c${i + 1}`, tool, input, result }), []);

describe('every tool has words of its own', () => {
  it('a running and a done label for each tool of the chat, none shared by two tools, none the "Used <tool>" form', () => {
    const tools = [...new Set([...CHAT_TOOLS.map(t => t.name), 'getMotionGraphicCode', 'editMotionGraphicCode', 'searchStockMedia'])];
    const done = (tool: string) => LABELS[tool]?.done?.({}, ok);
    expect(tools.filter(tool => !LABELS[tool]?.running)).toEqual([]);
    // interact shows its card once it is answered, so it needs a running label only.
    const finished = tools.filter(tool => tool !== 'interact');
    expect(finished.filter(tool => !done(tool) || done(tool)!.startsWith('Used '))).toEqual([]);
    expect(new Set(tools.map(tool => LABELS[tool].running)).size).toBe(tools.length);
    expect(new Set(finished.map(done)).size).toBe(finished.length);
    expect(LABELS.interact?.running).toBeTruthy();
  });
});

describe('done labels', () => {
  it('the recorded examples', () => {
    expect(doneLabel('context', { startSeconds: 45, endSeconds: 75 }, ok)).toBe('Viewed timeline section 45s-75s');
    expect(doneLabel('writeKeyframes', { itemId: 'v1', payload: { positionX: { keyframes: [] } } }, ok)).toBe('Wrote keyframes on positionX');
    expect(doneLabel('captureFrame', { timestamps: [0, 1, 2, 3, 4] }, { success: true, content: [picture, picture, picture, picture, picture] })).toBe('Captured 5 frames');
    expect(doneLabel('slipItem', { itemId: 'v1', slipSeconds: 0.5 }, ok)).toBe('Slipped v1 by 0.5s');
    expect(doneLabel('viewItemDetails', { itemId: 'a1' }, { success: true, data: { beats: { bpm: 120, firstDownbeat: 0 } } })).toBe('Analyzed beats for a1 — 120 BPM');
    expect(rowsOf(...Array.from({ length: 8 }, (_, i) => ['splitItem', { itemId: 'v1', timestampS: i + 1 }] as [string, Input]))).toMatchObject([{ label: 'Split 8 items', count: 8 }]);
  });

  it('name the object, range, query, property or shift the call holds', () => {
    const is = (tool: string, input: Input, label: string, result: ToolResult = ok) => expect(doneLabel(tool, input, result), tool).toBe(label);
    is('context', {}, 'Viewed timeline');
    is('context', { startSeconds: 45 }, 'Viewed timeline from 45s');
    is('context', { endSeconds: 7.5 }, 'Viewed timeline up to 7.5s');
    is('viewItemDetails', { itemIds: ['v1', 'v2'] }, 'Inspected 2 items');
    is('viewItemDetails', { itemId: 'a1' }, 'Inspected a1', { success: true, data: { beats: { bpm: null } } });
    is('slipItem', { itemId: 'v1', slipSeconds: 3 }, 'Slipped v1 by 1.25s', { success: true, data: { slippedSeconds: 1.25 } });
    is('trimItem', { itemId: 'v1', handle: 'end', deltaSeconds: -0.5 }, 'Trimmed the end of v1 by -0.5s');
    is('editProperties', { itemId: 'v1', properties: { opacity: 0.5, scale: 2 } }, 'Changed opacity, scale on v1');
    is('changeTrack', { itemId: 'v1', trackId: 'V2' }, 'Moved v1 to track V2');
    is('resizeCanvas', { aspectRatio: '9:16' }, 'Resized the canvas to 9:16');
    is('manageTrack', { action: 'mute', trackId: 'V1' }, 'Muted track V1');
    is('manageTrack', { action: 'mute', trackId: 'V1', value: false }, 'Unmuted track V1');
    is('searchExternalMedia', { query: 'city at night', type: 'video' }, 'Searched stock videos for “city at night”');
    is('searchStockMedia', { query: 'rain', type: 'audio', page: 2 }, 'Browsed stock sounds for “rain”, page 2');
    is('workspace', { command: 'view', path: 'memory/overview.md' }, 'Read memory/overview.md');
    is('addCaptions', {}, 'Added 12 captions', { success: true, data: { captionCount: 12 } });
    is('captureFrame', { timestamps: [1] }, 'Captured 1 frame');
  });

  it('agentTodo counts the tasks of a new list and names each step', () => {
    expect(doneLabel('agentTodo', { action: 'create', tasks: [{ title: 'Cut' }, { title: 'Colour' }, { title: 'Titles' }] }, ok)).toBe('Created 3 tasks');
    expect(doneLabel('agentTodo', { action: 'create', tasks: [{ title: 'Cut' }] }, ok)).toBe('Created 1 task');
    expect(doneLabel('agentTodo', { action: 'complete', index: 0 }, ok)).toBe('Completed a task');
  });

  it('a name or a query is cut at 40 characters, the ellipsis included', () => {
    const at40 = 'x'.repeat(40);
    expect(doneLabel('searchHelpDocs', { query: `${at40}y` }, ok)).toBe(`Searched the help for “${'x'.repeat(39)}…”`);
    expect(doneLabel('searchHelpDocs', { query: at40 }, ok)).toBe(`Searched the help for “${at40}”`);
    expect(doneLabel('slipItem', { itemId: `${at40}y`, slipSeconds: 1 }, ok)).toBe(`Slipped ${'x'.repeat(39)}… by 1s`);
    // No JSON in a label: a value that is not text or a number is left out.
    expect(doneLabel('searchHelpDocs', { query: { text: 'x' } }, ok)).toBe('Searched the help');
  });
});

describe('a done label says what happened, not what was asked', () => {
  const is = (tool: string, input: Input, label: string, result: Input = {}) => expect(doneLabel(tool, input, { success: true, ...result }), tool).toBe(label);

  it('importFromAllowedDir counts the files that were taken, none included', () => {
    const paths = ['a.mp4', 'b.mp4', 'c.mp4'];
    is('importFromAllowedDir', { paths }, 'Imported no files', { imported: [], failed: paths.map(path => ({ path })) });
    is('importFromAllowedDir', { paths }, 'Started importing 1 file', { imported: [{ path: 'a.mp4', status: 'queued' }], failed: [{ path: 'b.mp4' }, { path: 'c.mp4' }] });
    is('importFromAllowedDir', { paths }, 'Started importing 3 files');
  });
  it('applyTransition: a cut without a transition had none to remove', () => {
    is('applyTransition', { action: 'remove', atSeconds: 4 }, 'Found no transition to remove', { message: 'There is no transition on the cut.' });
    is('applyTransition', { action: 'remove', atSeconds: 4 }, 'Removed a transition', { timelineChanges: { transitions: {} } });
  });
  it('viewReferenceVideo: watched only when frames of a range came back, with the range that was used', () => {
    is('viewReferenceVideo', {}, 'Found no reference video', { hasReference: false });
    is('viewReferenceVideo', {}, 'Listed the reference videos', { references: [{ referenceId: 'r1' }, { referenceId: 'r2' }] });
    is('viewReferenceVideo', {}, 'Opened the reference video', { referenceId: 'r1', sections: [], segments: [] });
    is('viewReferenceVideo', { start: 5, end: 999 }, 'Watched the reference video 5s-10s', { referenceId: 'r1', range: { start: 5, end: 10 }, frames: [{ timestamp_s: 5 }] });
    is('viewReferenceVideo', { start: 5, end: 999 }, 'Opened the reference video', { referenceId: 'r1', range: { start: 5, end: 10 }, frames: [], skipped: [5] });
  });
  it('viewReferenceFrame counts the frames that came back, none included', () => {
    is('viewReferenceFrame', { timestamps: [1, 999] }, 'Looked at 1 reference frame', { frames: [{ timestamp_s: 1 }], skipped: [999] });
    is('viewReferenceFrame', { timestamps: [999] }, 'Found no reference frames', { frames: [], skipped: [999] });
    is('viewReferenceFrame', { timestamps: [1, 2] }, 'Looked at 2 reference frames');
  });
  it('viewItemDetails counts the items of a batch that were found', () => {
    const batch = (...found: boolean[]) => ({ data: { results: found.map((success, i) => ({ id: `v${i + 1}`, success })) } });
    is('viewItemDetails', { itemIds: ['v1', 'v2', 'v3'] }, 'Inspected 1 item', batch(true, false, false));
    is('viewItemDetails', { itemIds: ['v1', 'v2'] }, 'Found none of the items', batch(false, false));
  });
  it('addExternalToProject and addAssetToProject count the new files only', () => {
    const items = [{ candidateId: 'a' }, { candidateId: 'b' }], added = (...already: boolean[]) => ({ added: already.map(already_in_project => ({ already_in_project })), failed: [] });
    const assets = (...already: boolean[]) => ({ assets: already.map(alreadyInProject => ({ alreadyInProject })) });
    is('addExternalToProject', { items }, 'Added 1 stock file to the project', added(true, false));
    is('addExternalToProject', { items }, 'No new stock files, already in the project', added(true, true));
    is('addAssetToProject', { assetIds: ['a', 'b'] }, 'Linked 1 file to the project', assets(true, false));
    is('addAssetToProject', { assetIds: ['a', 'b'] }, 'No new library files, already in the project', assets(true, true));
    is('addAssetToProject', { assetId: 'a' }, 'No new library files, already in the project', { agentId: 'video_1', alreadyInProject: true });
    is('addAssetToProject', { assetId: 'a' }, 'Linked 1 file to the project', { agentId: 'video_1', alreadyInProject: false });
  });
  it('moveItem: a group is no item, also in a merged row', () => {
    const group: [string, Input] = ['moveItem', { groupId: 'g1', by: 2 }], two: [string, Input] = ['moveItem', { itemIds: ['v1', 'v2'], by: 1 }];
    is('moveItem', { groupId: 'g1', by: 2 }, 'Moved a group');
    expect(rowsOf(group, group, group).map(r => r.label)).toEqual(['Moved a group (3×)']);
    expect(rowsOf(two, group).map(r => r.label)).toEqual(['Used moveItem (2×)']);
    expect(rowsOf(group, two, two).map(r => r.label)).toEqual(['Used moveItem (3×)']);
    expect(rowsOf(two, two)).toMatchObject([{ label: 'Moved 4 items', count: 4 }]);
  });
  it('manageMarkers with no action changed nothing', () => {
    is('manageMarkers', { actions: [] }, 'Made no marker changes', { message: 'No marker actions applied.' });
    is('manageMarkers', { actions: [{ action: 'clear' }] }, 'Made 1 marker change');
  });
  it('writeKeyframes that only removes says so', () => {
    is('writeKeyframes', { itemId: 'v1', payload: { opacity: { remove: [1] }, scale: { remove: [2] } } }, 'Removed keyframes from opacity, scale');
    is('writeKeyframes', { itemId: 'v1', payload: { opacity: { remove: [1] }, scale: { add: [{ time: 2, value: 1 }] } } }, 'Wrote keyframes on opacity, scale');
    is('writeKeyframes', { itemId: 'v1', payload: {} }, 'Wrote keyframes');
  });
  it('clearing path keyframes redraws nothing, and tracks that were tidy stay as they are', () => {
    const clear = { itemId: 'v1', clearKeyframes: true };
    is('writeMaskPoints', { ...clear, maskIndex: 0 }, 'Cleared the path keyframes of the mask on v1', { data: { clearedCount: 2 } });
    is('writeMaskPoints', { ...clear, maskIndex: 0 }, 'Found no path keyframes to clear in the mask on v1', { data: { clearedCount: 0 } });
    is('writeShapePoints', clear, 'Cleared the path keyframes of the shape v1', { data: { clearedCount: 1 } });
    is('writeShapePoints', clear, 'Found no path keyframes to clear in the shape v1', { data: { clearedCount: 0 } });
    is('writeMaskPoints', { itemId: 'v1', maskIndex: 0, update: [{ index: 0, x: 1 }] }, 'Redrew the mask on v1');
    is('consolidateTracks', {}, 'The tracks were already tidy', { moved: 0, deletedTrackIds: [] });
    is('consolidateTracks', {}, 'Tidied the tracks', { moved: 1, deletedTrackIds: [], timelineChanges: { items: {} } });
  });
  it('getEffectDetails names the effects that were found', () => {
    is('getEffectDetails', { effectNames: ['nope'] }, 'Found no such effect', { data: {}, message: 'Not found: nope' });
    is('getEffectDetails', { effectNames: ['glow', 'nope'] }, 'Read about glow', { data: { glow: { description: 'x' } }, message: 'Not found: nope' });
  });
  it('captureFrame counts the pictures that came back', () => is('captureFrame', { timestamps: [1, 2] }, 'Captured 1 frame', { content: [picture] }));
});

describe('merged rows', () => {
  it('a countable tool adds up its objects', () => {
    expect(rowsOf(['captureFrame', { timestamps: [1, 2] }], ['captureFrame', { timestamps: [3] }])).toEqual([
      { callId: 'c1', callIds: ['c1', 'c2'], tool: 'captureFrame', label: 'Captured 3 frames', count: 3, status: 'done' }]);
  });
  it('equal labels stay and count the calls', () => {
    expect(rowsOf(['context', {}], ['context', {}])).toMatchObject([{ label: 'Viewed timeline (2×)' }]);
    expect(rowsOf(['context', {}], ['context', {}], ['context', {}])).toMatchObject([{ label: 'Viewed timeline (3×)', callIds: ['c1', 'c2', 'c3'], count: 3 }]);
  });
  it('different labels become "Used <tool>" with the number of calls, and stay so', () => {
    expect(rowsOf(['context', {}], ['context', { startSeconds: 1, endSeconds: 2 }])).toMatchObject([{ label: 'Used context (2×)', count: 2 }]);
    expect(rowsOf(['context', {}], ['context', { startSeconds: 1, endSeconds: 2 }], ['context', {}])).toMatchObject([{ label: 'Used context (3×)', count: 3 }]);
  });
  it('a failed call is a row of its own and says that it failed', () => {
    expect(rowsOf(['probeUnknownTool', {}, { success: false, error: 'no' }])[0].label).toBe('probe Unknown Tool failed');
    const rows = rowsOf(['deleteItems', { itemIds: ['v1'] }, { success: false, error: 'locked' }], ['deleteItems', { itemIds: ['v1'] }]);
    expect(rows.map(r => [r.status, r.label])).toEqual([['failed', 'Deleting items failed'], ['done', 'Deleted 1 item']]);
    expect(rowsOf(['context', {}], ['context', {}, { success: false, error: 'no project' }]).map(r => r.status)).toEqual(['done', 'failed']);
  });
  it('done, failed, done of one tool: three rows, and each done row counts its own objects only', () => {
    const rows = rowsOf(['deleteItems', { itemIds: ['v1', 'v2'] }], ['deleteItems', { itemIds: ['v3', 'v4', 'v5'] }, { success: false, error: 'locked' }], ['deleteItems', { itemIds: ['v6'] }]);
    expect(rows.map(r => [r.status, r.callIds])).toEqual([['done', ['c1']], ['failed', ['c2']], ['done', ['c3']]]);
    expect(rows.filter(r => r.status === 'done').map(r => [r.label, r.count])).toEqual([['Deleted 2 items', 2], ['Deleted 1 item', 1]]);
  });
});

it('a tool the table does not know keeps "Used <tool>"; a row stored with an earlier label is not rewritten', () => {
  expect(runningLabel('probeUnknownTool')).toBe('probe Unknown Tool');
  expect(rowsOf(['probeUnknownTool', {}], ['probeUnknownTool', {}])).toMatchObject([{ label: 'Used probeUnknownTool (2×)' }]);
  const stored: ToolRow = { callId: 'a', callIds: ['a'], tool: 'agentTodo', label: 'Used agentTodo', count: 1, status: 'done' };
  expect(addRow([stored], { callId: 'b', tool: 'deleteItems', input: { itemIds: ['v1'] }, result: ok })[0]).toEqual(stored);
});
