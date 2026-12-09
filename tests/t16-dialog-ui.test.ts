// SPDX-License-Identifier: AGPL-3.0-only
// T16 W3 export dialog UI labels and opening render (apps/web/src/editor/export-dialog.tsx). Each test names its oracle:
//   "written-spec oracle" = a string or rule stated in findings §7 l.112-118 / part 3 §46.15, typed here as a literal
//   "formula oracle"      = a number computed here by hand (Mbps × s ÷ 8), not read back from the code
//   "wiring"              = checks the label is built from PRESETS / caps, not a second copy of the numbers
//   "provisional"         = a T16 choice that is not Xapp parity (none left after the Lane C rulings)
// Interaction (preset change, keys, typed values) is left to tests/ui/t16-dialog.spec.ts; the rules are tests/t16-dialog-rules.test.ts.
import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { BITRATE_LABELS, FORMAT_LABEL, PRESET_NOTES, RESOLUTION_NAMES, ExportDialog, clock, presetSubtitle, resolutionSubtitle } from '../apps/web/src/editor/export-dialog';
import { PRESETS, RESOLUTIONS, bitrateCap } from '../apps/web/src/export/settings';

const canvas = (width: number, height: number) => ({ size: { width, height } }) as Pick<ProjectDocument, 'size'>;
const render = (durationMs: number, title: string, size = { width: 1920, height: 1080 }) =>
  renderToStaticMarkup(createElement(ExportDialog, { doc: { size, duration: durationMs } as ProjectDocument, title, close: () => undefined }));
const text = (html: string) => html.replace(/<[^>]*>/g, '\u0001').split('\u0001').filter(Boolean);

describe('T16 W3 preset subtitles (written-spec oracle: part 3 §46.15)', () => {
  it('the five named presets read "<resolution> · <N> Mbps · <note>"', () => {
    expect(presetSubtitle('instagram', 30)).toBe('1080p · 20 Mbps · Optimized for social');
    expect(presetSubtitle('high-quality', 30)).toBe('Original · 35 Mbps · Maximum fidelity');
    expect(presetSubtitle('balanced', 30)).toBe('Original · 10 Mbps · Quality & size');
    expect(presetSubtitle('small-file', 30)).toBe('720p · 5 Mbps · Fast uploads');
  });
  it('Custom reads "Your own settings", with no numbers', () => {
    expect(presetSubtitle('custom', 30)).toBe('Your own settings');
  });
  it('YouTube Shorts has no note at 30 fps and says "60fps ready" only at 60 fps (written-spec oracle: §46.15 last line, ticket l.183; Lane C ruling)', () => {
    expect(presetSubtitle('youtube-shorts', 30)).toBe('1080p · 20 Mbps');
    expect(presetSubtitle('youtube-shorts', 24)).toBe('1080p · 20 Mbps');
    expect(presetSubtitle('youtube-shorts', 60)).toBe('1080p · 20 Mbps · 60fps ready');
    for (const id of ['instagram', 'high-quality', 'balanced', 'small-file', 'custom'] as const) expect(presetSubtitle(id, 60)).not.toMatch(/60fps/);
  });
  it('wiring: every preset subtitle takes its resolution and bitrate from PRESETS', () => {
    for (const p of PRESETS.filter(x => x.id !== 'custom')) {
      expect(presetSubtitle(p.id, 30)).toBe(`${RESOLUTION_NAMES[p.resolution]} · ${p.bitrate} Mbps${PRESET_NOTES[p.id] ? ` · ${PRESET_NOTES[p.id]}` : ''}`);
    }
  });
  it('no label string in the dialog contains "60fps" at 30 fps (any case, with or without a space)', () => {
    const labels = [
      ...PRESETS.map(p => presetSubtitle(p.id, 30)), ...PRESETS.map(p => p.label), ...Object.values(PRESET_NOTES), ...Object.values(RESOLUTION_NAMES),
      ...Object.values(BITRATE_LABELS), FORMAT_LABEL.name, FORMAT_LABEL.note,
      ...RESOLUTIONS.map(r => resolutionSubtitle(canvas(1080, 1920), r)), ...RESOLUTIONS.map(r => resolutionSubtitle(canvas(1920, 1080), r)),
    ];
    for (const l of labels) expect(l).not.toMatch(/60\s*fps|fps ready/i);
    expect(render(20000, 'T').toLowerCase()).not.toMatch(/60\s*fps|fps ready/);
  });
});

