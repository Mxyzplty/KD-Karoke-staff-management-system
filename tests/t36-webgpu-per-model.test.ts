// SPDX-License-Identifier: AGPL-3.0-only
// T36 (D117): WebGPU per model, the vision model first. The product's list is empty, so the product still starts on WASM. A listed model
// that fails on WebGPU, at load or while a request runs, moves to WASM: the same request runs again there once and WASM stays.
// The stand-in library below keeps the one Transformers.js 4.3.2 behaviour a naive retry breaks on: in a browser every session create
// and every run goes through two module-wide promise chains (src/backends/onnx.js, webInitChain and webInferenceChain), so after one
// rejection each later create or run, on WASM too, rejects with that same error and never starts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '@huggingface/transformers';
import { LocalModels } from '../apps/web/src/analysis/models';
import { AnalysisService } from '../apps/web/src/analysis/service';
import { AnalysisWorker } from '../apps/web/src/analysis/worker-client';

const lib = vi.hoisted(() => {
  const fresh = () => {
    let lose!: (info: { reason: string; message: string }) => void;
    const lost = new Promise<{ reason: string; message: string }>(resolve => { lose = resolve; });
    return {
      initChain: Promise.resolve() as Promise<unknown>, runChain: Promise.resolve() as Promise<unknown>,
      device: { lost }, lose: () => lose({ reason: 'unknown', message: 'reset' }),
      /** `load:<device>`, `open:`, `run:` and `ran:` (a session run starts, ends), `release:`, in the order they happen. */
      events: [] as string[],
      /** What each generate() got: the device, the processor's output and the options. */
      requests: [] as { device: string; inputs: unknown }[],
      refuse: (_device: string, _opened: number): boolean => false,
      infer: async (_device: string): Promise<void> => {},
      /** Runs after each session run has answered and its outputs were read, before the next run is asked for. */
      between: async (_device: string): Promise<void> => {},
      answer: (device: string): unknown => `a man on ${device}`,
      processorError: undefined as Error | undefined,
      /** The library opens its sessions on an InferenceSession class of its own. */
      foreign: false,
    };
  };
  return { ...fresh(), fresh, pipeline: vi.fn() };
});
const create = vi.hoisted(() => async (_file: unknown, options: { executionProviders: string[] }) => {
  const [device] = options.executionProviders;
  if (lib.refuse(device, lib.events.filter(e => e === `open:${device}`).length)) throw new Error(`${device} cannot open this graph`);
  lib.events.push(`open:${device}`);
  return {
    run: async () => { lib.events.push(`run:${device}`); try { await new Promise(r => setTimeout(r)); await lib.infer(device); return { answer: lib.answer(device) }; } finally { lib.events.push(`ran:${device}`); } },
    release: async () => { lib.events.push(`release:${device}`); },
  };
});
vi.mock('onnxruntime-web/webgpu', () => ({ env: { wasm: {}, webgpu: { get device() { return lib.device; } } }, InferenceSession: { create } }));
vi.mock('@huggingface/transformers', async importOriginal => {
  type Session = { run(feeds: unknown): Promise<Record<string, unknown>>; release(): Promise<void>; config?: unknown };
  const ort = await import('onnxruntime-web/webgpu') as unknown as { InferenceSession: { create(file: string, options: unknown): Promise<Session> } };
  const from_pretrained = async (_id: string, { device }: { device: string }) => {
    lib.events.push(`load:${device}`);
    // createInferenceSession, called for all sessions at once (constructSessions).
    const sessions = Object.fromEntries(await Promise.all(['vision_encoder', 'decoder'].map(async name => {
      const open = () => (lib.foreign ? create as unknown as typeof ort.InferenceSession.create : ort.InferenceSession.create)(name, { executionProviders: [device] });
      const session = await (lib.initChain = lib.initChain.then(open)) as Session;
      session.config = { device };
      return [name, session] as const;
    })));
    return {
      sessions, dispose: async () => { await Promise.all(Object.values(sessions).map(session => session.release())); },
      generate: async (inputs: unknown) => {
        lib.requests.push({ device, inputs });
        let output: Record<string, unknown> = {};
        // runInferenceSession, then replaceTensors, which reads every output.
        for (const session of Object.values(sessions)) { output = await (lib.runChain = lib.runChain.then(() => session.run(inputs))) as typeof output; for (const name in output) void output[name]; await lib.between(device); }
        return output.answer;
      },
    };
  };
  const processor = Object.assign(async (image: { data: Uint8ClampedArray; size: number[] }, prompt: string) => { if (lib.processorError) throw lib.processorError; return { pixels: [...image.data], size: image.size, prompt }; }, {
    construct_prompts: (task: string) => task, batch_decode: (generated: unknown) => [generated], post_process_generation: (text: unknown, task: string) => ({ [task]: text }),
  });
  return { ...(await importOriginal<typeof import('@huggingface/transformers')>()), pipeline: lib.pipeline, Florence2ForConditionalGeneration: { from_pretrained }, AutoProcessor: { from_pretrained: async () => processor } };
});

