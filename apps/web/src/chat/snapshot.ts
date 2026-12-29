// SPDX-License-Identifier: AGPL-3.0-only
// T20 the editor-state snapshot (rows 12, 31): the text a turn's requests carry, whole once and then only what changed, its place in
// the request body, and the rule for a request that is refused. The state is no scope read: the Executor's stale-read marks stay as they are.
import { readContext } from '../agent/context';
import { assetCapabilities } from '../analysis/details';
import { view } from '../editor/view';
import { ProviderError } from '../settings/protocols';
import type { Protocol } from '../settings/protocols';
import type { ProjectStore } from '../store/database';
import type { Runtime } from '../timeline/runtime';
import { withoutData } from './attachments';
import { ChatProviderError } from './errors';
import { isRecord } from './outgoing';
import type { ChatEvent, ChatMessage, ChatProvider, ChatRequest, Kept } from './provider';

/** Characters, the first line included: of a whole state, and of all the changes sent since it. */
export const STATE_LIMIT = 24_000;
const SELECTED = 100;
const INTRO = 'Editor state at this moment (times in seconds). Later changes in this turn follow the tool results:';
const CUT = 'Editor state at this moment (times in seconds). Later changes in this turn follow the tool results. It is shortened: the tools context and viewProjectAssets give the rest.';
const CHANGED = 'Editor state at this moment, only what changed (times in seconds). Every other field is as before; null means it is not listed any more; items and assets stand under their ids:';
export const STATE_LEFT_OUT = 'The editor state was left out: the request was too large.';
export const FILES_LEFT_OUT = 'Earlier attachments were left out: the request was too large.';
const FILES_REFUSED = 'Earlier attachments were left out: the provider refused the request.';
export const REASONING_LEFT_OUT = 'The model\'s reasoning was left out: the provider refused the request.';
/** Bytes of one request body (row 31). */
export const REQUEST_LIMIT = 25 * 1024 * 1024;
export const TOO_LARGE = 'The request is larger than 25 MB, even without the editor state. Remove an attachment or start a new chat.';
/** The statuses of a provider that can't take a request's content, such as a model without pictures. */
const REFUSED = [400, 415, 422];
/** The size of the files with bytes once in base64: known before a body is built. */
const base64Size = (messages: ChatMessage[]) => messages.flatMap(m => m.role === 'user' ? m.attachments ?? [] : []).reduce((n, a) => a.data === undefined ? n : n + a.size, 0) * 4 / 3;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export async function editorState(runtime: Runtime, store: Pick<ProjectStore, 'row' | 'library'>, ui: () => { selection: string[]; playheadMs: number } = view): Promise<string> {
  // Read before the first await, so the parts show one moment.
  const { doc } = runtime.bus, { selection, playheadMs } = ui(), { canvasSize, ...timeline } = readContext(doc).data as Record<string, any>;
  const library = await store.library(), byId = new Map(library.assets.map(a => [a.id, a]));
  const links = library.links.filter(l => l.projectId === runtime.projectId && l.deleted_at === null && byId.has(l.assetId)).sort((a, b) => a.added_at.localeCompare(b.added_at));
  // An entry takes more than 40 characters, so no later one can fit and its rows are not read.
  const assets = await Promise.all(links.slice(0, STATE_LIMIT / 40).map(async link => {
    const a = byId.get(link.assetId)!;
    return { id: link.agent_id, name: a.name, type: a.type, ...(a.type !== 'image' && a.durationMs ? { duration: r3(a.durationMs / 1000) } : {}), ...await assetCapabilities(store, a) };
  }));
  const state = { playheadSeconds: r3(playheadMs / 1000), selectedItems: selection, canvas: canvasSize, timeline, assets };
  const whole = `${INTRO}\n${JSON.stringify(state)}`;
  if (whole.length <= STATE_LIMIT) return whole;

  const cut = (short: object, kept: typeof assets) => `${CUT}\n${JSON.stringify({
    ...state, selectedItems: selection.slice(0, SELECTED), ...(selection.length > SELECTED ? { moreSelectedItems: selection.length - SELECTED } : {}),
    timeline: short, assets: kept, ...(kept.length < links.length ? { moreAssets: links.length - kept.length } : {}),
  })}`;
  const tracks = Object.fromEntries(Object.entries<Record<string, any>>(timeline.tracks).map(([id, { items, ranges: _, ...row }]) => [id, items ? { ...row, itemCount: items.length } : row]));
  let short: object = { ...timeline, tracks };
  if (cut(short, []).length > STATE_LIMIT) short = { duration: timeline.duration, fps: timeline.fps, trackCount: doc.tracks.length, itemCount: doc.items.length };
  let room = STATE_LIMIT - cut(short, []).length;
  const fits = assets.findIndex(a => (room -= JSON.stringify(a).length + 1) < 0);
  return cut(short, fits < 0 ? assets : assets.slice(0, fits));
}

