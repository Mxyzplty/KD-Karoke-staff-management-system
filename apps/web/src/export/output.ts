// SPDX-License-Identifier: AGPL-3.0-only
// Step 1 of the two output decisions (findings §7 step 2 (i), ticket l.182; T16 plan W4): whether a UI export asks for a save file.
// Agent exports never ask. Otherwise, only when the browser has showSaveFilePicker: ask when the caller forces it (the failure
// dialog's "save to a file" retry) or when OPFS has no room for the size estimate. A cancel abandons the export (nothing starts);
// any other picker failure continues without a handle. Step 2 (which sink takes the file) is sinks.ts openSink.
import type { WritableHandle } from './sinks';

export type SavePicker = (o: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<WritableHandle>;
/** The picker's file types, in one place. MP4 exports offer the MP4 type only (findings §7); its description is a D26 default, not
 *  from spec. The WebM row: WebM extra, documented difference (Author, 14 Nov 23:16); Xapp's picker offers MP4 only. */
export const PICKER_TYPE_TABLE = {
  mp4: { description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } },
  webm: { description: 'WebM video', accept: { 'video/webm': ['.webm'] } },
};
export const PICKER_TYPES = [PICKER_TYPE_TABLE.mp4];
/** A WebM export (its suggested name ends in .webm) offers the WebM type only; every other export the MP4 type only. */
export const pickerTypes = (suggestedName: string) => /\.webm$/i.test(suggestedName) ? [PICKER_TYPE_TABLE.webm] : PICKER_TYPES;
/** The failure codes after which the failure dialog offers "save to a file" (findings §7 step 2, ticket l.182). */
export const RETRY_TO_FILE_CODES: readonly string[] = ['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED'];

/** The browser's save picker, or null where there is none. */
export function savePicker(): SavePicker | null {
  const f = (globalThis as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  return typeof f === 'function' ? o => f.call(globalThis, o) : null;
}
/** The failure dialog offers "save to a file" only for these codes and only where the picker exists. */
export const canRetryToFile = (code: string | undefined, picker: SavePicker | null = savePicker()) => !!picker && !!code && RETRY_TO_FILE_CODES.includes(code);

export type OutputRequest = {
  estimate: number; suggestedName: string; force?: boolean; agent?: boolean;
  picker?: SavePicker | null; storage?: () => Promise<{ quota?: unknown; usage?: unknown }>;
};
export type OutputChoice = { abandoned: true } | { abandoned: false; handle: WritableHandle | null };

/** RC 5.7 §1: the picker is asked when free space (quota − usage) < 2.5 × the estimate. */
export const ASK_ROOM_FACTOR = 2.5;
/** The room check (RC 5.7 §1): yes only when quota − usage ≥ 2.5 × the estimate. No, so the picker is asked, when there is no OPFS
 *  directory or no storage estimate, when quota or usage is not a number, or when the estimate call throws. */
export async function opfsHasRoom(estimate: number, storage?: () => Promise<{ quota?: unknown; usage?: unknown }>): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') return false;
  const read = storage ?? (typeof navigator.storage.estimate === 'function' ? () => navigator.storage.estimate() : null);
  if (!read) return false;
  try {
    const { quota, usage } = await read();
    return typeof quota === 'number' && typeof usage === 'number' && quota - usage >= ASK_ROOM_FACTOR * estimate;
  } catch { return false; }
}

export async function chooseOutput(o: OutputRequest): Promise<OutputChoice> {
  const picker = o.picker === undefined ? savePicker() : o.picker;
  if (o.agent || !picker) return { abandoned: false, handle: null };
  if (!o.force && await opfsHasRoom(o.estimate, o.storage)) return { abandoned: false, handle: null };
  try {
    return { abandoned: false, handle: await picker({ suggestedName: o.suggestedName, types: pickerTypes(o.suggestedName) }) };
  } catch (e) {
    if ((e as { name?: string })?.name === 'AbortError') return { abandoned: true };
    return { abandoned: false, handle: null };
  }
}
