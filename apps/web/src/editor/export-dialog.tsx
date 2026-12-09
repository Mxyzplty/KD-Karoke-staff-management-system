// SPDX-License-Identifier: AGPL-3.0-only
// The Export dialog (findings §7 "Export dialog", part 3 §46.15; T16 plan W3). The rules (presets, caps, clamps, re-match,
// estimate, range) are export/settings.ts; this file lays them out and starts the export through startExport.
import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { projectStore } from '../store/database';
import type { ProjectDocument } from '../store/model';
import { durationLabel } from '../export/job';
import { rememberExport } from '../export/last-used';
import { estimateBytes } from '../export/sinks';
import { launchExport } from './export-job';
import {
  MIN_BITRATE, PRESETS, RESOLUTIONS, RANGE_STEP, applyPreset, bitrateCap, defaultFilename, defaultSettings, estimateLabel, isWholeRange,
  outputDimensions, rangeKeyDelta, setBitrate, setEnd, setResolution, setStart,
} from '../export/settings';
import type { ExportFormat, ExportSettings, PresetId, Resolution } from '../export/settings';
import { WEBM_NOTE, finalContainer } from '../export/webm';
import { fpsOf } from '../render/model';
import { Dialog } from '../ui';

export const RESOLUTION_NAMES: Record<Resolution, string> = { '4k': '4K', '1440p': '1440p', original: 'Original', '1080p': '1080p', '720p': '720p', '480p': '480p' };
/** Third part of a preset's subtitle. YouTube Shorts has none: Xapp's "60fps ready" is cosmetic (the output follows the timeline's
 *  fps), so it is shown only when the timeline is 60 fps (Lane C ruling). */
export const PRESET_NOTES: Record<PresetId, string> = {
  instagram: 'Optimized for social', 'youtube-shorts': '', 'high-quality': 'Maximum fidelity',
  balanced: 'Quality & size', 'small-file': 'Fast uploads', custom: 'Your own settings',
};
export const BITRATE_LABELS = { low: 'Smaller file', high: 'Higher quality' } as const;
export const FORMAT_LABEL = { name: 'MP4', note: 'H.264 · Best compatibility' } as const;
/** T16 W8: WebM, a documented difference from Xapp (export/webm.ts). It has MP4's resolutions and bitrate caps (lane A, 14 Nov).
 *  The note's wording is the D26 default, not from spec; its text is export/webm.ts WEBM_NOTE. */
export const WEBM_LABEL = { name: 'WebM', note: WEBM_NOTE } as const;
export const FORMAT_LABELS: Record<ExportFormat, { name: string; note: string }> = { mp4: FORMAT_LABEL, webm: WEBM_LABEL };

const dims = (d: { width: number; height: number }) => `${d.width}×${d.height}`;
/** m:ss.d (the range readout, findings l.118). */
export const clock = durationLabel;
/** Preset subtitle: the resolution and bitrate come from the preset itself. */
export const presetSubtitle = (id: PresetId, fps: number): string => {
  const p = PRESETS.find(x => x.id === id)!;
  const note = id === 'youtube-shorts' && fps === 60 ? '60fps ready' : PRESET_NOTES[id];
  return id === 'custom' ? note : `${RESOLUTION_NAMES[p.resolution]} · ${p.bitrate} Mbps${note ? ` · ${note}` : ''}`;
};
/** Resolution subtitle: the output size on this canvas; "Upscale" only when the output's long edge is above the canvas's long edge
 *  (differs from §46.15 (4K / 1440p only): only true labels, ticket l.183). 4K is a normal option: "4K is enabled (no plan gate)",
 *  ticket l.185, so §46.15's plan badge and disabled state are dropped. */
export function resolutionSubtitle(doc: Pick<ProjectDocument, 'size'>, r: Resolution): string {
  const out = outputDimensions(doc, r), canvas = outputDimensions(doc, 'original');
  if (r === 'original') return 'Keep source resolution';
  return Math.max(out.width, out.height) > Math.max(canvas.width, canvas.height) ? `${dims(out)} · Upscale` : dims(out);
}

