// SPDX-License-Identifier: AGPL-3.0-only
// T36: WebGPU sessions that can fail without taking WASM down with them. In a browser Transformers.js 4.3.2 puts every session create
// and every run on two module-wide promise chains (src/backends/onnx.js, webInitChain and webInferenceChain): after one rejection each
// later create or run in the worker, on WASM too, rejects with that same error and never starts. So a guarded create or run always
// resolves. On a failure it resolves to an object that throws the error at the library's next touch, which is outside the chain.
import type { InferenceSession } from 'onnxruntime-web';

type Create = (model: unknown, options?: { executionProviders?: unknown[] }) => Promise<InferenceSession>;
type Load = { sessions: InferenceSession[]; creating: Promise<unknown>; error?: Error };
const failures = new WeakSet<Error>();
let load: Load = { sessions: [], creating: Promise.resolve() }, installed: Promise<void> | undefined;

/** True for an error of a guarded WebGPU create or run, a lost device included; false for every other error, WASM's too. */
export const isWebGpuFailure = (error: unknown) => failures.has(error as Error);
function failure(error: unknown) { const e = error instanceof Error ? error : new Error(String(error)); failures.add(e); return e; }

function guardRuns(session: InferenceSession, device: unknown) {
  const run = session.run.bind(session) as (...args: unknown[]) => Promise<unknown>;
  let lost: Error | undefined;
  // An answer computed on a lost device is not trusted, so a loss fails the run even when the run resolves.
  void Promise.resolve(device as { lost?: Promise<{ reason?: string; message?: string }> } | undefined).then(d => d?.lost).then(info => { if (info) lost = new Error(`The WebGPU device was lost: ${info.message || info.reason}`); });
  session.run = (async (...args: unknown[]) => {
    try {
      if (lost) throw lost;
      const output = await run(...args);
      if (lost) throw lost;
      return output;
    } catch (error) { const e = failure(error); return { get failed() { throw e; } }; } // sessionRun reads every output
  }) as InferenceSession['run'];
}

/** The ONNX Runtime build Transformers.js uses in a browser (as models.ts beatLogits). Only creates that ask for WebGPU change. */
async function install() {
  const ort = await import('onnxruntime-web/webgpu'), target = ort.InferenceSession as unknown as { create: Create }, create = target.create;
  target.create = (model, options) => {
    if (options?.executionProviders?.[0] !== 'webgpu') return create.call(target, model, options);
    const current = load, opening = (async () => {
      if (current.error) throw current.error;
      const session = await create.call(target, model, options);
      guardRuns(session, ort.env.webgpu?.device);
      current.sessions.push(session); return session;
    })().catch(error => { const e = current.error ??= failure(error); return { set config(_: unknown) { throw e; } } as unknown as InferenceSession; }); // createInferenceSession sets config
    current.creating = opening;
    return opening;
  };
}

/** Runs a model's `factory` with its WebGPU sessions guarded. When it fails, the sessions it opened are released and the ones it still
 *  asks for are refused. One load at a time: with a second listed model, two loads at once would share this record. */
export async function loadOnWebGpu<T>(factory: () => Promise<T>): Promise<T> {
  await (installed ??= install());
  const current: Load = load = { sessions: [], creating: Promise.resolve() };
  try {
    const result = await factory();
    if (!current.sessions.length) throw new Error('The WebGPU sessions were not opened through the guard.');
    return result;
  } catch (error) {
    current.error ??= failure(error);
    await current.creating;
    await Promise.allSettled(current.sessions.map(session => session.release()));
    throw error;
  }
}
