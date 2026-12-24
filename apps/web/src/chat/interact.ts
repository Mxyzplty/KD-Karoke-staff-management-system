// SPDX-License-Identifier: AGPL-3.0-only
// T20 rows 38 and 39: the chat-only `interact` tool (contracts §4b), which the loop answers itself, as it does agentTodo. This
// module has the tool's definition, its input check, the card row, the answer's text and the order of a submit's steps;
// chat/cards.tsx draws the card. A card is open until a later turn carries its id in `StoredTurn.answer`.
import type { ToolResult } from '../agent/protocol';
import { candidate, remember } from '../agent/tools/media';
import { view } from '../editor/view';
import type { StockItem } from '../media/stock';
import type { Asset, AssetLink, ProjectDocument } from '../store/model';
import { findFont, loadUserFonts, resolveFont } from '../text/font-registry';
import type { Runtime } from '../timeline/runtime';
import { withMessage } from './errors';
import type { ChatTool } from './provider';
import type { StoredTurn } from './store';

export type CardType = 'fonts' | 'clips' | 'choice';
/** A clip option's media. Everything the card draws and an import needs is stored here (no key: `StockItem` holds none). */
export interface CardMedia {
  type: Asset['type']; thumbnailUrl: string; durationMs: number | null; startMs: number; endMs: number;
  /** A project asset: the id as the model gave it, and the stored id its poster is kept under. */
  assetId?: string; posterId?: string;
  /** A stock candidate: imported only when it is chosen. */
  stock?: StockItem;
}
export interface CardOption { id: string; label: string; reason?: string; detail?: string; family?: string; postScriptName?: string; media?: CardMedia }
export interface CardRow {
  kind: 'card'; id: string; callId: string; type: CardType; prompt: string; sampleText?: string; mode: 'single' | 'multiple'; allowTrim: boolean; options: CardOption[];
}
/** Seconds in the source. */
export interface Trim { start: number; end: number }
export interface CardPick { action: 'choose' | 'use_selected' | 'ai_picks' | 'skip'; selected: string[]; trims?: Record<string, Trim> }
/** What the user did, stored on the turn it starts. `assets`: the project asset id of each chosen clip, by option id. `options`: for
 *  `ai_picks` only, what the model picks from, as a summary can cover the card's turn; an answer stored before 23 Dec 2026 has none. */
export interface CardAnswer extends CardPick { cardId: string; assets?: Record<string, string>; options?: { id: string; label: string; assetId?: string; externalId?: string }[] }
/** What the check reads from the editor. */
export interface CardContext {
  /** A project asset, by its agent id or its stored id. */
  asset(id: string): Asset | undefined; candidate(id: string): StockItem | undefined; selectedText(): string | undefined;
  /** Reads the project's media again. */
  reload(): Promise<void>;
}
/** The submit in progress, or the last one's failure. */
export interface CardStatus { cardId: string; busy: boolean; error: string | null }
export interface CardView { answer: CardAnswer | null; canSubmit: boolean; busy: boolean; error: string | null }

