// SPDX-License-Identifier: AGPL-3.0-only
// D47 first-frames colour, warm-up priming (T16 plan §3 option C; ruling D73, W = 1). Chromium's software H.264 encoder
// starts a 720p or 1080p stream at QP 28 28 25, which rounds U 129 to 128, so frames 0–2 of a flat #ff3366 read blue 86
// instead of 88 (T11 n. l.1091). After one warm-up frame it starts at QP 22 22 19 and the colour holds (S0, T16 notes).
// primedEncoder wraps one VideoEncoder: before the first real frame it encodes `warmUp` copies of that frame at earlier
// timestamps, forces a key frame on the real frame, and drops every chunk that comes out before it, carrying the decoder
// config forward when the real key frame does not repeat it. One configure, so the bitrate mode, the key-frame grid
// (counted by the caller from the real frame 0) and the frame count and timestamps of the output are unchanged.
// Hardware encoders are already exact; priming runs there too and changes nothing, so no encoder detection is needed.

/** Warm-up frames before the real frame 0 (D73: the smallest W that holds on both machines in S0). */
export const WARM_UP = 1;
export type EncoderClass = new (init: VideoEncoderInit) => VideoEncoder;

/** A VideoEncoder whose output never contains the warm-up frames; otherwise used exactly as a VideoEncoder. */
export function primedEncoder(init: VideoEncoderInit, warmUp = WARM_UP, Encoder: EncoderClass = VideoEncoder): VideoEncoder {
  let start: number | null = null, carried: VideoDecoderConfig | undefined;
  const encoder = new Encoder({
    output: (chunk, meta) => {
      if (start !== null && chunk.timestamp < start) { if (meta?.decoderConfig) carried = meta.decoderConfig; return; }
      if (carried && !meta?.decoderConfig) meta = { ...meta, decoderConfig: carried };
      carried = undefined;
      init.output(chunk, meta);
    },
    error: init.error,
  });
  const encode = encoder.encode.bind(encoder);
  encoder.encode = (frame, options) => {
    if (start !== null || warmUp <= 0) { encode(frame, options); return; }
    // The warm-up chunks are output only after this line, so every chunk before the real frame's timestamp is dropped.
    start = frame.timestamp;
    const step = Math.max(1, frame.duration ?? 1);
    for (let i = warmUp; i >= 1; i--) {
      const copy = new VideoFrame(frame, { timestamp: start - i * step, duration: step });
      try { encode(copy, { keyFrame: i === warmUp }); } finally { copy.close(); }
    }
    encode(frame, { ...options, keyFrame: true });
  };
  return encoder;
}