/** The fields of `now` that are not as in `before`; null for one that is gone. Items and assets are compared by id, not by place. */
function difference(before: Record<string, unknown>, now: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}, byId = (list: any[]): Record<string, unknown> => Object.fromEntries(list.map(entry => [entry.id, entry]));
  for (const key of new Set([...Object.keys(before), ...Object.keys(now)])) {
    const a = before[key], b = now[key];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    if ((key === 'items' || key === 'assets') && Array.isArray(a) && Array.isArray(b)) out[key] = difference(byId(a), byId(b));
    else out[key] = b === undefined ? null : isRecord(a) && isRecord(b) ? difference(a, b) : b;
  }
  return out;
}
/** The text of what changed between two state texts: '' for nothing, undefined when only one of them is shortened. */
function changes(before: string, now: string): string | undefined {
  if (before === now) return '';
  const [[intro, old], [first, json]] = [before, now].map(text => [text.slice(0, text.indexOf('\n')), text.slice(text.indexOf('\n') + 1)]);
  return intro === first ? `${CHANGED}\n${JSON.stringify(difference(JSON.parse(old), JSON.parse(json)))}` : undefined;
}

/** The provider's stream for one turn, tried again when the request is refused before any event. Too large (our own limit or a 413):
 *  without the editor state, then without the bytes of earlier turns' files but with the state, then without both. Another refusal
 *  of the content (REFUSED): once more without the turn's reasoning, if it had any, then without those bytes. What the request that
 *  went through left out stays out for the turn.
 *  Within the turn a request only adds to the one before: the earlier state texts and the replies with reasoning go along as they were
 *  (`kept`), and the new state text holds only what changed. A request that leaves something out for the first time starts over, with
 *  the state whole and no kept part; so does one whose changes would pass STATE_LIMIT. */
export function createSender(provider: ChatProvider, read: (() => Promise<string>) | undefined, note: (text: string) => void) {
  let withState = read !== undefined, withFiles = true, withReasoning = true, own: number | undefined;
  // Of the last request that went through: its kept parts and its own, the state the model knows, and the characters of the changes in it.
  let kept: Record<number, Kept> = {}, shown: string | undefined, used = 0;
  return async function* (request: ChatRequest, signal?: AbortSignal): AsyncGenerator<ChatEvent> {
    // This turn's own message is the last one of its first request.
    const at = request.messages.length - 1, end = own ??= at;
    const earlier = withFiles && request.messages.slice(0, end).some(m => m.role === 'user' && m.attachments?.some(a => a.data !== undefined));
    const tries: { files: boolean; state: boolean; plain?: boolean }[] = (earlier ? [true, false] : [false]).flatMap(files => (withState ? [true, false] : [false]).map(state => ({ files, state })));
    let refused = false;
    for (;;) {
      const { files, state, plain } = tries.shift()!, messages = files ? request.messages : withoutData(request.messages, end);
      const fresh = plain || (withState && !state) || (earlier && !files);
      let begun = false, sent: Record<number, Kept> = fresh ? {} : kept, known = fresh ? undefined : shown, size = fresh ? 0 : used;
      let editorState: string | undefined, content: unknown[] | undefined;
      try {
        if (base64Size(messages) > REQUEST_LIMIT) throw new ChatProviderError('REQUEST_TOO_LARGE', TOO_LARGE, 413);
        if (state) {
          const now = await read!(), changed = known === undefined ? undefined : changes(known, now);
          if (changed === undefined || size + changed.length > STATE_LIMIT) { sent = {}; size = 0; editorState = now; }
          else { size += changed.length; editorState = changed || undefined; }
          known = now;
        }
        for await (const event of provider.stream({ ...request, messages, ...(editorState === undefined ? {} : { editorState }), ...(Object.keys(sent).length ? { kept: sent } : {}) }, signal)) {
          if (!begun) {
            begun = true;
            if (plain) { withReasoning = false; note(REASONING_LEFT_OUT); }
            if (withState && !state) { withState = false; note(STATE_LEFT_OUT); }
            if (earlier && !files) { withFiles = false; note(refused ? FILES_REFUSED : FILES_LEFT_OUT); }
          }
          if (event.type !== 'stop') { yield event; continue; }
          if (withReasoning) content = event.content;
          yield { type: 'stop', reason: event.reason };
        }
        // Only a reply that ended is in the next request; one that broke off or was stopped leaves nothing here.
        kept = { ...sent }; shown = known; used = size;
        if (editorState !== undefined) kept[at] = { state: editorState };
        if (content) kept[at + 1] = { content };
        return;
      } catch (e) {
        if (begun || !(e instanceof ProviderError)) throw e;
        if (REFUSED.includes(e.status!) && Object.values(sent).some(part => part.content)) tries.unshift({ files, state, plain: true });
        else if (files && REFUSED.includes(e.status!)) { refused = true; while (tries[0].files) tries.shift(); }
        else if (e.status !== 413 || !tries.length) throw e;
      }
    }
  };
}

/** The state as the last text of the built body's last message. No extra message: strict chat templates refuse a user message after a tool one. */
export function addState(protocol: Protocol, messages: unknown[], state: string | undefined): unknown[] {
  if (state === undefined) return messages;
  const last = messages.at(-1) as Record<string, any>;
  const next = protocol === 'gemini' ? { ...last, parts: [...last.parts, { text: state }] }
    : { ...last, content: Array.isArray(last.content) ? [...last.content, { type: 'text', text: state }] : `${last.content}\n\n${state}` };
  return [...messages.slice(0, -1), next];
}