const frame = { data: new Uint8ClampedArray([1, 2, 3, 255]), width: 1, height: 1, timestamp: 0 };
const listed = () => new LocalModels({ modelRoot: '/models/', device: 'wasm', webgpu: ['vision'] });
const events = (kind: string) => lib.events.filter(e => e.startsWith(`${kind}:`)).map(e => e.slice(kind.length + 1));
const failOnWebGpu = async (device: string) => { if (device === 'webgpu') throw new Error('webgpu run failed'); };

beforeEach(() => {
  Object.assign(lib, lib.fresh());
  lib.pipeline.mockReset().mockImplementation(async () => async () => ({ tolist: () => [[1, 0]] }));
  vi.stubGlobal('navigator', { gpu: { requestAdapter: async () => ({}) } });
  vi.stubGlobal('location', { href: 'http://localhost/', origin: 'http://localhost' });
});
afterEach(() => vi.unstubAllGlobals());

describe('which models may use WebGPU', () => {
  /** The worker behind a stand-in `Worker`: the options of its init message. */
  const initOptions = (open: () => void) => {
    const native = { onmessage: undefined as unknown, postMessage: vi.fn(), terminate: vi.fn() };
    vi.stubGlobal('Worker', class { constructor() { return native; } });
    open();
    return native.postMessage.mock.calls[0][0].request.options;
  };
  it('the product starts on WASM: no list in the init message, and the WASM build it had', () => {
    const options = initOptions(() => { void new AnalysisService().available().catch(() => {}); });
    expect(options).toEqual({ modelRoot: '/models/', device: 'wasm', wasm: { mjs: expect.stringContaining('.jsep.mjs'), wasm: expect.stringContaining('.jsep.wasm') } });
  });
  it('a worker with a listed model gets the asyncify build, the one that has the WebGPU backend of onnxruntime-web/webgpu', () => {
    const options = initOptions(() => { void new AnalysisWorker().init({ modelRoot: '/models/', device: 'wasm', webgpu: ['vision'] }).catch(() => {}); });
    expect(options).toEqual({ modelRoot: '/models/', device: 'wasm', webgpu: ['vision'], wasm: { mjs: expect.stringContaining('.asyncify.mjs'), wasm: expect.stringContaining('.asyncify.wasm') } });
  });
  it('vision in the list runs on WebGPU; a model that is not in it stays on WASM', async () => {
    const models = listed();
    await expect(models.caption(frame)).resolves.toBe('a man on webgpu');
    await models.embed(['x']);
    expect(lib.pipeline.mock.calls.map(call => call[2].device)).toEqual(['wasm']);
    expect(models.backends).toEqual({ vision: 'webgpu', embedding: 'wasm' });
  });
  it('no adapter: a listed model loads on WASM at once', async () => {
    vi.stubGlobal('navigator', { gpu: { requestAdapter: async () => null } });
    const models = listed();
    await expect(models.caption(frame)).resolves.toBe('a man on wasm');
    expect(events('load')).toEqual(['wasm']);
  });
  it('another Transformers.js version than the one the guard was verified on: a listed model loads on WASM at once', async () => {
    const { version } = env;
    env.version = '4.4.0';
    try {
      const models = listed();
      await expect(models.caption(frame)).resolves.toBe('a man on wasm');
      expect(events('load')).toEqual(['wasm']);
    } finally { env.version = version; }
  });
});

describe('a listed model that will not load on WebGPU', () => {
  it('loads on WASM: the session already open is released and the request is answered', async () => {
    lib.refuse = (device, opened) => device === 'webgpu' && opened === 1;
    const models = listed();
    await expect(models.caption(frame)).resolves.toBe('a man on wasm');
    expect(events('load')).toEqual(['webgpu', 'wasm']);
    expect(events('release')).toEqual(['webgpu']);
    expect(models.backends.vision).toBe('wasm');
  });
  it('sessions the WebGPU guard did not open: the model is not used on WebGPU', async () => {
    lib.foreign = true;
    const models = listed();
    await expect(models.caption(frame)).resolves.toBe('a man on wasm');
    expect(events('load')).toEqual(['webgpu', 'wasm']);
    expect(models.backends.vision).toBe('wasm');
  });
});

