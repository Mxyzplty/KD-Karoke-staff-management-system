// SPDX-License-Identifier: AGPL-3.0-only
// T19a memory harness (D25 budget). One scenario per invocation (--grep, anchored at the end of the name),
// so each runs in a fresh browser: the renderer process that hosts the analysis worker is measured on
// Windows (PeakWorkingSet64 / PeakPagedMemorySize64) after the scenario. Models are hash-checked against
// datasets/manifest.json and served same-origin; any non-origin request is counted and aborted.
import { test, expect } from '@playwright/test';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { STORE, hasStore } from './t15-support';
import { closeServers, processMemory, serve, startSampler } from './t19a-memory-support';

const OUT = process.env.T19A_MEM_OUT ?? '';
// Runs only when all three hold, else it skips with its reason:
// - the fixture store: models and clips come from it (T19a audit F12: "behind the fixture-store skip");
// - T19A_MEM_OUT, the output folder, as an opt-in: a gate that has the store must not run its 8 multi-GB scenarios serially;
// - Windows: the measurement reads the renderer through PowerShell Get-Process.
const RUN = hasStore && !!OUT && process.platform === 'win32';
test.skip(!RUN, 'a measurement: needs the fixture store, T19A_MEM_OUT (the output folder) and Windows');
test.describe.configure({ retries: 0 });
test.setTimeout(5_400_000);
test.afterEach(closeServers);

const SPEECH = 'corpus/tos-speech-45s.mp4', MUSIC = 'corpus/tos-credits-music-40s.mp4', ACTION = 'corpus/tos-action-30s.mp4', MEDIA = [SPEECH, MUSIC, ACTION];
/** A step transcribes the speech clip, or `clip` when named (language null = identified), detects beats on the music clip as an audio asset,
 *  or describes the speech clip's first frames at the product's times (steps.ts frameTimes, FRAME_BOX) and indexes + searches them. */
type Step = { task: 'transcribe'; language: string | null; clip?: string } | { task: 'beats' } | { task: 'describe' };
const SCENARIOS: Record<string, { ids: string[]; runs: Step[] }> = {
  // Baseline: whisper-small decodes the clip (forced non-English language, so the whisper path runs). The engine always re-times the words with the CTC
  // aligner, so that model is served too; 'whisper-baseline-lid' measures without it.
  'whisper-baseline': { ids: ['T19a-whisper', 'T19a-aligner', 'T19a-sound', 'T19a-vad', 'T19a-wespeaker'], runs: [{ task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: 'fr' }] },
  // The comparable baseline: identical step list to 'aligner' (two forced fr, then identification), so the two compare like with like.
  // 'whisper-baseline' above is no baseline for the aligner: it loads the aligner too and has only the first two steps.
  // NOTE: --grep 'whisper-baseline' matches this scenario too; grep 'whisper-baseline$' to select one.
  'whisper-baseline-lid': { ids: ['T19a-whisper', 'T19a-sound', 'T19a-vad', 'T19a-wespeaker'], runs: [{ task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: null }] },
  // TR-P03: whisper-small plus the CTC word aligner, as the baseline's two forced-fr runs, then identification + decode.
  'aligner': { ids: ['T19a-whisper', 'T19a-aligner', 'T19a-sound', 'T19a-vad', 'T19a-wespeaker'], runs: [{ task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: null }] },
  // BEAT-P02: the learned beat model alone (sound classifier + BeatThis), twice on the music clip.
  'beats-learned': { ids: ['T19a-sound', 'T19a-beat-this-fold0'], runs: [{ task: 'beats' }, { task: 'beats' }] },
  // BEAT-P02 worst case: whisper-small and the CTC aligner stay resident after a transcription, then BeatThis loads on top.
  'beats-after-whisper': { ids: ['T19a-whisper', 'T19a-aligner', 'T19a-sound', 'T19a-vad', 'T19a-wespeaker', 'T19a-beat-this-fold0'], runs: [{ task: 'transcribe', language: 'fr' }, { task: 'beats' }, { task: 'beats' }] },
  // T19q: the candidate engine as a whole (model rows from T19Q_IDS): the 'aligner' step list, then beats.
  'lane': { ids: (process.env.T19Q_IDS ?? '').split(',').filter(Boolean), runs: [{ task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: null }, { task: 'beats' }] },
  // T19q F7: the whole engine resident (T19Q_IDS): the 'lane' steps, then describe + index + search on 4 frames.
  // NOTE: --grep 'engine-footage' matches 'engine-footage-gate' too; grep 'engine-footage$' to select one.
  'engine-footage': { ids: (process.env.T19Q_IDS ?? '').split(',').filter(Boolean), runs: [{ task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: null }, { task: 'beats' }, { task: 'describe' }] },
  // T19q T8: tos-speech-45s may never fire the music gate, so an English decode on tos-action-30s (which does) loads Qwen3-ASR.
  // 'engine-footage' plus Qwen3-ASR's row in T19Q_IDS; fr, fr, identified on the speech clip, en x2 on the action clip, beats, describe.
  'engine-footage-gate': { ids: (process.env.T19Q_IDS ?? '').split(',').filter(Boolean), runs: [{ task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: 'fr' }, { task: 'transcribe', language: null }, { task: 'transcribe', language: 'en', clip: ACTION }, { task: 'transcribe', language: 'en', clip: ACTION }, { task: 'beats' }, { task: 'describe' }] },
};

