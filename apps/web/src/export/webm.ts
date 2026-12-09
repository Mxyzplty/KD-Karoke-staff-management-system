// SPDX-License-Identifier: AGPL-3.0-only
// The WebM export path (T16 plan K5, W8). WebM extra, documented difference (Author, 14 Nov 23:16): Xapp instead encodes "webm"
// as H.264/MP4 with an .mp4 name and no message. The details follow Xapp's own unused WebM code (lane R, lane A, 14 Nov) and
// replace ticket l.182's "VP8/VP9, ≤ 1080p, 5–20 Mbps": Mediabunny WebM output, VP9 then AV1 (no VP8), Opus 192 kb/s stereo
// 48 kHz (probe.ts OPUS, pipeline.ts AUDIO.bitrate); the same resolutions and bitrate caps as MP4 (settings.ts), so no WebM limit.
// AAC in WebM is refused by the muxer ("cannot be contained within WebM"), which errors.ts classifies as CONTAINER_CODEC_MISMATCH.
import { Mp4OutputFormat, WebMOutputFormat } from 'mediabunny';
import type { OutputFormat } from 'mediabunny';
import { negotiateAudio, negotiateVideo, opusSupported } from './probe';
import type { AudioChoice, VideoTarget } from './probe';

// From spec: the fallback order with the final fallback H.264/MP4 (findings §7 step 3, l.99: "fallbacks per container; final
// fallback H.264/MP4 ... Each fallback is reported to the user as a message."); the VP9 level at lane C's three points (below).
// D26 default, not from spec: the message texts (each one states what the export did), the dialog note's wording, the VP9 level
// away from those points and the AV1 string away from its one known row (below). Every WebM text is in this file.
export type Container = 'mp4' | 'webm';
/** The Format note in the Export dialog: the codecs in the order the export tries them, and the audio. */
export const WEBM_NOTE = 'VP9 / AV1 · Opus audio';

// VP9 levels (WebM project, "VP9 Levels and Decoder Testing", https://www.webmproject.org/vp9/levels/): [level × 10, max luma
// sample rate (samples/s), max luma picture size (samples), max bitrate (Mb/s), max luma width or height (samples)]. Level 0 is undefined.
const VP9_LEVELS: [number, number, number, number, number][] = [
  [10, 829_440, 36_864, 0.2, 512], [11, 2_764_800, 73_728, 0.8, 768], [20, 4_608_000, 122_880, 1.8, 960], [21, 9_216_000, 245_760, 3.6, 1344],
  [30, 20_736_000, 552_960, 7.2, 2048], [31, 36_864_000, 983_040, 12, 2752], [40, 83_558_400, 2_228_224, 18, 4160], [41, 160_432_128, 2_228_224, 30, 4160],
  [50, 311_951_360, 8_912_896, 60, 8384], [51, 588_251_136, 8_912_896, 120, 8384], [52, 1_176_502_272, 8_912_896, 180, 8384],
  [60, 1_176_502_272, 35_651_584, 180, 16832], [61, 2_353_004_544, 35_651_584, 240, 16832], [62, 4_706_009_088, 35_651_584, 480, 16832],
];
/** The lowest VP9 level that holds the picture size, the larger side, the sample rate (size × fps) and the bitrate; past 6.2, 6.2.
 *  Lane C's points (Xapp's code), at 30 fps: 1080×1920 at 20 Mb/s → 41, 3840×2160 at 20 Mb/s → 50, 720×1280 at ≤ 12 Mb/s → 31. */
export function vp9Level(t: VideoTarget): number {
  const pic = t.width * t.height, side = Math.max(t.width, t.height);
  return (VP9_LEVELS.find(([, rate, size, mbps, dim]) => pic <= size && side <= dim && pic * t.fps <= rate && t.bitrate <= mbps * 1e6) ?? VP9_LEVELS[VP9_LEVELS.length - 1])[0];
}
/** VP9 profile 0, 8 bit, at vp9Level. */
export const vp9Codec = (t: VideoTarget) => `vp09.00.${vp9Level(t)}.08`;

// AV1 levels (AV1 Bitstream & Decoding Process Specification, Annex A.3; the values as in FFmpeg libavcodec/av1_levels.c, the spec
// page itself not read): [seq_level_idx, MaxPicSize, MaxHSize, MaxVSize, MaxDisplayRate (samples/s), MainMbps]. Levels 2.2 and 7.x
// have no values and are left out; decode rate, header rate and compression ratio are not checked (as FFmpeg's ff_av1_guess_level).
const AV1_LEVELS: [number, number, number, number, number, number][] = [
  [0, 147_456, 2048, 1152, 4_423_680, 1.5], [1, 278_784, 2816, 1584, 8_363_520, 3], [4, 665_856, 4352, 2448, 19_975_680, 6],
  [5, 1_065_024, 5504, 3096, 31_950_720, 10], [8, 2_359_296, 6144, 3456, 70_778_880, 12], [9, 2_359_296, 6144, 3456, 141_557_760, 20],
  [12, 8_912_896, 8192, 4352, 267_386_880, 30], [13, 8_912_896, 8192, 4352, 534_773_760, 40], [14, 8_912_896, 8192, 4352, 1_069_547_520, 60],
  [15, 8_912_896, 8192, 4352, 1_069_547_520, 60], [16, 35_651_584, 16384, 8704, 1_069_547_520, 60], [17, 35_651_584, 16384, 8704, 2_139_095_040, 100],
  [18, 35_651_584, 16384, 8704, 4_278_190_080, 160], [19, 35_651_584, 16384, 8704, 4_278_190_080, 160],
];
/** The lowest AV1 level (seq_level_idx) whose Main tier holds the picture size, width, height, display rate and bitrate; past 6.3, 6.3. */
export function av1Level(t: VideoTarget): number {
  const pic = t.width * t.height;
  return (AV1_LEVELS.find(([, size, w, h, rate, mbps]) => pic <= size && t.width <= w && t.height <= h && pic * t.fps <= rate && t.bitrate <= mbps * 1e6) ?? AV1_LEVELS[AV1_LEVELS.length - 1])[0];
}

