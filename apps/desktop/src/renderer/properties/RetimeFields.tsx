import { useMediaById, useProjectStore } from '../state/projectStore';
import { useEffect, useRef, useState } from 'react';
import { RotateCcwIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { logEmit, retimeLayers, reverseLayers, setPreservePitch, type LayerSummary } from '../ipc';
import { useLinkOverride } from '../state/linkOverrideStore';
import { AppInput } from '../components/AppInput';
import { AppTimecodeField } from '../components/AppTimecodeField';
import { Button } from '@/components/ui/button';
import { Field } from './Field';
import { approximateTime, exactTime, mapLocal, mapRateAtUs, subtractTime } from '../timeMapping';
import { averageRate, isVariableSpeed, layerContentTiming, layerMap, sourceIn, sourceOut } from '../layerTiming';
import { formatTimecode, parseTimecode } from '../frames';
import { logMutationFailure, refusalText } from '../errors/tryMutate';
import { layerDisplayName } from '../lib/layerName';
import { formatRetimeConflict, liveRefusalContext } from '../errors/formatCommandError';
import { MAX_CURVE_SPEED, MIN_CURVE_SPEED, type RetimeTarget } from '../../shared/timeMapping';

import { planRetime, type RetimeClip } from '../retimePlan';
import { frameGrid } from '../grid';
import { AppIcon } from "@/components/AppIcon";

const variable = (l: LayerSummary) => l.params.kind === 'VideoClip' || l.params.kind === 'Audio';
const CURVE_AT = [0, 0.5, 1] as const;
const CURVE_LABELS = ['retime.curve_start', 'retime.curve_middle', 'retime.curve_end'] as const;
/** The clip's speed at the start, the middle and the end of its content. */
function curveSpeeds(layer: LayerSummary): number[] {
  const map = layerMap(layer.params);
  const span = approximateTime(subtractTime(sourceOut(layer), sourceIn(layer.params)));
  const last = layer.t_end_us - layer.t_start_us - 1;
  return CURVE_AT.map(at => Number(mapRateAtUs(map, Math.min(last, approximateTime(mapLocal(map, exactTime(Math.round(span * at)))))).toFixed(2)));
}

export function RetimeFields({ layer, disabled, onMutated, fpsNum, fpsDen }: {
  layer: LayerSummary; disabled: boolean; onMutated: () => void | Promise<void>;
  fpsNum: number; fpsDen: number;
}) {
  const { t } = useTranslation();
  const summary = useProjectStore(s => s.summary);
  const linksOff = useLinkOverride();
  const media = useMediaById(layer.params.kind === 'ImageOverlay' ? layer.params.media_id : null);
  const animatedImage = (media?.duration_us ?? 0) > 0;
  const supported = ['VideoClip', 'Audio', 'Motif', 'CompositionRef', 'ImageOverlay'].includes(layer.params.kind) && (layer.params.kind !== 'ImageOverlay' || animatedImage);
  // A curve shows its average, to the precision a hand types one.
  const rate = isVariableSpeed(layer.params) ? Number(averageRate(layer).toFixed(2)) : averageRate(layer);
  const duration = (layer.t_end_us - layer.t_start_us) / 1e6;
  const formatDuration = (us: number) => formatTimecode(us, fpsNum, fpsDen);
  const durationEdited = useRef(false);
  const [durationReset, setDurationReset] = useState(0);
  const [rateInput, setRateInput] = useState(rate);
  const [rateOpen, setRateOpen] = useState(false);
  const [rateText, setRateText] = useState(String(rate));
  const rateCancelled = useRef(false);
  const [durationInput, setDurationInput] = useState(() => formatDuration(duration * 1e6));
  const [editing, setEditing] = useState<'Rate' | 'Duration' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reversing, setReversing] = useState(false);
  const [curveDraft, setCurveDraft] = useState<{ at: number; text: string } | null>(null);
  useEffect(() => {
    setRateInput(rate);
    setRateOpen(false);
    setDurationInput(formatDuration(duration * 1e6));
    durationEdited.current = false;
    setEditing(null);
    setCurveDraft(null);
    setError(null);
    // The formatter depends only on the frame rate below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layer.id, layer.t_start_us, rate, duration, fpsNum, fpsDen]);
  if (!supported) return null;
  const hasTiming = (l: LayerSummary) => ['VideoClip', 'Audio', 'Motif', 'CompositionRef'].includes(l.params.kind)
    || (l.params.kind === 'ImageOverlay' && !!summary?.media.some(m => m.id === ('media_id' in l.params ? l.params.media_id : null) && (m.duration_us ?? 0) > 0));
  // A retime carries the link members that sit exactly on the inspected clip
  // (same start, end and speed), the way a trim carries members whose edge
  // shares its time: they stay aligned under either target. The rest of the
  // link and of the selection stays put. `docs/features.md#links`.
  const link = linksOff ? null : Object.values(summary?.compositions ?? {}).flatMap(c => c.links).find(l => l.layer_ids.includes(layer.id));
  const partners = !link || !summary ? [] : Object.values(summary.compositions).flatMap(c => c.tracks.flatMap(track => track.layers)).filter(l =>
    l.id !== layer.id && link.layer_ids.includes(l.id) && hasTiming(l)
    && l.t_start_us === layer.t_start_us && l.t_end_us === layer.t_end_us && JSON.stringify(layerMap(l.params)) === JSON.stringify(layerMap(layer.params)));
  const targetLayers = [layer, ...partners];
  const targets = targetLayers.map(l => l.id);
  const conflictText = (conflict: Record<string, unknown>) => formatRetimeConflict(conflict, liveRefusalContext((key, values) => t(key, values ?? {})));
  const preview = (target: RetimeTarget) => {
    if (!summary) return null;
    const clips: RetimeClip[] = Object.values(summary.compositions).flatMap(c => c.tracks.flatMap(track => track.layers.map(l => ({
      id: l.id, composition_id: c.id, track_id: track.id, t_start_us: l.t_start_us, t_end_us: l.t_end_us,
      grid: frameGrid({ num: c.fps_num, den: c.fps_den }), overlap_class: l.params.kind === 'Audio' ? 'audio' as const : 'visual' as const,
      timing: hasTiming(l) ? layerContentTiming(l) : null, variable: variable(l),
      locked: l.locked || track.locked, ...(l.params.kind === 'CompositionRef' ? { composition_ref: l.params.composition_id } : {}),
    }))));
    return planRetime({ clips, transitions: Object.values(summary.compositions).flatMap(c => c.transitions), layer_ids: targets, target });
  };
  const targetFor = (kind: 'Rate' | 'Duration', value: number): RetimeTarget | null => {
    const units = Math.round(value * 1e6);
    if (!Number.isSafeInteger(units) || units <= 0) return null;
    return kind === 'Rate' ? { kind, value: exactTime(units, 1e6) } : { kind, duration_us: units };
  };
  const durationUs = parseTimecode(durationInput, fpsNum, fpsDen);
  const draftTarget = editing ? targetFor(editing, editing === 'Rate' ? rateInput : (durationUs ?? 0) / 1e6) : null;
  const draft = draftTarget ? preview(draftTarget) : null;
  const previewError = editing && !draftTarget ? t('retime.conflicts.InvalidTarget')
    : draft && !draft.ok ? conflictText(draft.conflict) : null;
  const pitchLayers = targetLayers.filter(l => l.params.kind === 'Audio' || l.params.kind === 'CompositionRef');
  const pitchOn = pitchLayers.filter(l => 'preserve_pitch' in l.params ? l.params.preserve_pitch !== false : true).length;
  const pitchMixed = pitchOn > 0 && pitchOn < pitchLayers.length;
  const commit = (kind: 'Rate' | 'Duration', value: number) => {
    const target = targetFor(kind, value);
    if (target) void apply(target);
    else setError(t('retime.conflicts.InvalidTarget'));
  };
  const resetInputs = () => {
    durationEdited.current = false;
    setRateInput(rate);
    setDurationInput(formatDuration(duration * 1e6));
    setDurationReset(n => n + 1);
    setEditing(null);
  };
  const commitDuration = (us: number | null) => {
    // Merely focusing a field (or cancelling with Escape) must not retime it.
    if (!durationEdited.current) return;
    durationEdited.current = false;
    if (us !== null && formatDuration(us) === formatDuration(duration * 1e6)) {
      setEditing(null);
      return;
    }
    if (us === null || us <= 0) {
      setError(t('retime.conflicts.InvalidTarget'));
      resetInputs();
      return;
    }
    commit('Duration', us / 1e6);
  };
  const apply = async (target: RetimeTarget) => {
    if (disabled || busy) return;
    const plan = preview(target);
    if (plan && !plan.ok) { setError(conflictText(plan.conflict)); resetInputs(); return; }
    setBusy(true); setError(null);
    try {
      await retimeLayers(targets, target);
      setEditing(null);
      await onMutated();
    }
    catch (e) { setError(refusalText(e)); resetInputs(); }
    finally { setBusy(false); }
  };
  const cancelDuration = () => {
    durationEdited.current = false;
    setEditing(null);
    setError(null);
    setDurationInput(formatDuration(duration * 1e6));
  };
  const finishRate = () => {
    if (rateCancelled.current) return;
    setRateOpen(false);
    const value = Number(rateText);
    if (value === rate) { setEditing(null); return; }
    commit('Rate', value);
  };
  const speeds = variable(layer) ? curveSpeeds(layer) : [];
  const finishCurve = () => {
    if (!curveDraft) return;
    const { at, text } = curveDraft;
    setCurveDraft(null);
    const next = speeds.map((speed, i) => i === at ? Number(text) : speed);
    if (next[at] === speeds[at]) return;
    if (next.some(s => !(s >= MIN_CURVE_SPEED && s <= MAX_CURVE_SPEED))) {
      setError(t('retime.curve_range', { min: MIN_CURVE_SPEED, max: MAX_CURVE_SPEED }));
      return;
    }
    // Three equal speeds are a constant one, which every other tool reads.
    void apply(next.every(s => s === next[0]) ? { kind: 'Rate', value: exactTime(Math.round(next[0]! * 1e6), 1e6) }
      : { kind: 'Curve', points: CURVE_AT.map((position, i) => ({ at: position, speed: next[i]! })) });
  };
  const reverse = async () => {
    const media = 'media_id' in layer.params ? layer.params.media_id : null;
    const ids = targetLayers.filter(l => variable(l) && 'media_id' in l.params && l.params.media_id === media).map(l => l.id);
    const clip = layerDisplayName(layer, t);
    const row = { level: 'info', category: { kind: 'Project' }, source: { kind: 'User' }, i18n_args: { clip }, op_id: crypto.randomUUID() } as const;
    setBusy(true); setReversing(true); setError(null);
    void logEmit({ ...row, message: `Reversing ${clip}`, i18n_key: 'log.reverse_started', op_state: { state: 'Started' } });
    try {
      await reverseLayers(ids);
      void logEmit({ ...row, message: `Reversed ${clip}`, i18n_key: 'log.reverse_done', op_state: { state: 'Ok' } });
      await onMutated();
    } catch (e) { setError(refusalText(e)); logMutationFailure(e, 'reverse_layers', row.op_id); }
    finally { setBusy(false); setReversing(false); }
  };
  return <>
    <div className="prop-retime-row">
      <Field as="div" label={t('retime.title')} hint={t('retime.hint')}>
        <AppTimecodeField
          key={durationReset} valueUs={duration * 1e6} fpsNum={fpsNum} fpsDen={fpsDen}
          ariaLabel={t('retime.duration')} disabled={disabled || busy} invalid={editing === 'Duration' && !!previewError}
          onValueChange={us => {
            durationEdited.current = true;
            setError(null); setEditing('Duration'); setDurationInput(formatDuration(us));
          }}
          onCommit={commitDuration} onCancel={cancelDuration}
        />
        <div className="prop-retime-multiplier" title={t('retime.rate')}>
          {rateOpen ? <>
            <AppInput value={rateText} mono autoFocus inputMode="decimal" ariaLabel={t('retime.rate')}
              disabled={disabled || busy} invalid={editing === 'Rate' && !!previewError}
              onFocus={event => event.currentTarget.select()}
              onValueChange={value => { setRateText(value); setRateInput(Number(value)); setEditing('Rate'); setError(null); }}
              onBlur={finishRate}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
              onCancel={() => {
                rateCancelled.current = true;
                setRateOpen(false); setRateInput(rate); setEditing(null); setError(null);
              }} />
            <span className="prop-retime-multiplier-suffix" aria-hidden="true">×</span>
          </> : <Button size="xs" variant="ghost" className="prop-retime-rate-readout"
            aria-label={t('retime.rate')} disabled={disabled || busy}
            onClick={() => {
              rateCancelled.current = false;
              setRateText(String(rate)); setRateInput(rate); setError(null); setRateOpen(true);
            }}>
            {rate.toLocaleString('en-US', { useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 8 })}×
          </Button>}
        </div>
        <Button size="icon-xs" variant="ghost" aria-label={t('retime.reset')} title={t('retime.reset')}
          disabled={disabled || busy}
          onClick={() => void apply({ kind: 'Rate', value: { num: 1, den: 1 } })}>
          <AppIcon icon={RotateCcwIcon} size="body" aria-hidden="true" />
        </Button>
      </Field>
    </div>
    {variable(layer) ? <><div className="prop-retime-row">
      <Field as="div" label={t('retime.curve')} hint={t('retime.curve_hint')}>
        {speeds.map((speed, at) => <div key={at} className="prop-retime-multiplier" title={t(CURVE_LABELS[at]!)}>
          <AppInput value={curveDraft?.at === at ? curveDraft.text : speed.toFixed(2)} mono inputMode="decimal"
            ariaLabel={t(CURVE_LABELS[at]!)} disabled={disabled || busy}
            onFocus={event => event.currentTarget.select()}
            onValueChange={text => { setCurveDraft({ at, text }); setError(null); }}
            onBlur={finishCurve}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
            onCancel={() => { setCurveDraft(null); setError(null); }} />
          <span className="prop-retime-multiplier-suffix" aria-hidden="true">×</span>
        </div>)}
      </Field>
    </div>
    <Field as="div" label={t('retime.direction')} hint={t('retime.reverse_hint')}>
      <Button size="xs" variant="outline" aria-busy={reversing} disabled={disabled || busy} onClick={() => void reverse()}>
        {t(reversing ? 'retime.reversing' : 'retime.reverse')}
      </Button>
    </Field></> : null}
    {pitchLayers.length > 0 ? <label className="prop-hint prop-retime-checkbox">
      <input type="checkbox" checked={pitchOn === pitchLayers.length} disabled={disabled || busy}
        ref={input => { if (input) input.indeterminate = pitchMixed; }}
        aria-checked={pitchMixed ? 'mixed' : pitchOn === pitchLayers.length}
        onChange={e => {
          const preserve = pitchMixed || e.target.checked;
          setBusy(true); setError(null);
          void setPreservePitch(pitchLayers.map(l => l.id), preserve).then(onMutated).catch(e => setError(refusalText(e))).finally(() => setBusy(false));
        }} />
      <span>{t('retime.pitch')}</span>
    </label> : null}
    {(error || previewError) && <p role="alert" className="prop-hint">{error || previewError}</p>}
  </>;
}
