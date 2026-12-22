//! Motion tracking (ADR 0205): where the thing inside a region of one picture
//! is in every other picture of a stretch of a source.
//!
//! Template matching by normalised cross-correlation on small grey pictures,
//! outwards from the reference picture in both directions.
//! ponytail: position alone. A subject that grows, turns or hides is followed
//! while it still looks alike, then reported lost; a scale search or a learned
//! tracker is the way up.

use std::process::Stdio;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;

use crate::ffmpeg::Bound;
use crate::jobs::reverse;
use crate::state::MediaItem;

/// Width pictures are read at, and how many are held at once.
const WIDTH: usize = 640;
const CHUNK: i64 = 240;
const CLAIM_MIB: u64 = 256;
/// Below this likeness the subject is lost; above `SURE` its look is learnt.
const LOST: f32 = 0.55;
const SURE: f32 = 0.85;
/// Template samples per axis at most: a larger region is sampled more sparsely.
const SAMPLES: usize = 32;

/// Centre and size, in fractions of the picture.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Region {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct TrackPoint {
    /// Source time of the picture.
    pub t_us: i64,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Serialize)]
pub struct Tracked {
    /// In time order; stops short of an end where the subject was lost.
    pub points: Vec<TrackPoint>,
    pub lost: bool,
}

struct Grey {
    w: usize,
    h: usize,
    px: Vec<u8>,
}

pub async fn run(
    media: &MediaItem,
    src_in_us: i64,
    src_out_us: i64,
    at_us: i64,
    region: Region,
) -> Result<Tracked> {
    let numbers = [region.x, region.y, region.width, region.height];
    anyhow::ensure!(
        numbers.iter().all(|v| v.is_finite()) && region.width > 0.0 && region.height > 0.0,
        "the region to follow is empty"
    );
    let video = media
        .metadata
        .video
        .as_ref()
        .context("this media has no picture to follow")?;
    let (num, den) = (video.fps_num as i64, video.fps_den as i64);
    anyhow::ensure!(num > 0 && den > 0, "this video declares no frame rate");
    let per = 1_000_000 * den as i128;
    // One µs in: a frame's rounded start still reads as that frame.
    let frame = |us: i64| ((us.max(0) as i128 + 1) * num as i128 / per) as i64;
    let time = |frame: i64| ((frame as i128 * per + num as i128 / 2) / num as i128) as i64;
    let (first, last) = (
        frame(src_in_us),
        frame(src_out_us - 2).max(frame(src_in_us)),
    );
    let start = frame(at_us).clamp(first, last);
    let _permit = crate::resources::held_by(
        crate::resources::Holder::media("track", media.id),
        crate::resources::interactive(CLAIM_MIB),
    )
    .await
    .map_err(anyhow::Error::msg)?;

    let reference = decode(media, start, 1, num, den)
        .await?
        .pop()
        .context("no picture could be decoded here")?;
    let seed = Tracker::new(&reference, region)?;
    let place = |t: &Tracker, frame: i64| TrackPoint {
        t_us: time(frame),
        x: t.x as f64 / reference.w as f64,
        y: t.y as f64 / reference.h as f64,
    };
    let (mut before, mut after) = (Vec::new(), vec![place(&seed, start)]);
    let mut lost = false;

    let mut tracker = seed.clone();
    let mut next = start + 1;
    'ahead: while next <= last {
        let n = CHUNK.min(last + 1 - next);
        let pictures = decode(media, next, n, num, den).await?;
        let short = (pictures.len() as i64) < n;
        for (i, picture) in pictures.iter().enumerate() {
            if !tracker.step(picture) {
                lost = true;
                break 'ahead;
            }
            after.push(place(&tracker, next + i as i64));
        }
        // The picture stream may end before its container does.
        if short {
            break;
        }
        next += n;
    }
    let mut tracker = seed.clone();
    let mut end = start;
    'back: while end > first {
        let from = (end - CHUNK).max(first);
        let pictures = decode(media, from, end - from, num, den).await?;
        for (i, picture) in pictures.iter().enumerate().rev() {
            if !tracker.step(picture) {
                lost = true;
                break 'back;
            }
            before.push(place(&tracker, from + i as i64));
        }
        end = from;
    }
    before.reverse();
    before.append(&mut after);
    Ok(Tracked {
        points: before,
        lost,
    })
}