// AV1 codec string (Xapp's code, lane R RC 5.9 via lane A, 14 Nov): `av01.0.<level><tier>.08`, level and tier from one 24-row
// size/bitrate table (the same table for MP4 and WebM; our MP4 has no AV1). Only the known point is filled; the other 23 rows are
// awaiting RC 5.9. Until then the row shape (width, height, bitrate) with its exact match, and a size with no row taking av1Level
// at the Main tier, are the D26 default, not from spec.
type Av1Row = { width: number; height: number; bitrate: number; level: number; tier: 'M' | 'H' };
const AV1_ROWS: Av1Row[] = [
  { width: 1080, height: 1920, bitrate: 20_000_000, level: 8, tier: 'H' }, // RC 5.9: 1080×1920 at 20 Mb/s = av01.0.08H.08
  // 23 rows: awaiting RC 5.9.
];
/** AV1 Main profile, 8 bit: the table row's level and tier, else av1Level at the Main tier. */
export function av1Codec(t: VideoTarget): string {
  const row = AV1_ROWS.find(r => r.width === t.width && r.height === t.height && r.bitrate === t.bitrate);
  return `av01.0.${String(row?.level ?? av1Level(t)).padStart(2, '0')}${row?.tier ?? 'M'}.08`;
}

/** VP9 first, then AV1 (Xapp's WebM code, lane R / lane A, 14 Nov). */
export const WEBM_CODECS = [{ name: 'VP9', codec: vp9Codec, packet: 'vp9' }, { name: 'AV1', codec: av1Codec, packet: 'av1' }] as const;
export type PacketCodec = 'avc' | 'vp9' | 'av1';

export type NegotiatedOutput = { container: Container; packet: PacketCodec; config: VideoEncoderConfig; profile: string; messages: string[] };
type Supported = (c: VideoEncoderConfig) => Promise<boolean>;
const isSupported: Supported = async c => !!(await VideoEncoder.isConfigSupported(c)).supported;
const webmConfig = (c: (typeof WEBM_CODECS)[number], t: VideoTarget): VideoEncoderConfig =>
  ({ codec: c.codec(t), width: t.width, height: t.height, framerate: t.fps, bitrate: t.bitrate, bitrateMode: 'variable', latencyMode: 'quality' });
/** MP4: H.264 (probe.ts). WebM: the first of VP9, AV1 this browser encodes at the real settings, else H.264 in MP4 with a
 *  message; throws (as negotiateVideo) when H.264 cannot be encoded either. */
export async function negotiateOutput(container: Container, t: VideoTarget, supported: Supported = isSupported): Promise<NegotiatedOutput> {
  const messages: string[] = [];
  if (container === 'webm') {
    for (const c of WEBM_CODECS) {
      const config = webmConfig(c, t);
      if (await supported(config).catch(() => false)) return { container, packet: c.packet, config, profile: c.name, messages };
      messages.push(`${c.name} is not supported by this browser at ${t.width}×${t.height}, ${t.fps} fps, ${t.bitrate / 1e6} Mb/s; trying the next codec.`);
    }
    messages.push('This browser cannot encode WebM video, so the export is H.264 in an MP4 file.');
  }
  const h264 = await negotiateVideo(t, supported);
  return { container: 'mp4', packet: 'avc', config: h264.config, profile: h264.profile, messages: [...messages, ...h264.messages] };
}
/** The container negotiateOutput will write, with the same probes: asked before the save picker opens, so the picked file gets
 *  that container's type and extension (review r1 F8). WebM falls back to MP4 when neither VP9 nor AV1 encodes. */
export async function finalContainer(container: Container, t: VideoTarget, supported: Supported = isSupported): Promise<Container> {
  if (container !== 'webm') return container;
  for (const c of WEBM_CODECS) if (await supported(webmConfig(c, t)).catch(() => false)) return 'webm';
  return 'mp4';
}

/** MP4: AAC-LC, else Opus with its message (probe.ts). WebM: Opus, else AAC, which the WebM muxer then refuses
 *  (CONTAINER_CODEC_MISMATCH), else null (AUDIO_FAILED). */
export async function negotiateContainerAudio(container: Container, aac: () => Promise<boolean>, opus: () => Promise<boolean> = opusSupported): Promise<AudioChoice | null> {
  if (container !== 'webm') return negotiateAudio(aac);
  if (await opus()) return { codec: 'opus', message: null };
  return await aac() ? { codec: 'aac', message: null } : null;
}

/** The Mediabunny output format of a container; fast start applies to MP4 only. */
export const outputFormat = (container: Container, fastStart: false | 'in-memory', mp4: { onMoov?: () => never } = {}): OutputFormat =>
  container === 'webm' ? new WebMOutputFormat() : new Mp4OutputFormat({ fastStart, ...mp4 });

const MIME: Record<Container, string> = { mp4: 'video/mp4', webm: 'video/webm' };
/** The file with its container's MIME type (the memory sink writes video/mp4). */
export const typedBlob = (blob: Blob, container: Container) => blob.type === MIME[container] ? blob : new Blob([blob], { type: MIME[container] });
