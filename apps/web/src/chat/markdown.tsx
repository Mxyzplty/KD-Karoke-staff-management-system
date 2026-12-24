// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 3: the chat's markdown renderer (row 6; plan v2 §7). Our own small parser, written from the ticket's list (G1,
// D137). parseMarkdown returns plain data and Markdown builds React elements from it, so no model text reaches the page as
// HTML (§7.4).
import type { CSSProperties, ReactElement, ReactNode } from 'react';

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'break' }
  | { kind: 'strong'; children: Inline[] }
  | { kind: 'em'; children: Inline[] }
  | { kind: 'del'; children: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; href: string; children: Inline[] };
export type Align = 'left' | 'center' | 'right' | null;
/** A list's `depth`: 1 to 3 for an indented group, absent for an outer list. */
export type Block =
  | { kind: 'paragraph'; content: Inline[] }
  | { kind: 'heading'; level: 1 | 2 | 3; content: Inline[] }
  | { kind: 'bullets'; depth?: number; items: Inline[][] }
  | { kind: 'ordered'; depth?: number; start: number; items: Inline[][] }
  | { kind: 'code'; language: string; text: string }
  | { kind: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] };

const FENCE = /^([ \t]*)```([^`]*)$/, CLOSE = /^([ \t]*)```\s*$/, HEADING = /^[ \t]*(#{1,6}) +(.*)$/s, LIST = /^([ \t]*)(?:[-*+]|(\d+)\.) +(.*)$/s;
const RULE = /^(?:---|\*\*\*|___)\s*$/, QUOTE = /^(?:>+(?: |$))+/;
const WORD = /[\p{L}\p{N}]/u, SPACE = /\s/, PUNCTUATION = /[!-/:-@[-`{-~]/;
/** The longest link address, so that a line full of link starts can't cost quadratic time. */
const MAX_HREF = 4000;
const isPipeRow = (line: string) => line.trim().startsWith('|');
/** An escaped pipe is a cell's own text, also inside a code span. */
const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'));
/** The separator row's alignments when `line` is one for a header of `count` cells, else null. */
function separator(line: string | undefined, count: number): Align[] | null {
  if (line === undefined || !isPipeRow(line)) return null;
  const row = cells(line);
  if (row.length !== count || !row.every(cell => /^:?-{3,}:?$/.test(cell))) return null;
  return row.map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : null);
}
const tableStarts = (lines: string[], i: number) => isPipeRow(lines[i]) && separator(lines[i + 1], cells(lines[i]).length) !== null;
/** A line that starts another block, so it ends a paragraph. */
const startsBlock = (lines: string[], i: number) => FENCE.test(lines[i]) || HEADING.test(lines[i]) || LIST.test(lines[i]) || RULE.test(lines[i]) || tableStarts(lines, i);
/** A list line's number (none for a bullet), its depth (one step per tab or 2 spaces, at most 3) and its text. */
function listLine(line: string) {
  const m = LIST.exec(line);
  if (!m) return null;
  const tabs = m[1].split('\t').length - 1, number: string | undefined = m[2];
  return { number, depth: Math.min(3, tabs + Math.floor((m[1].length - tabs) / 2)), text: m[3] };
}
/** Whether `line` closes a code block that opened with `indent`: an unindented block closes only at an unindented fence. */
const closes = (line: string, indent: string) => { const m = CLOSE.exec(line); return m !== null && (indent !== '' || m[1] === ''); };
/** The lines of `text` without their quote marks; a code block that did not open inside a quote keeps its lines as they are. */
function unquoted(text: string): string[] {
  let fence: { quoted: boolean; indent: string } | null = null;
  return text.split(/\r?\n/).map(raw => {
    const line = fence && !fence.quoted ? raw : raw.replace(QUOTE, '');
    if (fence) { if (closes(line, fence.indent)) fence = null; }
    else { const open = FENCE.exec(line); if (open) fence = { quoted: line !== raw, indent: open[1] }; }
    return line;
  });
}