export const INTERACT: ChatTool = {
  name: 'interact',
  description: 'Asks the user to choose, with a card in the chat: fonts (a tile per font, drawn in that font), clips (a carousel of project assets or stock candidates, each with a source range) or choice (short options). Give 2 to 6 options, also when a search gave more. externalId is the search\'s candidate id, unchanged. For a clip or image with no known duration, range is the part to show, e.g. 0 to 5 s. Make it the last call of your reply: a card ends your turn, and the user\'s answer comes as their next message, with the ids of the options they chose. Nothing is imported or placed before the user submits. Answered by the chat, not the editor.',
  inputSchema: { type: 'object', properties: {
    type: { enum: ['fonts', 'clips', 'choice'] },
    prompt: { type: 'string', minLength: 1, maxLength: 200, description: 'The question, 1 to 200 characters' },
    options: { type: 'array', minItems: 2, maxItems: 6, description: '2 to 6 options, also when a search gave more: offer the best ones', items: { type: 'object', properties: {
      family: { type: 'string', description: 'fonts: the font family' },
      postScriptName: { type: 'string', description: 'fonts: the face, e.g. "Roboto-Bold"' },
      assetId: { type: 'string', description: 'clips: a project asset (give this or externalId)' },
      externalId: { type: 'string', description: 'clips: a stock candidate\'s id, exactly as the stock search gave it (give this or assetId)' },
      label: { type: 'string', description: 'clips and choice: the option\'s title' },
      range: { type: 'object', description: 'clips: the part of the source to use, in seconds. For a clip or image with no known duration: the part to show, e.g. 0 to 5', properties: { start: { type: 'number' }, end: { type: 'number' } }, required: ['start', 'end'], additionalProperties: false },
      detail: { type: 'string', description: 'choice: one more line about the option' },
      reason: { type: 'string', description: 'fonts and clips: one line on why it fits' },
    }, additionalProperties: false } },
    sampleText: { type: 'string', description: 'fonts: the text the tiles show; default: the selected text item\'s text' },
    selection: { type: 'object', description: 'Default: single', properties: {
      mode: { enum: ['single', 'multiple'] },
      allowTrim: { type: 'boolean', description: 'clips: the user may change the start and end of a chosen clip' },
    }, required: ['mode'], additionalProperties: false },
  }, required: ['type', 'prompt', 'options'], additionalProperties: false },
};
/** The result of a call that came after a card in the same reply. */
export const NOT_RUN_CARD: ToolResult = withMessage({ success: false, code: 'NOT_RUN', error: 'Not run: the card before it is waiting for the user\'s choice.' });

// ---- The input check. It throws its reason, and openCard makes that the tool's answer.
class BadInput extends Error {}
function bad(why: string): never { throw new BadInput(why); }
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
function only(value: Record<string, unknown>, fields: string[], at: string) {
  const extra = Object.keys(value).find(key => !fields.includes(key));
  if (extra !== undefined) bad(`${at} has an unknown field '${extra}'`);
}
const FIELDS: Record<CardType, string[]> = { fonts: ['family', 'postScriptName', 'reason'], clips: ['assetId', 'externalId', 'label', 'range', 'reason'], choice: ['label', 'detail'] };
/** The stock search gives the model a duration rounded to 0.1 s, so a range that ends less than this after its source is cut to it. */
const SLACK_MS = 100;

