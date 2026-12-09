// SPDX-License-Identifier: AGPL-3.0-only
// Run by tests/ui/t16-expp.spec.ts through tsx (Playwright's loader cannot import parity/t16-ot6-export, parity/golden-export or
// parity/ot6-fade: each reaches parity/runner.ts → normalise.ts's JSON import). Prints one JSON object on stdout: measurements and
// OT-6 facts, never frames. Non-finite numbers are printed as the strings "Infinity" / "-Infinity" / "NaN" (the spec revives them).
//   facts <sourceMs JSON>             OT-6 fixture (absolute path), layout, the runner's document, the runner's constants
//   av <file>                         avOffsets(streamFacts(probeFile(file))) and the written audio codec
//   ssim <W> <H> <pairs JSON>         SSIM per pair [{ a, fa, b, fb }]: frame fa of file a against frame fb of file b
//   boxes <file> <box JSON>           RC 5.2 on every frame: each caption's ink box and its boxOffset to the given box per frame
//                                     (null: no box), each caption's presenceWrong (tests/ui/t16-expp-presence.ts), the Heading
//                                     time mask box and presence per frame
//   loudness <file>...                ffmpeg ebur128 (integrated LUFS, true peak dBFS) per file
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOX_TOLERANCE_PX, CHUNK_FRAMES, LOUDNESS_TOLERANCE_LU, boxOffset, captionInkBox, fileFrames, headingMask, loudness, nearWhite, ot6Document, ot6Layout, type Box, type SourceMs } from '../../parity/t16-ot6-export';
import { AAC_WINDOW_MS, avOffsets, probeFile, streamFacts } from '../../parity/golden-export';
import { ssim } from '../../parity/transition-metrics';
import { OT6_FIXTURE } from '../../parity/ot6-fade';
import { captionPresenceWrong } from './t16-expp-presence';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = path.resolve(REPO, OT6_FIXTURE);
const fx = () => JSON.parse(readFileSync(FIXTURE, 'utf8'));
const [mode, ...args] = process.argv.slice(2);

function measure(): unknown {
  switch (mode) {
    case 'facts': {
      const FX = fx();
      return { fixture: FIXTURE, layout: ot6Layout(FX), doc: ot6Document(FX, JSON.parse(args[0]) as SourceMs), BOX_TOLERANCE_PX, LOUDNESS_TOLERANCE_LU, AAC_WINDOW_MS };
    }
    case 'av': {
      const f = streamFacts(probeFile(args[0]), args[0]);
      return { offsets: avOffsets(f), audioCodec: f.audio?.codec ?? null };
    }
    case 'ssim': {
      const W = Number(args[0]), H = Number(args[1]), pairs = JSON.parse(args[2]) as { a: string; fa: number; b: string; fb: number }[];
      const want = new Map<string, Set<number>>(), add = (file: string, n: number) => { if (!want.has(file)) want.set(file, new Set()); want.get(file)!.add(n); };
      for (const p of pairs) { add(p.a, p.fa); add(p.b, p.fb); }
      const frames = new Map([...want].map(([file, set]) => [file, fileFrames(file, W, H)([...set])]));
      return pairs.map(p => ssim(frames.get(p.a)!.get(p.fa)!, frames.get(p.b)!.get(p.fb)!, W, H));
    }
    case 'boxes': {
      const L = ot6Layout(fx()), W = L.width, H = L.height, frames = fileFrames(args[0], W, H);
      const caps = L.captions.map(() => [] as (Box | null)[]), white: Uint8Array[] = [];
      for (let a = 0; a < L.frames; a += CHUNK_FRAMES) {
        const list = Array.from({ length: Math.min(CHUNK_FRAMES, L.frames - a) }, (_, k) => a + k), got = frames(list);
        for (const f of list) { const o = got.get(f)!; L.captions.forEach((c, k) => { caps[k][f] = captionInkBox(o, W, c.region); }); white[f] = nearWhite(o, W, L.heading.region); }
      }
      const shownH = Array.from({ length: L.heading.shown[1] - L.heading.shown[0] + 1 }, (_, k) => L.heading.shown[0] + k);
      const ref = JSON.parse(args[1]) as Box, wrong = captionPresenceWrong(L, frames);
      return { captions: L.captions.map((c, k) => ({ id: c.id, boxes: caps[k], offsets: caps[k].map(b => b ? boxOffset(b, ref) : null), presenceWrong: wrong[c.id] })), heading: headingMask(white, shownH, L.heading.region) };
    }
    case 'loudness': return args.map(file => loudness(file));
    default: throw Error(`unknown mode ${mode}: use facts | av | ssim | boxes | loudness`);
  }
}

process.stdout.write(JSON.stringify(measure(), (_k, v) => typeof v === 'number' && !Number.isFinite(v) ? String(v) : v));