for (const [name, scenario] of Object.entries(SCENARIOS)) test(name, async ({ page }) => {
  // Measurement must not be invalidated by a Vite hot-reload while unrelated notes/tests are edited.
  await page.route('**/@vite/client', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
  await page.goto('/src/analysis/tools/check.html');
  const requests = await serve(page, scenario.ids, Object.fromEntries(MEDIA.map(media => [media, path.join(STORE, media)]))), remote = requests.remote;
  // The baseline measures the same tree and step list as 'aligner' without CTC alignment: that one call is
  // disabled in the baseline's served module, never in the checkout.
  if (name === 'whisper-baseline-lid') await page.route('**/src/analysis/engine.ts*', async route => {
    const response = await route.fetch(), source = await response.text();
    const calls = source.match(/await this\.realign\(audio, transcript\);/g) ?? [];
    expect(calls).toHaveLength(1);
    await route.fulfill({ response, body: source.replace(calls[0]!, '/* measured baseline: no CTC alignment */') });
  });
  mkdirSync(OUT, { recursive: true });
  const stopSampler = await startSampler(page, path.join(OUT, `${name}-samples.csv`).replace(/\//g, '\\'));
  const phases: { t: number; text: string }[] = [];
  page.on('console', message => { if (message.text().startsWith('[phase]')) phases.push({ t: Date.now(), text: message.text() }); });
  const result = await page.evaluate(async ({ runs, speech, music }: { runs: Step[]; speech: string; music: string }) => {
    const { AnalysisWorker } = await import('/src/analysis/worker-client.ts' as string);
    const { decodeAudio } = await import('/src/media/decode.ts' as string);
    const load = async (media: string) => { const decoded = await decodeAudio(await (await fetch('/t19a-media/' + media)).blob()); return { sampleRate: decoded.sampleRate, channels: decoded.channels, data: decoded.data }; };
    const pcm: Record<string, Awaited<ReturnType<typeof load>>> = { speech: await load(speech), music: await load(music) };
    // A step's named clip is decoded only when a step uses it, so the other scenarios decode what they always did.
    for (const step of runs) if (step.task === 'transcribe' && step.clip && !pcm[step.clip]) pcm[step.clip] = await load(step.clip);
    const worker = new AnalysisWorker();
    const initStart = performance.now(); await worker.init({ modelRoot: '/t19a-models/', device: 'wasm' }); const initMs = performance.now() - initStart;
    const out: Record<string, unknown>[] = [];
    let backends = {};
    const values: Record<string, string[]> = {};
    for (const step of runs) {
      if (step.task === 'describe') {
        const { videoFrames, frameToRgba } = await import('/src/media/decode.ts' as string);
        const times = [0.5, 2.5, 4.5, 6.5], frames: { width: number; height: number; data: Uint8ClampedArray; timestamp: number }[] = [];
        for await (const raw of videoFrames(await (await fetch('/t19a-media/' + speech)).blob(), { startS: times[0] })) {
          if (raw.timestamp < times[frames.length] - 1e-6) continue;
          const rgba = frameToRgba(raw), scale = Math.min(1, 768 / Math.max(rgba.width, rgba.height));
          const width = Math.max(1, Math.round(rgba.width * scale)), height = Math.max(1, Math.round(rgba.height * scale));
          const source = new OffscreenCanvas(rgba.width, rgba.height), target = new OffscreenCanvas(width, height);
          source.getContext('2d')!.putImageData(new ImageData(rgba.data, rgba.width, rgba.height), 0, 0);
          const context = target.getContext('2d')!; context.drawImage(source, 0, 0, width, height);
          frames.push({ width, height, data: context.getImageData(0, 0, width, height).data, timestamp: raw.timestamp });
          if (frames.length === times.length) break;
        }
        console.log('[phase] run describe start');
        const start = performance.now();
        const described = await worker.run({ task: 'describe', frames, duration: 45 });
        const asset = { id: 'speech', filename: 'tos-speech-45s.mp4', type: 'video', duration: 45, projectIds: ['p'] };
        await worker.run({ task: 'index', asset, analysis: described.value, transcript: null });
        const search = await worker.run({ task: 'search', request: { query: 'a man talking', projectId: 'p', mode: 'general', options: { threshold: 'medium', limit: 30 } } });
        backends = search.backends;
        out.push({ task: 'describe', frames: frames.length, segments: (described.value as { segments: unknown[] }).segments.length, elapsedMs: described.elapsedMs, wallMs: performance.now() - start, results: (search.value as { results: unknown[] }).results.length });
        continue;
      }
      const beats = step.task === 'beats', label = beats ? 'beats' : step.language ?? 'lid', audio = beats ? pcm.music : step.clip ? pcm[step.clip] : pcm.speech;
      const key = step.task === 'transcribe' && step.clip ? `${label}:${step.clip}` : label;
      console.log(`[phase] run ${label} start`);
      const start = performance.now();
      const reply = await worker.run(beats ? { task: 'beats', pcm: audio, asset: { type: 'audio', filename: music.split('/').pop() } } : step.language ? { task: 'transcribe', pcm: audio, language: step.language } : { task: 'transcribe', pcm: audio });
      (values[key] ??= []).push(JSON.stringify(reply.value)); backends = reply.backends;
      const row = { task: step.task, language: beats ? null : step.language, ...(step.task === 'transcribe' && step.clip ? { clip: step.clip } : {}), elapsedMs: reply.elapsedMs, wallMs: performance.now() - start, mediaSeconds: audio.data[0].length / audio.sampleRate };
      if (beats) { const value = reply.value as { stored: { beats: unknown[]; downbeats: unknown[]; bpm: number | null } }; out.push({ ...row, beats: value.stored.beats.length, downbeats: value.stored.downbeats.length, bpm: value.stored.bpm }); }
      else { const value = reply.value as { transcript: { segments: { text: string; words: unknown[] }[] } }; out.push({ ...row, words: value.transcript.segments.reduce((n, s) => n + s.words.length, 0), text: value.transcript.segments.map(s => s.text).join(' ') }); }
    }
    worker.close();
    return { initMs, runs: out, backends, rerunEqual: Object.values(values).every(v => v.every(x => x === v[0])) };
  }, { runs: scenario.runs, speech: SPEECH, music: MUSIC });
  const memory = await processMemory(page);
  stopSampler();
  const report = { scenario: name, finishedAt: new Date().toISOString(), remoteRequests: remote(), qwenFileRequests: requests.qwen(), ...result, memory, phases };
  writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify(report, null, 2) + '\n');
  expect(remote()).toBe(0);
  // The gate scenario only measures T8 if the music gate fired and Qwen3-ASR's files were fetched.
  if (name === 'engine-footage-gate') expect(requests.qwen(), 'Qwen3-ASR file requests').toBeGreaterThan(0);
  // D25 ("Cutframe decisions for Author (C).md":281-282): peak working set of the Chromium page with its analysis worker
  // <= 5 GB, in decimal GB as the aligner's 3.78 / 3.80 GB were read. Checked after the report is written, so a run over
  // the budget still leaves its numbers. The peak is the largest over the renderers; no renderer or no reading fails.
  const peak = Math.max(...memory.map(m => m.peakWorkingSetBytes));
  expect(peak, 'peak working set (bytes)').toBeGreaterThan(0);
  expect(peak, 'peak working set (bytes), D25').toBeLessThanOrEqual(5_000_000_000);
  // Every scenario repeats at least one step (fr twice, or beats twice), so the repeats must give identical values.
  expect(result.rerunEqual, 'repeated steps give identical values').toBe(true);
  // A footage scenario must have run its one describe step (with index + search).
  if (scenario.runs.some(step => step.task === 'describe')) expect(result.runs.filter(run => run.task === 'describe'), 'describe steps').toHaveLength(1);
});
