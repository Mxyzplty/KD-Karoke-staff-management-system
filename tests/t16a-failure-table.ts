// SPDX-License-Identifier: AGPL-3.0-only
// The export failure classes' category and kind, copied by hand from "Cutframe error codes (C).md" §12, l.319-346 (28 rows, in its order).
// Not imported from apps/web/src/export/errors.ts: the tests would then compare the product with itself.
// §12 gives no kind for UNRESOLVED_MEDIA and LOCAL_STORAGE_UNAVAILABLE ("generic fallback"): their kinds here are ours (the ones errors.ts
// had when this table was written), not §12's. Only their category is from §12.
// The seven classes that Cutframe adds (the FONT_* codes, INVALID_RANGE and DECODER_LOAD_FAILED) have no §12 row: they are in OUR_CLASSES below.
// t16a-errors.test.ts checks both tables against errors.ts, and that each errors.ts class is in exactly one of them.
export const FAILURE_TABLE = {
  UNRESOLVED_MEDIA: { category: 'precondition', kind: 'user_fixable' }, // kind: ours
  LOCAL_STORAGE_UNAVAILABLE: { category: 'precondition', kind: 'retry' }, // kind: ours
  USER_CANCELLED: { category: 'user_error', kind: 'retry' },
  SUPERSEDED: { category: 'user_error', kind: 'retry' },
  MISSING_LOCAL_FILES: { category: 'precondition', kind: 'user_fixable' },
  INVALID_MEDIA_TIMING: { category: 'system_error', kind: 'our_bug' },
  NATIVE_RENDERER_CRASHED: { category: 'system_error', kind: 'our_bug' },
  CLIENT_DISCONNECTED: { category: 'system_error', kind: 'retry' },
  CANVAS_TAINTED: { category: 'system_error', kind: 'our_bug' },
  CONTAINER_CODEC_MISMATCH: { category: 'user_error', kind: 'user_fixable' },
  ASSETS_STILL_UPLOADING: { category: 'precondition', kind: 'retry' },
  PROXY_TIMEOUT: { category: 'timeout', kind: 'retry' },
  TIMEOUT: { category: 'timeout', kind: 'retry' },
  OOM: { category: 'system_error', kind: 'user_fixable' },
  MG_RENDER_FAILED: { category: 'system_error', kind: 'our_bug' },
  AUDIO_FAILED: { category: 'system_error', kind: 'our_bug' },
  ENCODE_ERROR: { category: 'system_error', kind: 'our_bug' },
  DECODE_ERROR: { category: 'system_error', kind: 'our_bug' },
  UNSUPPORTED_INPUT: { category: 'system_error', kind: 'our_bug' },
  CODEC_RECLAIMED: { category: 'system_error', kind: 'user_fixable' },
  WEBGL_UNSUPPORTED: { category: 'precondition', kind: 'user_fixable' },
  WORKSPACE_FILE_MISSING: { category: 'system_error', kind: 'our_bug' },
  STORAGE_QUOTA: { category: 'system_error', kind: 'user_fixable' },
  OUTPUT_STREAM_FAILED: { category: 'system_error', kind: 'user_fixable' },
  NETWORK: { category: 'system_error', kind: 'retry' },
  UPLOAD_FAILED: { category: 'system_error', kind: 'retry' },
  CLIENT_BUG: { category: 'system_error', kind: 'our_bug' },
  UNKNOWN: { category: 'unknown', kind: 'our_bug' },
} as const;
export type FailureCode = keyof typeof FAILURE_TABLE;
/** The classes that are ours, not Xapp's: copied by hand from the paragraph above the §12 table, l.315. */
export const OUR_CLASSES = {
  FONT_NOT_FOUND: { category: 'precondition', kind: 'user_fixable' },
  FONT_LOAD_FAILED: { category: 'system_error', kind: 'retry' },
  FONT_DELIVERY_FAILED: { category: 'system_error', kind: 'retry' },
  FONT_TOO_LARGE: { category: 'user_error', kind: 'user_fixable' },
  FONT_NAME_REQUIRED: { category: 'user_error', kind: 'user_fixable' },
  INVALID_RANGE: { category: 'precondition', kind: 'user_fixable' },
  DECODER_LOAD_FAILED: { category: 'system_error', kind: 'retry' },
} as const;