describe('T16 W3 resolution subtitles (written-spec oracle: §46.15 and the long-edge rule, findings l.118)', () => {
  it('Original always reads "Keep source resolution", whatever the canvas', () => {
    for (const c of [canvas(1080, 1920), canvas(1920, 1080), canvas(1080, 1080)]) expect(resolutionSubtitle(c, 'original')).toBe('Keep source resolution');
  });
  it('1080×1920 (portrait): long edge is the height; 4K and 1440p upscale, 1080p / 720p / 480p do not', () => {
    const c = canvas(1080, 1920);
    expect(resolutionSubtitle(c, '4k')).toBe('2160×3840 · Upscale');
    expect(resolutionSubtitle(c, '1440p')).toBe('1440×2560 · Upscale');
    expect(resolutionSubtitle(c, '1080p')).toBe('1080×1920');
    expect(resolutionSubtitle(c, '720p')).toBe('720×1280');
    expect(resolutionSubtitle(c, '480p')).toBe('480×854');
  });
  it('1920×1080 (landscape): the same sizes, width first (§46.15: 4K "3840×2160 · Upscale", 1440p "2560×1440 · Upscale")', () => {
    const c = canvas(1920, 1080);
    expect(resolutionSubtitle(c, '4k')).toBe('3840×2160 · Upscale');
    expect(resolutionSubtitle(c, '1440p')).toBe('2560×1440 · Upscale');
    expect(resolutionSubtitle(c, '1080p')).toBe('1920×1080');
    expect(resolutionSubtitle(c, '720p')).toBe('1280×720');
    expect(resolutionSubtitle(c, '480p')).toBe('854×480');
  });
  it('1080×1080 (square): the long edge sets both sides; 1080p is 1920×1920 and counts as an upscale (W3-RF-13)', () => {
    const c = canvas(1080, 1080);
    expect(resolutionSubtitle(c, '1080p')).toBe('1920×1920 · Upscale');
    expect(resolutionSubtitle(c, '720p')).toBe('1280×1280 · Upscale');
    expect(resolutionSubtitle(c, '480p')).toBe('854×854');
    expect(resolutionSubtitle(c, '4k')).toBe('3840×3840 · Upscale');
  });
  it('"Upscale" only when the output is truly larger: a 3840×2160 canvas does not upscale at 4K, a 1280×720 canvas upscales at 1080p', () => {
    expect(resolutionSubtitle(canvas(3840, 2160), '4k')).toBe('3840×2160');
    expect(resolutionSubtitle(canvas(3840, 2160), '1440p')).toBe('2560×1440');
    expect(resolutionSubtitle(canvas(1280, 720), '1080p')).toBe('1920×1080 · Upscale');
    expect(resolutionSubtitle(canvas(1280, 720), '720p')).toBe('1280×720');
  });
});

describe('T16 W3 fixed labels (written-spec oracle: part 3 §46.15)', () => {
  it('bitrate end labels and the format option', () => {
    expect(BITRATE_LABELS).toEqual({ low: 'Smaller file', high: 'Higher quality' });
    expect(FORMAT_LABEL).toEqual({ name: 'MP4', note: 'H.264 · Best compatibility' });
  });
  it('resolution names are the dialog list: 4K, 1440p, Original, 1080p, 720p, 480p', () => {
    expect(RESOLUTIONS.map(r => RESOLUTION_NAMES[r])).toEqual(['4K', '1440p', 'Original', '1080p', '720p', '480p']);
  });
});

describe('T16 W3 clock m:ss.d (written-spec oracle: findings l.118 "Range shown as m:ss.d")', () => {
  it('formats minutes, zero-padded seconds and one decimal', () => {
    expect(clock(0)).toBe('0:00.0');
    expect(clock(0.1)).toBe('0:00.1');
    expect(clock(1)).toBe('0:01.0');
    expect(clock(9.9)).toBe('0:09.9');
    expect(clock(10)).toBe('0:10.0');
    expect(clock(59.9)).toBe('0:59.9');
    expect(clock(60)).toBe('1:00.0');
    expect(clock(65.4)).toBe('1:05.4');
    expect(clock(600)).toBe('10:00.0');
  });
  it('rounds to the 100 ms grid without float noise (0.7, 20 and 8.3 s)', () => {
    expect(clock(0.7)).toBe('0:00.7');
    expect(clock(20)).toBe('0:20.0');
    expect(clock(8.3)).toBe('0:08.3');
    expect(clock(59.96)).toBe('1:00.0');
  });
});

