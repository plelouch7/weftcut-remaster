//! What the host process is told when it starts.

use crate::media;
use serde::Serialize;
use std::{collections::BTreeMap, error::Error, path::PathBuf};
use tauri::{App, AppHandle, Manager, Monitor};

#[derive(Serialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    id: usize,
    primary: bool,
    scale_factor: f64,
    bounds: Rect,
    work_area: Rect,
}

/// The profile folder, for the parts of the shell that keep files there.
pub struct UserData(pub PathBuf);

/// The profile this run was given in place of the user's own.
pub fn own_profile() -> Option<PathBuf> {
    std::env::args().find_map(|arg| arg.strip_prefix("--user-data-dir=").map(PathBuf::from))
}

#[derive(Serialize)]
pub struct Boot {
    version: String,
    packaged: bool,
    exe: PathBuf,
    pub resources: PathBuf,
    argv: Vec<String>,
    paths: BTreeMap<&'static str, PathBuf>,
    displays: Vec<Display>,
    /// Where a page reads media files (`media.rs`).
    media: String,
}

impl Boot {
    pub fn read(app: &App) -> Result<Self, Box<dyn Error>> {
        let argv: Vec<String> = std::env::args().skip(1).collect();
        let path = app.path();
        let app_data = path.data_dir()?;
        let user_data = own_profile().unwrap_or_else(|| app_data.join("WeftCut"));
        std::fs::create_dir_all(&user_data)?;
        let mut paths = BTreeMap::from([
            ("userData", user_data.clone()),
            ("appData", app_data),
            ("logs", user_data.join("logs")),
        ]);
        let known = [
            ("documents", path.document_dir()),
            ("downloads", path.download_dir()),
            ("videos", path.video_dir()),
            ("music", path.audio_dir()),
            ("pictures", path.picture_dir()),
            ("desktop", path.desktop_dir()),
        ];
        for (name, dir) in known {
            // A profile without one of these folders still has a home.
            paths.insert(name, dir.or_else(|_| path.home_dir())?);
        }
        let exe = std::env::current_exe()?;
        let resources = exe
            .parent()
            .ok_or("the executable has no folder")?
            .join("resources");
        let displays = displays(app.handle())?;
        Ok(Self {
            version: app.package_info().version.to_string(),
            packaged: true,
            exe,
            resources,
            argv,
            paths,
            displays,
            media: media::serve()?,
        })
    }

    pub fn user_data(&self) -> &PathBuf {
        &self.paths["userData"]
    }
}

/// The displays as they are now; a display's id is its place in this list.
pub fn displays(app: &AppHandle) -> tauri::Result<Vec<Display>> {
    let primary = app.primary_monitor()?;
    Ok(app
        .available_monitors()?
        .iter()
        .enumerate()
        .map(|(id, monitor)| display(id, monitor, primary.as_ref()))
        .collect())
}

fn display(id: usize, monitor: &Monitor, primary: Option<&Monitor>) -> Display {
    let scale = monitor.scale_factor();
    let rect = |x: i32, y: i32, width: u32, height: u32| Rect {
        x: f64::from(x) / scale,
        y: f64::from(y) / scale,
        width: f64::from(width) / scale,
        height: f64::from(height) / scale,
    };
    let (at, size, area) = (monitor.position(), monitor.size(), monitor.work_area());
    Display {
        id,
        primary: primary.is_some_and(|other| other.position() == at),
        scale_factor: scale,
        bounds: rect(at.x, at.y, size.width, size.height),
        work_area: rect(
            area.position.x,
            area.position.y,
            area.size.width,
            area.size.height,
        ),
    }
}