function readFont(option: Record<string, unknown>, at: string): Pick<CardOption, 'label' | 'family' | 'postScriptName'> {
  const { family, postScriptName } = option;
  if (!isText(family)) return bad(`${at}.family is missing`);
  if (!isText(postScriptName)) return bad(`${at}.postScriptName is missing`);
  const known = findFont(family), face = resolveFont(postScriptName);
  if (!known) return bad(`${at}: unknown font '${family}'`);
  if (!face || face.entry.family !== known.entry.family) return bad(`${at}: '${postScriptName}' is not a face of '${family}'`);
  return { label: `${face.entry.family} ${face.variant.label}`, family: face.entry.family, postScriptName: face.variant.face };
}
function readClip(option: Record<string, unknown>, at: string, context?: CardContext): CardMedia {
  const { assetId, externalId, range } = option;
  if ((assetId === undefined) === (externalId === undefined)) return bad(`${at} needs either assetId or externalId`);
  const asset = isText(assetId) ? context?.asset(assetId) : undefined, stock = isText(externalId) ? context?.candidate(externalId) : undefined;
  if (assetId !== undefined && !asset) return bad(`${at}: unknown asset '${String(assetId)}'`);
  if (externalId !== undefined && !stock) return bad(`${at}: unknown stock candidate '${String(externalId)}'`);
  if (!isRecord(range) || !isNumber(range.start) || !isNumber(range.end)) return bad(`${at}.range needs start and end, in seconds`);
  only(range, ['start', 'end'], `${at}.range`);
  // Null for an image and for media still in preparation: then only the order is checked.
  const durationMs = (asset ? asset.durationMs : stock?.duration_ms) || null;
  const startMs = Math.round(range.start * 1000), askedMs = Math.round(range.end * 1000);
  if (durationMs !== null && askedMs >= durationMs + SLACK_MS) return bad(`${at}.range ends outside the source (0 to ${durationMs / 1000} s)`);
  const endMs = Math.min(askedMs, durationMs ?? askedMs);
  if (startMs < 0 || endMs <= startMs) return bad(`${at}.range must start at 0 or later, inside the source, and end after its start`);
  return {
    type: asset?.type ?? stock!.type, thumbnailUrl: stock?.thumbnail_url ?? '', durationMs, startMs, endMs,
    ...(asset ? { assetId: assetId as string, posterId: asset.id } : { stock }),
  };
}
function readCard(input: unknown, id: string, callId: string, context?: CardContext): CardRow {
  if (!isRecord(input)) return bad('the input must be an object');
  const { type, prompt, options, sampleText, selection } = input;
  if (type !== 'fonts' && type !== 'clips' && type !== 'choice') return bad('type must be fonts, clips or choice');
  only(input, ['type', 'prompt', 'options', 'sampleText', 'selection'], 'the input');
  if (!isText(prompt) || prompt.length > 200) return bad('prompt must have 1 to 200 characters');
  if (!Array.isArray(options) || options.length < 2 || options.length > 6) return bad('options must have 2 to 6 entries');
  if (sampleText !== undefined && typeof sampleText !== 'string') return bad('sampleText must be text');
  let mode: CardRow['mode'] = 'single', allowTrim = false;
  if (selection !== undefined) {
    if (!isRecord(selection) || (selection.mode !== 'single' && selection.mode !== 'multiple')) return bad('selection.mode must be single or multiple');
    only(selection, ['mode', 'allowTrim'], 'selection');
    if (selection.allowTrim !== undefined && typeof selection.allowTrim !== 'boolean') return bad('selection.allowTrim must be true or false');
    mode = selection.mode;
    allowTrim = type === 'clips' && selection.allowTrim === true;
  }
  const read = options.map((option: unknown, i): CardOption => {
    const at = `options[${i}]`;
    if (!isRecord(option)) return bad(`${at} must be an object`);
    only(option, FIELDS[type], at);
    for (const key of ['reason', 'detail']) if (option[key] !== undefined && typeof option[key] !== 'string') return bad(`${at}.${key} must be text`);
    const base = { id: `option-${i + 1}`, ...(isText(option.reason) ? { reason: option.reason } : {}), ...(isText(option.detail) ? { detail: option.detail } : {}) };
    if (type === 'fonts') return { ...base, ...readFont(option, at) };
    if (!isText(option.label)) return bad(`${at}.label is missing`);
    return { ...base, label: option.label, ...(type === 'clips' ? { media: readClip(option, at, context) } : {}) };
  });
  // With no text given and no text item selected, each tile shows its font's own name.
  const sample = type !== 'fonts' ? undefined : isText(sampleText) ? sampleText : context?.selectedText();
  return { kind: 'card', id, callId, type, prompt, ...(isText(sample) ? { sampleText: sample } : {}), mode, allowTrim, options: read };
}
/** Checks a call and makes its card. `card` is absent when the input is refused (INVALID_TOOL_INPUT). The card's id holds the
 *  turn's id: a provider's call ids are not unique across turns. */
