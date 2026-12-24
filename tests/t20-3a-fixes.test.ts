// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 3a, the fixes after its review (lane E scratch `t20-3a-fix-brief (C).md`, points 1-4 and 9). X1-X13 call the parser,
// X14-X18 the controller over fake-indexeddb. Each row is red against f539f25a at its first failing expect, except those named
// "pin". Expected nodes are plain literals, so this file type-checks before the parser's types have `del` and `depth`.
import 'fake-indexeddb/auto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatController, type ChatController, type ChatControllerDb, type ChatControllerDeps } from '../apps/web/src/chat/controller';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { Markdown, parseMarkdown } from '../apps/web/src/chat/markdown';
import { readProviders, saveProviders, type Connection, type ProviderSettings } from '../apps/web/src/settings/providers';
import { ProjectStore, type StoreName } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, ScriptedProvider } from './t20-mock';

const t = (text: string) => ({ kind: 'text', text });
const p = (...content: unknown[]) => ({ kind: 'paragraph', content });
const strong = (...children: unknown[]) => ({ kind: 'strong', children });
const em = (...children: unknown[]) => ({ kind: 'em', children });
const del = (...children: unknown[]) => ({ kind: 'del', children });
const code = (text: string) => ({ kind: 'code', text });
const link = (href: string, ...children: unknown[]) => ({ kind: 'link', href, children });
const BR = { kind: 'break' };
const html = (text: string) => renderToStaticMarkup(React.createElement(Markdown, { text }));

describe('the parser: bold with italic, code spans (points 1, 2)', () => {
  it('X1: ***a***, **b *i***, *i **b** i* and ***a** b* leave no marker, with * and with _', () => {
    expect(parseMarkdown('***a***')).toEqual([p(strong(em(t('a'))))]);
    expect(parseMarkdown('**b *i***')).toEqual([p(strong(t('b '), em(t('i'))))]);
    expect(parseMarkdown('*i **b** i*')).toEqual([p(em(t('i '), strong(t('b')), t(' i')))]);
    expect(parseMarkdown('*i **b***')).toEqual([p(em(t('i '), strong(t('b'))))]);
    expect(parseMarkdown('***a** b*')).toEqual([p(em(strong(t('a')), t(' b')))]);
    expect(parseMarkdown('***a* b**')).toEqual([p(strong(em(t('a')), t(' b')))]);
    expect(parseMarkdown('___a___')).toEqual([p(strong(em(t('a'))))]);
    // A bold before a loose star: the star is no closer.
    expect(parseMarkdown('***a** 2 * 3')).toEqual([p(strong(t('*a')), t(' 2 * 3'))]);
  });

  it('X2: a line that starts with a ``` span is text, not a fence, and the lines after it stay', () => {
    expect(parseMarkdown('```npm test``` runs the tests.\nNext line.')).toEqual([p(code('npm test'), t(' runs the tests.'), BR, t('Next line.'))]);
  });

  it('X3: a run of n backticks closes at the next run of exactly n; a run with no such partner stays literal', () => {
    expect(parseMarkdown('``a ` b`` and `c`')).toEqual([p(code('a ` b'), t(' and '), code('c'))]);
    expect(parseMarkdown('``a` b')).toEqual([p(t('``a` b'))]);
  });
});

describe('the parser: time on hostile lines (point 3)', () => {
  const LIMIT = 2000;
  const took = (line: string) => { const start = performance.now(); parseMarkdown(line); return performance.now() - start; };
  // Without the fix a line can take minutes: the long timeout lets the row fail at its expect.
  it('X4: 100,000 [', () => { expect(took('['.repeat(100_000))).toBeLessThan(LIMIT); }, 600_000);
  it('X5: 33,000 times " _a"', () => { expect(took(' _a'.repeat(33_000))).toBeLessThan(LIMIT); }, 600_000);
  it('X6: 20,000 link starts with one ) at the end', () => { expect(took(`${'[](http://'.repeat(20_000)} )`)).toBeLessThan(LIMIT); }, 600_000);
  it('X7 (pin): 100,000 *', () => { expect(took('*'.repeat(100_000))).toBeLessThan(LIMIT); }, 600_000);
  it('X8: a line of 60,000 code spans parses with no stack overflow', () => {
    const line = '`a` **b** '.repeat(60_000);
    expect(() => parseMarkdown(line)).not.toThrow();
    expect(took(line)).toBeLessThan(LIMIT);
  }, 600_000);
});

