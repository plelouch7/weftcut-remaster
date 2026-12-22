//! Reverse playback (ADR 0201): a stretch of a source written backwards into a
//! new file under the project's `Media/Reversed/`.
//!
//! Every decoder here and in the renderer reads forward, so a reversed clip
//! plays an ordinary file instead of asking each of them to step back through
//! a GOP. Pictures come out of ffmpeg in chunks taken from the end of the range
//! and are handed to one encoder last frame first; sound is the conform file
//! read backwards, so it stays sample-aligned with what the source clip plays.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{Context, Result};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::audio::conform_reader::ConformReader;
use crate::cache::{cached_ok, claim_temp, discard_temp, promote_temp_retry, CacheLayout};
use crate::ffmpeg::Bound;
use crate::jobs::proxy;
use crate::state::project_path::{portable_file_name, ProjectRelPath};
use crate::state::MediaItem;

/// Bump when the same request would write different bytes: it names the file.
const VERSION: u32 = 1;
/// Source kept past either end of the clip, so a reversed clip can still be
/// trimmed outwards without rendering again.
const HANDLE_US: i64 = 2_000_000;
/// Decoded pictures held at once, and the working memory claimed for the job.
/// ponytail: a chunk shorter than the source's GOP decodes that GOP more than
/// once; cache decoded GOPs on disk if long 4K reversals turn out too slow.
const CHUNK_BYTES: usize = 256 << 20;
const CLAIM_MIB: u64 = 384;

#[derive(Debug, Serialize)]
pub struct Reversed {
    pub path: PathBuf,
    /// Source time `s` plays at `origin_us - s` in the file.
    pub origin_us: i64,
}

/// The source stretch to write, on the source's own frames when it has any.
#[derive(Debug, PartialEq)]
pub(super) struct Range {
    pub(super) start_us: i64,
    pub(super) end_us: i64,
    /// First frame, frame count, and the rate they are counted at.
    pub(super) video: Option<(i64, i64, i64, i64)>,
}

/// Where to seek for frame `start`, and how much of what follows comes before it.
/// Half a frame early, so rounding cannot seek past the picture wanted.
pub(super) fn seek_to(start: i64, num: i64, den: i64) -> (f64, f64) {
    let seconds = |frames: f64| frames * den as f64 / num as f64;
    let seek = seconds(start as f64 - 0.5).max(0.0);
    (seek, seconds(start as f64) - seek)
}

pub(super) fn range(media: &MediaItem, src_in_us: i64, src_out_us: i64) -> Result<Range> {
    let duration = media
        .metadata
        .duration_us
        .context("the length of this media is unknown")?;
    let start = (src_in_us - HANDLE_US).max(0);
    let end = (src_out_us + HANDLE_US).min(duration);
    anyhow::ensure!(start < end, "nothing plays in this range");
    let Some(video) = &media.metadata.video else {
        return Ok(Range {
            start_us: start,
            end_us: end,
            video: None,
        });
    };
    let (num, den) = (video.fps_num as i64, video.fps_den as i64);
    anyhow::ensure!(num > 0 && den > 0, "this video declares no frame rate");
    let per = 1_000_000 * den as i128;
    let first = (start as i128 * num as i128 / per) as i64;
    let last = ((end as i128 * num as i128 + per - 1) / per) as i64;
    let time = |frame: i64| ((frame as i128 * per + num as i128 / 2) / num as i128) as i64;
    Ok(Range {
        start_us: time(first),
        end_us: time(last),
        video: Some((first, last - first, num, den)),
    })
}

