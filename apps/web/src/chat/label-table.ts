// SPDX-License-Identifier: AGPL-3.0-only
// T20: the chat's words for each tool call (findings part 3 §43.5), one entry per tool: what runs, then what was done with the
// object, count, range, query, property, shift or BPM the call holds. No result holds an item's name, so an item is its id.
import type { ToolResult } from '../agent/protocol';

type Input = Record<string, unknown>;
interface Label {
  running: string;
  /** The finished call; none = "Used <tool>". */
  done?: (input: Input, result: ToolResult) => string;
  /** A countable tool: the objects one call handled, and the label for a total of them. */
  count?: (input: Input, result: ToolResult) => number;
  total?: (count: number) => string;
}

// ---- values for a label. A wrong type gives '' (or none), so a label never holds JSON and never throws.
const MAX = 40;
/** One line of at most 40 characters, the ellipsis included. */
const cut = (v: unknown): string => {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  const text = [...String(v).replace(/\s+/g, ' ').trim()];
  return text.length > MAX ? `${text.slice(0, MAX - 1).join('')}…` : text.join('');
};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const record = (v: unknown): Input => v && typeof v === 'object' && !Array.isArray(v) ? v as Input : {};
const sec = (v: unknown) => typeof v === 'number' ? `${Math.round(v * 1000) / 1000}s` : '';
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
/** `before` and the value, or `none` when the call holds no value. */
const quoted = (before: string, v: unknown, none: string) => cut(v) ? `${before} “${cut(v)}”` : none;
const plain = (before: string, v: unknown, none: string) => cut(v) ? `${before} ${cut(v)}` : none;
/** " 45s-75s", " from 45s", " up to 75s" or ''. */
const range = (from: unknown, to: unknown) => sec(from) && sec(to) ? ` ${sec(from)}-${sec(to)}` : sec(from) ? ` from ${sec(from)}` : sec(to) ? ` up to ${sec(to)}` : '';
/** "opacity, scale", or "5 properties" above three. */
const names = (v: string[], word: string, words: string) => v.length > 3 ? `${v.length} ${words}` : cut(v.join(', ')) || word;
const item = (i: Input) => {
  const ids = list(i.itemIds ?? i.assetIds);
  return ids.length > 1 ? `${ids.length} items` : cut(i.itemId ?? i.assetId ?? ids[0]) || 'an item';
};
const graphic = (i: Input) => plain('motion graphic', i.itemId, 'a motion graphic');
const data = (r: ToolResult) => record(r.data);

const counted = (running: string, total: (n: number) => string, count: NonNullable<Label['count']>): Label => ({ running, total, count, done: (i, r) => total(count(i, r)) });
const size = (v: unknown) => Array.isArray(v) ? v.length : undefined;
/** The length of an input list; a call without the list handled one object. */
const each = (key: string) => (i: Input) => size(i[key]) ?? 1;
/** The entries of a result list that were not in the project before; undefined without the list. */
const fresh = (v: unknown, already: string) => Array.isArray(v) ? v.filter(a => !record(a)[already]).length : undefined;
/** The answer to `clearKeyframes: true` on a mask or a shape. */
const cleared = (r: ToolResult, path: string) => data(r).clearedCount === 0 ? `Found no path keyframes to clear in ${path}` : `Cleared the path keyframes of ${path}`;

const STOCK = new Map<unknown, string>([['image', 'photos'], ['video', 'videos'], ['audio', 'sounds']]);
const stock = (verb: string, i: Input) => quoted(`${verb} stock ${STOCK.get(i.type) ?? 'media'} for`, i.query, `${verb} stock media`);
/** Track and group actions, with the word for `value: false`. */
const TRACK = new Map<unknown, [on: string, off?: string]>([['create', ['Created']], ['delete', ['Deleted']], ['mute', ['Muted', 'Unmuted']], ['solo', ['Soloed', 'Unsoloed']], ['lock', ['Locked', 'Unlocked']],
  ['hide', ['Hid', 'Showed']], ['volume', ['Set the volume of']], ['rename', ['Renamed']], ['reorder', ['Reordered']], ['ungroup', ['Ungrouped']]]);
