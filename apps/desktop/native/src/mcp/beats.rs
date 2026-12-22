//! `detect_beats`: the musical beats in the audio a clip plays, from the cached
//! waveform. Read-only; the marker half is `mark_beats` (`main/state/hybrids.ts`).
use std::path::Path;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::tools::{heard_peaks, PeaksSource};
use super::wire::{McpToolError, ToolResult};
use crate::jobs::waveform;
use crate::napi_backend::Backend;

const MIN_BPM: f64 = 60.0;
const MAX_BPM: f64 = 200.0;
/// Where an ambiguous rhythm (every pulse also repeats at half and double the
/// tempo) settles.
const PREFERRED_BPM: f64 = 120.0;
/// Shortest played source that can establish a tempo, µs.
const MIN_SPAN_US: i64 = 3_000_000;
/// Autocorrelation of the onset curve at the beat period, relative to lag 0,
/// below which nothing repeats and no beat is reported.
const MIN_PERIODICITY: f64 = 0.1;
/// How strongly the tracker prefers even spacing over a louder onset nearby.
const TIGHTNESS: f64 = 100.0;
/// Onset ceiling, dB, so one attack out of silence does not outweigh the rest.
const MAX_RISE_DB: f64 = 24.0;

#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct DetectBeatsArgs {
    /// Target Audio layer id, or a VideoClip read through its linked Audio layer.
    layer_id: String,
    /// Injected by the TS host, as for `DetectPausesArgs`.
    #[serde(default)]
    #[schemars(skip)]
    layer: Option<crate::state::Layer>,
    #[serde(default)]
    #[schemars(skip)]
    media: Option<crate::state::MediaItem>,
    #[serde(default)]
    #[schemars(skip)]
    peaks_path: Option<String>,
    #[serde(default)]
    #[schemars(skip)]
    start_waveform_job: bool,
}

#[derive(Debug, Serialize)]
struct DetectBeatsResult {
    /// Timeline tempo, `None` when no steady beat was found.
    bpm: Option<f64>,
    beats_t_us: Vec<i64>,
    peaks_source: PeaksSource,
}

pub(super) async fn detect_beats(
    b: &Backend,
    args: DetectBeatsArgs,
) -> Result<ToolResult, McpToolError> {
    let heard = heard_peaks(
        b,
        &args.layer_id,
        args.layer.as_ref(),
        args.media.as_ref(),
        args.peaks_path.as_deref(),
        args.start_waveform_job,
    )?;
    let (path, from, to) = (heard.path.clone(), heard.src_in_us, heard.src_out_us);
    let sources = tokio::task::spawn_blocking(move || beats_in_file(&path, from, to))
        .await
        .map_err(|e| McpToolError::internal_error(format!("beat detection task: {e}"), None))?
        .map_err(|e| McpToolError::internal_error(format!("read peaks: {e:#}"), None))?;
    let beats_t_us: Vec<i64> = sources
        .into_iter()
        .map(|src| heard.timeline_us(src))
        .filter(|t| (heard.layer.t_start_us..heard.layer.t_end_us).contains(t))
        .collect();
    let bpm = match beats_t_us.as_slice() {
        [first, .., last] => {
            let bpm = 60e6 * (beats_t_us.len() - 1) as f64 / (last - first) as f64;
            Some((bpm * 10.0).round() / 10.0)
        }
        _ => None,
    };
    ToolResult::json(&DetectBeatsResult {
        bpm,
        beats_t_us,
        peaks_source: heard.source,
    })
}

/// Beat times in source µs inside `[from_us, to_us)`.
fn beats_in_file(path: &Path, from_us: i64, to_us: i64) -> anyhow::Result<Vec<i64>> {
    if to_us - from_us < MIN_SPAN_US {
        return Ok(Vec::new());
    }
    let header = waveform::read_header(path)?;
    let (level_idx, level) = header.level_near_100hz();
    let scale = level.frames_per_peak as i128 * 1_000_000;
    let rate = header.sample_rate as i128;
    let index = |us: i64| ((us.max(0) as i128 * rate / scale) as u32).min(level.peak_count);
    let (first, last) = (index(from_us), index(to_us));
    let fps = level.peaks_per_second(header.sample_rate);
    // Audio around the window, so its first and last onsets are measured
    // against what the source holds there rather than against silence.
    let context = fps.ceil() as u32;
    let start = first.saturating_sub(context);
    let count = last.saturating_add(context) - start;
    let mut energy: Vec<f64> = Vec::new();
    for channel in 0..header.channels as usize {
        let range = waveform::read_range(path, level_idx, channel, start, count)?;
        energy.resize(range.rms.len(), 0.0);
        for (slot, rms) in energy.iter_mut().zip(range.rms) {
            *slot += (waveform::dequantize_rms(rms) as f64).powi(2);
        }
    }
    let onsets = onset_curve(&energy, fps);
    let lo = ((first - start) as usize).min(onsets.len());
    let hi = ((last - start) as usize).min(onsets.len());
    Ok(track_beats(&onsets[lo..hi], fps)
        .into_iter()
        .map(|i| ((first as i128 + i as i128) * scale / rate) as i64)
        .collect())
}