/** §7.2-§7.3: the blocks of `text`, the last one as far as it has streamed. */
export function parseMarkdown(text: string): Block[] {
  const lines = unquoted(text), blocks: Block[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (line.trim() === '' || RULE.test(line)) { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      // An open fence is a code block in progress (§7.3): it runs to the end of the text.
      // Each line loses at most the opening line's indent.
      const body: string[] = [], indent = new RegExp(`^[ \\t]{0,${fence[1].length}}`);
      for (i++; i < lines.length && !closes(lines[i], fence[1]); i++) body.push(lines[i].replace(indent, ''));
      i++;
      blocks.push({ kind: 'code', language: fence[2].trim().split(/\s+/)[0], text: body.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) { blocks.push({ kind: 'heading', level: Math.min(3, heading[1].length) as 1 | 2 | 3, content: inline(heading[2].trimEnd()) }); i++; continue; }
    const list = listLine(line);
    if (list) {
      const items: Inline[][] = [], depth = list.depth ? { depth: list.depth } : {}, bullets = list.number === undefined;
      for (let m: typeof list | null = list; m && m.depth === list.depth && (m.number === undefined) === bullets; m = i < lines.length ? listLine(lines[i]) : null) { items.push(inline(m.text)); i++; }
      blocks.push(bullets ? { kind: 'bullets', ...depth, items } : { kind: 'ordered', ...depth, start: Number(list.number), items });
      continue;
    }
    if (tableStarts(lines, i)) {
      // A pipe row becomes a table only once its separator row has arrived (§7.3).
      const head = cells(line), align = separator(lines[i + 1], head.length)!, rows: Inline[][][] = [];
      for (i += 2; i < lines.length && isPipeRow(lines[i]); i++) rows.push(cells(lines[i]).map(inline));
      blocks.push({ kind: 'table', align, head: head.map(inline), rows });
      continue;
    }
    const content: Inline[] = [];
    for (let first = true; i < lines.length && lines[i].trim() !== '' && (first || !startsBlock(lines, i)); i++, first = false) {
      if (!first) content.push({ kind: 'break' });
      for (const node of inline(lines[i])) content.push(node);
    }
    blocks.push({ kind: 'paragraph', content });
  }
  return blocks;
}

/** Bold, italic, struck text, code spans, http(s) links and escapes; an unclosed marker stays literal (§7.3); adjacent text is
 *  one node. The time stays linear in the line's length: each kind of closer is looked for once, not once per opener. */
function inline(source: string): Inline[] {
  // First the code spans, by where they start, and `marks`: the line with code and escaped characters blanked, so that no marker
  // is found there. ticks: where the backtick runs of each length start, the last one first.
  const spans = new Map<number, { text: string; end: number }>(), ticks = new Map<number, number[]>(), blanked = source.split('');
  for (const run of [...source.matchAll(/`+/g)].reverse()) {
    const starts = ticks.get(run[0].length);
    if (starts) starts.push(run.index); else ticks.set(run[0].length, [run.index]);
  }
  const escaped = (i: number) => source[i] === '\\' && PUNCTUATION.test(source[i + 1] ?? '');
  for (let i = 0; i < source.length;) {
    if (escaped(i)) { blanked[i + 1] = ' '; i += 2; continue; }
    if (source[i] !== '`') { i++; continue; }
    let n = 1;
    while (source[i + n] === '`') n++;
    const starts = ticks.get(n) ?? [];
    while (starts.length && starts[starts.length - 1] <= i) starts.pop();
    const close = starts.pop();
    if (close === undefined) { i += n; continue; }
    spans.set(i, { text: source.slice(i + n, close), end: close + n });
    blanked.fill(' ', i, close + n);
    i = close + n;
  }
  const marks = blanked.join('');

  const parse = (from: number, to: number): Inline[] => {
    const out: Inline[] = [], closers = new Map<string, number>();
    const text = (value: string) => {
      const last = out[out.length - 1];
      if (last?.kind === 'text') last.text += value; else out.push({ kind: 'text', text: value });
    };
    const at = (i: number) => i < to ? marks[i] : '';
    // `_` opens only after a non-word character and closes only before one, so snake_case stays text.
    const opens = (i: number) => marks[i] !== '_' || i === from || !WORD.test(source[i - 1]);
    /** The first closer at or after `start`, or -1. `start` only grows, so the last answer holds until it is passed. */
    const closesAt = (start: number, marker: string): number => {
      const known = closers.get(marker);
      if (known !== undefined && (known === -1 || known >= start)) return known;
      let found = -1;
      for (let j = marks.indexOf(marker, start); j !== -1 && j + marker.length <= to; j = marks.indexOf(marker, j + 1)) {
        // A pair is bold's: it never closes an italic.
        if ((marker === '*' || marker === '_') && at(j + 1) === marker) { j++; continue; }
        if (marker[0] !== '_' || j + marker.length >= to || !WORD.test(source[j + marker.length])) { found = j; break; }
      }
      closers.set(marker, found);
      return found;
    };
    /** Where an italic whose text starts at `start` closes, or -1: its text has no space at either end. */
    const italicEnd = (start: number, marker: string) => {
      const j = closesAt(start, marker);
      return j > start && !SPACE.test(source[start]) && !SPACE.test(source[j - 1]) ? j : -1;
    };
    for (let i = from; i < to;) {
      const c = marks[i], span = spans.get(i);
      if (span) { out.push({ kind: 'code', text: span.text }); i = span.end; continue; }
      if (escaped(i)) { text(source[i + 1]); i += 2; continue; }
      if ((c === '*' || c === '_' || c === '~') && at(i + 1) === c) {
        let j = opens(i) ? closesAt(i + 2, c + c) : -1;
        if (j > i + 2) {
          // `***a** b*`: the bold closes first, so the italic is the outer one.
          const outer = c !== '~' && at(i + 2) === c && at(j + 2) !== c ? italicEnd(i + 1, c) : -1;
          if (outer > j) { out.push({ kind: 'em', children: parse(i + 1, outer) }); i = outer + 1; continue; }
          // `**b *i***`: the first of three closes the italic, the last two the bold.
          if (at(j + 2) === c && at(j + 3) !== c) j++;
          out.push({ kind: c === '~' ? 'del' : 'strong', children: parse(i + 2, j) }); i = j + 2; continue;
        }
        text(c + c); i += 2; continue;
      }
      if (c === '*' || c === '_') {
        const j = opens(i) ? italicEnd(i + 1, c) : -1;
        if (j !== -1) { out.push({ kind: 'em', children: parse(i + 1, j) }); i = j + 1; continue; }
      }
      // An image is a link with its alt text: no picture loads.
      const open = c === '!' && at(i + 1) === '[' ? i + 1 : i;
      if (at(open) === '[') {
        const j = closesAt(open + 1, ']'), end = j !== -1 && at(j + 1) === '(' ? closesAt(j + 2, ')') : -1;
        const href = end !== -1 && end - j <= MAX_HREF ? source.slice(j + 2, end).replace(/\\([!-/:-@[-`{-~])/g, '$1') : '';
        if (/^https?:\/\//i.test(href) && !SPACE.test(href)) { out.push({ kind: 'link', href, children: j > open + 1 ? parse(open + 1, j) : [{ kind: 'text', text: href }] }); i = end + 1; continue; }
      }
      text(source[i]); i++;
    }
    return out;
  };
  return parse(0, source.length);
}

function renderInline(list: Inline[]): ReactNode[] {
  return list.map((node, i) => {
    switch (node.kind) {
      case 'text': return node.text;
      case 'break': return <br key={i} />;
      case 'strong': return <strong key={i}>{renderInline(node.children)}</strong>;
      case 'em': return <em key={i}>{renderInline(node.children)}</em>;
      case 'del': return <del key={i}>{renderInline(node.children)}</del>;
      case 'code': return <code key={i}>{node.text}</code>;
      case 'link': return <a key={i} href={node.href} rel="noreferrer" target="_blank">{renderInline(node.children)}</a>;
    }
  });
}
const alignStyle = (align: Align): CSSProperties | undefined => align ? { textAlign: align } : undefined;
const listStyle = (depth?: number): CSSProperties | undefined => depth ? { marginLeft: `${depth * 1.25}em` } : undefined;
function renderBlock(block: Block, i: number): ReactElement {
  switch (block.kind) {
    case 'paragraph': return <p key={i}>{renderInline(block.content)}</p>;
    // Smaller than the panel's own <h4> headings (§7.2).
    case 'heading': return block.level === 1 ? <h5 key={i}>{renderInline(block.content)}</h5> : <h6 key={i}>{renderInline(block.content)}</h6>;
    case 'bullets': return <ul key={i} style={listStyle(block.depth)}>{block.items.map((item, j) => <li key={j}>{renderInline(item)}</li>)}</ul>;
    case 'ordered': return <ol key={i} start={block.start} style={listStyle(block.depth)}>{block.items.map((item, j) => <li key={j}>{renderInline(item)}</li>)}</ol>;
    case 'code': return <pre key={i}><code>{block.text}</code></pre>;
    case 'table': return <table key={i}>
      <thead><tr>{block.head.map((cell, j) => <th key={j} style={alignStyle(block.align[j])}>{renderInline(cell)}</th>)}</tr></thead>
      <tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((cell, j) => <td key={j} style={alignStyle(block.align[j] ?? null)}>{renderInline(cell)}</td>)}</tr>)}</tbody>
    </table>;
  }
}
/** §7.4-§7.5: React elements only, no raw HTML. */
export function Markdown({ text }: { text: string }): ReactElement | null {
  const blocks = parseMarkdown(text);
  return blocks.length ? <>{blocks.map(renderBlock)}</> : null;
}