describe('T16 W3 initial render (written-spec oracle: findings l.112 "always opens on Instagram / TikTok, 1080p, 20 Mbps, MP4, empty filename, whole timeline")', () => {
  const html = render(12500, 'My Reel');
  it('title, Cancel and Export', () => {
    expect(html).toContain('aria-label="Export Video"');
    expect(text(html)).toContain('Export Video');
    expect(text(html)).toContain('Cancel');
    expect(text(html)).toContain('Export');
  });
  it('preset select shows Instagram / TikTok first and selected; Custom is last', () => {
    const labels = [...html.matchAll(/<option[^>]*value="([^"]+)"[^>]*>([^<]*)<\/option>/g)];
    expect(labels.map(m => m[1]).slice(0, 6)).toEqual(['instagram', 'youtube-shorts', 'high-quality', 'balanced', 'small-file', 'custom']);
    expect(labels.slice(0, 6).map(m => m[2])).toEqual(['Instagram / TikTok', 'YouTube Shorts', 'High Quality', 'Balanced', 'Small File', 'Custom']);
    expect(html).toMatch(/<select aria-label="Preset"[^>]*>/);
    expect(html).toMatch(/<option value="instagram" selected=""/);
    expect(html).toContain('data-testid="preset-subtitle">1080p · 20 Mbps · Optimized for social<');
  });
  it('resolution opens on 1080p with its subtitle; Original lists the canvas size', () => {
    expect(html).toMatch(/<option value="1080p" selected=""/);
    expect(html).toContain('data-testid="resolution-subtitle">1920×1080<');
    expect(html).toContain('Original (1920×1080)');
  });
  it('bitrate field and slider are 20, min 5, max 30 (the 1080p cap, written-spec: findings l.114); end labels shown', () => {
    expect(html).toMatch(/aria-label="Bitrate \(Mbps\)"[^>]*min="5"[^>]*max="30"[^>]*value="20"/);
    expect(html).toMatch(/aria-label="Bitrate slider"[^>]*min="5"[^>]*max="30"[^>]*value="20"/);
    expect(bitrateCap('1080p')).toBe(30); // wiring: the markup's max is the cap table's 1080p value
    expect(text(html)).toEqual(expect.arrayContaining(['Smaller file', 'Higher quality']));
  });
  // T16 W8 (assertion edit): was MP4 as the only option; WebM is now the second option, MP4 stays selected.
  it('format shows MP4 (selected) and WebM, and "H.264 · Best compatibility"', () => {
    expect(html).toMatch(/<select aria-label="Format"[^>]*><option value="mp4" selected="">MP4<\/option><option value="webm">WebM<\/option><\/select>/);
    expect(text(html)).toContain('H.264 · Best compatibility');
  });
  it('filename is empty and its placeholder is "<project title>.mp4" (provisional: plan OQ8, D57)', () => {
    expect(html).toMatch(/aria-label="Filename" placeholder="My Reel\.mp4" value=""/);
  });
  it('range: whole timeline reads 0:00.0, "Full duration", 0:12.5 (12 500 ms doc)', () => {
    expect(html).toContain('data-testid="range-start">0:00.0<');
    expect(html).toContain('data-testid="range-length">Full duration<');
    expect(html).toContain('data-testid="range-end">0:12.5<');
    expect(html).toMatch(/aria-label="Range start"[^>]*max="12.5"[^>]*value="0"/);
    expect(html).toMatch(/aria-label="Range end"[^>]*max="12.5"[^>]*value="12.5"/);
  });
  it('footer "MP4 · ~N MB" with N = 20 Mbps × 12.5 s ÷ 8 = 31.25 → 31 (formula oracle)', () => {
    expect(html).toMatch(/data-testid="export-estimate">MP4 · ~31 MB</);
  });
  it('footer on a 20 s doc is ~50 MB (formula oracle: 20 × 20 ÷ 8), and on a 3 s doc ~8 MB (7.5 rounds to 8)', () => {
    expect(render(20000, 'T')).toMatch(/data-testid="export-estimate">MP4 · ~50 MB</);
    expect(render(3000, 'T')).toMatch(/data-testid="export-estimate">MP4 · ~8 MB</);
  });
  it('footer switches to GB from 1000 MB: a 400 s doc at 20 Mbps is 1000 MB → "~1.0 GB" (formula oracle: 20 × 400 ÷ 8)', () => {
    expect(render(400000, 'T')).toMatch(/data-testid="export-estimate">MP4 · ~1\.0 GB</);
  });
  it('a portrait canvas changes the resolution subtitle and Original label, not the preset pair', () => {
    const p = render(20000, 'T', { width: 1080, height: 1920 });
    expect(p).toContain('data-testid="resolution-subtitle">1080×1920<');
    expect(p).toContain('Original (1080×1920)');
  });
});
