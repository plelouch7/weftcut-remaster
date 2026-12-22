//! Stabilization (ADR 0204): a stretch of a source steadied by ffmpeg's vidstab
//! into a new file under the project's `Media/Stabilized/`, picture alone. Two
//! passes: one measures the camera's motion, one smooths it away.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{Context, Result};
use serde::Serialize;

use crate::cache::{cached_ok, claim_temp, discard_temp, promote_temp_retry, CacheLayout};
use crate::ffmpeg::Bound;
use crate::jobs::{proxy, reverse};
use crate::state::project_path::{portable_file_name, ProjectRelPath};
use crate::state::MediaItem;

/// Bump when the same request would write different bytes: it names the file.
const VERSION: u32 = 1;
const CLAIM_MIB: u64 = 384;
/// Frames of camera path averaged either side of a picture.
const SMOOTHING: std::ops::RangeInclusive<u32> = 1..=300;

#[derive(Debug, Serialize)]
pub struct Stabilized {
    pub path: PathBuf,
    /// Source time `s` plays at `s - origin_us` in the file. One µs before its
    /// first picture: a frame's start rounded down must not read as the one before.
    pub origin_us: i64,
}

pub async fn run(
    cache: &CacheLayout,
    workspace: &Path,
    media: &MediaItem,
    src_in_us: i64,
    src_out_us: i64,
    smoothing: u32,
) -> Result<Stabilized> {
    anyhow::ensure!(
        SMOOTHING.contains(&smoothing),
        "smoothing is {smoothing}; it takes {} to {} frames",
        SMOOTHING.start(),
        SMOOTHING.end()
    );
    let range = reverse::range(media, src_in_us, src_out_us)?;
    let video = range
        .video
        .context("this media has no picture to stabilize")?;
    let key = blake3::hash(
        format!(
            "stabilize{VERSION}|{}|{}|{}|{smoothing}",
            media.file_hash_blake3, range.start_us, range.end_us
        )
        .as_bytes(),
    )
    .to_hex();
    let stem = media
        .path_abs
        .file_stem()
        .map_or_else(|| "clip".into(), |s| s.to_string_lossy());
    let name = portable_file_name(&format!("{stem}-stabilized-{}.mov", &key[..8]), &|_| false);
    let folder = ProjectRelPath::of(["Media", "Stabilized"]).expect("portable segments");
    let dest = folder.to_native(workspace).join(name);
    let answer = Stabilized {
        path: dest.clone(),
        origin_us: (range.start_us - 1).max(0),
    };
    if cached_ok(&dest) {
        return Ok(answer);
    }
    anyhow::ensure!(
        crate::ffmpeg::ffmpeg_is_installed(),
        "ffmpeg not installed; cannot stabilize"
    );
    // One at a time: a second ask for the same stretch finds the file written.
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;
    if cached_ok(&dest) {
        return Ok(answer);
    }
    let _permit = crate::resources::held_by(
        crate::resources::Holder::media("stabilize", media.id),
        crate::resources::interactive(CLAIM_MIB),
    )
    .await
    .map_err(anyhow::Error::msg)?;
    std::fs::create_dir_all(folder.to_native(workspace))?;
    let tmp = claim_temp(&dest)?;
    let motion = dest.with_extension("trf.tmp");
    let written = tokio::select! {
        done = passes(media, video, smoothing, &motion, &tmp) => done,
        _ = cache.cancelled() => Err(anyhow::anyhow!("workspace cancelled")),
    };
    let _ = std::fs::remove_file(&motion);
    if let Err(error) = written {
        discard_temp(&dest);
        return Err(error);
    }
    promote_temp_retry(&dest).await?;
    Ok(answer)
}