const track = (i: Input, key: string, word: string) => {
  const [on, off = on] = TRACK.get(i.action) ?? ['Changed'];
  return `${i.value === false ? off : on} ${plain(word, i[key] ?? i.name, `a ${word}`)}`;
};
const FILES = new Map<unknown, (i: Input) => string>([
  ['ls', i => plain('Listed', i.path, 'Listed the agent files')], ['view', i => plain('Read', i.path, 'Read an agent file')], ['cat', i => plain('Read', i.path, 'Read an agent file')],
  ['grep', i => quoted('Searched files for', i.pattern, 'Searched the agent files')], ['write', i => plain('Saved', i.path, 'Saved an agent file')], ['edit', i => plain('Edited', i.path, 'Edited an agent file')],
  ['copy', i => `${plain('Copied', i.from, 'Copied an agent file')}${plain(' to', i.to, '')}`], ['delete', i => plain('Deleted', i.path, 'Deleted an agent file')],
]);
const TODO = new Map<unknown, (i: Input) => string>([['create', i => `Created ${plural(list(i.tasks).length, 'task')}`], ['start', () => 'Started a task'], ['complete', () => 'Completed a task'], ['clear', () => 'Cleared the tasks']]);
const MOVE = counted('Moving item', n => `Moved ${plural(n, 'item')}`, each('itemIds'));
const TRANSITION = new Map<unknown, string>([['add', 'Added'], ['update', 'Adjusted'], ['remove', 'Removed']]);