export async function openCard(input: unknown, at: { turnId: string; callId: string }, context?: CardContext): Promise<{ card?: CardRow; result: ToolResult }> {
  if (isRecord(input) && input.type === 'fonts') await loadUserFonts();
  // A file that was just uploaded is in the project before the runtime's index has it. Without the new read the old index is used.
  if (isRecord(input) && input.type === 'clips') await context?.reload().catch(() => {});
  try {
    const card = readCard(input, `${at.turnId}:${at.callId}`, at.callId, context);
    return { card, result: {
      success: true, cardId: card.id, options: card.options.map(({ id, label }) => ({ id, label })),
      message: 'The card is open. The user\'s answer comes as a new user message that names this card and the option ids they chose.',
    } };
  } catch (e) {
    if (!(e instanceof BadInput)) throw e;
    // The failed row shows `error` (panel.tsx ToolLine), so the reason is in it too.
    return { result: { success: false, code: 'INVALID_TOOL_INPUT', error: `Invalid input for interact: ${e.message}`, message: e.message } };
  }
}
/** The text of the first selected text item. */
export function selectedText(doc: ProjectDocument, selection: string[]): string | undefined {
  const item = doc.items.find(i => i.type === 'text' && selection.includes(i.id)), value: unknown = item?.details?.text;
  return isText(value) ? value : undefined;
}
/** The check's context on the runtime a turn started on. */
export const cardContext = (home: Pick<Runtime, 'bus' | 'tools' | 'reloadAssets'>): CardContext => ({
  // The runtime's index also has the library's other files. A card offers only what the project has.
  asset: id => { const asset = home.tools.asset(id); return home.tools.assetLinks?.().some(l => l.id === asset?.id) ? asset : undefined; },
  candidate, selectedText: () => selectedText(home.bus.doc, view().selection), reload: () => home.reloadAssets(),
});

// ---- The open conversation's cards.
/** The card with this id, or null when there is none or it is answered. */
export function openCardIn(turns: readonly StoredTurn[], cardId: string): CardRow | null {
  if (turns.some(t => t.answer?.cardId === cardId)) return null;
  for (const turn of turns) for (const row of turn.rows) if (row.kind === 'card' && row.id === cardId) return row;
  return null;
}
/** Each card's view by card id. `ready`: a turn could start now. */
export function cardViews(turns: readonly StoredTurn[], ready: boolean, status: CardStatus | null): Record<string, CardView> {
  const views: Record<string, CardView> = {};
  for (const turn of turns) for (const row of turn.rows) {
    if (row.kind !== 'card') continue;
    const answer = turns.find(t => t.answer?.cardId === row.id)?.answer ?? null, mine = !answer && status?.cardId === row.id ? status : null;
    views[row.id] = { answer, canSubmit: ready && !answer, busy: mine?.busy ?? false, error: mine?.error ?? null };
  }
  return views;
}
export const counter = (selected: number): string => `${selected} selected`;
/** A trim kept inside the source; one that is not a range there gives the option's own range. */
export function clampTrim(media: CardMedia, trim?: Trim): Trim {
  const max = media.durationMs === null ? Infinity : media.durationMs / 1000, inside = (n: number) => Math.min(Math.max(0, n), max);
  const start = inside(trim?.start ?? NaN), end = inside(trim?.end ?? NaN);
  return start < end && end !== Infinity ? { start, end } : { start: media.startMs / 1000, end: media.endMs / 1000 };
}

// ---- The answer.
const NAMES = { ai_picks: 'AI picks', skip: 'Skip' } as const;
/** What the user chose, in words. */
export const choiceOf = (card: CardRow, { action, selected }: CardPick): string => action === 'ai_picks' || action === 'skip' ? NAMES[action]
  : card.options.filter(o => selected.includes(o.id)).map(o => o.label).join(', ');
/** The user bubble of the answer's turn: the question and the choice, with no id. */
export const bubbleOf = (card: CardRow, pick: CardPick): string => `${card.prompt} — ${choiceOf(card, pick)}`;
/** The text the model gets for a turn: the bubble, and for an answer its stored data with the ids. */
export const userText = (user: string, answer?: CardAnswer): string => answer ? `${user}\n\nCard answer: ${JSON.stringify(answer)}` : user;