describe('the parser: more markers (point 4)', () => {
  it('X9: #### to ###### are headings of level 3', () => {
    expect(parseMarkdown('#### Four\n##### Five\n###### Six')).toEqual(['Four', 'Five', 'Six'].map(text => ({ kind: 'heading', level: 3, content: [t(text)] })));
  });

  it('X10: an indented list group is its own block with its depth, and the outer list goes on with its own number', () => {
    expect(parseMarkdown('1. one\n   - x\n   - y\n2. two')).toEqual([
      { kind: 'ordered', start: 1, items: [[t('one')]] },
      { kind: 'bullets', depth: 1, items: [[t('x')], [t('y')]] },
      { kind: 'ordered', start: 2, items: [[t('two')]] },
    ]);
    const depths = ['- a', ' - a', '  - a', '\t- a', '    - a', '\t\t- a', '      - a', '            - a'].map(line => parseMarkdown(line)[0]);
    expect(depths).toEqual([undefined, undefined, 1, 1, 2, 2, 3, 3].map(depth => ({ kind: 'bullets', items: [[t('a')]], ...(depth ? { depth } : {}) })));
    expect(parseMarkdown('Text\n  1. a')).toEqual([p(t('Text')), { kind: 'ordered', depth: 1, start: 1, items: [[t('a')]] }]);
    expect(html('- a\n  - b')).toMatch(/^<ul><li>a<\/li><\/ul><ul style="margin-left:[^"]+"><li>b<\/li><\/ul>$/);
  });

  it('X11: a line of only ---, *** or ___ ends the block and shows nothing; a "> " is dropped, also before a list and a fence', () => {
    for (const rule of ['---', '***', '___']) expect(parseMarkdown(`One\n${rule}\nTwo`)).toEqual([p(t('One')), p(t('Two'))]);
    expect(parseMarkdown('> One\n>\n> - a\n> - b')).toEqual([p(t('One')), { kind: 'bullets', items: [[t('a')], [t('b')]] }]);
    expect(parseMarkdown('> ```\n> x\n> ```\nAfter')).toEqual([{ kind: 'code', language: '', text: 'x' }, p(t('After'))]);
  });

  it('X12: an http image is a link with its alt text and never an img; ~~x~~ is <del>', () => {
    expect(parseMarkdown('See ![a cat](https://example.com/c.png).')).toEqual([p(t('See '), link('https://example.com/c.png', t('a cat')), t('.'))]);
    expect(parseMarkdown('![x](data:image/png;base64,AA)')).toEqual([p(t('![x](data:image/png;base64,AA)'))]);
    expect(html('![a cat](https://example.com/c.png)')).not.toContain('<img');
    expect(parseMarkdown('~~x~~ y')).toEqual([p(del(t('x')), t(' y'))]);
    expect(html('~~x~~')).toBe('<p><del>x</del></p>');
  });

  it('X13: a backslash before punctuation shows the punctuation only, and an escaped marker neither opens nor closes', () => {
    expect(parseMarkdown('\\*a\\* 1\\. \\[b\\](c) \\`d\\` e\\f')).toEqual([p(t('*a* 1. [b](c) `d` e\\f'))]);
    expect(parseMarkdown('*a\\* b*')).toEqual([p(em(t('a* b')))]);
    expect(parseMarkdown('\\# a')).toEqual([p(t('# a'))]);
    expect(parseMarkdown('| a \\| b | c |\n| --- | --- |')).toEqual([{ kind: 'table', align: [null, null], head: [[t('a | b')], [t('c')]], rows: [] }]);
    // Markers inside a code span neither show changed nor close a marker outside it.
    expect(parseMarkdown('**a `**` b** `\\*c\\* ~~d~~`')).toEqual([p(strong(t('a '), code('**'), t(' b')), t(' '), code('\\*c\\* ~~d~~'))]);
  });

  it('X13b (pin): a code block keeps quote marks, rules, backslashes and list indents as they are', () => {
    const body = '> a\n---\n\\*b\\*\n  - ~~c~~\n#### d';
    expect(parseMarkdown(`\`\`\`\n${body}\n\`\`\``)).toEqual([{ kind: 'code', language: '', text: body }]);
  });

  it('X19: an indented fence or heading, as inside a list item, is a code block or a heading; the list goes on with its own number', () => {
    const one = { kind: 'ordered', start: 1, items: [[t('Run this:')]] }, two = { kind: 'ordered', start: 2, items: [[t('Next')]] };
    const js = { kind: 'code', language: 'js', text: 'a();\n  b();' };
    expect(parseMarkdown('1. Run this:\n   ```js\n   a();\n     b();\n   ```\n2. Next')).toEqual([one, js, two]);
    expect(parseMarkdown('1. Run this:\n\t```js\n\ta();\n\t  b();\n\t```\n2. Next')).toEqual([one, js, two]);
    // A line with less indent than the opening one loses only what it has; a quote mark inside the block stays.
    expect(parseMarkdown('   ```\n x\n> y\n```\nAfter')).toEqual([{ kind: 'code', language: '', text: 'x\n> y' }, p(t('After'))]);
    expect(parseMarkdown('1. Run this:\n   ### Title\n2. Next')).toEqual([one, { kind: 'heading', level: 3, content: [t('Title')] }, two]);
    // An unindented fence closes only at an unindented one, as before.
    expect(parseMarkdown('```\na\n  ```\nb\n```')).toEqual([{ kind: 'code', language: '', text: 'a\n  ```\nb' }]);
  });
});

