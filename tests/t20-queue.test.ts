// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice "queue, Stop, cap, report" (ticket rows 15 and 32): several messages can wait for the running turn, and the user can
// set the cap on tool calls per turn. Red against the slice's hooks commit, whose queue holds one and whose cap is always 100.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCap, saveCap } from '../apps/web/src/chat/cap';
import type { ChatEvent } from '../apps/web/src/chat/provider';
import { chat, cleanUp, done, openDb, stored } from './t20-chat-support';
import { useIds } from './t03-fixtures';
import { say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

beforeEach(() => useIds());
afterEach(cleanUp);

const context = (id: string): Step[] => [...toolCall(id, 'context', {}), stop('tool_calls')];

describe('several queued messages (ticket row 15)', () => {
  it('Q1: every send during a turn is accepted, and each has its own chip, in order', async () => {
    const sent: boolean[] = [];
    let chips: string[] = [];
    const p = await chat(c => new ScriptedProvider([[say('Working.'), () => { sent.push(c.send('One.'), c.send('Two.'), c.send('Three.')); chips = c.getState().queued; }, stop('end')]]));
    expect(p.controller.send('Start.')).toBe(true);
    await done(p.controller, 1);
    expect(sent).toEqual([true, true, true]);
    expect(chips).toEqual(['One.', 'Two.', 'Three.']);
    expect(p.controller.getState().queued).toEqual([]);
  });

  it('Q2: at the next tool boundary all of them go into the turn in order, each as its own message and row; the planned calls are skipped', async () => {
    const p = await chat(c => new ScriptedProvider([
      [...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), () => { c.send('One.'); c.send('Two.'); c.send('Three.'); }, stop('tool_calls')],
      [say('Understood.'), stop('end')],
    ]));
    p.controller.send('Start.');
    await done(p.controller, 1);
    expect(p.provider.requests[1].messages.slice(-3)).toEqual([{ role: 'user', text: 'One.' }, { role: 'user', text: 'Two.' }, { role: 'user', text: 'Three.' }]);
    const { rows, stop: end } = p.controller.getState().turns[0];
    expect(rows.slice(-5)).toEqual([
      { kind: 'event', text: 'Skipped deleteItems after new guidance' },
      { kind: 'user', text: 'One.' }, { kind: 'user', text: 'Two.' }, { kind: 'user', text: 'Three.' }, { kind: 'text', text: 'Understood.' },
    ]);
    expect(end).toBe('done');
    expect(p.controller.getState().notSent).toEqual([]);
    expect(p.editor.doc.items.map(i => i.id)).toEqual(['v1']);
  });

  it('Q3: what still waits when the turn ends is one not-sent entry each, in order, on the screen and in the store', async () => {
    const p = await chat(c => new ScriptedProvider([[say('Working.'), () => { c.send('One.'); c.send('Two.'); c.send('Three.'); }, stop('end')]]));
    p.controller.send('Start.');
    await done(p.controller, 1);
    const state = p.controller.getState();
    expect(state.notSent.map(n => n.text)).toEqual(['One.', 'Two.', 'Three.']);
    expect(new Set(state.notSent.map(n => n.id)).size).toBe(3);
    expect((await stored(p.db, state.conversationId!))?.notSent.map(n => n.text)).toEqual(['One.', 'Two.', 'Three.']);
  });
});

describe('the cap on tool calls per turn (ticket row 32)', () => {
  it('C1: 100 with no stored cap', async () => { expect(await readCap(openDb())).toBe(100); });

  it('C2: a whole number from 1 to 1,000 is stored; anything else is refused and the old value stays', async () => {
    const db = openDb();
    for (const value of [1, 1000, 250]) { expect(await saveCap(db, value)).toBe(true); expect(await readCap(db)).toBe(value); }
    for (const value of [0, -1, 1001, 1.5, NaN, Infinity]) { expect(await saveCap(db, value)).toBe(false); expect(await readCap(db)).toBe(250); }
  });

  it('C3: a turn stops at the stored cap, and its row names that number', async () => {
    const db = openDb();
    await saveCap(db, 2);
    const p = await chat(() => new ScriptedProvider([context('c1'), context('c2'), context('c3'), [say('Read it.'), stop('end')]]), { db });
    p.controller.send('Read the timeline.');
    await done(p.controller, 1);
    const [turn] = p.controller.getState().turns;
    expect(turn.stop).toBe('cap');
    expect(turn.rows.at(-1)).toEqual({ kind: 'event', text: 'Stopped after 2 tool calls' });
    expect(Object.values(turn.calls).filter(c => c.result?.success)).toHaveLength(2);
  });

  it('C4: a cap changed during a turn applies from the next turn on', async () => {
    const db = openDb();
    let saved: Promise<boolean> | undefined;
    const p = await chat(() => {
      const scripted = new ScriptedProvider([[() => { saved = saveCap(db, 1); }, ...context('c1')], context('c2'), [say('Read it.'), stop('end')], context('c3'), context('c4'), [say('Read it.'), stop('end')]]);
      // The save lands before the turn's second request.
      return { requests: scripted.requests, async *stream(...args: Parameters<ScriptedProvider['stream']>): AsyncIterable<ChatEvent> { await saved; yield* scripted.stream(...args); } };
    }, { db });
    p.controller.send('Read the timeline.');
    await done(p.controller, 1);
    expect(await saved).toBe(true);
    expect(p.controller.getState().turns[0].stop).toBe('done');
    p.controller.send('Read it again.');
    await done(p.controller, 2);
    const turn = p.controller.getState().turns[1];
    expect(turn.stop).toBe('cap');
    expect(turn.rows.at(-1)).toEqual({ kind: 'event', text: 'Stopped after 1 tool call' });
  });
});