/// `count` pictures from frame `start`, upright, as small grey ones.
async fn decode(
    media: &MediaItem,
    start: i64,
    count: i64,
    num: i64,
    den: i64,
) -> Result<Vec<Grey>> {
    let (seek, lead) = reverse::seek_to(start, num, den);
    let filter = format!(
        "setpts=PTS-{lead:.9}/TB,fps={num}/{den}:start_time=0,trim=end_frame={count},scale='min({WIDTH},iw)':-2:flags=area,format=gray"
    );
    let mut cmd = crate::ffmpeg::command(Bound::watchdog());
    cmd.args(["-hide_banner", "-nostats", "-loglevel", "error", "-ss"])
        .arg(format!("{seek:.9}"))
        .arg("-t")
        .arg(format!(
            "{:.9}",
            (count as f64 + 1.0) * den as f64 / num as f64 + lead
        ))
        .arg("-i")
        .arg(&media.path_abs)
        .args(["-map", "0:v:0", "-vf", &filter])
        .args(["-strict", "-1", "-f", "yuv4mpegpipe", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().context("spawn ffmpeg to decode")?;
    let mut pipe = child.take_stdout().context("ffmpeg stdout")?;
    let mut y4m = Vec::new();
    let read = async { pipe.read_to_end(&mut y4m).await };
    let (read, output) = tokio::join!(read, child.output());
    read?;
    let output = output?;
    anyhow::ensure!(
        output.status.success(),
        "ffmpeg could not read the source to follow it: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    let Some(split) = y4m.iter().position(|b| *b == b'\n') else {
        return Ok(Vec::new());
    };
    let header = std::str::from_utf8(&y4m[..split]).context("y4m header")?;
    let size = |tag| {
        header
            .split(' ')
            .skip(1)
            .find_map(|f| f.strip_prefix(tag)?.parse::<usize>().ok())
            .context("y4m header has no size")
    };
    let (w, h) = (size('W')?, size('H')?);
    let line = b"FRAME\n".len();
    Ok(y4m[split + 1..]
        .chunks_exact(line + w * h)
        .map(|f| Grey {
            w,
            h,
            px: f[line..].to_vec(),
        })
        .collect())
}

/// A look: samples on a grid about the centre, less their mean, at unit length.
#[derive(Clone)]
struct Template {
    offsets: Vec<(i32, i32)>,
    look: Vec<f32>,
}

#[derive(Clone)]
struct Tracker {
    x: f32,
    y: f32,
    vx: f32,
    vy: f32,
    reach: i32,
    first: Template,
    recent: Template,
}

impl Tracker {
    fn new(picture: &Grey, region: Region) -> Result<Self> {
        let half = |fraction: f64, side: usize| {
            ((fraction * side as f64 / 2.0).round() as i32).clamp(6, side as i32 / 3)
        };
        let (hw, hh) = (
            half(region.width, picture.w),
            half(region.height, picture.h),
        );
        let step = |half: i32| (2 * half as usize / SAMPLES + 1) as i32;
        let mut offsets = Vec::new();
        for y in (-hh..=hh).step_by(step(hh) as usize) {
            for x in (-hw..=hw).step_by(step(hw) as usize) {
                offsets.push((x, y));
            }
        }
        let (x, y) = (
            (region.x * picture.w as f64).round() as i32,
            (region.y * picture.h as f64).round() as i32,
        );
        anyhow::ensure!(
            x >= 0 && y >= 0 && x < picture.w as i32 && y < picture.h as i32,
            "the region to follow is outside the picture"
        );
        let look = sample(picture, &offsets, x, y)
            .context("there is nothing to follow here: the picture is flat")?;
        let first = Template { offsets, look };
        Ok(Self {
            x: x as f32,
            y: y as f32,
            vx: 0.0,
            vy: 0.0,
            reach: (hw.max(hh)).clamp(16, 40),
            recent: first.clone(),
            first,
        })
    }

    /// Move to where the subject is in the next picture; false when it is lost.
    fn step(&mut self, picture: &Grey) -> bool {
        let (px, py) = (self.x + self.vx, self.y + self.vy);
        let (cx, cy) = (px.round() as i32, py.round() as i32);
        // The first look keeps the track from drifting; the recent one carries it
        // through a change the first no longer matches.
        let mut best = search(picture, &self.first, cx, cy, self.reach);
        if best.2 < SURE {
            let recent = search(picture, &self.recent, cx, cy, self.reach);
            if recent.2 > best.2 + 0.05 {
                best = recent;
            }
        }
        let (x, y, score) = best;
        if score < LOST {
            return false;
        }
        // Half the last speed: a guess that is wrong costs reach, not the track.
        self.vx = (x - self.x) * 0.5;
        self.vy = (y - self.y) * 0.5;
        self.x = x;
        self.y = y;
        if score > SURE {
            let at = (x.round() as i32, y.round() as i32);
            if let Some(look) = sample(picture, &self.recent.offsets, at.0, at.1) {
                self.recent.look = look;
            }
        }
        true
    }
}

/// The look at a place, or None where the picture is flat. Outside the picture
/// the edge repeats, so a subject may leave it part way.
fn sample(p: &Grey, offsets: &[(i32, i32)], x: i32, y: i32) -> Option<Vec<f32>> {
    let mut look: Vec<f32> = offsets
        .iter()
        .map(|(dx, dy)| {
            let cx = (x + dx).clamp(0, p.w as i32 - 1) as usize;
            let cy = (y + dy).clamp(0, p.h as i32 - 1) as usize;
            p.px[cy * p.w + cx] as f32
        })
        .collect();
    let mean = look.iter().sum::<f32>() / look.len() as f32;
    let mut energy = 0.0;
    for v in &mut look {
        *v -= mean;
        energy += *v * *v;
    }
    // One grey level of noise is no detail to match.
    if energy < 2.0 * look.len() as f32 {
        return None;
    }
    let scale = energy.sqrt().recip();
    look.iter_mut().for_each(|v| *v *= scale);
    Some(look)
}

/// The most alike place within `reach` of a guess, to a fraction of a pixel.
fn search(p: &Grey, t: &Template, cx: i32, cy: i32, reach: i32) -> (f32, f32, f32) {
    let likeness = |x: i32, y: i32| -> f32 {
        if x < 0 || y < 0 || x >= p.w as i32 || y >= p.h as i32 {
            return -1.0;
        }
        sample(p, &t.offsets, x, y).map_or(-1.0, |look| {
            look.iter().zip(&t.look).map(|(a, b)| a * b).sum()
        })
    };
    let mut best = (cx, cy, -1.0_f32);
    for y in (cy - reach..=cy + reach).step_by(2) {
        for x in (cx - reach..=cx + reach).step_by(2) {
            let score = likeness(x, y);
            if score > best.2 {
                best = (x, y, score);
            }
        }
    }
    let (bx, by) = (best.0, best.1);
    for y in by - 1..=by + 1 {
        for x in bx - 1..=bx + 1 {
            let score = likeness(x, y);
            if score > best.2 {
                best = (x, y, score);
            }
        }
    }
    let (x, y, score) = best;
    let peak = |a: f32, b: f32| {
        let curve = a - 2.0 * score + b;
        if a > -1.0 && b > -1.0 && curve < -1e-6 {
            (0.5 * (a - b) / curve).clamp(-0.5, 0.5)
        } else {
            0.0
        }
    };
    (
        x as f32 + peak(likeness(x - 1, y), likeness(x + 1, y)),
        y as f32 + peak(likeness(x, y - 1), likeness(x, y + 1)),
        score,
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::path::Path;

    pub(crate) fn video(path: &Path) -> MediaItem {
        serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::new_v4(), "label": null, "path_abs": path, "path_rel": null,
            "kind": "Video", "metadata": crate::io::probe::probe_metadata(path),
            "decode_route": crate::state::DecodeRoute::Bypass, "waveform_path": null,
            "conform_path": null, "thumbnails_dir": null, "file_hash_blake3": "abc",
            "file_size": 1, "file_mtime": 0, "imported_at": chrono::Utc::now(),
        }))
        .unwrap()
    }

    /// A patterned tile drifts over noise; followed from the middle, it is found
    /// both ways. (`overlay` counts its first picture as 1.)
    #[tokio::test]
    async fn follows_a_tile_both_ways_from_the_picture_it_was_picked_in() {
        assert!(
            crate::ffmpeg::ffmpeg_is_installed(),
            "this integration test requires ffmpeg"
        );
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("tile.mp4");
        let made = std::process::Command::new(crate::ffmpeg::ffmpeg_path())
            .args(["-v", "error", "-f", "lavfi", "-i"])
            .arg("color=gray:s=640x360:r=30000/1001,noise=alls=30:allf=t")
            .args(["-f", "lavfi", "-i", "testsrc=s=64x48:r=30000/1001"])
            .args(["-filter_complex"])
            .arg("[1:v]select='eq(n,0)',loop=loop=-1:size=1[t];[0:v][t]overlay=x='56+4*n':y='150+60*sin((n-1)/15)':eval=frame:shortest=0")
            .args(["-frames:v", "100", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "16"])
            .arg(&source)
            .status()
            .unwrap();
        assert!(made.success());
        let media = video(&source);
        let centre = |n: f64| {
            (
                60.0 + 4.0 * n + 32.0,
                150.0 + 60.0 * (n / 15.0).sin() + 24.0,
            )
        };
        let at = 40.0;
        let (x, y) = centre(at);
        let region = Region {
            x: x / 640.0,
            y: y / 360.0,
            width: 0.1,
            height: 0.13,
        };
        let end = media.metadata.duration_us.unwrap();
        let tracked = run(&media, 0, end, (at * 1001.0 / 0.03) as i64 + 1, region)
            .await
            .unwrap();
        assert!(!tracked.lost);
        assert_eq!(tracked.points.len(), 100);
        for (n, p) in tracked.points.iter().enumerate() {
            let (x, y) = centre(n as f64);
            let off = (p.x * 640.0 - x).hypot(p.y * 360.0 - y);
            assert!(off < 2.0, "picture {n} is {off} px off");
        }

        // Nothing but noise under the region: it cannot be followed.
        let region = Region {
            x: 0.9,
            y: 0.1,
            width: 0.1,
            height: 0.1,
        };
        let noise = run(&media, 0, end, 0, region).await.unwrap();
        assert!(noise.lost && noise.points.len() < 100);
    }
}
