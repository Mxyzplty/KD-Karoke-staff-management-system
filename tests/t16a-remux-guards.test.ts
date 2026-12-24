// SPDX-License-Identifier: AGPL-3.0-only
// T16a audit F4: the stacked-alpha guard of remuxCandidate (apps/web/src/export/remux.ts, `d.stackedAlpha`). A stored document can't
// reach it today: a draw is stacked alpha only when the item has an enabled stacked-alpha effect (render/model.ts isStackedAlpha), and
// an item with any effect is answered earlier with "the clip is edited" (tests/t16a-codec.test.ts has that row). So this file changes
// framePlan's answer, and nothing else in render/model. The pending guard beside it is reachable: its row is in t16a-codec.test.ts.
// Oracle: "written-spec oracle" = findings §7 l.101 (a video drawn 1:1 over the whole canvas).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Asset, ProjectDocument } from '../apps/web/src/store/model';
import type { framePlan } from '../apps/web/src/render/model';

type FrameAnswer = ReturnType<typeof framePlan>;
const h = vi.hoisted(() => ({ change: null as ((plan: FrameAnswer) => FrameAnswer) | null }));
vi.mock('../apps/web/src/render/model', async orig => {
  const m = await orig<typeof import('../apps/web/src/render/model')>();
  return { ...m, framePlan: (...args: Parameters<typeof m.framePlan>) => { const plan = m.framePlan(...args); return h.change ? h.change(plan) : plan; } };
});
import { exportPlan } from '../apps/web/src/render/model';
import { remuxCandidate } from '../apps/web/src/export/remux';

const W = 640, H = 360, FPS = 30, MS = 3000;
const asset = { id: 'a1', name: 'clip.mp4', durationMs: MS, processing_status: 'ready', media: {
  video: { codec: 'avc', codecString: 'avc1.64001f', fps: FPS, vfr: false, rotation: 0, displayWidth: W, displayHeight: H }, audio: { codec: 'aac' },
} } as unknown as Asset;
const doc = {
  schemaVersion: 4, rev: 0, groups: {}, duration: MS, fps: FPS, size: { width: W, height: H }, background: { type: 'color', value: 'transparent' }, transitions: [], markers: [],
  tracks: [{ id: 'v1', name: 'V1', kind: 'video', muted: false, solo: false, locked: false, hidden: false, volume: 1 }], layerOrder: [{ type: 'track', id: 'v1' }],
  items: [{ id: 'c1', type: 'video', trackId: 'v1', display: { from: 0, to: MS }, trim: { from: 0, to: MS }, sourceDuration: MS, details: { name: 'c1' }, metadata: { assetId: 'a1' } }],
} as unknown as ProjectDocument;
const run = () => remuxCandidate(doc, exportPlan(doc), { width: W, height: H }, () => asset, false);
afterEach(() => { h.change = null; });

describe('T16a audit F4: remuxCandidate guard on the frame plan', () => {
  it('control: the unchanged frame plan takes the remux path', () => {
    const r = run();
    expect('item' in r && r.item.id).toBe('c1');
  });
  it('a draw marked stacked alpha takes the encode path', () => {
    h.change = plan => ({ ...plan, draws: plan.draws.map(d => ({ ...d, stackedAlpha: true })) });
    const r = run();
    expect('reason' in r ? r.reason : null).toMatch(/transformed or styled/);
  });
});
