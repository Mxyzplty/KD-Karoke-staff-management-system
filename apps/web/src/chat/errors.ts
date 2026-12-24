// SPDX-License-Identifier: AGPL-3.0-only
// T20 errors slice (ticket rows 22-25, 27; notes l.117-133): what went wrong with the provider, in words for the user; the
// request kept valid after a drop; the time limit of a tool call; `message` on every failed result. The codes, the texts and
// the overflow words are Cutframe design choices (notes, "Errors slice").
import { LONG_TOOLS } from '../agent/protocol';
import type { ToolResult } from '../agent/protocol';
import { originOf, ProviderError, UNFINISHED } from '../settings/protocols';
import type { Target } from '../settings/protocols';
import type { ProjectDocument } from '../store/model';
import type { ToolExecutor } from './loop';
import type { ChatMessage } from './provider';
import type { SseEvent } from './stream';

/** Each failure's sentence for the user, and whether the same request may work a second time. */
const FAILURES = {
  PROVIDER_AUTH: ['The provider refused the sign-in. Check the API key in Settings.', true],
  PROVIDER_RATE_LIMIT: ['The provider\'s rate limit or quota is reached. Wait a moment, then try again.', true],
  PROVIDER_CONTEXT_TOO_LONG: ['This chat is too long for the model. Start a new chat.', false],
  PROVIDER_REFUSED: ['The model refused to answer. This message and its reply are left out of the next requests.', false],
  PROVIDER_BAD_TOOL_CALL: ['The model sent a tool call that can\'t be read, so it was not run.', true],
  PROVIDER_REPLY_CUT: ['The reply reached the model\'s length limit and was cut off. Its tool calls were not run.', false],
  PROVIDER_SERVER_ERROR: ['The provider has a server error. Try again in a moment.', true],
  PROVIDER_UNREACHABLE: ['No connection to the provider. Check that it is running and that you are online.', true],
  PROVIDER_ERROR: ['The provider could not answer.', false],
  REQUEST_TOO_LARGE: ['The request was not sent.', false],
  STREAM_DROPPED: ['The connection to the provider was lost.', false],
} satisfies Record<string, [text: string, retry: boolean]>;
export type FailureCode = keyof typeof FAILURES;

/** A provider failure, tagged where it is thrown. `message` is runTurn's (settings/protocols.ts), safe to show. */
export class ChatProviderError extends ProviderError {
  constructor(readonly code: FailureCode, message: string, status?: number) { super(message, status); }
}
/** Row 25: the error row of a provider failure: its sentence, then the server's own line. null for any other error. */
export function explain(e: unknown): { code: FailureCode; text: string; retry: boolean } | null {
  if (!(e instanceof ChatProviderError)) return null;
  const [text, retry] = FAILURES[e.code];
  return { code: e.code, text: `${text} ${e.message}`, retry };
}