/// Rise in level at each frame, dB: the 25 ms from it against the 50 ms before.
// ponytail: broadband, because the waveform cache holds no spectrum. A beat
// carried only by bass under a loud sustained pad is missed; per-band energies
// in the peaks file would be the upgrade.
fn onset_curve(energy: &[f64], fps: f64) -> Vec<f64> {
    let frames = |seconds: f64| ((seconds * fps).round() as usize).max(1);
    let (after, before) = (frames(0.025), frames(0.050));
    let mut sum = vec![0.0; energy.len() + 1];
    for (i, e) in energy.iter().enumerate() {
        sum[i + 1] = sum[i] + e;
    }
    // What lies 20 dB under the average level counts as silence, so hiss coming
    // in is no onset. The constant keeps digital silence finite.
    let floor = 0.01 * sum[energy.len()] / energy.len().max(1) as f64 + 1e-9;
    let db = |from: usize, to: usize| {
        let mean = (sum[to] - sum[from]) / (to - from).max(1) as f64;
        10.0 * (mean + floor).log10()
    };
    (0..energy.len())
        .map(|i| {
            let rise = db(i, (i + after).min(energy.len())) - db(i.saturating_sub(before), i);
            rise.clamp(0.0, MAX_RISE_DB)
        })
        .collect()
}

