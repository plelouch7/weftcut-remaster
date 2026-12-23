//! Reads what earlier runs left in the diagnostics folder and prunes it, off the
//! caller's thread. The sessions themselves are written by
//! `src/main/diagnosticsStore.ts`, which owns their format.
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use std::fs;
use std::io;
use std::path::Path;
use std::sync::LazyLock;

use napi_derive::napi;
use regex::Regex;
use serde_json::Value;

static SESSION_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9]{13}-[a-f0-9-]{36}$").expect("a valid pattern"));
static RELEASE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9]+\.[0-9]+\.[0-9]+$").expect("a valid pattern"));

#[napi(object)]
#[derive(Default)]
pub struct EarlierSessions {
    /// The last different build, including clean exits.
    pub previous_app_version: Option<String>,
    /// The `session.json` texts of the failed or unfinished sessions the user
    /// has not dismissed, newest first.
    pub unacknowledged: Vec<String>,
    /// The id of the newest failed or unfinished session, dismissed or not.
    pub evidence: Option<String>,
}

/// `current` is the running session's id. Of the others, at most `keep` ended
/// ones stay, with the newest failure always among them.
#[napi]
pub async fn read_earlier_sessions(
    root: String,
    current: String,
    version: String,
    keep: u32,
) -> napi::Result<EarlierSessions> {
    tokio::task::spawn_blocking(move || {
        read(
            Path::new(&root),
            &current,
            &version,
            keep as usize,
            process_alive,
        )
        .unwrap_or_default()
    })
    .await
    .map_err(|error| napi::Error::from_reason(error.to_string()))
}

struct Marker {
    pid: f64,
    version: String,
    closed: bool,
    failed: bool,
    acknowledged: bool,
}

/// None for a marker that is corrupt, incomplete or not this session's.
fn marker(text: &str, id: &str) -> Option<Marker> {
    let state: Value = serde_json::from_str(text).ok()?;
    let pid = state["pid"].as_f64()?;
    state["startedAt"].as_str()?;
    (state["id"] == id && pid >= 1.0 && pid.fract() == 0.0).then_some(Marker {
        pid,
        version: state["version"].as_str()?.into(),
        closed: state["closed"].as_bool()?,
        failed: state["failed"].as_bool()?,
        acknowledged: state["acknowledged"].as_bool()?,
    })
}

fn read(
    root: &Path,
    current: &str,
    version: &str,
    keep: usize,
    alive: impl Fn(f64) -> bool,
) -> io::Result<EarlierSessions> {
    let mut ids: Vec<String> = fs::read_dir(root)?
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name != current && SESSION_NAME.is_match(name))
        .collect();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    let mut found = EarlierSessions::default();
    let mut unacknowledged = Vec::new();
    let mut ended = Vec::new();
    for id in ids {
        let dir = root.join(&id);
        if !fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir()) {
            continue;
        }
        let file = dir.join("session.json");
        let text = match fs::metadata(&file) {
            Ok(meta) if meta.len() <= 4096 => fs::read(&file).ok(),
            _ => None,
        };
        let text = text.map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
        if let Some((text, state)) = text.and_then(|text| marker(&text, &id).map(|m| (text, m))) {
            if !state.closed && alive(state.pid) {
                continue; // Another running instance owns this session.
            }
            if state.version != version && RELEASE.is_match(&state.version) {
                found.previous_app_version.get_or_insert(state.version);
            }
            if !state.closed || state.failed {
                found.evidence.get_or_insert_with(|| id.clone());
                if !state.acknowledged {
                    unacknowledged.push((id.clone(), text));
                }
            }
        }
        ended.push(id);
    }
    // Keep the most recent failure even if it was dismissed, so reporting later
    // from Help still exports it.
    let mut kept: Vec<&String> = found.evidence.iter().collect();
    if let Some((latest, _)) = unacknowledged.first() {
        if !kept.contains(&latest) {
            kept.push(latest);
        }
    }
    for id in &ended {
        if kept.len() >= keep {
            break;
        }
        if !kept.contains(&id) {
            kept.push(id);
        }
    }
    for id in ended.iter().filter(|id| !kept.contains(id)) {
        let _ = fs::remove_dir_all(root.join(id));
    }
    found.unacknowledged = unacknowledged
        .iter()
        .filter(|(id, _)| kept.contains(&id))
        .map(|(_, text)| text.clone())
        .collect();
    Ok(found)
}

/// Whether a process has this id. One that may not be looked at is alive.
#[cfg(windows)]
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // An id, checked whole.
fn process_alive(pid: f64) -> bool {
    use windows::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, STILL_ACTIVE};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: the handle is this function's own and is closed below.
    unsafe {
        let process = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid as u32) {
            Ok(process) => process,
            Err(error) => return error.code() != ERROR_INVALID_PARAMETER.to_hresult(),
        };
        let mut code = 0;
        let read = GetExitCodeProcess(process, &raw mut code);
        let _ = CloseHandle(process);
        read.is_err() || code == STILL_ACTIVE.0 as u32
    }
}