export const LABELS: Record<string, Label> = {
  // ---- reading
  context: { running: 'Viewing timeline', done: i => `Viewed timeline${sec(i.startSeconds) && sec(i.endSeconds) ? ' section' : ''}${range(i.startSeconds, i.endSeconds)}` },
  viewItemDetails: { running: 'Inspecting item', done: (i, r) => {
    const { beats, results } = data(r), { bpm } = record(beats);
    if (Array.isArray(results)) { const n = results.filter(x => record(x).success).length; return n ? `Inspected ${plural(n, 'item')}` : 'Found none of the items'; }
    return typeof bpm === 'number' ? `Analyzed beats for ${item(i)} — ${Math.round(bpm * 10) / 10} BPM` : `Inspected ${item(i)}`;
  } },
  captureFrame: counted('Capturing frames', n => `Captured ${plural(n, 'frame')}`, (i, r) => list(r.content).filter(b => record(b).type === 'image').length || Math.min(5, list(i.timestamps).length || 1)),
  viewMaskFrame: { running: 'Checking the mask', done: i => `Checked the mask of ${item(i)}` },
  getAgentOverview: { running: 'Reading the editor overview', done: () => 'Read the editor overview' },
  loadSkill: { running: 'Opening a guide', done: i => plain('Opened the guide', i.skillName, 'Opened a guide') },
  workspace: { running: 'Working with the agent files', done: i => FILES.get(i.command)?.(i) ?? 'Worked with the agent files' },
  getHelpSection: { running: 'Opening a help page', done: i => quoted('Opened the help page', i.section_id, 'Opened a help page') },
  searchHelpDocs: { running: 'Searching the help', done: i => quoted('Searched the help for', i.query, 'Searched the help') },
  viewProjectAssets: { running: 'Browsing project media', done: () => 'Browsed project media' },
  searchProjectAssets: { running: 'Searching project media', done: i => quoted('Searched project media for', i.query, 'Searched project media') },
  searchUserLibrary: { running: 'Searching your library', done: i => quoted('Searched your library for', i.query, 'Searched your library') },
  viewReferenceVideo: { running: 'Watching the reference video', done: (_, r) => {
    if (r.range && size(r.frames)) return `Watched the reference video${range(record(r.range).start, record(r.range).end)}`;
    return r.hasReference === false ? 'Found no reference video' : r.references ? 'Listed the reference videos' : 'Opened the reference video';
  } },
  viewReferenceFrame: counted('Looking at reference frames', n => n ? `Looked at ${plural(n, 'reference frame')}` : 'Found no reference frames', (i, r) => size(r.frames) ?? each('timestamps')(i)),
  listEffects: { running: 'Listing the effects', done: i => plain('Listed the effects for', i.itemType, 'Listed the effects') },
  getEffectDetails: { running: 'Reading about effects', done: (_, r) => plain('Read about', names(Object.keys(data(r)), '', 'effects'), 'Found no such effect') },
  listCaptionTemplates: { running: 'Listing the caption templates', done: () => 'Listed the caption templates' },
  browsePresets: { running: 'Browsing presets', done: i => quoted('Browsed presets for', i.query ?? i.category, 'Browsed presets') },
  fonts: { running: 'Checking the fonts', done: i => quoted('Checked the font', i.familyName, 'Checked the fonts') },
  getMotionGraphicCode: { running: 'Reading motion graphic code', done: i => `Read the code of ${graphic(i)}` },
  // ---- media from outside the timeline
  searchExternalMedia: { running: 'Searching stock media', done: i => stock('Searched', i) },
  searchStockMedia: { running: 'Browsing stock media', done: i => `${stock('Browsed', i)}${typeof i.page === 'number' && i.page > 1 ? `, page ${i.page}` : ''}` },
  listAllowedDir: { running: 'Listing a connected folder', done: i => quoted('Listed the folder', i.path, 'Listed the connected folders') },
  importFromAllowedDir: counted('Importing files', n => n ? `Started importing ${plural(n, 'file')}` : 'Imported no files', (i, r) => size(r.imported) ?? each('paths')(i)),
  addExternalToProject: counted('Adding stock files', n => n ? `Added ${plural(n, 'stock file')} to the project` : 'No new stock files, already in the project',
    (i, r) => fresh(r.added, 'already_in_project') ?? each('items')(i)),
  addAssetToProject: counted('Linking library files', n => n ? `Linked ${plural(n, 'file')} to the project` : 'No new library files, already in the project',
    (i, r) => fresh(r.assets ?? (i.assetIds ? undefined : [r]), 'alreadyInProject') ?? each('assetIds')(i)),
  // ---- adding to the timeline
  addMedia: counted('Placing media', n => `Placed ${plural(n, 'clip')} on the timeline`, each('items')),
  addText: { running: 'Adding text', done: i => quoted('Added text', i.textContent, 'Added text') },
  addShape: { running: 'Drawing a shape', done: i => plain('Drew the shape', i.shape, 'Drew a custom shape') },
  addLayout: { running: 'Building a layout', done: i => plain('Built the layout', i.layoutType, 'Built a layout') },
  addCaptions: { running: 'Adding captions', done: (_, r) => { const n = data(r).captionCount; return typeof n === 'number' ? `Added ${plural(n, 'caption')}` : 'Added captions'; } },
  addMotionGraphic: { running: 'Creating a motion graphic', done: i => quoted('Created the motion graphic', i.summary, 'Created a motion graphic') },
  applyPreset: { running: 'Applying a preset', done: i => plain('Applied the preset', i.presetId, 'Applied a preset') },
  // ---- editing items
  deleteItems: counted('Deleting items', n => `Deleted ${plural(n, 'item')}`, each('itemIds')),
  splitItem: counted('Splitting item', n => `Split ${plural(n, 'item')}`, each('itemIds')),
  moveItem: { ...MOVE, done: (i, r) => i.groupId === undefined ? MOVE.done!(i, r) : 'Moved a group' }, // the result holds no number of items
  reorderItems: counted('Reordering items', n => `Reordered ${plural(n, 'item')}`, each('itemIds')),
  cloneItem: { running: 'Duplicating item', done: i => `Duplicated ${item(i)}` },
  changeTrack: { running: 'Moving item to another track', done: i => `Moved ${item(i)} to ${plain('track', i.trackId, 'another track')}` },
  slipItem: { running: 'Slipping item', done: (i, r) => `Slipped ${item(i)}${plain(' by', sec(data(r).slippedSeconds ?? i.slipSeconds), '')}` },
  trimItem: { running: 'Trimming item', done: (i, r) => `Trimmed ${i.handle === 'start' || i.handle === 'end' ? `the ${i.handle} of ` : ''}${item(i)}${plain(' by', sec(data(r).appliedDeltaSeconds ?? i.deltaSeconds), '')}` },
  setTimeRemap: { running: 'Changing the speed', done: i => `Changed the speed of ${item(i)}` },
  syncAndSwap: { running: 'Syncing a clip by its sound', done: i => `Synced ${cut(i.targetItemId) || 'a clip'} by its sound` },
  editProperties: { running: 'Changing properties', done: i => `Changed ${names(Object.keys(record(i.properties)), 'properties', 'properties')} on ${item(i)}` },
  transformItem: { running: 'Repositioning item', done: i => `Repositioned ${item(i)}` },
  writeKeyframes: { running: 'Writing keyframes', done: i => {
    const payload = record(i.payload), on = names(Object.keys(payload), '', 'properties');
    return on && Object.values(payload).every(ops => Object.keys(record(ops)).join() === 'remove') ? `Removed keyframes from ${on}` : plain('Wrote keyframes on', on, 'Wrote keyframes');
  } },
  writeEffects: { running: 'Applying effects', done: i => {
    const added = list(i.add).map(e => cut(record(e).effectId)).filter(Boolean);
    return added.length ? `Applied ${names(added, 'effects', 'effects')} to ${item(i)}` : `Adjusted effects on ${item(i)}`;
  } },
  applyTransition: { running: 'Changing a transition', done: (i, r) => i.action === 'remove' && !r.timelineChanges ? 'Found no transition to remove'
    : `${TRANSITION.get(i.action) ?? 'Changed'} ${cut(i.kind) ? `the ${cut(i.kind)}` : 'a'} transition` },
  editLayout: { running: 'Adjusting a layout', done: i => `Adjusted the layout of ${item(i)}` },
  editMotionGraphic: { running: 'Working on a motion graphic', done: i => `${i.action === undefined || i.action === 'view' ? 'Viewed' : 'Updated'} ${graphic(i)}` },
  editMotionGraphicCode: { running: 'Changing motion graphic code', done: i => `Changed the code of ${graphic(i)}` },
  editAllCaptionStyles: { running: 'Styling the captions', done: () => 'Styled the captions' },
  writeShapePoints: { running: 'Redrawing a shape', done: (i, r) => { const shape = plain('the shape', i.itemId, 'a shape'); return i.clearKeyframes === true ? cleared(r, shape) : `Redrew ${shape}`; } },
  // ---- masks
  createMask: { running: 'Adding a mask', done: i => `Added a mask to ${item(i)}` },
  editMaskProperties: { running: 'Adjusting the mask', done: i => `Adjusted the mask on ${item(i)}` },
  writeMaskPoints: { running: 'Redrawing the mask', done: (i, r) => i.clearKeyframes === true ? cleared(r, `the mask on ${item(i)}`) : `Redrew the mask on ${item(i)}` },
  removeMask: { running: 'Removing a mask', done: i => `Removed a mask from ${item(i)}` },
  previewSmartMask: { running: 'Previewing a smart mask', done: () => 'Previewed a smart mask' },
  trackSmartMask: { running: 'Tracking a smart mask', done: i => `Tracked ${quoted('the smart mask', i.name, 'a smart mask')}${range(i.sourceStartSeconds, i.sourceEndSeconds)}` },
  removeBackground: { running: 'Removing the background', done: i => `Removed the background of ${item(i)}` },
  // ---- tracks and project
  manageTrack: { running: 'Changing tracks', done: i => track(i, 'trackId', 'track') },
  manageTrackGroup: { running: 'Changing track groups', done: i => track(i, 'groupId', 'track group') },
  consolidateTracks: { running: 'Tidying the tracks', done: (_, r) => r.timelineChanges ? 'Tidied the tracks' : 'The tracks were already tidy' },
  manageMarkers: counted('Changing markers', n => n ? `Made ${plural(n, 'marker change')}` : 'Made no marker changes', each('actions')),
  resizeCanvas: { running: 'Resizing the canvas', done: i => plain('Resized the canvas to', i.aspectRatio, 'Resized the canvas') },
  setStatus: { running: 'Setting the status', done: i => quoted('Set the status to', i.label, 'Set the status') },
  exportProject: { running: 'Starting an export', done: i => quoted('Started the export', i.filename, 'Started an export') },
  getExportStatus: { running: 'Checking the export', done: (_, r) => plain('Checked the export:', r.status, 'Checked the export') },
  // ---- the chat's own
  agentTodo: { running: 'Updating the to-do list', done: i => TODO.get(i.action)?.(i) ?? 'Updated the to-do list' },
  interact: { running: 'Asking you' },
};
