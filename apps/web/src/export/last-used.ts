// SPDX-License-Identifier: AGPL-3.0-only
// The last-used export settings (Author, 14 Nov; T16 W16): the settings of the last export started in this page load, by the Export
// button or by an agent call. In memory only: empty at load, never stored, not cleared when another project opens. Written when an
// export starts, never by opening or changing the dialog. exportProject reads it for every setting the call leaves out.
import type { Range } from './prep';
import type { ExportFormat, PresetId, Resolution } from './settings';

export type LastUsed = { resolution: Resolution; format: ExportFormat; filename: string; bitrate: number; preset: PresetId | null; range?: Range };
let last: LastUsed | null = null;

/** The settings of the last started export, or null before the first one in this page load. */
export const lastUsed = (): LastUsed | null => last && { ...last, ...(last.range ? { range: { ...last.range } } : {}) };
/** Called once per export start (the dialog's Export, exportProject). range undefined = the whole timeline. */
export function rememberExport(s: LastUsed) { last = { ...s, ...(s.range ? { range: { ...s.range } } : {}) }; }

/** Author, 14 Nov: what exportProject leaves to the defaults when there is no last-used value. */
export const AGENT_DEFAULTS = { resolution: 'original', format: 'mp4', bitrate: 20 } as const;
/** "export_<ms>": the default file name with no call value and no last-used one (Author, 14 Nov); <ms> is Date.now(). */
export const defaultAgentFilename = (now = Date.now()) => `export_${now}`;

/** The file name the call or the last-used settings give, else "" (no name given). A blank or whitespace name counts as none: the
 *  call's (r1 F6, D26 default, lane A accepted) and the dialog's field left blank. */
export function givenFilename(filename?: string): string {
  const l = lastUsed()?.filename;
  return filename?.trim() ? filename : l?.trim() ? l : '';
}
/** prepare()'s range check (export/prep.ts, 0.01 ms tolerance): the range lies inside a timeline of durationMs. */
const fits = (r: Range, durationMs: number) => r.startS >= 0 && r.endS > r.startS && r.endS * 1000 <= durationMs + 0.01;

/** exportProject's 7 settings (Author, 14 Nov): resolution, format and filename are the call's value, else the last-used value, else
 *  original / mp4 / "export_<ms>"; bitrate, preset and range are the last-used value, else 20 Mbps / none / the whole timeline.
 *  A last-used range that does not fit the open timeline (durationMs) is dropped, so the whole timeline is exported (r1 F4, D26
 *  default until lane R answers). */
export function agentSettings(input: { resolution?: Resolution; format?: ExportFormat; filename?: string; durationMs?: number }, now = Date.now()): LastUsed {
  const l = lastUsed(), range = l?.range && (input.durationMs === undefined || fits(l.range, input.durationMs)) ? l.range : undefined;
  return {
    resolution: input.resolution ?? l?.resolution ?? AGENT_DEFAULTS.resolution,
    format: input.format ?? l?.format ?? AGENT_DEFAULTS.format,
    filename: givenFilename(input.filename) || defaultAgentFilename(now),
    bitrate: l?.bitrate ?? AGENT_DEFAULTS.bitrate,
    preset: l?.preset ?? null,
    ...(range ? { range } : {}),
  };
}
