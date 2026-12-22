//! Sound of a variable-speed clip (ADR 0201). ffmpeg stretches at one rate per
//! filter graph, so a speed that moves is rendered here, sample positions read
//! straight off the clip's own time map: the picture and the sound cannot drift
//! apart however long the ramp.
use super::conform_reader::ConformReader;
use super::fx::Cancellation;
use super::mix::us_to_frame;
use super::retime::{digest, write_blocks};
use crate::state::timing::TimingFields;
use anyhow::Result;
use std::path::{Path, PathBuf};

const RATE: f64 = 48_000.0;

/// Render `duration_us` of the clip into a cached `.vconf` in `dir`.
pub(super) async fn render(
    source: &Path,
    timing: &TimingFields,
    src_in_us: i64,
    duration_us: i64,
    dir: &Path,
    cancel: &Cancellation,
) -> Result<PathBuf> {
    let origin = timing.content_time(src_in_us, 0.0);
    let pitch = timing.preserve_pitch != Some(false);
    let key = digest(&(
        "varispeed",
        1,
        source,
        timing.curve(),
        origin,
        duration_us,
        pitch,
    ))?;
    let dest = dir.join(format!("retime-{key}.vconf"));
    if crate::cache::cached_ok(&dest) {
        crate::cache::touch_if_stale(&dest);
        return Ok(dest);
    }
    let (source, timing, target, cancel) = (
        source.to_path_buf(),
        timing.clone(),
        dest.clone(),
        cancel.clone(),
    );
    tokio::task::spawn_blocking(move || -> Result<()> {
        let mut reader = ConformReader::open(&source)?;
        let channels = reader.header.channels;
        let at = |out: f64| timing.content_time(src_in_us, out * 1e6 / RATE) * RATE / 1e6;
        let frames = us_to_frame(duration_us).max(0);
        if pitch {
            let mut voice = Overlap::new(channels as usize);
            write_blocks(&target, channels, frames, &cancel, |_, n| {
                voice.block(&mut reader, &at, n)
            })
        } else {
            let kernel = kernel();
            write_blocks(&target, channels, frames, &cancel, |start, n| {
                resample(&mut reader, &kernel, &at, start, n)
            })
        }
    })
    .await??;
    crate::cache::notify_resource_cache_write();
    Ok(dest)
}

/// Zero crossings of the sinc kept either side, and table steps between two.
const LOBES: usize = 16;
const STEPS: usize = 256;

/// Half of a Hann-windowed sinc, `STEPS` entries per zero crossing.
fn kernel() -> Vec<f32> {
    use std::f64::consts::PI;
    (0..=LOBES * STEPS)
        .map(|i| {
            let x = i as f64 / STEPS as f64;
            let sinc = if i == 0 {
                1.0
            } else {
                (PI * x).sin() / (PI * x)
            };
            (sinc * 0.5 * (1.0 + (PI * x / LOBES as f64).cos())) as f32
        })
        .collect()
}

/// Pitch follows speed: read the source at the map's positions. Above normal
/// speed the kernel widens, which low-passes what would otherwise alias.
fn resample(
    reader: &mut ConformReader,
    kernel: &[f32],
    at: &impl Fn(f64) -> f64,
    start: i64,
    n: usize,
) -> Result<Vec<f32>> {
    let ch = reader.header.channels as usize;
    let positions: Vec<f64> = (0..=n).map(|i| at((start + i as i64) as f64)).collect();
    let widest = positions
        .windows(2)
        .map(|w| w[1] - w[0])
        .fold(1.0, f64::max);
    let margin = (LOBES as f64 * widest).ceil() as i64 + 1;
    let first = positions[0].floor() as i64 - margin;
    let count = (positions[n].ceil() as i64 + margin - first) as usize;
    let input = reader.read_frames(first, count)?;
    let mut out = vec![0.0f32; n * ch];
    for i in 0..n {
        let scale = (positions[i + 1] - positions[i]).max(1.0);
        let center = positions[i] - first as f64;
        let reach = LOBES as f64 * scale;
        let (lo, hi) = (
            (center - reach).ceil() as usize,
            (center + reach).floor() as usize,
        );
        let mut sum = 0.0;
        for frame in lo..=hi.min(count - 1) {
            let x = (frame as f64 - center).abs() / scale * STEPS as f64;
            let w = kernel[(x.round() as usize).min(kernel.len() - 1)];
            sum += w;
            for c in 0..ch {
                out[i * ch + c] += input[frame * ch + c] * w;
            }
        }
        for c in 0..ch {
            out[i * ch + c] /= sum;
        }
    }
    Ok(out)
}

