// SPDX-License-Identifier: AGPL-3.0-only
import type { ModelOptions } from './models';
import type { IndexEntry } from './search';
import type { AssetInput, Frame, Pair, Pcm, Rhythm, SearchRequest, Transcript, VisualAnalysis, Word } from './types';
/** T19 (additive): `available` probes the model root without loading a model; `entry` / `restore` persist the footage index.
 *  T48: the worker holds the Web Lock `lock` for its whole life. */
export type AnalysisRequest =
  | { task: 'available'; modelRoot: string }
  | { task: 'entry'; assetId: string }
  | { task: 'restore'; entry: IndexEntry; embedder: string }
  | { task: 'init'; options: ModelOptions; lock?: string }
  | { task: 'transcribe'; pcm: Pcm; language?: string }
  | { task: 'beats'; pcm: Pcm; asset: Pick<AssetInput, 'filename' | 'type'> }
  | { task: 'describe'; frames: Frame[]; duration: number }
  | { task: 'index'; asset: AssetInput; analysis: VisualAnalysis | null; transcript: Transcript | null }
  | { task: 'remove'; assetId: string }
  | { task: 'search'; request: SearchRequest }
  | { task: 'embed'; texts: string[] }
  | { task: 'sync'; source: Transcript; target: Transcript }
  | { task: 'snap'; cuts: number[]; rhythm: Rhythm; tolerance: number; divisionsPerBeat?: 2 | 3 | 4 }
  | { task: 'silence'; words: Word[]; ranges: Pair[]; pause?: number; keptGap?: number };
/** Main → worker. `cancel`: skip that request if it has not started (audit F1 (c)); nothing is posted for the cancel itself.
 *  `started` (T37): post `AnalysisStarted` when the request leaves the queue, then (T47) `AnalysisProgress` after each finished part. */
export type AnalysisMessage = { id: number; request: AnalysisRequest; started?: true } | { cancel: number };
export type AnalysisReply = { id: number; ok: true; value: unknown; elapsedMs: number; backends: Record<string, string> } | { id: number; ok: false; error: { code: string; message: string; confidence?: number } };
/** Worker → main (T37): a request that asked for it has left the queue and started. */
export type AnalysisStarted = { id: number; started: true };
/** Worker → main (T47): the running request has finished a part of its work (a frame, a sound window, a token, a model load, …). */
export type AnalysisProgress = { id: number; progress: true };
