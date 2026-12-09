// SPDX-License-Identifier: AGPL-3.0-only
// The Export dialog (findings §7 "Export dialog", part 3 §46.15; T16 plan W3). The rules (presets, caps, clamps, re-match,
// estimate, range) are export/settings.ts; this file lays them out and starts the export through startExport.
import { useState } from 'react';
import type { KeyboardEvent } from 'react';
import { projectStore } from '../store/database';
import type { ProjectDocument } from '../store/model';
import { awaitExport, startExport } from '../export';
import {
  MIN_BITRATE, PRESETS, RESOLUTIONS, RANGE_STEP, applyPreset, bitrateCap, defaultFilename, defaultSettings, estimateLabel, isWholeRange,
  outputDimensions, rangeKeyDelta, setBitrate, setEnd, setResolution, setStart,
} from '../export/settings';
import type { ExportSettings, PresetId, Resolution } from '../export/settings';
import { Dialog, notify } from '../ui';

export const RESOLUTION_NAMES: Record<Resolution, string> = { '4k': '4K', '1440p': '1440p', original: 'Original', '1080p': '1080p', '720p': '720p', '480p': '480p' };
/** Third part of a preset's subtitle. YouTube Shorts has none: Xapp's "60fps ready" is cosmetic (the output follows the timeline's
 *  fps), so it is shown only when the timeline is 60 fps (Lane C ruling). */
export const PRESET_NOTES: Record<PresetId, string> = {
  instagram: 'Optimized for social', 'youtube-shorts': '', 'high-quality': 'Maximum fidelity',
  balanced: 'Quality & size', 'small-file': 'Fast uploads', custom: 'Your own settings',
};
export const BITRATE_LABELS = { low: 'Smaller file', high: 'Higher quality' } as const;
export const FORMAT_LABEL = { name: 'MP4', note: 'H.264 · Best compatibility' } as const;

const dims = (d: { width: number; height: number }) => `${d.width}×${d.height}`;
/** m:ss.d (the range readout, findings l.118). */
export function clock(seconds: number): string {
  const t = Math.round(seconds * 10), m = Math.floor(t / 600), s = (t % 600) / 10;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}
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

export function ExportDialog({ doc, title, close }: { doc: ProjectDocument; title: string; close: () => void }) {
  const duration = doc.duration / 1000, [s, setS] = useState<ExportSettings>(() => defaultSettings(duration));
  const whole = isWholeRange(s, duration), cap = bitrateCap(s.resolution);
  const keys = (move: (t: number) => void, at: number) => (e: KeyboardEvent) => {
    const delta = rangeKeyDelta(e.key);
    if (delta) { e.preventDefault(); move(at + delta); }
  };
  const run = () => {
    const range = whole ? undefined : { startS: s.start, endS: s.end };
    const id = startExport({ store: projectStore, doc, title, filename: s.filename, resolution: s.resolution, bitrate: s.bitrate * 1_000_000, range });
    close();
    notify('Export started.');
    void awaitExport(id).then(st => {
      if (st.status === 'completed' && st.downloadUrl && st.result) {
        const a = document.createElement('a'); a.href = st.downloadUrl; a.download = st.result.filename; a.click();
        notify(`Export finished: ${st.result.filename}`);
      } else if (st.error) notify(`Export failed: ${st.error.message}`);
    });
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
        <select aria-label="Format" value="mp4" onChange={() => undefined}><option value="mp4">{FORMAT_LABEL.name}</option></select>
        <small>{FORMAT_LABEL.note}</small>
      </fieldset>
      <label className="export-field">Filename (optional)
        <input aria-label="Filename" /* D26 default, not from §46.15: the placeholder is the name an empty field gets (project title + .mp4). */
        placeholder={defaultFilename({ filename: '' }, title)} value={s.filename} onChange={e => setS({ ...s, filename: e.target.value })} />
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
      <span data-testid="export-estimate">{FORMAT_LABEL.name} · {estimateLabel(s)}</span>
      <button onClick={close}>Cancel</button><button className="primary" onClick={run}>Export</button>
    </div>
  </Dialog>;
}