async fn passes(
    media: &MediaItem,
    (first, count, num, den): (i64, i64, i64, i64),
    smoothing: u32,
    motion: &Path,
    dest: &Path,
) -> Result<()> {
    let (seek, lead) = reverse::seek_to(first, num, den);
    // A picture stream shorter than its container holds its last picture, so the
    // file covers the whole stretch.
    let source = format!(
        "setpts=PTS-{lead:.9}/TB,fps={num}/{den}:start_time=0,tpad=stop=-1:stop_mode=clone,trim=end_frame={},{}",
        // One picture of spare, which the µs of `origin_us` may reach into.
        count + 1,
        proxy::video_filter(media, u32::MAX)
    );
    let file = escaped(motion);
    let pass = |filter: String| {
        let mut cmd = crate::ffmpeg::command(Bound::watchdog());
        cmd.args([
            "-y",
            "-hide_banner",
            "-nostats",
            "-loglevel",
            "error",
            "-ss",
        ])
        .arg(format!("{seek:.9}"))
        .arg("-i")
        .arg(&media.path_abs)
        .args(["-map", "0:v:0", "-an", "-vf", &filter])
        .args(["-threads", &crate::resources::task_threads().to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
        cmd
    };
    let mut detect = pass(format!(
        "{source},vidstabdetect=shakiness=6:accuracy=15:result={file}"
    ));
    detect.args(["-f", "null", "-"]);
    finish(detect, "measure the camera's motion").await?;
    // `optzoom` 1 zooms just enough that no border shows.
    let mut transform = pass(format!(
        "{source},vidstabtransform=input={file}:smoothing={smoothing}:optzoom=1:interpol=bicubic"
    ));
    transform
        .args(["-c:v", "libx264", "-preset", "fast", "-crf", "12"])
        .args(["-g", "12", "-keyint_min", "12", "-bf", "0"])
        .args(["-pix_fmt", "yuv420p"])
        .args(proxy::color_args(media))
        .args(["-movflags", "+write_colr", "-f", "mov"])
        .arg(dest);
    finish(transform, "write the stabilized file").await
}

async fn finish(mut cmd: crate::ffmpeg::FfmpegCommand, what: &str) -> Result<()> {
    let output = cmd.output().await?;
    anyhow::ensure!(
        output.status.success(),
        "ffmpeg could not {what}: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(())
}

/// A path as a filter option: escaped once for the option, once for the graph.
fn escaped(path: &Path) -> String {
    let escape = |text: &str, special: &str| {
        text.chars().fold(String::new(), |mut out, c| {
            if special.contains(c) {
                out.push('\\');
            }
            out.push(c);
            out
        })
    };
    let path = path.to_string_lossy();
    let path = if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.into_owned()
    };
    escape(&escape(&path, "\\':"), "\\'[],;")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::track::{self, Region};

    /// A square that shakes with the camera must shake less in the file written,
    /// which holds every frame of the stretch.
    #[tokio::test]
    async fn a_shaking_picture_comes_out_steadier() {
        assert!(
            crate::ffmpeg::ffmpeg_is_installed(),
            "this integration test requires ffmpeg"
        );
        let dir = tempfile::tempdir().unwrap();
        // The apostrophe and the comma have to survive the filter graph.
        let project = dir.path().join("it's, a [shake]");
        std::fs::create_dir(&project).unwrap();
        let source = project.join("shake.mp4");
        // A still, detailed picture seen through a jittering window.
        let made = std::process::Command::new(crate::ffmpeg::ffmpeg_path())
            .args(["-v", "error", "-f", "lavfi", "-i"])
            .arg("color=gray:s=48x36:r=30:d=3,noise=alls=100,scale=480:360,select='eq(n,0)',loop=loop=-1:size=1,setpts=N/30/TB,crop=320:240:80+12*sin(n*1.9):60+10*sin(n*2.7),trim=end_frame=90")
            .args(["-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "12"])
            .arg(&source)
            .status()
            .unwrap();
        assert!(made.success());
        let cache = CacheLayout::new(dir.path().join("cache"));
        cache.ensure_dirs().unwrap();
        let media = track::tests::video(&source);
        let done = run(&cache, &project, &media, 0, 3_000_000, 30)
            .await
            .unwrap();
        assert_eq!(done.origin_us, 0);
        let steadied = track::tests::video(&done.path);
        let travel = |m: MediaItem| async move {
            let region = Region {
                x: 0.5,
                y: 0.5,
                width: 0.3,
                height: 0.3,
            };
            let points = track::run(&m, 0, 3_000_000, 0, region)
                .await
                .unwrap()
                .points;
            assert_eq!(points.len(), 90);
            points
                .windows(2)
                .map(|p| (p[1].x - p[0].x).abs() + (p[1].y - p[0].y).abs())
                .sum::<f64>()
        };
        let (before, after) = (travel(media).await, travel(steadied).await);
        assert!(after < before / 3.0, "{before} only became {after}");
    }
}