/// 40 ms grains, half overlapping, each moved up to 10 ms from where the map
/// puts it: long enough for a low voice's period, short enough that speech
/// keeps its attacks.
const GRAIN: usize = 1920;
const HOP: usize = GRAIN / 2;
const SEARCH: i64 = 480;
/// The coarse search reads every fourth sample, then one pass refines it.
const COARSE: usize = 4;

/// Pitch kept: overlap-add of source grains, each slid to where it best
/// continues the one before (WSOLA, the method of ffmpeg's `atempo`).
struct Overlap {
    channels: usize,
    /// Rendered frames not handed out yet, then the open half of the last grain.
    ready: Vec<f32>,
    tail: Vec<f32>,
    /// The next grain's place in the output, in hops; the first one opens
    /// before the clip so its first sample is already at full level.
    hop: i64,
    /// Where the last grain, played on, would continue in the source.
    follows: Option<i64>,
}

impl Overlap {
    fn new(channels: usize) -> Self {
        Self {
            channels,
            ready: Vec::new(),
            tail: vec![0.0; HOP * channels],
            hop: -1,
            follows: None,
        }
    }

    fn block(
        &mut self,
        reader: &mut ConformReader,
        at: &impl Fn(f64) -> f64,
        n: usize,
    ) -> Result<Vec<f32>> {
        while self.ready.len() < n * self.channels {
            self.grain(reader, at)?;
        }
        Ok(self.ready.drain(..n * self.channels).collect())
    }

    fn grain(&mut self, reader: &mut ConformReader, at: &impl Fn(f64) -> f64) -> Result<()> {
        let ch = self.channels;
        let target = at((self.hop * HOP as i64) as f64).round() as i64;
        let place = match self.follows {
            // Normal speed: the grain already continues the last one.
            Some(next) if next == target => target,
            Some(next) => {
                let wanted = mono(&reader.read_frames(next, HOP)?, ch);
                let around = reader.read_frames(target - SEARCH, HOP + 2 * SEARCH as usize)?;
                target - SEARCH + best_match(&wanted, &mono(&around, ch)) as i64
            }
            None => target,
        };
        let grain = reader.read_frames(place, GRAIN)?;
        let fade = |i: usize| {
            let x = std::f32::consts::PI * (i as f32 + 0.5) / HOP as f32;
            0.5 - 0.5 * x.cos()
        };
        let opened = self.hop >= 0;
        for i in 0..HOP {
            for c in 0..ch {
                let s = i * ch + c;
                if opened {
                    self.ready.push(self.tail[s] + grain[s] * fade(i));
                }
                self.tail[s] = grain[HOP * ch + s] * (1.0 - fade(i));
            }
        }
        self.follows = Some(place + HOP as i64);
        self.hop += 1;
        Ok(())
    }
}

fn mono(frames: &[f32], channels: usize) -> Vec<f32> {
    frames
        .chunks_exact(channels)
        .map(|f| f.iter().sum())
        .collect()
}

