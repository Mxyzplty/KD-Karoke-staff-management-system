// SPDX-License-Identifier: AGPL-3.0-only
// T51, red first: in a description all picture vectors come before the first caption, so the large caption model is loaded last.
// The real engine and models; only the model library is a stand-in. Synthetic data only.
import { afterEach, describe, expect, it, vi } from 'vitest';

/** `log`: each model file that is loaded, each finished caption and each finished picture vector, in order. `captions`: what the caption model can say. */
const h = vi.hoisted(() => ({ log: [] as string[], captions: ['A brown dog runs on grass.', 'A dog sleeps on a chair.', 'A brown chair in a garden.'] }));
// Byte 0 of a frame says which caption it gets, byte 1 which picture it is.
vi.mock('@huggingface/transformers', () => {
  type Scene = { scene: number[] };
  class Tensor {}
  class RawImage { size: number[]; constructor(public data: Uint8ClampedArray, public width: number, public height: number) { this.size = [width, height]; } }
  const loads = (value: unknown) => ({ from_pretrained: async (id: string) => { h.log.push(`load ${id}`); return value; } });
  /** One processor for both models: each uses the methods it needs. */
  const processor = Object.assign(async (image: RawImage): Promise<Scene> => ({ scene: [image.data[0], image.data[1]] }), {
    construct_prompts: (task: string) => task,
    batch_decode: (scene: number[]) => [h.captions[scene[0]]],
    post_process_generation: (text: string, task: string) => ({ [task]: text }),
  });
  return {
    env: { version: '4.3.2', backends: { onnx: { wasm: {} } } }, Tensor, RawImage,
    AutoProcessor: loads(processor), AutoTokenizer: loads(async () => ({})),
    Florence2ForConditionalGeneration: loads({ generate: async ({ scene }: Scene) => { h.log.push(`caption ${scene[1]}`); return scene; } }),
    CLIPVisionModelWithProjection: loads(async ({ scene }: Scene) => { h.log.push(`picture ${scene[1]}`); return { image_embeds: { data: Float32Array.from(oneHot(scene[1])) } }; }),
    CLIPTextModelWithProjection: loads(async () => ({})),
  };
});

import { AnalysisEngine } from '../apps/web/src/analysis/engine';
import { MODEL_IDS } from '../apps/web/src/analysis/model-ids';

/** The vector of picture `n`: its length is 1 already, so it stays exact. */
function oneHot(n: number) { return [0, 1, 2, 3, 4].map(i => i === n ? 1 : 0); }
const frame = (timestamp: number, caption: number, picture: number) => { const data = new Uint8ClampedArray(4 * 2 * 4); data[0] = caption; data[1] = picture; return { timestamp, width: 4, height: 2, data }; };
/** Five different pictures in mixed order. In time order their captions are 0, 0, 1, 2, 2. */
const describeFive = () => new AnalysisEngine({ modelRoot: '/models/', device: 'cpu' }).describe([frame(6.5, 2, 3), frame(0.5, 0, 0), frame(8.5, 2, 4), frame(2.5, 0, 1), frame(4.5, 1, 2)], 10);
const only = (kind: string, log = h.log) => log.filter(entry => entry.startsWith(`${kind} `));
afterEach(() => { h.log.length = 0; });

describe('T51 a description makes its picture vectors before its captions', () => {
  it('row 1: no file of the caption model is loaded before the last picture vector', async () => {
    await describeFive();
    expect(only('picture', h.log.slice(h.log.indexOf(`load ${MODEL_IDS.vision}`))), 'pictures after the first file of the caption model').toEqual([]);
    expect(only('picture').slice(0, 5).sort(), 'the first five pictures').toEqual([0, 1, 2, 3, 4].map(n => `picture ${n}`));
    expect(h.log, 'the caption model was loaded').toContain(`load ${MODEL_IDS.vision}`);
    expect(only('caption'), 'the captions').toHaveLength(5);
  });
  it('row 2 guard: neighbours with one caption are one segment, and each segment has the vector of its first frame', async () => {
    expect(await describeFive()).toEqual({
      width: 4, height: 2, aspectRatio: 2,
      tags: ['brown', 'chair', 'garden', 'grass', 'runs', 'sleeps'], // two times each: brown and chair; the others once, by letter
      summary: 'A brown dog runs on grass. A dog sleeps on a chair. A brown chair in a garden.',
      segments: [
        { start: 0, end: 3.5, description: 'A brown dog runs on grass.', vector: [1, 0, 0, 0, 0] },
        { start: 3.5, end: 5.5, description: 'A dog sleeps on a chair.', vector: [0, 0, 1, 0, 0] },
        { start: 5.5, end: 10, description: 'A brown chair in a garden.', vector: [0, 0, 0, 1, 0] },
      ],
    });
  });
});
