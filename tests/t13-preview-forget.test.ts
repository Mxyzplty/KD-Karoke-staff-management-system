// SPDX-License-Identifier: AGPL-3.0-only
// T13 preview (audio/preview.ts): forget() "Drops the chunks that have finished playing, but the latest" (preview.ts, its own
// contract; no spec line covers chunk retention). A chunk whose render fails is kept as a silent chunk; it must still drop
// once its time has passed, or every finished chunk behind it is held (and its node left connected) while sound plays.
// The context is a stub; the clock and pump() are driven by hand.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreviewAudio } from '../apps/web/src/audio/preview';
import type { AudioSource } from '../apps/web/src/audio/mix';
import { FS, mkClip, mkDoc, mkTrack, sine, synthSource } from './t13-support';

function stubContext(startFrame: number) {
  const ctx = {
    state: 'running', sampleRate: FS, currentTime: startFrame / FS, destination: {},
    createBuffer: (_c: number, n: number, rate: number) => ({ duration: n / rate, copyToChannel() {} }),
    createBufferSource: () => ({ buffer: null, connect() {}, disconnect() {}, stop() {}, start() {} }),
  };
  return ctx as unknown as AudioContext & { currentTime: number };
}
const drain = async (turns = 40) => { for (let i = 0; i < turns; i++) await new Promise(r => setTimeout(r, 0)); };

afterEach(() => { vi.restoreAllMocks(); });

describe('preview forgets finished chunks', () => {
  it('one chunk render fails after the mapping is fixed: once playback has passed every chunk, only the latest is held', async () => {
    const doc = mkDoc([mkTrack('a1')], [mkClip('c1', 'a1', 0, 4000, { sourceDuration: 5000 })]);
    const ctx = stubContext(128 * 400);
    const synth = synthSource({ c1: sine(440, 0.5) }, 5);
    let calls = 0; // one source call per chunk: call 1 is chunk 0 (prime), call 3 is chunk 2, rendered after begin() fixed the mapping
    const source: AudioSource = (item, a, b) => ++calls === 3 ? Promise.reject(new Error('read failed')) : synth(item, a, b);
    const failed = vi.fn();
    const audio = new PreviewAudio(ctx, source, () => doc, { failed });
    await audio.prime(0);
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    audio.begin();
    await drain();
    for (let step = 0; step < 24; step++) { ctx.currentTime += 12000 / FS; audio.pump(); await drain(2); } // 6 s on: past the 4 s clip; a render chain is promises only, so one turn settles a step
    expect(failed).toHaveBeenCalledTimes(1);
    expect((audio as unknown as { chunks: unknown[] }).chunks.length).toBe(1);
    audio.stop();
  });
});
