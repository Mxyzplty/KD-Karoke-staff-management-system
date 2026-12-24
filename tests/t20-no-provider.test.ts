// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1, no model connected (ticket row 4; plan §3.2): the turn stops before any request, with the "connect a model" line.
import { describe, expect, it } from 'vitest';
import { runTurn, type ToolExecutor } from '../apps/web/src/chat/loop';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import { modelFor, type Connection, type ProviderSettings } from '../apps/web/src/settings/providers';
import { say, ScriptedProvider, stop } from './t20-mock';

const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const NO_MODEL: ProviderSettings = { connections: [], fallback: null, jobs: {}, speech: 'local' };
const WITH_MODEL: ProviderSettings = { connections: [LOCAL], fallback: { connection: 'local', model: 'scripted' }, jobs: {}, speech: 'local' };
// No tool runs in this file: a turn with no model never reaches the model or the tools.
const NO_TOOLS: ToolExecutor = { execute: async () => ({ success: false, code: 'NOT_EXPECTED' }) };

const turnWith = (settings: ProviderSettings, provider: ScriptedProvider) => runTurn({
  model: modelFor(settings, 'chat'), provider, executor: NO_TOOLS, tools: CHAT_TOOLS, conversationId: 'conv-1', turnId: 'turn-1',
  messages: [{ role: 'user', text: 'Trim the intro.' }],
});

describe('no model connected (row 4)', () => {
  it('the turn stops with a "connect a model" line and sends nothing', async () => {
    const provider = new ScriptedProvider([[say('Trimmed.'), stop('end')]]);
    const r = await turnWith(NO_MODEL, provider);
    expect(r.stop).toBe('no-model');
    expect(r.rows.some(row => row.kind === 'event' && /connect a model/i.test(row.text))).toBe(true);
    expect(provider.requests).toHaveLength(0);
  });

  it('control: with a connection and a default model, the same turn sends one request', async () => {
    const provider = new ScriptedProvider([[say('Trimmed.'), stop('end')]]);
    const r = await turnWith(WITH_MODEL, provider);
    expect(r.stop).toBe('done');
    expect(provider.requests).toHaveLength(1);
  });
});