pub async fn run(
    cache: &CacheLayout,
    workspace: &Path,
    media: &MediaItem,
    src_in_us: i64,
    src_out_us: i64,
) -> Result<Reversed> {
    let range = range(media, src_in_us, src_out_us)?;
    let key = blake3::hash(
        format!(
            "{VERSION}|{}|{}|{}",
            media.file_hash_blake3, range.start_us, range.end_us
        )
        .as_bytes(),
    )
    .to_hex();
    let stem = media
        .path_abs
        .file_stem()
        .map_or_else(|| "clip".into(), |s| s.to_string_lossy());
    let ext = if range.video.is_some() { "mov" } else { "wav" };
    let name = portable_file_name(&format!("{stem}-reversed-{}.{ext}", &key[..8]), &|_| false);
    let folder = ProjectRelPath::of(["Media", "Reversed"]).expect("portable segments");
    let dest = folder.to_native(workspace).join(name);
    let answer = Reversed {
        path: dest.clone(),
        origin_us: range.end_us,
    };
    if cached_ok(&dest) {
        return Ok(answer);
    }
    anyhow::ensure!(
        crate::ffmpeg::ffmpeg_is_installed(),
        "ffmpeg not installed; cannot reverse"
    );
    let conform = match (&media.metadata.audio, &media.conform_path) {
        (None, _) => None,
        (Some(_), Some(path)) => Some(path.clone()),
        (Some(_), None) => {
            anyhow::bail!("the sound of this media is still being prepared; try again in a moment")
        }
    };
    anyhow::ensure!(
        range.video.is_some() || conform.is_some(),
        "this media has nothing to play backwards"
    );
    // One at a time: a second ask for the same stretch finds the file written.
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;
    if cached_ok(&dest) {
        return Ok(answer);
    }
    let _permit = crate::resources::held_by(
        crate::resources::Holder::media("reverse", media.id),
        crate::resources::interactive(CLAIM_MIB),
    )
    .await
    .map_err(anyhow::Error::msg)?;
    std::fs::create_dir_all(folder.to_native(workspace))?;
    let tmp = claim_temp(&dest)?;
    let sound = dest.with_extension("pcm.tmp");
    let written = async {
        let channels = match conform {
            Some(path) => {
                let (to, from, until) = (sound.clone(), range.start_us, range.end_us);
                let reversed = move || reverse_sound(&path, from, until, &to);
                Some(tokio::task::spawn_blocking(reversed).await??)
            }
            None => None,
        };
        let sound = channels.map(|c| (sound.as_path(), c));
        tokio::select! {
            done = encode(media, &range, sound, &tmp) => done,
            _ = cache.cancelled() => anyhow::bail!("workspace cancelled"),
        }
    }
    .await;
    let _ = std::fs::remove_file(&sound);
    if let Err(error) = written {
        discard_temp(&dest);
        return Err(error);
    }
    promote_temp_retry(&dest).await?;
    Ok(answer)
}

/// Write `[from_us, until_us)` of a conform file backwards as raw f32le, and
/// answer its channel count.
fn reverse_sound(conform: &Path, from_us: i64, until_us: i64, dest: &Path) -> Result<u32> {
    use std::io::Write;
    const BLOCK: i64 = 48_000;
    let mut reader = ConformReader::open(conform)?;
    let channels = reader.header.channels;
    let mut out = std::io::BufWriter::new(std::fs::File::create(dest)?);
    let first = crate::audio::mix::us_to_frame(from_us);
    let mut end = crate::audio::mix::us_to_frame(until_us);
    while end > first {
        let n = BLOCK.min(end - first);
        let samples = reader.read_frames(end - n, n as usize)?;
        for frame in samples.chunks_exact(channels as usize).rev() {
            for s in frame {
                out.write_all(&s.to_le_bytes())?;
            }
        }
        end -= n;
    }
    out.flush()?;
    Ok(channels)
}

