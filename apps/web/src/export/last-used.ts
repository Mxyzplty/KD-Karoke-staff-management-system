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

/** exportProject's 7 settings (Author, 14 Nov): resolution, format and filename are the call's value, else the last-used value, else
 *  original / mp4 / "export_<ms>"; bitrate, preset and range are the last-used value, else 20 Mbps / none / the whole timeline. An
 *  empty last-used filename (the dialog's field left blank) counts as no value. */
export function agentSettings(input: { resolution?: Resolution; format?: ExportFormat; filename?: string }, now = Date.now()): LastUsed {
  const l = lastUsed();
  return {
    resolution: input.resolution ?? l?.resolution ?? AGENT_DEFAULTS.resolution,
    format: input.format ?? l?.format ?? AGENT_DEFAULTS.format,
    filename: input.filename ?? (l?.filename || defaultAgentFilename(now)),
    bitrate: l?.bitrate ?? AGENT_DEFAULTS.bitrate,
    preset: l?.preset ?? null,
    ...(l?.range ? { range: l.range } : {}),
  };
}
