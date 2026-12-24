// SPDX-License-Identifier: AGPL-3.0-only
// T20 (lane E scratch `t20-merge3-brief (C).md`): T21's motion-graphic repair when the model doesn't finish its answer. Half a component is not
// a repair. Through the app's own wiring: the provider settings, connectProviders and the model it connects. The network is a fake fetch.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { repairGraphic, setRepairModel, useRepairModel, userMessage, type RepairRequest } from '../apps/web/src/mg/repair';
import { connectProviders, type Connection, type ProviderSettings } from '../apps/web/src/settings/providers';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { RecordData } from '../apps/web/src/store/model';

const CLAUDE: Connection = { id: 'c1', label: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com' };
const SETTINGS: ProviderSettings = { connections: [CLAUDE], fallback: null, jobs: { repair: { connection: 'c1', model: 'claude-x' } }, speech: 'local' };
const REQUEST: RepairRequest = { code: 'ORIG', error: 'E0', itemWidth: 540, itemHeight: 960 };
const HALF = 'export const Counter = () => { return <div>', WHOLE = 'export const Counter = () => { return <div>1</div>; };';
const NOT_FINISHED = 'The model didn\'t finish its answer.';
/** Anthropic answers: cut by its stop reason, at the limit with no stop reason, and whole. */
const CUT = { content: [{ type: 'text', text: HALF }], stop_reason: 'max_tokens', usage: { input_tokens: 9, output_tokens: 20 } };
const AT_LIMIT = { content: [{ type: 'text', text: HALF }], usage: { input_tokens: 9, output_tokens: 32_000 } };
const DONE = { content: [{ type: 'text', text: WHOLE }], stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 20 } };

/** The fetch fake gives these answers in order and records each request's body. */
let answers: unknown[] = [];
let bodies: { max_tokens: number; messages: { role: string; content: string }[] }[] = [];
beforeEach(async () => {
  answers = []; bodies = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => { bodies.push(JSON.parse(init?.body as string)); return new Response(JSON.stringify(answers[bodies.length - 1])); }));
  await connectProviders({ row: async () => ({ id: 'providers', ...SETTINGS }) } as unknown as Pick<ProjectStore, 'row'>);
});
afterEach(() => { setRepairModel(null); vi.unstubAllGlobals(); });

it('G1: the repair request asks for the chat\'s output limit', async () => {
  answers = [DONE];
  expect(await useRepairModel.getState().model!(REQUEST)).toEqual({ code: WHOLE });
  expect(bodies).toHaveLength(1);
  expect(bodies[0].max_tokens).toBe(32_000);
});

it('G2: half a component is an error with no code, whether the provider says it was cut or its output reaches the limit', async () => {
  answers = [CUT, AT_LIMIT];
  for (const sent of [1, 2]) {
    const result = await useRepairModel.getState().model!(REQUEST);
    expect(bodies).toHaveLength(sent);
    expect(result).toEqual({ error: NOT_FINISHED });
  }
});

it('G3: through repairGraphic, a cut answer is never rendered or sent back: the second request has the original code and error, and its whole answer is saved; two cut answers save nothing', async () => {
  const item: RecordData = { id: 'g1', type: 'motionGraphic', trackId: 'o1', display: { from: 0, to: 4000 }, trim: { from: 0, to: 4000 }, playbackRate: 1, sourceDuration: 4000,
    details: { name: 'Counter', code: 'ORIG' }, metadata: {}, properties: {}, masks: [], effects: [] };
  const repair = async () => {
    const validated: string[] = [], saved: string[] = [];
    const result = await repairGraphic(item, 'E0', { width: 540, height: 960 }, {
      model: useRepairModel.getState().model, current: () => structuredClone(item),
      validate: async code => { validated.push(code); return code === WHOLE ? null : 'E1'; }, save: code => { saved.push(code); return null; },
    });
    return { result, validated, saved };
  };
  answers = [CUT, DONE, CUT, CUT];
  const first = await repair();
  expect(bodies).toHaveLength(2);
  expect(first.validated).toEqual([WHOLE]);
  expect(bodies[1].messages).toEqual([{ role: 'user', content: userMessage(REQUEST) }]);
  expect(first).toMatchObject({ result: { ok: true, attempts: 2 }, saved: [WHOLE] });
  expect(await repair()).toEqual({
    result: { ok: false, attempts: 2, reason: 'failed', message: `Could not repair this motion graphic: ${NOT_FINISHED}` }, validated: [], saved: [],
  });
  expect(bodies).toHaveLength(4);
});