/** The pick a card accepts, in option order and with its trims inside the source; null when the card does not offer it. */
function checkPick(card: CardRow, pick: CardPick): CardPick | null {
  const clips = card.type === 'clips', { action } = pick;
  if (action === 'ai_picks' || action === 'skip') return clips ? { action, selected: [] } : null;
  const chosen = card.options.filter(o => pick.selected.includes(o.id));
  if (action !== (clips ? 'use_selected' : 'choose') || !chosen.length || (card.mode === 'single' && chosen.length > 1)) return null;
  return { action, selected: chosen.map(o => o.id), ...(card.allowTrim ? { trims: Object.fromEntries(chosen.map(o => [o.id, clampTrim(o.media!, pick.trims?.[o.id])])) } : {}) };
}
/** What submitCard needs from the controller. */
export interface CardSteps {
  /** The runtime the submit started on. */
  home: Pick<Runtime, 'bus' | 'relink'>;
  /** Aborted by Stop, and when the project closes. */
  signal: AbortSignal;
  /** Runs a step with the chat locked: no send, New chat, Revert or second submit. */
  locked(step: () => Promise<void>): Promise<void>;
  show(status: CardStatus | null): void;
  /** Imports a candidate into the project (media/stock.ts addStockToProject). */
  addStock(item: StockItem, signal: AbortSignal): Promise<{ asset: Pick<Asset, 'id'>; alreadyInProject: boolean }>;
  links(): Promise<AssetLink[]>;
  /** Starts the turn: its run, or null when it did not start. `begun` is called once the turn's first write has landed. */
  start(text: string, answer: CardAnswer, begun: () => void): Promise<void> | null;
}
/** One submit: check the pick, import the chosen stock clips, start the turn, and only then add the undo entry. Without a
 *  stored turn the card stays open and every project link this submit made is taken back, but not one that the document uses
 *  (the library copy stays, so a second try downloads nothing twice). It never rejects. */
export async function submitCard(card: CardRow, pick: CardPick, steps: CardSteps): Promise<void> {
  const accepted = checkPick(card, pick);
  if (!accepted) return;
  const chosen = card.options.filter(o => accepted.selected.includes(o.id)), stock = chosen.filter(o => o.media?.stock);
  const assets: Record<string, string> = {}, linked: string[] = [], failed: string[] = [];
  const takeBack = () => steps.home.relink(linked, false);
  for (const option of chosen) if (option.media?.assetId) assets[option.id] = option.media.assetId;
  // The model picks by candidate id, and after a page reload the tab's list of candidates is empty.
  const options = accepted.action !== 'ai_picks' ? undefined
    : card.options.map(({ id, label, media }) => ({ id, label, ...(media?.stock ? { externalId: remember(media.stock) } : { assetId: media?.assetId }) }));
  let dropped = false;
  steps.show(stock.length ? { cardId: card.id, busy: true, error: null } : null);
  if (stock.length) {
    await steps.locked(async () => {
      const added = new Map<string, string>(), attempt = async (what: string, step: () => Promise<void>) => { try { await step(); } catch (e) { failed.push(`${what} (${e instanceof Error ? e.message : String(e)})`); } };
      // Every chosen clip is tried, so the card names each one that failed and a second try finds the others in the library.
      for (const option of stock) await attempt(option.label, async () => {
        const { asset, alreadyInProject } = await steps.addStock(option.media!.stock!, steps.signal);
        added.set(option.id, asset.id);
        if (!alreadyInProject) linked.push(asset.id);
      });
      if (!failed.length && !steps.signal.aborted) await attempt('the project\'s media', async () => {
        const links = await steps.links();
        for (const [option, id] of added) assets[option] = links.find(l => l.assetId === id)?.agent_id ?? id;
        // The runtime reads its index again, so the turn's tools know the new ids.
        await steps.home.relink(linked, true);
      });
      // Stop can come at any point of the import, also after the last download.
      dropped = failed.length > 0 || steps.signal.aborted;
      if (dropped && linked.length) await takeBack();
      steps.show(failed.length && !steps.signal.aborted ? { cardId: card.id, busy: false, error: `Could not add: ${failed.join('; ')}. Try again.` } : null);
    });
    if (dropped) return;
  }
  const answer: CardAnswer = { cardId: card.id, ...accepted, ...(Object.keys(assets).length ? { assets } : {}), ...(options ? { options } : {}) };
  const begun = await new Promise<boolean>(resolve => {
    const turn = steps.start(bubbleOf(card, accepted), answer, () => resolve(true));
    if (turn) void turn.then(() => resolve(false)); else resolve(false);
  });
  if (!linked.length) return;
  if (begun) steps.home.bus.addLinks(linked);
  else await steps.locked(takeBack);
}