// The builders below are cut down from tests/t20-panel.test.ts's (a test file is never imported: its tests would register here).
const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const PROVIDERS: ProviderSettings = { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'scripted' } }, speech: 'local' };
const WAIT = { timeout: 5000 };
const keyOf = (model: string) => JSON.stringify(['local', model]);
const drain = async () => { for (let n = 0; n < 20; n++) await new Promise<void>(resolve => setImmediate(resolve)); };

const opened: ProjectStore[] = [], mounted: { controller: ChatController; stop: () => void }[] = [], gates: (() => void)[] = [];
function setup() {
  const bytes = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { bytes.set(id, blob); }), read: vi.fn(async id => bytes.get(id)!),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') bytes.delete(id); }),
  };
  const db = new ProjectStore(crypto.randomUUID(), () => Date.now(), media); opened.push(db); return db;
}
function hold() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  gates.push(open);
  return { promise, open };
}
/** After arm(), the next write of the providers row waits for `before` once; waiting() is true from then on. */
function onProvidersWrite(db: ProjectStore, before: () => Promise<void>) {
  let armed = false, waiting = false;
  const wrapped: ChatControllerDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
    rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: async <T>(store: StoreName, value: T) => {
      if (armed && (value as unknown as { id?: unknown }).id === 'providers') { armed = false; waiting = true; await before(); }
      await db.putRow(store, value);
    },
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
    projectAssets: (projectId: string) => db.projectAssets(projectId),
    library: () => db.library(),
  };
  return { db: wrapped, arm: () => { armed = true; }, waiting: () => waiting };
}
/** A mounted controller over `db`; the providers row is put first. */
async function chat(db: ProjectStore, over: ChatControllerDb, seams: Pick<ChatControllerDeps, 'listModels' | 'detectWindow'> = {}, windows?: Record<string, number>) {
  await saveProviders(db, windows ? { ...PROVIDERS, windows } : PROVIDERS);
  const editor = createEditor(build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] }));
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const controller = createChatController({ projectId: 'p1', db: over, runtime: () => editor.runtime, executor, provider: new ScriptedProvider([]), ...seams });
  mounted.push({ controller, stop: () => executor.watcher.stop() });
  await controller.mount();
  return controller;
}
/** The two fields the three writers change. */
const saved = async (db: ProjectStore) => { const { jobs, windows } = await readProviders(db); return { model: jobs.chat?.model, windows }; };

