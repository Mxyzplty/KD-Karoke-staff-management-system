// SPDX-License-Identifier: AGPL-3.0-only
// T16 W8 export dialog, WebM parts (apps/web/src/editor/export-dialog.tsx), rendered to static HTML as tests/t16-dialog-ui.test.ts does.
// Oracles: "D26 wording" = the dialog's WebM note, not from spec (Author's ruling 14 Nov 23:16: VP9 then AV1, Opus, no WebM limit);
// "wiring" = the markup is built from the label tables. Interaction (choosing WebM) is the Playwright side; static markup shows the
// opening state only.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { ExportDialog, FORMAT_LABEL, FORMAT_LABELS, WEBM_LABEL } from '../apps/web/src/editor/export-dialog';

const render = (title: string, size = { width: 1920, height: 1080 }) =>
  renderToStaticMarkup(createElement(ExportDialog, { doc: { size, duration: 12500 } as ProjectDocument, title, close: () => undefined }));
const html = render('My Reel');

describe('T16 W8 dialog Format select', () => {
  it('has the options MP4 (selected) and WebM, in that order', () => {
    expect(html).toMatch(/<select aria-label="Format"[^>]*><option value="mp4" selected="">MP4<\/option><option value="webm">WebM<\/option><\/select>/);
  });
  it('the opening note is MP4\'s, in the format-note element', () => {
    expect(html).toContain('data-testid="format-note">H.264 · Best compatibility<');
  });
  it('the opening footer and filename placeholder are MP4\'s', () => {
    expect(html).toMatch(/data-testid="export-estimate">MP4 · ~31 MB</);
    expect(html).toMatch(/aria-label="Filename" placeholder="My Reel\.mp4" value=""/);
  });
});

describe('T16 W8 WEBM_LABEL (D26 wording, not from spec)', () => {
  it('reads "WebM" and "VP9 / AV1 · Opus audio"', () => {
    expect(WEBM_LABEL).toEqual({ name: 'WebM', note: 'VP9 / AV1 · Opus audio' });
  });
  it('wiring: FORMAT_LABELS maps mp4 to FORMAT_LABEL and webm to WEBM_LABEL', () => {
    expect(FORMAT_LABELS).toEqual({ mp4: FORMAT_LABEL, webm: WEBM_LABEL });
    expect(FORMAT_LABELS.webm.name).toBe('WebM');
  });
  it('nothing in WEBM_LABEL, or in the opening markup, says 60fps', () => {
    for (const v of Object.values(WEBM_LABEL)) expect(v).not.toMatch(/60\s*fps|fps ready/i);
    expect(html.toLowerCase()).not.toMatch(/60\s*fps|fps ready/);
  });
});