/** True while an Export click is starting its export (one dialog at a time, so module state; review r1 F10). */
let launching = false;
export function ExportDialog({ doc, title, close }: { doc: ProjectDocument; title: string; close: () => void }) {
  const duration = doc.duration / 1000, [s, setS] = useState<ExportSettings>(() => defaultSettings(duration));
  const whole = isWholeRange(s, duration), cap = bitrateCap(s.resolution), format = FORMAT_LABELS[s.format ?? 'mp4'];
  const keys = (move: (t: number) => void, at: number) => (e: KeyboardEvent) => {
    const delta = rangeKeyDelta(e.key);
    if (delta) { e.preventDefault(); move(at + delta); }
  };
  const run = async () => {
    // Review r1 F10: a second click while this one is still starting (codec probe, room check, picker) does nothing.
    if (launching) return;
    launching = true;
    try {
      const range = whole ? undefined : { startS: s.start, endS: s.end }, bitrate = s.bitrate * 1_000_000;
      // Review r1 F8: the container the export will write is negotiated before the picker opens, so a WebM export that falls back
      // to H.264 in MP4 offers "<name>.mp4" with the MP4 type. The export still asks for WebM, so its own negotiation (the same
      // probes) reports the fallback. The probe runs inside the click's transient activation (Chromium: 5 s), which the picker needs.
      const container = await finalContainer(s.format ?? 'mp4', { ...outputDimensions(doc, s.resolution), fps: fpsOf(doc), bitrate });
      // Findings §7 step 2: the save picker may open first; a cancel abandons the export and leaves this dialog open (D26 default, not from spec).
      // The picker's suggested name is Cutframe's default file name (project title), not Xapp's "xapp-export" (D26 default, not from spec).
      const out = { estimate: estimateBytes(bitrate, whole ? duration : s.end - s.start), suggestedName: defaultFilename({ ...s, format: container }, title) };
      if (!await launchExport({ store: projectStore, doc, title, filename: s.filename, resolution: s.resolution, bitrate, range, format: s.format }, out)) return;
      // The export started: its settings are the last-used ones for an agent export (export/last-used.ts, Author, 14 Nov).
      rememberExport({ resolution: s.resolution, format: s.format ?? 'mp4', filename: s.filename, bitrate: s.bitrate, preset: s.preset, range });
      close();
    } finally { launching = false; }
  };
  return <Dialog title="Export Video" close={close}>
    <div className="export-dialog">
      <fieldset className="export-field"><legend>Preset</legend>
        <select aria-label="Preset" value={s.preset} onChange={e => setS(applyPreset(s, e.target.value as PresetId))}>
          {PRESETS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
        <small data-testid="preset-subtitle">{presetSubtitle(s.preset, doc.fps)}</small>
      </fieldset>
      <fieldset className="export-field"><legend>Resolution</legend>
        <select aria-label="Resolution" value={s.resolution} onChange={e => setS(setResolution(s, e.target.value as Resolution))}>
          {RESOLUTIONS.map(r => <option key={r} value={r}>{r === 'original' ? `Original (${dims(outputDimensions(doc, r))})` : RESOLUTION_NAMES[r]}</option>)}
        </select>
        <small data-testid="resolution-subtitle">{resolutionSubtitle(doc, s.resolution)}</small>
      </fieldset>
      <fieldset className="export-field"><legend>Bitrate (Mbps)</legend>
        <div className="export-bitrate">
          <input type="number" aria-label="Bitrate (Mbps)" min={MIN_BITRATE} max={cap} step={1} value={s.bitrate} onChange={e => setS(setBitrate(s, e.target.valueAsNumber))} />
          <input type="range" aria-label="Bitrate slider" min={MIN_BITRATE} max={cap} step={1} value={s.bitrate} onChange={e => setS(setBitrate(s, e.target.valueAsNumber))} />
        </div>
        <div className="export-ends"><small>{BITRATE_LABELS.low}</small><small>{BITRATE_LABELS.high}</small></div>
      </fieldset>
      <fieldset className="export-field"><legend>Format</legend>
        <select aria-label="Format" value={s.format ?? 'mp4'} onChange={e => setS({ ...s, format: e.target.value as ExportFormat })}>
          {(['mp4', 'webm'] as const).map(f => <option key={f} value={f}>{FORMAT_LABELS[f].name}</option>)}
        </select>
        <small data-testid="format-note">{format.note}</small>
      </fieldset>
      <label className="export-field">Filename (optional)
        <input aria-label="Filename" /* D26 default, not from §46.15: the placeholder is the name an empty field gets (project title + .mp4, or .webm). */
        placeholder={defaultFilename({ filename: '', format: s.format }, title)} value={s.filename} onChange={e => setS({ ...s, filename: e.target.value })} />
      </label>
      <fieldset className="export-field"><legend>Time Range</legend>
        <div className="export-range">
          <input type="range" aria-label="Range start" min={0} max={duration} step={RANGE_STEP} value={s.start}
            onChange={e => setS(setStart(s, e.target.valueAsNumber))} onKeyDown={keys(t => setS(setStart(s, t)), s.start)} />
          <input type="range" aria-label="Range end" min={0} max={duration} step={RANGE_STEP} value={s.end}
            onChange={e => setS(setEnd(s, e.target.valueAsNumber, duration))} onKeyDown={keys(t => setS(setEnd(s, t, duration)), s.end)} />
        </div>
        <div className="export-ends"><small data-testid="range-start">{clock(s.start)}</small><small data-testid="range-length">{whole ? 'Full duration' : clock(s.end - s.start)}</small><small data-testid="range-end">{clock(s.end)}</small></div>
      </fieldset>
    </div>
    <div className="dialog-actions export-footer">
      <span data-testid="export-estimate">{format.name} · {estimateLabel(s)}</span>
      <button onClick={close}>Cancel</button><button className="primary" onClick={() => void run()}>Export</button>
    </div>
  </Dialog>;
}
