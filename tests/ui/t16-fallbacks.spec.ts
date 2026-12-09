// SPDX-License-Identifier: AGPL-3.0-only
// HEAVY (W15's heavy runs only, through lane A's heavy slot): long real 1080p exports. Do not run in a light pass.
// T16 A19, motion-graphic rows (W9): every master plan §1b fallback fixture exports in the browser with no helper. These are
// FX-2's MG projects (master plan fixtures, FX-2: a 60 s three.js MG at 1080p and five overlapping copies of it), read from the
// fixture store (prerequisites/, made by fixtures/make-prerequisites.py). Oracle: written-spec oracle (ticket T16 l.186, plan
// A19: each completes, frame count = ceil(duration × fps), no helper) and ffprobe ground truth for the frame count. A18's MG
// cache part rides along: stats.mgCachePeakBytes ≤ 64 MiB (master plan §1b). The fixtures have no memory figure yet (plan
// Risk 3), so the heap peak is recorded as an annotation, not asserted. The other A19 rows (HEVC 10-bit, ProRes, VFR,
// MKV/AC-3) are not in this file yet.
import { expect, test, type Request } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { ffmpegAvailable } from '../media-fixtures';
import { createProject, skipTour } from './t02-support';
import { completed, fixture, haveFile, NO_STORE, runExport, streams } from './t16a-support';

const MG_FIXTURES = ['FX-2-1-threejs-60s.json', 'FX-2-5-threejs-60s.json'];

test.skip(!ffmpegAvailable(), 'ffprobe reads the exported file back');
test.setTimeout(3_600_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

for (const name of MG_FIXTURES) {
  test(`HEAVY A19 ${name}: exports with no helper, ceil(duration × fps) frames, MG cache ≤ 64 MiB (written-spec oracle: plan A19 / master plan §1b; ffprobe ground truth)`, async ({ page }) => {
    const file = fixture('prerequisites', name);
    test.skip(!haveFile(file), NO_STORE);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const id = await createProject(page, doc, `T16 A19 ${name}`), origin = new URL(page.url()).origin;
    // No helper and no network: every request the page makes during the export stays on the app's own origin.
    const outside: string[] = [], seen = (r: Request) => { const u = r.url(); if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')) outside.push(u); };
    page.on('request', seen);
    const run = await runExport(page, id);
    page.off('request', seen);
    const r = completed(run), expected = Math.ceil(doc.duration / 1000 * doc.fps);
    test.info().annotations.push({ type: 'stats', description: JSON.stringify({ wallMs: run.wallMs, mgCachePeakBytes: r.stats.mgCachePeakBytes, graphicRetries: r.stats.graphicRetries, heapPeakBytes: r.stats.heapPeakBytes, timing: r.stats.timing }) });
    expect(outside).toEqual([]);
    expect(r.frames).toBe(expected);
    expect(Number(streams(run.file!).find(s => s.codec_type === 'video').nb_frames)).toBe(expected);
    expect(r.stats.mgCachePeakBytes).toBeGreaterThan(0);
    expect(r.stats.mgCachePeakBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
  });
}
