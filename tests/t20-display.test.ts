// SPDX-License-Identifier: AGPL-3.0-only
// T20, what the chat panel shows (ticket rows 2, 3, 4, 5, 8, 9, 11, 16, 18, 19): from a ChatState to the markup of chat/panel.tsx.
// How the controller reaches each state is tested in t20-panel.test.ts and t20-rows.test.ts. There is no DOM here: the panel is
// rendered to static markup, so clicks, typing and focus are in tests/ui/t20-rows.spec.ts.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ChatController, ChatControllerDeps, ChatState, TurnView } from '../apps/web/src/chat/controller';
import { addRow } from '../apps/web/src/chat/labels';
import type { ToolRow } from '../apps/web/src/chat/labels';
import { runTurn } from '../apps/web/src/chat/loop';
import type { ChatRow } from '../apps/web/src/chat/loop';
import { ChatPanel } from '../apps/web/src/chat/panel';
import { INTERRUPTED } from '../apps/web/src/chat/store';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import { createEditor } from '../apps/web/src/timeline/harness';
import { say, ScriptedProvider, stop, toolCall } from './t20-mock';

/** The state on the screen. The panel keeps one controller per runtime, so the one fake controller reads it at every render. */
const screen = vi.hoisted(() => ({ state: undefined as unknown }));
// The panel passes no server snapshot, and without one React refuses the hook on the server.
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(), useSyncExternalStore: (_subscribe: unknown, getState: () => unknown) => getState() }));
vi.mock('../apps/web/src/chat/controller', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/web/src/chat/controller')>(),
  createChatController: () => ({ subscribe: () => () => {}, getState: () => screen.state }) as unknown as ChatController,
}));
vi.mock('../apps/web/src/timeline/runtime', async importOriginal => ({ ...await importOriginal<typeof import('../apps/web/src/timeline/runtime')>(), activeRuntime: {} }));

/** The real controller's own first state: a field that another slice adds needs no change here. */
const { createChatController } = await vi.importActual<typeof import('../apps/web/src/chat/controller')>('../apps/web/src/chat/controller');
const FIRST: ChatState = createChatController({ projectId: 'p1', db: {}, runtime: () => undefined } as unknown as ChatControllerDeps).getState();

/** The panel's markup for the first state of an open conversation with `over` set. */
function show(over: Partial<ChatState> = {}): string {
  screen.state = { ...FIRST, conversationId: 'c1', ...over };
  return renderToStaticMarkup(createElement(ChatPanel, { projectId: 'p1', navigate: () => {} }));
}
const decode = (html: string) => html.replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** The texts on the screen in order, one per element. */
const lines = (html: string) => html.split(/<[^>]*>/).map(s => decode(s).trim()).filter(Boolean);
const input = (html: string) => /<input[^>]*>/.exec(html)?.[0] ?? '';
const turn = (over: Partial<TurnView>): TurnView => ({
  id: 't1', user: 'Clean it up.', attachments: [], rows: [], streaming: '', running: null, calls: {}, headings: [], stop: 'done', canRevert: true, canRetry: false, revertError: null, saveNote: null, summarised: false, ...over,
});
/** A turn with one tool row, made by the real addRow, for `calls` of one tool. */
function toolTurn(tool: string, calls: { id: string; input: Record<string, unknown>; result: ToolResult }[]): TurnView {
  const rows = calls.reduce<ToolRow[]>((all, c) => addRow(all, { callId: c.id, tool, input: c.input, result: c.result }), []);
  return turn({ rows: rows.map((row): ChatRow => ({ kind: 'tool', ...row })), calls: Object.fromEntries(calls.map(c => [c.id, { input: c.input, result: c.result }])) });
}

describe('the greeting on the screen (ticket row 2)', () => {
  it('D2: each of the three greetings shows in an empty conversation', () => {
    // The controller's own texts, and when it has one: K9 (t20-panel.test.ts).
    for (const greeting of ['Add footage to this project and I can help you edit it.', 'I can see 2 clips. Ask me for an edit.', 'I can see 2 clips. I can make a first cut, add captions or sync to music.'])
      expect(lines(show({ greeting })), 'the greeting').toContain(greeting);
  });
});

describe('the input (ticket row 3)', () => {
  it('D3: the placeholder is the state\'s, idle and running, and the input is never disabled', () => {
    const idle = show(), running = show({ running: true, canNewChat: false, placeholder: 'Add guidance for this reply…' });
    expect(input(idle), 'the idle placeholder').toContain('placeholder="Ask for an edit or a question…"');
    expect(input(running), 'the running placeholder').toContain('placeholder="Add guidance for this reply…"');
    const others = [show({ noModel: 'Connect a model to use the AI chat.' }), show({ pending: 'Trim it.', running: true }), show({ sendError: 'Your message couldn\'t be saved, so it wasn\'t sent. Try again.' }),
      show({ turns: [turn({})], revertConfirm: { turnId: 't1', text: 'Undo this and everything after?' } })];
    for (const html of [idle, running, ...others]) {
      expect(input(html)).toContain('aria-label="Message"');
      expect(input(html), 'the input is never disabled').not.toMatch(/disabled|readonly/i);
    }
  });
});