async fn encode(
    media: &MediaItem,
    range: &Range,
    sound: Option<(&Path, u32)>,
    dest: &Path,
) -> Result<()> {
    let mut cmd = crate::ffmpeg::command(Bound::watchdog());
    cmd.args(["-y", "-hide_banner", "-nostats", "-loglevel", "error"]);
    if range.video.is_some() {
        cmd.media_on_stdin()
            .args(["-f", "yuv4mpegpipe", "-i", "pipe:0"]);
    } else {
        cmd.stdin(Stdio::null());
    }
    if let Some((path, channels)) = sound {
        cmd.args(["-f", "f32le", "-ar", "48000", "-ac", &channels.to_string()])
            .arg("-i")
            .arg(path)
            .args(["-c:a", "pcm_s24le"]);
    }
    if range.video.is_some() {
        // Near-lossless and quick to seek: this is a source the user keeps
        // editing, not a delivery. No B-frames, as in the proxies.
        cmd.args(["-c:v", "libx264", "-preset", "fast", "-crf", "12"])
            .args(["-g", "12", "-keyint_min", "12", "-bf", "0"])
            .args(declared_colour(media))
            .args(proxy::color_args(media))
            .args(["-movflags", "+write_colr", "-f", "mov"]);
    } else {
        cmd.args(["-f", "wav", "-rf64", "auto"]);
    }
    cmd.args(["-threads", &crate::resources::task_threads().to_string()])
        .arg(dest)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().context("spawn ffmpeg to reverse")?;
    let mut fed = Ok(());
    if let Some(video) = range.video {
        let mut stdin = child.take_stdin().context("ffmpeg stdin")?;
        fed = feed_backwards(media, video, &mut stdin).await;
        if fed.is_ok() {
            fed = stdin.shutdown().await.map_err(Into::into);
        }
    }
    let output = child.output().await?;
    // The encoder's own complaint explains a broken pipe better than the pipe.
    anyhow::ensure!(
        output.status.success(),
        "ffmpeg could not write the reversed file: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    fed
}

/// LANDMINE: y4m carries no matrix, so ffmpeg takes the pictures for BT.601 and
/// converts them into the matrix `color_args` asks the encoder for. Declaring
/// that colour on the frames themselves leaves the pixels alone.
fn declared_colour(media: &MediaItem) -> Vec<String> {
    let params: Vec<String> = proxy::color_args(media)
        .chunks_exact(2)
        .filter_map(|arg| {
            let name = match arg[0].as_str() {
                "-color_range" => "range",
                "-colorspace" => "colorspace",
                "-color_primaries" => "color_primaries",
                "-color_trc" => "color_trc",
                _ => return None,
            };
            Some(format!("{name}={}", arg[1]))
        })
        .collect();
    if params.is_empty() {
        return Vec::new();
    }
    vec!["-vf".into(), format!("setparams={}", params.join(":"))]
}

/// Hand the encoder exactly `count` pictures, last first. A stretch the video
/// stream does not reach (its sound outlasts it) holds the nearest picture, as
/// the forward clip does.
async fn feed_backwards(
    media: &MediaItem,
    (first, count, num, den): (i64, i64, i64, i64),
    out: &mut (impl tokio::io::AsyncWrite + Unpin),
) -> Result<()> {
    let video = media.metadata.video.as_ref().context("no video stream")?;
    let bytes = video.width as usize * video.height as usize * 3;
    let per_chunk = (CHUNK_BYTES / bytes.max(1)).clamp(4, 512) as i64;
    let mut header: Option<Vec<u8>> = None;
    let (mut end, mut waiting) = (first + count, 0);
    while end > first {
        let start = (end - per_chunk).max(first);
        let wanted = end - start;
        let y4m = decode(media, start, wanted, num, den).await?;
        end = start;
        let split = y4m.iter().position(|b| *b == b'\n');
        let frames = match split {
            Some(at) => frames_of(&y4m[at + 1..], &y4m[..at])?,
            None => Vec::new(),
        };
        let Some(last) = frames.last() else {
            waiting += wanted;
            continue;
        };
        if header.is_none() {
            let line = y4m[..=split.unwrap_or(0)].to_vec();
            out.write_all(&line).await?;
            header = Some(line);
        }
        let held = waiting + wanted - frames.len() as i64;
        waiting = 0;
        for _ in 0..held {
            write_frame(out, last).await?;
        }
        for frame in frames.iter().rev() {
            write_frame(out, frame).await?;
        }
    }
    anyhow::ensure!(waiting == 0, "no picture could be decoded in this range");
    Ok(())
}

async fn write_frame(out: &mut (impl tokio::io::AsyncWrite + Unpin), frame: &[u8]) -> Result<()> {
    out.write_all(b"FRAME\n").await?;
    out.write_all(frame).await?;
    Ok(())
}

/// The pictures of a y4m body, each preceded by its `FRAME` line. The size is
/// read from the header because ffmpeg turns a rotated source upright.
fn frames_of<'a>(body: &'a [u8], header: &[u8]) -> Result<Vec<&'a [u8]>> {
    let header = std::str::from_utf8(header).context("y4m header")?;
    let field = |tag: char| header.split(' ').skip(1).find_map(|f| f.strip_prefix(tag));
    let size = |tag| field(tag).and_then(|v| v.parse::<usize>().ok());
    let (w, h) = size('W').zip(size('H')).context("y4m header has no size")?;
    let depth = if field('C').is_some_and(|c| c.contains("p10")) {
        2
    } else {
        1
    };
    let bytes = (w * h + 2 * w.div_ceil(2) * h.div_ceil(2)) * depth;
    Ok(body
        .chunks_exact(b"FRAME\n".len() + bytes)
        .map(|f| &f[b"FRAME\n".len()..])
        .collect())
}

