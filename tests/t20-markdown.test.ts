// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 3, the chat's markdown renderer (plan v2: lane E scratch `t20-slice3-plan-v2.md` §7 and §8.1, D1-D10; ticket row 6).
// The parser rows call parseMarkdown directly; D9 renders Markdown with react-dom/server, as tests/t08-shapes.test.ts does.
// Each test's first failing assertion is one commit 1's stubs cannot meet.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown, parseMarkdown } from '../apps/web/src/chat/markdown';
import type { Block, Inline } from '../apps/web/src/chat/markdown';

const t = (text: string): Inline => ({ kind: 'text', text });
const p = (...content: Inline[]): Block => ({ kind: 'paragraph', content });
const strong = (...children: Inline[]): Inline => ({ kind: 'strong', children });
const em = (...children: Inline[]): Inline => ({ kind: 'em', children });
const code = (text: string): Inline => ({ kind: 'code', text });
const BR: Inline = { kind: 'break' };

/** Every text the blocks put on the page: text and code inlines, and code block text. */
function texts(blocks: Block[]): string[] {
  const out: string[] = [];
  const inline = (list: Inline[]) => {
    for (const node of list) {
      if (node.kind === 'text' || node.kind === 'code') out.push(node.text);
      else if (node.kind !== 'break') inline(node.children);
    }
  };
  for (const block of blocks) {
    if (block.kind === 'paragraph' || block.kind === 'heading') inline(block.content);
    else if (block.kind === 'bullets' || block.kind === 'ordered') block.items.forEach(inline);
    else if (block.kind === 'code') out.push(block.text);
    else { block.head.forEach(inline); block.rows.forEach(row => row.forEach(inline)); }
  }
  return out;
}

describe('parseMarkdown (plan v2 §7.2-§7.4)', () => {
  it('D1: paragraphs split on blank lines; a single newline is a line break', () => {
    expect(parseMarkdown('One line\nnext line\n\nSecond paragraph.')).toEqual([p(t('One line'), BR, t('next line')), p(t('Second paragraph.'))]);
  });

  it('D2: bold, italic and inline code, also inside list items and table cells; _ inside a word stays text', () => {
    expect(parseMarkdown('Some **bold**, __strong__, *italic*, _also_ and `code` in snake_case_name.')).toEqual([p(
      t('Some '), strong(t('bold')), t(', '), strong(t('strong')), t(', '), em(t('italic')), t(', '), em(t('also')), t(' and '), code('code'), t(' in snake_case_name.'),
    )]);
    expect(parseMarkdown('- **a** and `b`\n- *c*')).toEqual([{ kind: 'bullets', items: [[strong(t('a')), t(' and '), code('b')], [em(t('c'))]] }]);
    expect(parseMarkdown('| **h** |\n| --- |\n| `c` |')).toEqual([{ kind: 'table', align: [null], head: [[strong(t('h'))]], rows: [[[code('c')]]] }]);
  });

  it('D3: -, * and + bullets; 1. ordered lists keep their start number', () => {
    expect(parseMarkdown('- one\n- two')).toEqual([{ kind: 'bullets', items: [[t('one')], [t('two')]] }]);
    expect(parseMarkdown('* one\n* two')).toEqual([{ kind: 'bullets', items: [[t('one')], [t('two')]] }]);
    expect(parseMarkdown('+ one')).toEqual([{ kind: 'bullets', items: [[t('one')]] }]);
    expect(parseMarkdown('1. first\n2. second')).toEqual([{ kind: 'ordered', start: 1, items: [[t('first')], [t('second')]] }]);
    expect(parseMarkdown('3. third\n4. fourth')).toEqual([{ kind: 'ordered', start: 3, items: [[t('third')], [t('fourth')]] }]);
  });

  it('D4: a fenced block keeps its text verbatim and its language word', () => {
    expect(parseMarkdown('```ts\nconst a = \'**x**\';\nconst b = `y`;\n```\nAfter.')).toEqual([
      { kind: 'code', language: 'ts', text: 'const a = \'**x**\';\nconst b = `y`;' }, p(t('After.')),
    ]);
    expect(parseMarkdown('```\nplain\n```')).toEqual([{ kind: 'code', language: '', text: 'plain' }]);
  });

  it('D5: a table with a header, a separator of ---, :---, :---: and ---: cells, and body rows parsed inline', () => {
    expect(parseMarkdown('| Name | Left | Centre | Right |\n| --- | :--- | :---: | ---: |\n| **a** | b | `c` | d |\n| e | f | g | h |')).toEqual([{
      kind: 'table', align: [null, 'left', 'center', 'right'],
      head: [[t('Name')], [t('Left')], [t('Centre')], [t('Right')]],
      rows: [[[strong(t('a'))], [t('b')], [code('c')], [t('d')]], [[t('e')], [t('f')], [t('g')], [t('h')]]],
    }]);
  });

  it('D6: #, ## and ### headings', () => {
    expect(parseMarkdown('# One\n## Two\n### Three')).toEqual([
      { kind: 'heading', level: 1, content: [t('One')] }, { kind: 'heading', level: 2, content: [t('Two')] }, { kind: 'heading', level: 3, content: [t('Three')] },
    ]);
  });

  it('D7: an http: or https: link is a link; javascript: and data: links stay text', () => {
    expect(parseMarkdown('[site](https://example.com/a) and [plain](http://example.com)')).toEqual([p(
      { kind: 'link', href: 'https://example.com/a', children: [t('site')] }, t(' and '), { kind: 'link', href: 'http://example.com', children: [t('plain')] },
    )]);
    expect(parseMarkdown('[js](javascript:alert(1)) [d](data:text/html,x)')).toEqual([p(t('[js](javascript:alert(1)) [d](data:text/html,x)'))]);
  });

  it('D8 (§7.3): while streaming, **bo stays literal and **bold** closes it; an open fence is a code block; a pipe row with no separator yet is a paragraph', () => {
    expect(parseMarkdown('Say **bo')).toEqual([p(t('Say **bo'))]);
    expect(parseMarkdown('Say **bold**')).toEqual([p(t('Say '), strong(t('bold')))]);
    expect(parseMarkdown('```js\nlet a')).toEqual([{ kind: 'code', language: 'js', text: 'let a' }]);
    expect(parseMarkdown('| a | b |')).toEqual([p(t('| a | b |'))]);
  });

  it('D10 (row 6): a complete sample with every block kind leaves no **, `, |--- or ]( in its text', () => {
    const sample = [
      '# Title', '', 'Some **bold** and `code` with [a link](https://example.com).', '', '- one *item*', '- two', '',
      '1. first', '2. second', '', '| A | B |', '| :--- | ---: |', '| x | **y** |', '', '```text', 'plain', '```',
    ].join('\n');
    const blocks = parseMarkdown(sample);
    expect(blocks.map(b => b.kind)).toEqual(['heading', 'paragraph', 'bullets', 'ordered', 'table', 'code']);
    for (const text of texts(blocks)) for (const marker of ['**', '`', '|---', '](']) expect(text).not.toContain(marker);
  });
});

describe('Markdown (plan v2 §7.4)', () => {
  it('D9: a reply holding an img tag renders it as text, never as an element; **b** renders as strong', () => {
    const html = renderToStaticMarkup(React.createElement(Markdown, { text: '<img src=x onerror=alert(1)> **b**' }));
    expect(html).toContain('&lt;img');
    expect(html).toContain('<strong>b</strong>');
    expect(html).not.toContain('<img');
  });
});