describe('no model (ticket row 4)', () => {
  it('D4: "connect a model" shows with its link to Settings; with a model neither does', () => {
    const none = show({ noModel: 'Connect a model to use the AI chat.' });
    expect(lines(none), 'the no-model line').toContain('Connect a model to use the AI chat.');
    expect(none).toMatch(/<a\b[^>]*href="\/settings#ai-services"[^>]*>Open Settings<\/a>/);
    expect(lines(show())).not.toContain('Open Settings');
  });
});

describe('one turn (ticket row 5)', () => {
  it('D5: the user bubble, then text and tool rows in the order in which they came, then the final text', async () => {
    const provider = new ScriptedProvider([
      [say('First the intro.'), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [say('Now the split.'), ...toolCall('s1', 'splitItem', { itemId: 'v2', timestampS: 2 }), stop('tool_calls')],
      [say('All done.'), stop('end')],
    ]);
    const { rows } = await runTurn({
      model: { connection: { id: 'local', label: 'Local', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' }, model: 'scripted' }, provider,
      executor: { execute: async () => ({ success: true }) }, tools: CHAT_TOOLS, conversationId: 'c1', turnId: 't1', messages: [{ role: 'user', text: 'Clean it up.' }],
    });
    const shown = ['Clean it up.', 'First the intro.', 'Deleted 1 item', 'Now the split.', 'Split 1 item', 'All done.'];
    expect(lines(show({ turns: [turn({ rows })] })).filter(l => shown.includes(l)), 'the order of the turn').toEqual(shown);
  });

  it('D5b: while the turn runs, the live text and then the running tool\'s label stand under the finished rows', () => {
    const live = turn({ rows: [{ kind: 'text', text: 'First the intro.' }], streaming: 'Now the sp', running: { callId: 's1', label: 'Splitting item' }, stop: null, canRevert: false });
    const shown = ['Clean it up.', 'First the intro.', 'Now the sp', 'Splitting item'];
    expect(lines(show({ running: true, turns: [live] })).filter(l => shown.includes(l)), 'the live rows').toEqual(shown);
  });

  it('D5c: Stop shows while a turn runs and not when none does', () => {
    expect(lines(show({ running: true }))).toContain('Stop');
    expect(lines(show()), 'no Stop when idle').not.toContain('Stop');
  });
});

describe('tool rows (ticket row 8)', () => {
  const refused = toolTurn('deleteItems', [{ id: 'd1', input: { itemIds: ['v1'] }, result: { success: false, code: 'ITEM_NOT_FOUND', error: 'Delete cancelled; unknown item ID(s): v1' } }]);

  it('D8: a failed row shows its code and error; a done row shows no such line', () => {
    expect(lines(show({ turns: [refused] })), 'the failed line').toContain('ITEM_NOT_FOUND: Delete cancelled; unknown item ID(s): v1');
    const done = lines(show({ turns: [toolTurn('deleteItems', [{ id: 'd1', input: { itemIds: ['v1'] }, result: { success: true } }])] }));
    expect(done).toContain('Deleted 1 item');
    expect(done.filter(l => /undefined|null:/.test(l))).toEqual([]);
  });

  it('D8b: a merged row folds the input and the result of each of its calls', () => {
    const calls = [1, 2].map(n => ({ id: `s${n}`, input: { itemId: 'v1', timestampS: n }, result: { success: true, data: { rightItemId: `right-${n}` } } }));
    const row = /<summary\b[^>]*>Split 2 items<\/summary>(.*?)<\/details>/s.exec(show({ turns: [toolTurn('splitItem', calls)] }))?.[1] ?? '';
    expect([...row.matchAll(/<pre\b[^>]*>(.*?)<\/pre>/gs)].map(m => decode(m[1])), 'each call\'s input and result').toEqual(calls.map(c => `${JSON.stringify(c.input)}\n${JSON.stringify(c.result)}`));
  });

  // This was finding F1: a failed call had the done label. chat/labels.ts:19 fixes it.
  it('F1: a failed row does not say that the work was done', () => {
    expect(lines(show({ turns: [refused] }))).not.toContain('Deleted 1 item');
  });

  // This was finding F2: the panel printed `error` and never `message`, the field that the ticket names. chat/panel.tsx:189 fixes it.
  it('F2: a refusal that holds only a message shows it', () => {
    const args = { trackIds: ['gone'] }, result = createEditor().call('consolidateTracks', args) as ToolResult;
    expect(lines(show({ turns: [toolTurn('consolidateTracks', [{ id: 'k1', input: args, result }])] }))).toContain('TRACK_NOT_FOUND: Unknown track id(s): gone');
  });
  it('F2b: a refusal that holds an error and a message shows the message', () => {
    const args = { shape: 'rectangle', bounds: { width: 10, height: 10 }, insertAfterItemId: 'gone' }, result = createEditor().call('addShape', args) as ToolResult;
    // The whole line: the folded result holds the message too, as JSON.
    expect(lines(show({ turns: [toolTurn('addShape', [{ id: 'a1', input: args, result }])] }))).toContain('INSERT_AFTER_NOT_FOUND: Item \'gone\' not found on the timeline. Read context for current item ids.');
  });
});

describe('loop events (ticket row 9)', () => {
  it('D9: the stopped, skipped, interrupted and error rows show', () => {
    const events = ['Response stopped by user', 'Skipped splitItem after new guidance', INTERRUPTED, 'Error: the server closed the stream'];
    for (const text of events) expect(lines(show({ turns: [turn({ rows: [{ kind: 'event', text }] })] })), 'the event row').toContain(text);
  });
});

describe('the task pill and the heading line (ticket row 11)', () => {
  const task = (title: string, status: 'completed' | 'in_progress') => ({ id: title, title, description: '', activeLabel: title, status });

  it('D11: the pill shows in both forms with its tasks, and none without tasks; the task title is a heading right after its row, with no turn running', () => {
    const started = turn({
      rows: [{ kind: 'text', text: 'Here is the plan.' }, { kind: 'tool', callId: 'a1', callIds: ['a1'], tool: 'agentTodo', label: 'Used agentTodo', count: 1, status: 'done' }, { kind: 'text', text: 'Captions are next.' }],
      calls: { a1: { input: { action: 'start', index: 1 }, result: { success: true } } }, headings: [{ afterRow: 1, title: 'Add captions' }],
    });
    const html = show({ turns: [started] }), shown = ['Here is the plan.', 'Used agentTodo', 'Add captions', 'Captions are next.'];
    expect(lines(html).filter(l => shown.includes(l)), 'the heading after its row').toEqual(shown);
    expect(html).toMatch(/<h\d\b[^>]*>Add captions<\/h\d>/);
    const pill = (line: string, last: 'completed' | 'in_progress') => lines(show({ pill: { line, tasks: [task('Trim the intro', 'completed'), task('Add captions', last)] } })).join('|');
    expect(pill('Add captions 1/2', 'in_progress'), 'the active pill').toContain('Add captions 1/2|Trim the intro|Add captions');
    expect(pill('2/2 tasks', 'completed'), 'the pill with every task done').toContain('2/2 tasks|Trim the intro|Add captions');
    // After a Revert the state holds neither the turn nor the pill (R4, t20-revert.test.ts).
    expect(show()).not.toMatch(/Add captions|Trim the intro|tasks/);
  });
});

describe('a message that was not sent (ticket row 16)', () => {
  it('D16: it shows "Not sent", its text, Resend and Delete; Resend is hidden while a turn runs', () => {
    const chip = (canResend: boolean) => lines(show({ running: !canResend, notSent: [{ id: 'n1', text: 'Also add a title.', canResend }] }));
    expect(chip(true).join('|'), 'the whole chip').toContain('Not sent|Also add a title.|Resend|Delete');
    expect(chip(false).join('|'), 'the chip while a turn runs').toContain('Not sent|Also add a title.|Delete');
  });
});

describe('Revert on the screen (ticket rows 18, 19)', () => {
  it('D18: every turn that can be reverted has its Revert; the turns of a running reply have none', () => {
    const reverts = (canRevert: boolean) => lines(show({ running: !canRevert, turns: [turn({ id: 't1', canRevert }), turn({ id: 't2', canRevert })] })).filter(l => l === 'Revert').length;
    expect(reverts(true)).toBe(2);
    expect(reverts(false), 'no Revert while a turn runs').toBe(0);
  });

  it('D19: the question with Yes and No, and the reason of a failed Revert, stand under their own turn', () => {
    const turns = [turn({ id: 't1', user: 'First.' }), turn({ id: 't2', user: 'Second.' })];
    expect(lines(show({ turns, revertConfirm: { turnId: 't1', text: 'Undo this and everything after?' } })).join('|'), 'the question').toContain('First.|Revert|Undo this and everything after?|Yes|No|Second.|Revert');
    const reason = 'The state before this turn is not stored, so it can\'t be reverted.';
    expect(lines(show({ turns: [{ ...turns[0], revertError: reason }, turns[1]] })).join('|'), 'the reason of the failed Revert').toContain(`First.|Revert|${reason}|Second.`);
  });
});
