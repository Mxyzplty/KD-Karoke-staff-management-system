// SPDX-License-Identifier: AGPL-3.0-only
// T20 rows 38 and 39: draws a card row (chat/interact.ts): one radio button or checkbox per option, then the submit buttons. It
// holds only the picks and the typed trims; every rule is in interact.ts and the controller. All it draws comes from the row, so
// a reloaded chat draws the same card, also when a thumbnail's address no longer answers.
import { useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { formatDuration, usePoster } from '../media-ui';
import { loadFont, loadUserFonts, resolveFont } from '../text/fonts';
import type { ResolvedFont } from '../text/fonts';
import { quoteFamilies } from '../text/style';
import { choiceOf, clampTrim, counter } from './interact';
import type { CardMedia, CardOption, CardPick, CardRow, CardView, Trim } from './interact';

const SUBMIT: Record<CardRow['type'], string> = { fonts: 'Use font', clips: 'Use selected', choice: 'Choose' };
const seconds = (n: number) => String(Math.round(n * 100) / 100);
const typedNumber = (text: string) => text.trim() === '' ? NaN : Number(text);

export function Card({ card, view, answer }: { card: CardRow; view: CardView; answer: (pick: CardPick) => void }) {
  const [picked, setPicked] = useState<string[]>([]), [typed, setTyped] = useState<Record<string, { start: string; end: string }>>({});
  const id = useId(), given = view.answer, clips = card.type === 'clips', multiple = card.mode === 'multiple', selected = given?.selected ?? picked;
  // The range a clip is used with. The fields keep what is typed; the range line below them shows what it gives.
  const trimOf = (option: CardOption): Trim => {
    const fields = typed[option.id];
    return given?.trims?.[option.id] ?? clampTrim(option.media!, fields && { start: typedNumber(fields.start), end: typedNumber(fields.end) });
  };
  const toggle = (optionId: string) => setPicked(multiple ? picked.includes(optionId) ? picked.filter(p => p !== optionId) : [...picked, optionId] : [optionId]);
  const submit = () => answer({
    action: clips ? 'use_selected' : 'choose', selected: picked,
    ...(card.allowTrim ? { trims: Object.fromEntries(card.options.filter(o => picked.includes(o.id)).map(o => [o.id, trimOf(o)])) } : {}),
  });
  const trimField = (option: CardOption, edge: 'start' | 'end') => {
    const own = trimOf(option), fields = typed[option.id] ?? { start: seconds(own.start), end: seconds(own.end) };
    return <input type="number" min={0} max={option.media!.durationMs === null ? undefined : option.media!.durationMs / 1000} step="any" style={{ width: '5.5rem' }}
      aria-label={`${edge === 'start' ? 'Start' : 'End'} of ${option.label} in seconds`} value={fields[edge]} onChange={e => setTyped({ ...typed, [option.id]: { ...fields, [edge]: e.target.value } })} />;
  };
  return <fieldset disabled={given !== null || view.busy} style={{ minWidth: 0 }}>
    <legend>{card.prompt}</legend>
    <ul className="stock-grid" style={clips ? { display: 'flex', overflowX: 'auto' } : undefined}>{card.options.map(option => {
      const about = `${id}-${option.id}`, trim = option.media && trimOf(option);
      return <li key={option.id} style={clips ? { flex: '0 0 170px' } : undefined}>
        <label>
          {option.media && <ClipPicture media={option.media} />}
          {card.type === 'fonts' && <FontSample postScriptName={option.postScriptName!} text={card.sampleText ?? option.family!} />}
          <input type={multiple ? 'checkbox' : 'radio'} name={id} aria-label={option.label} aria-describedby={about} checked={selected.includes(option.id)} onChange={() => toggle(option.id)} /> {option.label}
        </label>
        {card.allowTrim && !given && picked.includes(option.id) && <div className="row">{trimField(option, 'start')}{trimField(option, 'end')}</div>}
        <small id={about}>{trim && <span>{seconds(trim.start)} – {seconds(trim.end)} s</span>} {option.reason ?? option.detail}</small>
      </li>;
    })}</ul>
    {given ? <p>Your choice: {choiceOf(card, given)}</p> : <div className="row">
      <span aria-live="polite">{counter(picked.length)}</span>
      <button type="button" disabled={!view.canSubmit || !picked.length} onClick={submit}>{SUBMIT[card.type]}</button>
      {clips && <button type="button" disabled={!view.canSubmit} onClick={() => answer({ action: 'ai_picks', selected: [] })}>AI picks</button>}
      {clips && <button type="button" disabled={!view.canSubmit} onClick={() => answer({ action: 'skip', selected: [] })}>Skip</button>}
    </div>}
    {view.busy && <p role="status" className="hint">Adding the clips to the project…</p>}
    {view.error !== null && <p role="alert" className="error">{view.error}</p>}
  </fieldset>;
}

/** A clip's picture with its source's duration. A picture that is missing or no longer loads leaves the type's sign. */
function ClipPicture({ media }: { media: CardMedia }) {
  const [broken, setBroken] = useState(false), duration = media.durationMs === null ? null : formatDuration(media.durationMs);
  const sign = <Sign type={media.type} />;
  return <span className="stock-tile" style={{ display: 'block' }}>
    {media.posterId !== undefined ? <Poster assetId={media.posterId} sign={sign} /> : media.thumbnailUrl && !broken ? <img src={media.thumbnailUrl} alt="" onError={() => setBroken(true)} /> : sign}
    {duration !== null && <span className="badge duration" aria-label={`Duration ${duration}`}>{duration}</span>}
  </span>;
}
function Poster({ assetId, sign }: { assetId: string; sign: ReactNode }) {
  const url = usePoster(assetId, 0);
  return url ? <img src={url} alt="" /> : sign;
}
const Sign = ({ type }: { type: CardMedia['type'] }) =>
  <span aria-hidden="true" style={{ display: 'grid', placeItems: 'center', height: 100 }}>{type === 'audio' ? '♫' : type === 'image' ? '▧' : '▷'}</span>;

/** The sample text in the option's own font. A font that does not load is named, and its option can still be chosen. */
function FontSample({ postScriptName, text }: { postScriptName: string; text: string }) {
  const [font, setFont] = useState<ResolvedFont | null>(null), [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        // An uploaded font is known only once this browser's own fonts are read.
        await loadUserFonts();
        const found = resolveFont(postScriptName);
        if (found) await loadFont(found, text);
        if (alive) { setFont(found); setFailed(!found); }
      } catch { if (alive) setFailed(true); }
    })();
    return () => { alive = false; };
  }, [postScriptName, text]);
  return <>
    <span data-ready={font !== null} style={{ display: 'block', fontSize: '1.5rem', maxHeight: '4.5em', overflow: 'hidden', overflowWrap: 'anywhere', ...(font ? { fontFamily: quoteFamilies(`${font.variant.face}, ${font.entry.family}`), fontWeight: font.variant.weight, fontStyle: font.variant.italic ? 'italic' : 'normal' } : {}) }}>{text}</span>
    {failed && <small className="hint">This font could not be loaded, so the sample shows another one.</small>}
  </>;
}
