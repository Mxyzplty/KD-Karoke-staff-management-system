// SPDX-License-Identifier: AGPL-3.0-only
// T18 Q10: the helper bin is pinned LF in .gitattributes, so a Windows checkout (core.autocrlf=true) keeps it LF.
// Oracle: the D64 finding: apps/helper/bin/cutframe-connect.mjs checked out CRLF (i/lf w/crlf attr/), and npm's bin step
// then rewrote its shebang line, leaving the tree modified. Reads the file only: no git commands.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('T18 Q10 helper bin line endings', () => {
  it('.gitattributes keeps apps/helper/bin/cutframe-connect.mjs text eol=lf', () => {
    const lines = readFileSync('.gitattributes', 'utf8').split(/\r?\n/).map(line => line.trim()).filter(line => line !== '' && !line.startsWith('#'));
    const rule = lines.map(line => line.split(/\s+/)).find(tokens => tokens[0] === 'apps/helper/bin/cutframe-connect.mjs');
    expect(rule, 'no .gitattributes line for apps/helper/bin/cutframe-connect.mjs').toBeDefined();
    expect(rule!.slice(1)).toEqual(expect.arrayContaining(['text', 'eol=lf']));
  });
});