/// The offset in `around` where `wanted` correlates best, by level-free
/// correlation; the middle one (the map's own place) when nothing does.
fn best_match(wanted: &[f32], around: &[f32]) -> usize {
    let score = |offset: usize, step: usize| {
        let (mut dot, mut energy) = (0.0f64, 1e-9f64);
        for i in (0..wanted.len()).step_by(step) {
            let v = around[offset + i] as f64;
            dot += wanted[i] as f64 * v;
            energy += v * v;
        }
        dot / energy.sqrt()
    };
    let middle = (around.len() - wanted.len()) / 2;
    let pick = |offsets: &mut dyn Iterator<Item = usize>, from: usize, step: usize| {
        offsets
            .fold((from, score(from, step)), |best, o| {
                let s = score(o, step);
                if s > best.1 {
                    (o, s)
                } else {
                    best
                }
            })
            .0
    };
    let last = around.len() - wanted.len();
    let near = pick(&mut (0..=last).step_by(COARSE), middle, COARSE);
    pick(
        &mut (near.saturating_sub(COARSE)..=(near + COARSE).min(last)),
        near,
        1,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::conform_reader::write_vconf;

    /// 1x for the first second of the clip, 3x after it.
    fn ramp(pitch: bool) -> TimingFields {
        serde_json::from_value(serde_json::json!({
            "preserve_pitch": pitch,
            "time_map": { "kind": "Curve", "offset_us": 0, "knots": [
                { "t_us": 0, "c_us": 0 }, { "t_us": 1_000_000, "c_us": 1_000_000 },
                { "t_us": 2_000_000, "c_us": 4_000_000 },
            ] },
        }))
        .unwrap()
    }

    fn hertz(pcm: &[f32]) -> f64 {
        let ups = pcm.windows(2).filter(|w| w[0] <= 0.0 && w[1] > 0.0).count();
        ups as f64 * RATE / pcm.len() as f64
    }

    async fn play(source: &Path, timing: &TimingFields, dir: &Path) -> Vec<f32> {
        let path = render(source, timing, 0, 2_000_000, dir, &None)
            .await
            .unwrap();
        let mut reader = ConformReader::open(&path).unwrap();
        assert_eq!(reader.header.frame_count, 96_000);
        reader.read_frames(0, 96_000).unwrap()
    }

    #[tokio::test]
    async fn a_ramp_keeps_the_pitch_or_carries_it_with_the_speed() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("tone.vconf");
        let tone: Vec<f32> = (0..240_000)
            .map(|i| (i as f64 * 440.0 * std::f64::consts::TAU / RATE).sin() as f32 * 0.2)
            .collect();
        write_vconf(&source, 1, &tone);
        for (pitch, fast) in [(true, 440.0), (false, 1320.0)] {
            let pcm = play(&source, &ramp(pitch), dir.path()).await;
            let (slow, quick) = (hertz(&pcm[4_800..43_200]), hertz(&pcm[52_800..91_200]));
            assert!((slow - 440.0).abs() < 5.0, "pitch {pitch}: {slow} Hz at 1x");
            assert!(
                (quick - fast).abs() < 15.0,
                "pitch {pitch}: {quick} Hz at 3x"
            );
            let loudest = pcm[4_800..91_200]
                .iter()
                .fold(0.0f32, |m, v| m.max(v.abs()));
            assert!((0.18..0.22).contains(&loudest), "level {loudest}");
        }
    }

    /// The property a picture depends on: a click sits where the map puts it.
    #[tokio::test]
    async fn a_click_lands_where_the_map_puts_it() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("click.vconf");
        let mut pcm = vec![0.0f32; 240_000];
        // 2.5 s of content plays 1.5 s into the clip.
        pcm[120_000] = 1.0;
        write_vconf(&source, 1, &pcm);
        for (pitch, slack) in [(false, 2), (true, SEARCH + HOP as i64)] {
            let out = play(&source, &ramp(pitch), dir.path()).await;
            let peak = (0..out.len())
                .max_by(|&a, &b| out[a].abs().total_cmp(&out[b].abs()))
                .unwrap() as i64;
            assert!(
                (peak - 72_000).abs() <= slack,
                "pitch {pitch}: click at {peak}"
            );
        }
    }
}
