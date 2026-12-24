// SPDX-License-Identifier: AGPL-3.0-only
// T20: the tools the chat adds to the served ones, their input check, and the calls the chat answers before the Executor: the
// stock search, which needs no project, and the guide tools, which take the turn's own project and the chat's result form.
import Ajv from 'ajv';
import type { ErrorObject } from 'ajv';
import { count, obj, str } from '../../../helper/src/schemas/kit';
import { unavailable } from '../agent/executor';
import type { Call } from '../agent/executor';
import { GUIDE_TOOLS, guideTool } from '../agent/guides/tools';
import type { Ledger } from '../agent/ledger';
import { readOnlyCall } from '../agent/protocol';
import type { ToolResult } from '../agent/protocol';
import { askProviders, remember } from '../agent/tools/media';
import type { MediaType } from '../agent/tools/media';
import { PAGE_SIZE, soundDuration } from '../media/stock';
import type { StockItem, StockPage } from '../media/stock';
import type { Runtime } from '../timeline/runtime';
import type { ChatTool } from './provider';

/** Added to the chat's description of `workspace`: the one way an earlier conversation reaches the model. */
export const RECALL = 'Earlier conversations of this project are not in your context. When the request may depend on them, read memory/overview.md first. '
  + 'Save what should last beyond this conversation in memory/ (overview.md names the other notes); the user can switch memory off, and a write is then refused.';

export const LOCAL_TOOLS: ChatTool[] = [
  { name: 'getMotionGraphicCode', description: 'Read the code of one motion graphic, for example before editMotionGraphicCode. Read-only.', inputSchema: obj({ itemId: str }, ['itemId']) },
  { name: 'editMotionGraphicCode', description: 'Replace one exact passage in the code of a motion graphic. For old_string, copy the passage unchanged from getMotionGraphicCode, spaces included; the first match is replaced, and the new code is tried out before it is kept.',
    inputSchema: obj({ itemId: str, section: { type: 'string', description: 'A name for the edited part, used in the answer only' }, old_string: { type: 'string', description: 'The exact passage to replace' },
      new_string: { type: 'string', description: 'Its replacement' } }, ['itemId', 'old_string', 'new_string']) },
  { name: 'searchStockMedia', description: 'Browse stock photos, videos or sounds, up to 10 per page. Nothing is added: pass a candidateId to addExternalToProject, or offer several to the user. Read-only.',
    inputSchema: obj({ query: { type: 'string', description: 'What to look for' }, type: { enum: ['image', 'video', 'audio'] }, page: count('1-based page (default 1)'),
      actionRequired: { type: 'boolean', description: 'true: the user should choose, so the answer says how to offer the hits' } }, ['query', 'type']) },
];

const ajv = new Ajv({ allErrors: true });
const checks = new Map(LOCAL_TOOLS.map(t => [t.name, ajv.compile(t.inputSchema as object)]));
/** One error as the helper's `validate` words it (apps/helper/src/schemas.ts). */
function detail(e: ErrorObject) {
  const field = e.keyword === 'required' ? e.params.missingProperty : e.keyword === 'additionalProperties' ? e.params.additionalProperty : undefined;
  return { path: ['$', ...e.instancePath.split('/').slice(1), ...(field === undefined ? [] : [field])].join('.'), code: e.keyword.toUpperCase(), message: e.message ?? 'is invalid' };
}
/** The schema check of the chat's own tools; null when the input passes or the tool is not one of them. */
export function checkLocal(tool: string, input: Record<string, unknown>): ToolResult | null {
  const check = checks.get(tool);
  if (!check) return null;
  const errors = check(input) ? [] : (check.errors ?? []).map(detail);
  if (tool === 'searchStockMedia' && typeof input.query === 'string' && !input.query.trim()) errors.push({ path: '$.query', code: 'REQUIRED', message: 'must not be empty' });
  if (!errors.length) return null;
  const message = tool === 'searchStockMedia' && errors.some(e => e.code === 'REQUIRED') ? 'query and type are required' : errors.map(e => `${e.path}: ${e.message}`).join('; ');
  return { success: false, code: 'INVALID_TOOL_INPUT', error: `Invalid input for ${tool}`, message, details: { errors } };
}

const PLACES = 10;
/** Hits per provider page: a photo page is half from each of two providers. */
const PER: Record<MediaType, number> = { ...PAGE_SIZE, image: PAGE_SIZE.image / 2 };
/** One provider's hits on `page`. Of n providers, provider `index` owns every n-th place of one endless list, and hit j of its page p
 *  is always number (p - 1) * per + j: no page repeats or skips a hit, also after a short page or a failed provider. */
async function placed(read: (page: number) => Promise<StockPage>, per: number, page: number, index: number, providers: number) {
  const start = (page - 1) * PLACES, from = Math.ceil((start - index) / providers), to = Math.ceil((start + PLACES - index) / providers), hits: StockItem[] = [];
  let more = true;
  for (let p = Math.floor(from / per) + 1; more && p <= Math.ceil(to / per); p++) {
    const answer = await read(p);
    answer.results.forEach((hit, j) => { hits[(p - 1) * per + j] = hit; });
    more = answer.has_next_page;
  }
  return { hits: hits.slice(from, to), more: more || hits.length > to };
}
async function searchStockMedia(input: Record<string, unknown>): Promise<ToolResult> {
  const type = input.type as MediaType, page = typeof input.page === 'number' ? input.page : 1;
  const found = await askProviders(type, String(input.query ?? ''), (read, index, providers) => placed(read, PER[type], page, index, providers));
  if ('success' in found) return found;
  const items: StockItem[] = []; // one by one across providers, as searchExternalMedia
  for (let i = 0; i < PLACES; i++) for (const { hits } of found.pages) if (hits[i]) items.push(hits[i]);
  const results = items.map(item => ({ candidateId: remember(item), provider: item.provider, providerId: item.provider_id, type: item.type, name: item.name,
    duration: item.duration_ms === null ? null : soundDuration(item.duration_ms), dimensions: item.width && item.height ? `${item.width}x${item.height}` : null }));
  const partial = found.providerErrors.length > 0;
  return { success: true, partial, message: `Page ${page} holds ${results.length} hit${results.length === 1 ? '' : 's'}. Pass a candidateId to addExternalToProject to add it.${partial ? ' A provider failed, so this page may be incomplete: you can ask for it again.' : ''}`,
    page, hasNextPage: found.pages.some(p => p.more), count: results.length, results, providersCalled: found.called, providersSucceeded: found.succeeded, providerErrors: found.providerErrors,
    ...(input.actionRequired === true ? { nextStep: 'The user should choose: offer these with interact, type clips, with each externalId set to the candidateId.' } : {}) };
}

/** A call the chat answers itself, or undefined for the Executor. `runtime` is the one the call started on: a project opened
 *  during the call is never touched. */
export function localCall(call: Call, runtime: Runtime | undefined, ledger: Pick<Ledger, 'run'>): Promise<ToolResult> | undefined {
  const tool = call.toolName, input = call.input ?? {};
  if (tool === 'searchStockMedia') return searchStockMedia(input).catch(unavailable);
  if (!GUIDE_TOOLS.has(tool)) return undefined;
  const run = async () => guideTool(tool, input, { store: (await import('../store/database')).projectStore, projectId: runtime?.projectId ?? null, channel: 'chat', doc: () => runtime?.bus.doc });
  return readOnlyCall(tool, input) ? run() : ledger.run(call.executionKey, tool, input, run);
}