/** A server's text, safe to show: no key, every URL cut to its origin, and only then cut to 200 characters. */
function clean(target: Target, text: unknown): string {
  const shown = target.key ? String(text).replaceAll(target.key, '[key]') : String(text);
  return shown.replace(/https?:\/\/[^\s"'<>]+/gi, url => { try { return originOf(url); } catch { return '[link]'; } }).slice(0, 200);
}
const AUTH = /^(authentication_error|permission_error|invalid_api_key|API_KEY_INVALID)$/;
const RATE = /^(rate_limit_error|rate_limit_exceeded|insufficient_quota)$/;
const SERVER = /^(server_error|api_error|overloaded_error|timeout_error)$/;
const OVERFLOW = /context_length_exceeded|request_too_large|context (length|window|size|limit)|prompt is too long|input token count/i;
/** The failure in an error body: an HTTP answer with its status, or an error object inside the stream with none (Gemini's
 *  `code` is then the HTTP status). */
export function answerError(target: Target, url: string, status: number | undefined, body: any): ChatProviderError {
  const error = body?.error ?? body, detail = clean(target, error?.message ?? (typeof error === 'string' ? error : ''));
  const at = status ?? (typeof error?.code === 'number' ? error.code : 0);
  const names = [error?.code, error?.type, ...(Array.isArray(error?.details) ? error.details.map((d: any) => d?.reason) : [])].map(String);
  const is = (known: RegExp) => names.some(name => known.test(name));
  const code: FailureCode = at === 401 || at === 403 || is(AUTH) ? 'PROVIDER_AUTH' : at === 429 || is(RATE) ? 'PROVIDER_RATE_LIMIT'
    : is(/^content_filter$/) ? 'PROVIDER_REFUSED' // Azure OpenAI's 400 for a filtered prompt
    : at === 413 || is(OVERFLOW) || OVERFLOW.test(detail) ? 'PROVIDER_CONTEXT_TOO_LONG' : at >= 500 || is(SERVER) ? 'PROVIDER_SERVER_ERROR' : 'PROVIDER_ERROR';
  return new ChatProviderError(code, `${originOf(url)} ${status === undefined ? 'sent an error' : `answered ${status}`}${detail ? `: ${detail}` : ''}`, status);
}

/** The code of each kind in UNFINISHED, which holds every stop value of a reply that ended before its end. */
const KINDS = { limit: 'PROVIDER_REPLY_CUT', window: 'PROVIDER_CONTEXT_TOO_LONG', refused: 'PROVIDER_REFUSED', badCall: 'PROVIDER_BAD_TOOL_CALL', other: 'PROVIDER_ERROR' } as const;
/** One pass between sse() and the event reader: every event goes on as it came. A failed read, data that is not a JSON object
 *  and an error object throw at once. A failed finish throws at the end of the stream, so its usage still arrives, and its
 *  calls never run because the loop runs none before the end. Nothing is read after the end mark ([DONE], message_stop): the
 *  reply is whole, whatever the connection does next. An abort passes unchanged. */
export async function* checked(target: Target, url: string, src: AsyncGenerator<SseEvent>, signal?: AbortSignal): AsyncGenerator<SseEvent> {
  let code: FailureCode | undefined, reason = '', refusal = '';
  const failed = () => code && new ChatProviderError(code, `${originOf(url)} ended the reply: ${clean(target, refusal || reason)}`);
  try {
    for await (const event of src) {
      let json: any;
      if (event.data !== '[DONE]') {
        try { json = JSON.parse(event.data); } catch { /* json stays undefined */ }
        if (!json || typeof json !== 'object' || Array.isArray(json)) throw new ChatProviderError('PROVIDER_ERROR', `${originOf(url)} sent a reply that can't be read.`);
        if (json.error) throw answerError(target, url, undefined, json);
        const choice = json.choices?.[0], candidate = json.candidates?.[0], blocked = json.promptFeedback?.blockReason;
        const finish = blocked ?? choice?.finish_reason ?? json.delta?.stop_reason ?? candidate?.finishReason;
        refusal += choice?.delta?.refusal ?? '';
        const found = blocked || refusal ? 'PROVIDER_REFUSED' : KINDS[UNFINISHED[finish]];
        if (found) { code = found; reason = String(finish ?? reason); }
      }
      yield event;
      if (event.data === '[DONE]' || json.type === 'message_stop') break;
    }
  } catch (e) {
    if (signal?.aborted || e instanceof ChatProviderError) throw e;
    throw failed() ?? new ChatProviderError('STREAM_DROPPED', `${originOf(url)} lost the connection during the reply.`);
  }
  const failure = failed();
  if (failure) throw failure;
}

/** Call ids for one reply: the server's own, or a new one when it is empty or already used in the request's history or in this
 *  reply. A repeated id would repeat the execution key and mix up two results. */
export function callIds(messages: ChatMessage[]): (id: unknown) => string {
  const used = new Set(messages.flatMap(m => m.role === 'assistant' ? m.calls.map(c => c.id) : []));
  return id => {
    const own = typeof id === 'string' && id && !used.has(id) ? id : crypto.randomUUID();
    used.add(own);
    return own;
  };
}

/** Row 27: a failed result has `code`, `error` and `message`. */
export function withMessage(result: ToolResult): ToolResult {
  if (result.success) return result;
  const error = result.error ?? result.message ?? 'The tool failed.';
  return { ...result, code: result.code ?? 'TOOL_FAILED', error, message: result.message ?? error };
}

/** Row 24, one per turn: a call that gives no result in `limitMs` gets a time-out result with the items and tracks added while
 *  it ran. It can't be cancelled: its late result is dropped, and what it did stays. The executor is told by a signal, its last
 *  argument, so a Stop of the turn can cut the call off (stop.ts). After two time-outs of a tool with no finished call of it in
 *  between, the third is not run. LONG_TOOLS have no limit and no signal, as in the helper. */
export function withTimeLimit(executor: ToolExecutor, { doc, limitMs = 55_000 }: { doc: () => ProjectDocument; limitMs?: number }): ToolExecutor {
  const timeouts = new Map<string, number>();
  const ids = (list: { id?: string }[], before?: string[]) => list.map(x => String(x.id)).filter(id => !before?.includes(id));
  return {
    async execute(...args) {
      const tool = args[0].toolName, count = timeouts.get(tool) ?? 0;
      if (LONG_TOOLS.has(tool)) return executor.execute(...args);
      if (count >= 2) {
        const error = `${tool} timed out twice in this turn, so it was not run again.`;
        return { success: false, code: 'TOOL_ATTEMPTS_EXHAUSTED', error, message: `${error} Stop trying this. Tell the user what you tried and what was left on the timeline.` };
      }
      const items = ids(doc().items), tracks = ids(doc().tracks);
      const givenUp = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), limitMs); });
      try {
        const result = await Promise.race([executor.execute(...args, givenUp.signal), limit]);
        if (result) { timeouts.delete(tool); return result; }
      } finally { clearTimeout(timer); }
      givenUp.abort();
      timeouts.set(tool, count + 1);
      const added = { items: ids(doc().items, items), tracks: ids(doc().tracks, tracks) };
      const list = [added.items.length ? `items ${added.items.join(', ')}` : '', added.tracks.length ? `tracks ${added.tracks.join(', ')}` : ''].filter(Boolean).join('; ');
      const error = `${tool} gave no result within ${limitMs / 1000} s.`;
      return {
        success: false, code: 'TOOL_TIMEOUT', error, operationMayHaveRun: true, added,
        message: `${error} It may still finish later. ${list ? `Added while the call ran, which may include the user's own additions: ${list}.` : 'No item or track was added while the call ran.'} Nothing was rolled back. Read the timeline with context before you try again.`,
      };
    },
  };
}