/// Ellis' dynamic-programming beat tracker ("Beat Tracking by Dynamic
/// Programming", 2007): one tempo from the onset curve's autocorrelation, then
/// the evenly spaced chain of frames that collects the most onset.
// ponytail: one tempo per clip. Gradual drift is followed, a tempo change is
// not; split the clip there, or estimate the period per window.
fn track_beats(onsets: &[f64], fps: f64) -> Vec<usize> {
    let n = onsets.len();
    let (min_lag, max_lag) = (
        (fps * 60.0 / MAX_BPM).floor() as usize,
        (fps * 60.0 / MIN_BPM).ceil() as usize,
    );
    if min_lag < 2 || n < 2 * max_lag {
        return Vec::new();
    }
    let mean = onsets.iter().sum::<f64>() / n as f64;
    let centred: Vec<f64> = onsets.iter().map(|o| o - mean).collect();
    let correlation = |lag: usize| {
        centred[lag..]
            .iter()
            .zip(&centred)
            .map(|(a, b)| a * b)
            .sum::<f64>()
            / (n - lag) as f64
    };
    let variance = correlation(0);
    if variance < 1e-9 {
        return Vec::new();
    }
    let weight = |lag: usize| {
        let octaves = (fps * 60.0 / lag as f64 / PREFERRED_BPM).log2();
        (-0.5 * octaves * octaves).exp()
    };
    let Some((period, periodicity)) = (min_lag..=max_lag)
        .map(|lag| {
            // A period between two frames splits its peak over both, which
            // would favour the half tempo, whose double period may not.
            let peak = correlation(lag - 1).max(correlation(lag + 1));
            (lag, (correlation(lag) + peak) / (2.0 * variance))
        })
        .max_by(|a, b| (a.1 * weight(a.0)).total_cmp(&(b.1 * weight(b.0))))
    else {
        return Vec::new();
    };
    if periodicity < MIN_PERIODICITY {
        return Vec::new();
    }

    let deviation = variance.sqrt();
    let spacing_cost: Vec<f64> = (0..=2 * period)
        .map(|gap| TIGHTNESS * (gap.max(1) as f64 / period as f64).ln().powi(2))
        .collect();
    let mut score = vec![0.0; n];
    let mut previous: Vec<Option<usize>> = vec![None; n];
    for i in 0..n {
        let best = (period / 2..=2 * period)
            .filter(|&gap| gap <= i)
            .map(|gap| (i - gap, score[i - gap] - spacing_cost[gap]))
            .max_by(|a, b| a.1.total_cmp(&b.1))
            .filter(|(_, total)| *total > 0.0);
        score[i] = onsets[i] / deviation + best.map_or(0.0, |(_, total)| total);
        previous[i] = best.map(|(at, _)| at);
    }
    let mut beats: Vec<usize> = std::iter::successors(
        (n - period..n).max_by(|&a, &b| score[a].total_cmp(&score[b])),
        |&at| previous[at],
    )
    .collect();
    beats.reverse();

    // The chain runs on through a silent intro or a faded end; beats there are
    // extrapolated, so they go. Quiet bars between audible beats are kept.
    let strength = |at: usize| {
        onsets[at.saturating_sub(2)..(at + 3).min(n)]
            .iter()
            .fold(0.0_f64, |a, b| a.max(*b))
    };
    let square = beats.iter().map(|&at| strength(at).powi(2)).sum::<f64>();
    let floor = 0.5 * (square / beats.len() as f64).sqrt();
    let heard = |at: &usize| strength(*at) >= floor;
    match (beats.iter().position(heard), beats.iter().rposition(heard)) {
        (Some(first), Some(last)) if last > first => beats[first..=last].to_vec(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FPS: f64 = 125.0;

    /// Decaying hits at `times` (seconds) over a noise bed.
    fn hits(seconds: f64, times: impl Iterator<Item = f64>, level: f64) -> Vec<f64> {
        let mut noise = 1_u64;
        let mut energy: Vec<f64> = (0..(seconds * FPS) as usize)
            .map(|_| {
                noise = noise
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1);
                1e-4 * (0.5 + (noise >> 33) as f64 / (1_u64 << 31) as f64)
            })
            .collect();
        for t in times {
            let at = (t * FPS).round() as usize;
            for (i, slot) in energy.iter_mut().skip(at).enumerate() {
                *slot += level * (-(i as f64) / (0.06 * FPS)).exp();
            }
        }
        energy
    }

    fn beats_of(energy: &[f64]) -> Vec<f64> {
        track_beats(&onset_curve(energy, FPS), FPS)
            .into_iter()
            .map(|i| i as f64 / FPS)
            .collect()
    }

    /// Every beat found is one that was played, to within a frame of 25 fps
    /// video, and none played between the first and last found is missing.
    fn assert_on_grid(beats: &[f64], offset: f64, period: f64) {
        assert!(beats.len() > 2, "{beats:?}");
        let number = |t: f64| ((t - offset) / period).round();
        for t in beats {
            let played = offset + number(*t) * period;
            assert!((t - played).abs() < 0.04, "{t} is not on the beat {played}");
        }
        for pair in beats.windows(2) {
            assert_eq!(number(pair[1]) - number(pair[0]), 1.0, "{pair:?}");
        }
    }

    #[test]
    fn beats_land_on_the_played_hits_across_tempos() {
        for bpm in [80.0, 100.0, 123.4, 140.0, 165.0] {
            let period = 60.0 / bpm;
            let times = (0..).map(|i| 0.3 + i as f64 * period);
            let energy = hits(30.0, times.take_while(|t| *t < 30.0), 0.1);
            let beats = beats_of(&energy);
            assert_on_grid(&beats, 0.3, period);
            assert_eq!(
                beats.len(),
                ((30.0 - 0.3) / period).ceil() as usize,
                "{bpm}"
            );
        }
    }

    #[test]
    fn a_break_keeps_the_beat_and_a_silent_intro_gets_none() {
        let period = 0.5;
        let times = (0..80)
            .map(|i| 5.0 + i as f64 * period)
            .filter(|t| !(20.0..23.0).contains(t));
        let beats = beats_of(&hits(45.0, times, 0.1));
        assert_on_grid(&beats, 5.0, period);
        assert!(beats[0] >= 4.96, "{}", beats[0]);
        assert!(beats.iter().any(|t| (20.5..22.5).contains(t)));
    }

    #[test]
    fn sound_without_a_pulse_has_no_beats() {
        assert!(beats_of(&vec![0.0; 2000]).is_empty(), "silence");
        assert!(beats_of(&vec![0.1; 2000]).is_empty(), "a held tone");
        assert!(
            beats_of(&hits(30.0, std::iter::empty(), 0.0)).is_empty(),
            "noise"
        );
        assert!(
            beats_of(&hits(0.5, std::iter::empty(), 0.0)).is_empty(),
            "too short"
        );
    }
}