/// Decode up to `count` pictures from frame `start` as y4m, forward.
async fn decode(media: &MediaItem, start: i64, count: i64, num: i64, den: i64) -> Result<Vec<u8>> {
    let seconds = |frames: f64| frames * den as f64 / num as f64;
    // The filter takes the lead back off before the grid is laid.
    let (seek, lead) = seek_to(start, num, den);
    let filter = format!(
        "setpts=PTS-{lead:.9}/TB,fps={num}/{den}:start_time=0,trim=end_frame={count},{}",
        proxy::video_filter(media, u32::MAX)
    );
    let deep = media.metadata.video.as_ref().is_some_and(|v| {
        ["10", "12", "14", "16"]
            .iter()
            .any(|d| v.pix_fmt.contains(d))
    });
    let mut cmd = crate::ffmpeg::command(Bound::watchdog());
    cmd.args(["-hide_banner", "-nostats", "-loglevel", "error", "-ss"])
        .arg(format!("{seek:.9}"))
        .arg("-t")
        .arg(format!("{:.9}", seconds(count as f64 + 1.0) + lead))
        .arg("-i")
        .arg(&media.path_abs)
        .args(["-map", "0:v:0", "-vf", &filter])
        .args(["-pix_fmt", if deep { "yuv420p10le" } else { "yuv420p" }])
        .args(proxy::color_args(media))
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
        "ffmpeg could not read the source to reverse it: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(y4m)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    async fn imported(cache: &CacheLayout, path: &Path) -> MediaItem {
        // Its own hash: the conform cache is keyed by it.
        let hash = blake3::hash(&std::fs::read(path).unwrap()).to_hex();
        let hash = hash.as_str();
        let mut media: MediaItem = serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::new_v4(), "label": null, "path_abs": path, "path_rel": null,
            "kind": "Video", "metadata": crate::io::probe::probe_metadata(path),
            "decode_route": crate::state::DecodeRoute::Bypass, "waveform_path": null,
            "conform_path": null, "thumbnails_dir": null, "file_hash_blake3": hash,
            "file_size": 1, "file_mtime": 0, "imported_at": chrono::Utc::now(),
        }))
        .unwrap();
        if media.metadata.audio.is_some() {
            media.conform_path = Some(crate::jobs::conform::run(cache, &media).await.unwrap());
        }
        media
    }

    /// Mean luma of every picture in `path`.
    fn lumas(path: &Path) -> Vec<f64> {
        let out = Command::new(crate::ffmpeg::ffmpeg_path())
            .args(["-v", "error", "-i"])
            .arg(path)
            .args([
                "-vf",
                "scale=8:8",
                "-pix_fmt",
                "gray",
                "-f",
                "rawvideo",
                "-",
            ])
            .output()
            .unwrap();
        out.stdout
            .chunks_exact(64)
            .map(|f| f.iter().map(|b| *b as f64).sum::<f64>() / 64.0)
            .collect()
    }

    /// Pictures brighten one step per frame and the sound's only click is 0.5 s
    /// in; backwards, both must come out mirrored about the same instant.
    #[tokio::test]
    async fn pictures_and_sound_mirror_about_the_origin() {
        assert!(
            crate::ffmpeg::ffmpeg_is_installed(),
            "this integration test requires ffmpeg"
        );
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("ramp.mp4");
        let made = Command::new(crate::ffmpeg::ffmpeg_path())
            .args(["-v", "error", "-f", "lavfi", "-i"])
            .arg("color=black:s=66x50:r=30000/1001,format=yuv420p,geq=lum='16+3*N':cb=90:cr=200")
            .args(["-f", "lavfi", "-i"])
            .arg("aevalsrc='if(between(n,24000,24047),0.8,0)':s=48000")
            .args(["-frames:v", "60", "-t", "2.002", "-g", "25"])
            // Saturated and tagged: a matrix conversion on the way moves the luma.
            .args(["-vf", "setparams=range=tv:colorspace=bt709"])
            .args(["-colorspace", "bt709", "-color_range", "tv"])
            .args(["-c:v", "libx264", "-c:a", "pcm_s16le", "-f", "mov"])
            .arg(&source)
            .status()
            .unwrap();
        assert!(made.success());
        let cache = CacheLayout::new(dir.path().join("cache"));
        cache.ensure_dirs().unwrap();
        let media = imported(&cache, &source).await;
        let done = run(&cache, dir.path(), &media, 500_000, 1_500_000)
            .await
            .unwrap();
        assert!(done.path.starts_with(dir.path().join("Media/Reversed")));

        let (forward, backward) = (lumas(&source), lumas(&done.path));
        assert_eq!(backward.len(), forward.len(), "every frame of the range");
        for (a, b) in forward.iter().rev().zip(&backward) {
            assert!((a - b).abs() < 1.5, "{a} plays as {b}");
        }

        let reversed = imported(&cache, &done.path).await;
        let mut sound = ConformReader::open(reversed.conform_path.as_ref().unwrap()).unwrap();
        let frames = sound.header.frame_count as usize;
        let pcm = sound.read_frames(0, frames).unwrap();
        let first =
            pcm.iter().position(|s| s.abs() > 0.4).unwrap() as i64 / sound.header.channels as i64;
        // The click ends at sample 24 048 of the source.
        let expected = crate::audio::mix::us_to_frame(done.origin_us) - 24_048;
        assert!((first - expected).abs() <= 1, "{first} is not {expected}");

        // The same request is answered from the file it wrote.
        let stamp = std::fs::metadata(&done.path).unwrap().modified().unwrap();
        run(&cache, dir.path(), &media, 500_000, 1_500_000)
            .await
            .unwrap();
        assert_eq!(
            std::fs::metadata(&done.path).unwrap().modified().unwrap(),
            stamp
        );
    }

    #[test]
    fn the_range_sits_on_source_frames_and_inside_the_media() {
        let mut media: MediaItem = serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::new_v4(), "label": null, "path_abs": "a.mp4", "path_rel": null,
            "kind": "Video", "metadata": { "duration_us": 60_000_000, "video": {
                "width": 64, "height": 48, "fps_num": 30, "fps_den": 1, "codec": "h264", "pix_fmt": "yuv420p" },
                "audio": null },
            "decode_route": crate::state::DecodeRoute::Bypass, "waveform_path": null,
            "conform_path": null, "thumbnails_dir": null, "file_hash_blake3": "abc",
            "file_size": 1, "file_mtime": 0, "imported_at": chrono::Utc::now(),
        }))
        .unwrap();
        let r = range(&media, 10_010_000, 20_000_000).unwrap();
        assert_eq!(r.video, Some((240, 420, 30, 1)));
        assert_eq!((r.start_us, r.end_us), (8_000_000, 22_000_000));
        let whole = range(&media, 0, 60_000_000).unwrap();
        assert_eq!((whole.start_us, whole.end_us), (0, 60_000_000));
        media.metadata.video = None;
        let sound = range(&media, 10_010_000, 20_000_000).unwrap();
        assert_eq!((sound.start_us, sound.end_us), (8_010_000, 22_000_000));
    }
}