#[cfg(unix)]
#[allow(clippy::cast_possible_truncation)] // An id, checked whole.
fn process_alive(pid: f64) -> bool {
    // SAFETY: signal 0 only asks.
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(tempfile::TempDir);

    impl Folder {
        /// `state` overrides a dismissed-nothing clean exit of 1.2.3.
        fn session(&self, at: u32, state: Value) -> String {
            let id = format!("{at:013}-00000000-0000-4000-8000-000000000000");
            let dir = self.0.path().join(&id);
            fs::create_dir(&dir).unwrap();
            let mut marker = serde_json::json!({ "id": id, "pid": 7, "startedAt": "2026-01-01T00:00:00.000Z",
                "version": "1.2.3", "closed": true, "failed": false, "acknowledged": false });
            for (key, value) in state.as_object().unwrap() {
                marker[key] = value.clone();
            }
            fs::write(dir.join("session.json"), marker.to_string()).unwrap();
            id
        }

        fn read(&self, keep: usize, alive: bool) -> EarlierSessions {
            read(self.0.path(), "current", "1.2.3", keep, |_| alive).unwrap()
        }

        fn has(&self, id: &str) -> bool {
            self.0.path().join(id).exists()
        }
    }

    fn folder() -> Folder {
        Folder(tempfile::tempdir().unwrap())
    }

    fn ids(found: &EarlierSessions) -> Vec<String> {
        let id = |text: &String| serde_json::from_str::<Value>(text).unwrap()["id"].clone();
        found
            .unacknowledged
            .iter()
            .map(|text| id(text).as_str().unwrap().into())
            .collect()
    }

    use serde_json::json;

    #[test]
    fn the_previous_build_is_the_last_different_release() {
        let f = folder();
        f.session(1, json!({ "version": "1.2.1" }));
        f.session(2, json!({ "version": "1.2.2" }));
        f.session(3, json!({ "version": "dev-build" }));
        // An interrupted first launch of the running build.
        f.session(4, json!({ "closed": false }));
        let found = f.read(7, false);
        assert_eq!(found.previous_app_version.as_deref(), Some("1.2.2"));
    }

    #[test]
    fn an_unfinished_or_failed_session_is_reported_until_dismissed_and_stays_evidence() {
        let f = folder();
        let unfinished = f.session(1, json!({ "closed": false }));
        let failed = f.session(2, json!({ "failed": true }));
        let dismissed = f.session(3, json!({ "failed": true, "acknowledged": true }));
        f.session(4, json!({}));
        let found = f.read(7, false);
        assert_eq!(ids(&found), [failed, unfinished]);
        assert_eq!(found.evidence, Some(dismissed));
    }

    #[test]
    fn a_live_instance_is_neither_reported_nor_pruned() {
        let f = folder();
        let live = f.session(1, json!({ "closed": false }));
        for at in 2..6 {
            f.session(at, json!({}));
        }
        let found = f.read(1, true);
        assert!(found.unacknowledged.is_empty() && found.evidence.is_none());
        assert!(f.has(&live));
        assert_eq!(fs::read_dir(f.0.path()).unwrap().count(), 2);
    }

    #[test]
    fn pruning_keeps_the_newest_and_the_failures_that_are_shown() {
        let f = folder();
        let older = f.session(1, json!({ "closed": false }));
        let shown = f.session(2, json!({ "closed": false }));
        let evidence = f.session(3, json!({ "failed": true, "acknowledged": true }));
        let clean = f.session(4, json!({}));
        let newest = f.session(5, json!({}));
        fs::create_dir(f.0.path().join("notes")).unwrap();
        let found = f.read(3, false);
        assert_eq!(ids(&found), [shown.as_str()]);
        for id in [&shown, &evidence, &newest] {
            assert!(f.has(id));
        }
        assert!(!f.has(&older) && !f.has(&clean));
        assert!(f.has("notes"));
    }

    #[test]
    fn a_corrupt_marker_reports_nothing_and_is_pruned_in_turn() {
        let f = folder();
        let cut = f.session(1, json!({}));
        fs::write(f.0.path().join(&cut).join("session.json"), "{").unwrap();
        for state in [
            json!({ "id": "another", "closed": false }),
            json!({ "pid": 1.5, "closed": false }),
            json!({ "pid": 0, "closed": false }),
            json!({ "failed": "yes" }),
            json!({ "closed": false, "padding": "x".repeat(4096) }),
        ] {
            f.session(2 + fs::read_dir(f.0.path()).unwrap().count() as u32, state);
        }
        let found = f.read(7, false);
        assert!(found.unacknowledged.is_empty() && found.evidence.is_none());
        assert!(f.has(&cut));
        f.read(5, false);
        assert!(!f.has(&cut));
    }

    #[test]
    fn a_process_is_alive_until_it_is_reaped() {
        assert!(process_alive(f64::from(std::process::id())));
        let mut child = std::process::Command::new(if cfg!(windows) { "whoami" } else { "true" })
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        child.wait().unwrap();
        let pid = f64::from(child.id());
        // On Windows the id is held, and answers "ended", while a handle is open.
        assert!(!process_alive(pid));
        drop(child);
    }
}