describe('the controller: one providers write at a time (point 9)', () => {
  beforeEach(() => useIds());
  afterEach(async () => {
    for (const open of gates.splice(0)) open();
    await drain();
    for (const m of mounted.splice(0)) { m.controller.unmount(); m.stop(); }
    vi.restoreAllMocks();
    for (const db of opened.splice(0)) await db.close();
    resetIds();
  });

  it('X14: a window saved while a pick is being written keeps the pick, and the pick keeps the window', async () => {
    const db = setup(), gate = hold(), held = onProvidersWrite(db, () => gate.promise), c = await chat(db, held.db);
    held.arm();
    const pick = c.pickModel('m2');
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    const set = c.setWindow(1000);
    await drain();
    gate.open();
    await Promise.all([pick, set]);
    expect(await saved(db)).toEqual({ model: 'm2', windows: { [keyOf('scripted')]: 1000 } });
  });

  it('X15: a window detected while a pick is being written keeps the pick, and the pick keeps the window', async () => {
    const db = setup(), gate = hold(), answer = hold(), held = onProvidersWrite(db, () => gate.promise);
    const c = await chat(db, held.db, { detectWindow: async () => { await answer.promise; return 32000; } });
    held.arm();
    const pick = c.pickModel('m2');
    await vi.waitFor(() => expect(held.waiting()).toBe(true), WAIT);
    answer.open();
    await drain();
    gate.open();
    await pick;
    await vi.waitFor(async () => expect(await saved(db)).toEqual({ model: 'm2', windows: { [keyOf('scripted')]: 32000 } }), WAIT);
  }, 20_000);

  it('X16 (pin): a rejected write rejects only its own call: the pick rejects, the window after it is stored', async () => {
    const db = setup(), held = onProvidersWrite(db, async () => { throw new Error('disk full'); }), c = await chat(db, held.db);
    held.arm();
    const pick = expect(c.pickModel('m2')).rejects.toThrow('disk full');
    const set = c.setWindow(1000);
    await pick;
    await set;
    expect(await saved(db)).toEqual({ model: 'scripted', windows: { [keyOf('scripted')]: 1000 } });
  });

  it('X17 (pin; review, answer 9): a pick stores the listed window, but never over a stored one', async () => {
    const db = setup(), c = await chat(db, db, { listModels: async () => [{ model: 'm2', window: 8000 }, { model: 'm3', window: 9000 }] }, { [keyOf('m3')]: 500 });
    await c.listModels();
    await c.pickModel('m2');
    expect(await saved(db)).toEqual({ model: 'm2', windows: { [keyOf('m2')]: 8000, [keyOf('m3')]: 500 } });
    await c.pickModel('m3');
    expect(await saved(db)).toEqual({ model: 'm3', windows: { [keyOf('m2')]: 8000, [keyOf('m3')]: 500 } });
  });

  it('X18 (pin; review, answer 9): a window entered while detection runs wins', async () => {
    const db = setup(), answer = hold(), c = await chat(db, db, { detectWindow: async () => { await answer.promise; return 32000; } });
    await c.setWindow(1000);
    answer.open();
    await drain();
    expect(await saved(db)).toEqual({ model: 'scripted', windows: { [keyOf('scripted')]: 1000 } });
    expect(c.getState().meter?.window).toBe(1000);
  });
});