describe('a WebGPU failure while a request runs', () => {
  const answers = { caption: (device: string) => `a man on ${device}`, ground: (device: string) => ({ bboxes: [device === 'wasm' ? [1, 2, 3, 4] : [9, 9, 9, 9]] }) };
  it.each([
    ['caption', (models: LocalModels) => models.caption(frame), 'a man on wasm', { prompt: '<MORE_DETAILED_CAPTION>', max_new_tokens: 128 }],
    ['ground', (models: LocalModels) => models.ground(frame, 'the dog'), [1, 2, 3, 4], { prompt: '<CAPTION_TO_PHRASE_GROUNDING>the dog', max_new_tokens: 256 }],
  ] as const)('%s: the WebGPU model is released and the same input and options run again on WASM', async (task, ask, answer, input) => {
    lib.infer = failOnWebGpu; lib.answer = answers[task];
    const models = listed();
    await expect(ask(models)).resolves.toEqual(answer);
    expect(lib.requests.map(r => r.device)).toEqual(['webgpu', 'wasm']);
    expect(lib.requests[0].inputs).toEqual({ pixels: [1, 2, 3, 255], size: [1, 1], do_sample: false, num_beams: 1, ...input });
    expect(lib.requests[1].inputs).toEqual(lib.requests[0].inputs);
    expect(events('release')).toEqual(['webgpu', 'webgpu']);
    expect(lib.events.lastIndexOf('release:webgpu')).toBeLessThan(lib.events.indexOf('load:wasm'));
    expect(models.backends.vision).toBe('wasm');
  });
  it.each([
    ['the run rejects', async () => { throw new Error('Failed to download data from buffer'); }],
    ['the run still answers', async () => {}],
  ])('the device is lost and %s: the request runs again on WASM', async (_name, then) => {
    let run = 0; // lost during the request's last run, so no later run can notice it
    lib.infer = async device => { if (device !== 'webgpu' || ++run < 2) return; lib.lose(); await new Promise(r => setTimeout(r)); await then(); };
    const models = listed();
    await expect(models.caption(frame)).resolves.toBe('a man on wasm');
    expect(lib.requests.map(r => r.device)).toEqual(['webgpu', 'wasm']);
    expect(models.backends.vision).toBe('wasm');
  });
  it('the device is lost after the first of two runs has answered: no second run starts on it, and the request runs again on WASM', async () => {
    lib.between = async device => { if (device === 'webgpu') { lib.lose(); await new Promise(r => setTimeout(r)); } };
    await expect(listed().caption(frame)).resolves.toBe('a man on wasm');
    expect(events('run')).toEqual(['webgpu', 'wasm', 'wasm']);
  });
  it('WASM then stays: the next request does not try WebGPU again', async () => {
    lib.infer = failOnWebGpu;
    const models = listed();
    await models.caption(frame);
    lib.infer = async () => {};
    await expect(models.caption(frame)).resolves.toBe('a man on wasm');
    expect(events('load')).toEqual(['webgpu', 'wasm']);
    expect(lib.requests.map(r => r.device)).toEqual(['webgpu', 'wasm', 'wasm']);
  });
  it('a request that also fails on WASM reports the WASM error, after one retry', async () => {
    lib.infer = async device => { throw new Error(`${device} run failed`); };
    await expect(listed().caption(frame)).rejects.toThrow('wasm run failed');
    expect(lib.requests.map(r => r.device)).toEqual(['webgpu', 'wasm']);
  });
  it('WASM does not load either: its load error is reported, and vision is no longer listed as running on WebGPU', async () => {
    lib.infer = failOnWebGpu; lib.refuse = device => device === 'wasm';
    const models = listed();
    await expect(models.caption(frame)).rejects.toThrow('wasm cannot open this graph');
    expect(events('load')).toEqual(['webgpu', 'wasm']);
    expect(models.backends).toEqual({});
  });
  it.each([
    ['both fail', () => true, ['a man on wasm', 'a man on wasm']],
    ['only the first fails', (run: number) => run === 1, ['a man on wasm', 'a man on webgpu']],
  ] as const)('two requests at once, %s: one WASM load, and the model is released only when no request uses it', async (_name, fails, answers) => {
    let run = 0;
    lib.infer = async device => { if (device === 'webgpu' && fails(++run)) throw new Error('webgpu run failed'); };
    const models = listed();
    await expect(Promise.all([models.caption(frame), models.caption(frame)])).resolves.toEqual(answers);
    expect(events('load')).toEqual(['webgpu', 'wasm']);
    expect(events('release')).toEqual(['webgpu', 'webgpu']);
    expect(lib.events.lastIndexOf('ran:webgpu')).toBeLessThan(lib.events.indexOf('release:webgpu'));
  });
});

describe('what is not a WebGPU failure is not retried', () => {
  it('no description from a model that ran', async () => {
    lib.answer = () => ' ';
    const models = listed();
    await expect(models.caption(frame)).rejects.toMatchObject({ code: 'VISUAL_ANALYSIS_FAILED' });
    expect(lib.requests.map(r => r.device)).toEqual(['webgpu']);
    expect(models.backends.vision).toBe('webgpu');
  });
  it('an error before the model runs', async () => {
    lib.processorError = new Error('bad frame');
    const models = listed();
    await expect(models.caption(frame)).rejects.toThrow('bad frame');
    expect(events('load')).toEqual(['webgpu']);
    expect(models.backends.vision).toBe('webgpu');
  });
  it('a failure on WASM, with no list', async () => {
    lib.infer = async device => { throw new Error(`${device} run failed`); };
    await expect(new LocalModels({ modelRoot: '/models/', device: 'wasm' }).caption(frame)).rejects.toThrow('wasm run failed');
    expect(events('load')).toEqual(['wasm']);
    expect(lib.requests).toHaveLength(1);
  });
});
