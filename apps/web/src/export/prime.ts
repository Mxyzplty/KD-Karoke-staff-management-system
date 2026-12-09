// SPDX-License-Identifier: AGPL-3.0-only
// D47 first-frames colour, warm-up priming (T16 plan §3 option C; ruling D73, W = 1). Chromium's software H.264 encoder
// starts a 720p or 1080p stream at QP 28 28 25, which rounds U 129 to 128, so frames 0–2 of a flat #ff3366 read blue 86
// instead of 88 (T11 n. l.1091). After one warm-up frame it starts at QP 22 22 19 and the colour holds (S0, T16 notes).
// primedEncoder wraps one VideoEncoder: before the first real frame it encodes `warmUp` copies of that frame at earlier
// timestamps, forces a key frame on the real frame, and drops the warm-up chunks, carrying the decoder config forward when the
// real key frame does not repeat it. One configure, so the bitrate mode, the key-frame grid (counted by the caller from the
// real frame 0) and the frame count and timestamps of the output are unchanged.
// Review r1 (W15, headed GPU Chromium, Windows 11): a hardware H.264 encoder returned the warm-up chunk's negative timestamp
// wrapped to unsigned 100-ns units (1844674407370.9333 s), so a drop by "timestamp before frame 0" let it through and the muxer
// failed at frame 0. Chunks come out in input order (no reordering; Chromium's VP9 and AV1 encoders run with g_lag_in_frames 0),
// so the warm-up chunks are dropped by output order: at most `warmUp` chunks before the real frame 0's key chunk, never by the
// timestamp's sign. If the first chunk kept is not a key chunk at frame 0's timestamp (within half a frame), or frame 0's key
// chunk never comes out by flush, the encoder's error path fails the export (pipeline.ts: ENCODE_ERROR), and nothing more is
// passed on, so no file is written without frame 0.

/** Warm-up frames before the real frame 0 (D73: the smallest W that holds on both machines in S0). */
export const WARM_UP = 1;
export type EncoderClass = new (init: VideoEncoderInit) => VideoEncoder;

/** A VideoEncoder whose output never contains the warm-up frames; otherwise used exactly as a VideoEncoder. */
export function primedEncoder(init: VideoEncoderInit, warmUp = WARM_UP, Encoder: EncoderClass = VideoEncoder): VideoEncoder {
  let start: number | null = null, halfFrame = 0, dropped = 0, kept = false, failed = false, carried: VideoDecoderConfig | undefined;
  const fail = (why: string) => { failed = true; init.error(new DOMException(`Warm-up priming: ${why}`, 'EncodingError')); };
  const pass = (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) => {
    if (carried && !meta?.decoderConfig) meta = { ...meta, decoderConfig: carried };
    carried = undefined;
    init.output(chunk, meta);
  };
  const encoder = new Encoder({
    output: (chunk, meta) => {
      if (failed) return;
      if (start === null || kept) { pass(chunk, meta); return; }
      if (chunk.type === 'key' && Math.abs(chunk.timestamp - start) <= halfFrame) { kept = true; pass(chunk, meta); return; }
      if (dropped < warmUp) { dropped++; if (meta?.decoderConfig) carried = meta.decoderConfig; return; }
      fail(`after ${dropped} warm-up chunk(s) the next chunk is not frame 0's key frame (${chunk.type} at ${chunk.timestamp} µs, frame 0 at ${start} µs).`);
    },
    error: init.error,
  });
  const encode = encoder.encode.bind(encoder), flush = encoder.flush;
  encoder.encode = (frame, options) => {
    if (start !== null || warmUp <= 0) { encode(frame, options); return; }
    start = frame.timestamp;
    const step = Math.max(1, frame.duration ?? 1);
    halfFrame = step / 2;
    for (let i = warmUp; i >= 1; i--) {
      const copy = new VideoFrame(frame, { timestamp: start - i * step, duration: step });
      try { encode(copy, { keyFrame: i === warmUp }); } finally { copy.close(); }
    }
    encode(frame, { ...options, keyFrame: true });
  };
  encoder.flush = async () => {
    await flush.call(encoder);
    if (start !== null && !kept && !failed) fail(`frame 0's key frame (at ${start} µs) never came out of the encoder.`);
  };
  return encoder;
}
