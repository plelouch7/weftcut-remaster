//! Moves the data folder (`docs/data-model.md` § App-level storage): copies the
//! user's content to a new root, verifies it, undoes a failed copy, and deletes
//! the old copy once the user confirms. The dialogs, the `data_root` setting
//! and the relaunch are `src/main/index.ts`'s.
//!
//! The old root is only read, except by `delete_old`.
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use std::{
    collections::BTreeMap,
    fs::{self, File, Metadata},
    io::{self, ErrorKind, Read},
    path::{Path, PathBuf},
    time::SystemTime,
};

use anyhow::{bail, Context, Result};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde::{Deserialize, Serialize};

/// `cache` is regenerable: it is created empty at the new root, never copied.
const COPIED: [&str; 2] = ["motifs", "downloads"];
const BUCKETS: [&str; 3] = ["motifs", "cache", "downloads"];

/// Present in a new root until its copy is verified. A copy cut short by a quit
/// or a crash leaves all three buckets, and without this file the next pick of
/// that folder would adopt the partial library as a complete one.
const UNFINISHED: &str = ".weftcut-copy-unfinished";

/// `DataRootProgress` (`src/shared/data-root.ts`) without its `done` phase.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Tick {
    phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    bucket: Option<String>,
    copied_files: usize,
    total_files: usize,
}

/// Adopts `newRoot` when it already is a data root, else copies into it. A
/// rejection means what this call added to `newRoot` was removed. `onProgress`
/// gets a `DataRootProgress` as JSON.
#[napi(
    ts_args_type = "oldRoot: string, newRoot: string, onProgress: (json: string) => void",
    ts_return_type = "Promise<'adopt' | 'copy'>"
)]
pub async fn migrate_data_root(
    old_root: String,
    new_root: String,
    on_progress: ThreadsafeFunction<String, (), String, napi::Status, false>,
) -> napi::Result<String> {
    blocking(move || {
        let mode = migrate(Path::new(&old_root), Path::new(&new_root), &mut |tick| {
            if let Ok(json) = serde_json::to_string(&tick) {
                on_progress.call(json, ThreadsafeFunctionCallMode::NonBlocking);
            }
        })?;
        Ok(mode.to_owned())
    })
    .await
}

/// Records `oldRoot` as a redundant copy to offer for deletion after the
/// relaunch onto `newRoot`.
#[napi]
pub fn record_old_copy(
    marker_path: String,
    old_root: String,
    new_root: String,
) -> napi::Result<()> {
    write_marker(Path::new(&marker_path), old_root, new_root).map_err(reason)
}

/// The old copy awaiting deletion, null unless this process runs on the root
/// that replaced it.
#[napi]
pub fn pending_old_copy(marker_path: String, current_root: String) -> Option<String> {
    pending(Path::new(&marker_path), Path::new(&current_root))
}

/// Deletes the pending old copy, then its marker. Only on the user's explicit
/// confirmation.
#[napi]
pub async fn delete_old_copy(
    marker_path: String,
    current_root: String,
    default_root: String,
) -> napi::Result<()> {
    blocking(move || {
        delete_old(
            Path::new(&marker_path),
            Path::new(&current_root),
            Path::new(&default_root),
        )
    })
    .await
}

/// Drops the marker and keeps the old copy.
#[napi]
pub fn forget_old_copy(marker_path: String) -> napi::Result<()> {
    remove(Path::new(&marker_path)).map_err(|error| reason(error.into()))
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> napi::Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| napi::Error::from_reason(error.to_string()))?
        .map_err(reason)
}

fn reason(error: anyhow::Error) -> napi::Error {
    napi::Error::from_reason(format!("{error:#}"))
}

/// One spelling per folder: links and `\\?\` resolved. What does not exist yet
/// is kept as written below its nearest existing ancestor.
fn resolved(path: &Path) -> PathBuf {
    let path = std::path::absolute(path).unwrap_or_else(|_| path.to_owned());
    let real = path.ancestors().find_map(|ancestor| {
        let rest = path.strip_prefix(ancestor).ok()?;
        Some(fs::canonicalize(ancestor).ok()?.join(rest))
    });
    let real = real.unwrap_or(path);
    // Some drives cannot be canonicalized, so the case on disk is not certain.
    // Folding it on a case-sensitive volume only refuses more.
    if cfg!(any(windows, target_os = "macos")) {
        return real.to_string_lossy().to_lowercase().into();
    }
    real
}

fn assert_disjoint(old: &Path, new: &Path) -> Result<()> {
    let (old, new) = (resolved(old), resolved(new));
    if old == new {
        bail!("[dataRootMigration] the new data folder is the same as the current one");
    }
    if new.starts_with(&old) || old.starts_with(&new) {
        bail!("[dataRootMigration] the new data folder must not be inside the current one (or contain it)");
    }
    Ok(())
}

fn is_data_root(root: &Path) -> bool {
    BUCKETS.iter().all(|bucket| root.join(bucket).is_dir()) && !root.join(UNFINISHED).exists()
}

/// Relative path to size and modification time, or to None for a folder.
type Listing = BTreeMap<PathBuf, Option<(u64, SystemTime)>>;

/// The copied buckets under `root`. `stat` says whether links are followed. An
/// unreadable entry is an error, so that nothing is left out silently.
fn listing(root: &Path, stat: fn(&Path) -> io::Result<Metadata>) -> Result<Listing> {
    let mut found = Listing::new();
    let mut pending: Vec<PathBuf> = COPIED.map(PathBuf::from).into();
    while let Some(relative) = pending.pop() {
        let path = root.join(&relative);
        if fs::symlink_metadata(&path).is_err_and(|error| error.kind() == ErrorKind::NotFound) {
            continue;
        }
        let shown = || format!("reading '{}'", path.display());
        let meta = stat(&path).with_context(shown)?;
        if meta.is_dir() {
            for entry in fs::read_dir(&path).with_context(shown)? {
                pending.push(relative.join(entry.with_context(shown)?.file_name()));
            }
            found.insert(relative, None);
        } else {
            let modified = meta.modified().with_context(shown)?;
            found.insert(relative, Some((meta.len(), modified)));
        }
    }
    Ok(found)
}

fn migrate(old: &Path, new: &Path, progress: &mut dyn FnMut(Tick)) -> Result<&'static str> {
    assert_disjoint(old, new)?;
    if is_data_root(new) {
        return Ok("adopt");
    }
    let existing = listing(new, |path| fs::metadata(path))?;
    for bucket in COPIED {
        if existing
            .iter()
            .any(|(path, file)| file.is_some() && path.starts_with(bucket))
        {
            bail!("[dataRootMigration] the new folder already contains a non-empty \"{bucket}\" folder; refusing to merge");
        }
    }
    let mut made = Vec::new();
    let copied = copy(old, new, &mut made, progress);
    if copied.is_err() {
        undo(&made);
    }
    copied.map(|()| "copy")
}

/// Every path it creates goes into `made`, in order.
fn copy(
    old: &Path,
    new: &Path,
    made: &mut Vec<PathBuf>,
    progress: &mut dyn FnMut(Tick),
) -> Result<()> {
    // An unplugged drive must not pass for an empty library.
    fs::read_dir(old).with_context(|| format!("reading '{}'", old.display()))?;
    let source = listing(old, |path| fs::metadata(path))?;
    let total_files = source.values().flatten().count();
    let mut copied_files = 0;
    let mut tick = |phase: &'static str, bucket: Option<String>, copied_files| {
        progress(Tick {
            phase,
            bucket,
            copied_files,
            total_files,
        });
    };

    if !new.is_dir() {
        make_dir(new, made)?;
    }
    let unfinished = new.join(UNFINISHED);
    File::create(&unfinished).with_context(|| format!("creating '{}'", unfinished.display()))?;
    made.push(unfinished.clone());
    for bucket in BUCKETS {
        make_dir(&new.join(bucket), made)?;
    }

    tick("copy", None, copied_files);
    for (relative, file) in &source {
        let (from, to) = (old.join(relative), new.join(relative));
        if file.is_none() {
            make_dir(&to, made)?;
            continue;
        }
        // Claimed first: `fs::copy` alone would overwrite a file that is not ours.
        File::create_new(&to)
            .and_then(|_| {
                made.push(to.clone());
                fs::copy(&from, &to)
            })
            .with_context(|| format!("copying '{}' to '{}'", from.display(), to.display()))?;
        copied_files += 1;
        let bucket = relative.iter().next().map(|b| b.to_string_lossy().into());
        tick("copy", bucket, copied_files);
    }

    tick("verify", None, copied_files);
    verify(old, new, &source)?;
    remove(&unfinished).with_context(|| format!("removing '{}'", unfinished.display()))
}

/// A link standing where the folder goes is an error: the copy would land
/// outside the new root, possibly in the old one.
fn make_dir(path: &Path, made: &mut Vec<PathBuf>) -> Result<()> {
    if fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()) {
        return Ok(());
    }
    if let Some(parent) = path.parent().filter(|parent| !parent.is_dir()) {
        make_dir(parent, made)?;
    }
    fs::create_dir(path).with_context(|| format!("creating '{}'", path.display()))?;
    made.push(path.to_owned());
    Ok(())
}

/// Compares every copied file by content, then checks that the old root is
/// still what `source` listed: the app keeps running, so a Motif save or a
/// finished download may have written there meanwhile.
fn verify(old: &Path, new: &Path, source: &Listing) -> Result<()> {
    let copied = listing(new, |path| fs::metadata(path))?;
    let mut mismatches = Vec::new();
    for (path, file) in source {
        let shown = path.display();
        match copied.get(path) {
            None => mismatches.push(format!("\"{shown}\" missing at the new folder")),
            Some(got) => {
                let same = match (file, got) {
                    (None, None) => true,
                    // A failed read counts as a difference.
                    (Some(_), Some(_)) => {
                        same_bytes(&old.join(path), &new.join(path)).unwrap_or(false)
                    }
                    _ => false,
                };
                if !same {
                    mismatches.push(format!("\"{shown}\" content differs at the new folder"));
                }
            }
        }
    }
    for (path, file) in &copied {
        if file.is_some() && !source.contains_key(path) {
            let shown = path.display();
            mismatches.push(format!(
                "\"{shown}\" unexpectedly present at the new folder"
            ));
        }
    }
    if listing(old, |path| fs::metadata(path))? != *source {
        mismatches.push("the current data folder changed during the copy".into());
    }
    if !mismatches.is_empty() {
        bail!("verify failed: {}", mismatches.join("; "));
    }
    Ok(())
}

fn same_bytes(left: &Path, right: &Path) -> io::Result<bool> {
    let (mut left, mut right) = (File::open(left)?, File::open(right)?);
    if left.metadata()?.len() != right.metadata()?.len() {
        return Ok(false);
    }
    let (mut a, mut b) = (vec![0; 1 << 20], vec![0; 1 << 20]);
    loop {
        let read = left.read(&mut a)?;
        if read == 0 {
            return Ok(right.read(&mut b)? == 0);
        }
        right.read_exact(&mut b[..read])?;
        if a[..read] != b[..read] {
            return Ok(false);
        }
    }
}

/// Best effort, newest first. Never recursive: a folder that holds anything
/// this run did not create stays. `UNFINISHED` stays with whatever could not be
/// removed, so the remains are never adopted.
fn undo(made: &[PathBuf]) {
    let mut clean = true;
    for path in made.iter().rev() {
        if clean || !path.ends_with(UNFINISHED) {
            clean &= remove(path).is_ok();
        }
    }
}

/// Removes a file, a link itself, or an empty folder. A missing path is fine.
fn remove(path: &Path) -> io::Result<()> {
    let removed = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir(path),
        // Windows removes a link to a folder as a folder.
        Ok(_) => fs::remove_file(path).or_else(|error| fs::remove_dir(path).map_err(|_| error)),
        Err(error) => Err(error),
    };
    removed.or_else(|error| match error.kind() {
        ErrorKind::NotFound => Ok(()),
        _ => Err(error),
    })
}

/// `<userData>/data-root-migration.json`: outside every data root, so it
/// survives the switch. It is cleared after the deletion, so an interrupted one
/// is offered again.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Marker {
    old_path: String,
    new_path: String,
    status: String,
}

const PENDING_DELETE: &str = "pending-delete";

fn write_marker(marker: &Path, old_path: String, new_path: String) -> Result<()> {
    let record = Marker {
        old_path,
        new_path,
        status: PENDING_DELETE.into(),
    };
    fs::write(marker, serde_json::to_string_pretty(&record)?)
        .with_context(|| format!("writing '{}'", marker.display()))
}

fn pending(marker: &Path, current: &Path) -> Option<String> {
    let record: Marker = serde_json::from_slice(&fs::read(marker).ok()?).ok()?;
    let usable = record.status == PENDING_DELETE
        && Path::new(&record.old_path).is_absolute()
        && resolved(Path::new(&record.new_path)) == resolved(current);
    usable.then_some(record.old_path)
}

fn delete_old(marker: &Path, current: &Path, default: &Path) -> Result<()> {
    let Some(old) = pending(marker, current).map(PathBuf::from) else {
        return Ok(());
    };
    assert_disjoint(&old, current)?;
    // The app runs on the old root until the relaunch, and may run on it again
    // later: a file written there after the copy exists nowhere else. Files
    // only: an interrupted deletion touches the folders and must stay
    // repeatable. Links are not followed, for the same reason.
    let copied_at = fs::metadata(marker)?.modified()?;
    let newer = listing(&old, |path| fs::symlink_metadata(path))?
        .into_iter()
        .find(|(_, file)| file.is_some_and(|(_, modified)| modified > copied_at));
    if let Some((path, _)) = newer {
        bail!(
            "[dataRootMigration] \"{}\" changed after the copy; nothing was deleted",
            old.join(path).display()
        );
    }
    for bucket in BUCKETS {
        let path = old.join(bucket);
        let is_folder = fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir());
        let removed = if is_folder {
            fs::remove_dir_all(&path)
        } else {
            remove(&path)
        };
        removed.with_context(|| format!("deleting '{}'", path.display()))?;
    }
    // The default root is the app's own, so it goes too, unless it holds
    // something the copy did not take.
    if resolved(&old) == resolved(default) {
        _ = fs::remove_dir(&old);
    }
    remove(marker).with_context(|| format!("removing '{}'", marker.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    struct Roots {
        dir: tempfile::TempDir,
        old: PathBuf,
        new: PathBuf,
        marker: PathBuf,
    }

    fn write(path: PathBuf, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    /// An old root with content in all three buckets; the new one is absent.
    fn roots() -> Roots {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old");
        write(old.join("motifs/countdown/v1/index.html"), "one");
        write(old.join("motifs/countdown/v2/index.html"), "two");
        write(old.join("motifs/countdown/v2/logo.png"), "PNG");
        write(old.join("motifs/drafts/d1/index.html"), "draft");
        write(old.join("motifs/.trust.json"), "{}");
        write(old.join("downloads/ffmpeg/ffmpeg.bin"), "BIN");
        write(old.join("cache/media/blob"), "CACHE");
        Roots {
            new: dir.path().join("new"),
            marker: dir.path().join("marker.json"),
            old,
            dir,
        }
    }

    /// Every path under `root`, with the text of the files.
    fn tree(root: &Path) -> BTreeMap<PathBuf, Option<String>> {
        let mut found = BTreeMap::new();
        for entry in fs::read_dir(root).into_iter().flatten() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                found.extend(tree(&path));
                found.insert(path, None);
            } else {
                let text = fs::read_to_string(&path).unwrap();
                found.insert(path, Some(text));
            }
        }
        found
    }

    fn run(roots: &Roots) -> Result<&'static str> {
        migrate(&roots.old, &roots.new, &mut |_| {})
    }

    /// Runs `act` once, after the first file is copied.
    fn run_with(roots: &Roots, act: impl FnOnce()) -> String {
        let mut act = Some(act);
        let error = migrate(&roots.old, &roots.new, &mut |tick| {
            if tick.copied_files == 1 {
                if let Some(act) = act.take() {
                    act();
                }
            }
        });
        format!("{:#}", error.unwrap_err())
    }

    #[cfg(windows)]
    fn link_folder(target: &Path, link: &Path) {
        // A junction needs no privilege, unlike a symbolic link. `mklink` takes
        // a forward slash for a switch.
        let link: PathBuf = link.components().collect();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .args([&link, target])
            .output()
            .unwrap();
        assert!(made.status.success());
    }

    #[cfg(unix)]
    fn link_folder(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[test]
    fn refuses_the_same_a_nested_or_a_containing_root() {
        let r = roots();
        let refused = |new: &Path| format!("{}", assert_disjoint(&r.old, new).unwrap_err());
        assert!(refused(&r.old).contains("is the same as the current one"));
        assert!(refused(&r.old.join("")).contains("same"));
        assert!(refused(&r.old.join("inner/deep")).contains("inside"));
        assert!(refused(r.dir.path()).contains("contain"));
        // A sibling whose name merely starts the same.
        assert!(assert_disjoint(&r.old, &r.dir.path().join("older")).is_ok());

        let link = r.dir.path().join("link");
        link_folder(&r.old, &link);
        assert!(refused(&link).contains("same"));
        assert!(refused(&link.join("inner")).contains("inside"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_spellings_of_one_root_are_the_same() {
        let r = roots();
        let old = r.old.to_str().unwrap();
        for new in [
            old.to_uppercase(),
            format!(r"\\?\{old}"),
            format!(r"{old}\"),
        ] {
            assert!(assert_disjoint(&r.old, Path::new(&new)).is_err(), "{new}");
        }
    }

    #[test]
    fn adopts_a_complete_root_and_copies_nothing_into_it() {
        let r = roots();
        for bucket in BUCKETS {
            assert!(!is_data_root(&r.new));
            fs::create_dir_all(r.new.join(bucket)).unwrap();
        }
        let before = tree(&r.new);
        assert_eq!(run(&r).unwrap(), "adopt");
        assert_eq!(tree(&r.new), before);
    }

    #[test]
    fn copies_all_but_the_cache_and_leaves_the_old_root_alone() {
        let r = roots();
        let before = tree(&r.old);
        let mut ticks = Vec::new();
        let mode = migrate(&r.old, &r.new, &mut |tick| ticks.push(tick)).unwrap();
        assert_eq!(mode, "copy");
        assert_eq!(tree(&r.old), before);

        let expected = before
            .into_iter()
            .map(|(path, text)| (path.strip_prefix(&r.old).unwrap().to_owned(), text))
            .filter(|(path, _)| path == Path::new("cache") || !path.starts_with("cache"))
            .map(|(path, text)| (r.new.join(path), text))
            .collect();
        assert_eq!(tree(&r.new), expected);
        assert!(is_data_root(&r.new));

        let (first, last) = (&ticks[0], ticks.last().unwrap());
        assert_eq!((first.phase, first.copied_files), ("copy", 0));
        assert_eq!(last.phase, "verify");
        assert_eq!(last.copied_files, last.total_files);
        assert_eq!(first.total_files, last.total_files);
        let json = |tick| serde_json::to_value(tick).unwrap();
        assert_eq!(
            json(first),
            serde_json::json!({ "phase": "copy", "copiedFiles": 0, "totalFiles": first.total_files })
        );
        assert!(ticks.iter().any(|tick| json(tick)["bucket"] == "motifs"));
    }

    #[test]
    fn refuses_to_merge_into_a_bucket_with_files() {
        let r = roots();
        write(r.new.join("motifs/mine/v1/index.html"), "mine");
        let before = tree(&r.new);
        let error = format!("{:#}", run(&r).unwrap_err());
        assert!(error.contains("non-empty \"motifs\" folder; refusing to merge"));
        assert_eq!(tree(&r.new), before);
    }

    #[test]
    fn a_failed_copy_leaves_no_new_root() {
        let r = roots();
        let lost = r.old.join("motifs/drafts/d1/index.html");
        run_with(&r, || fs::remove_file(&lost).unwrap());
        assert!(!r.new.exists());
    }

    #[test]
    fn undoing_keeps_what_the_new_root_already_held() {
        let r = roots();
        write(r.new.join("notes.txt"), "mine");
        fs::create_dir(r.new.join("downloads")).unwrap();
        let before = tree(&r.new);
        let lost = r.old.join("motifs/drafts/d1/index.html");
        run_with(&r, || fs::remove_file(&lost).unwrap());
        assert_eq!(tree(&r.new), before);
    }

    #[test]
    fn undoing_removes_a_read_only_copy() {
        let r = roots();
        let file = r.old.join("downloads/ffmpeg/ffmpeg.bin");
        let mut permissions = fs::metadata(&file).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&file, permissions).unwrap();
        run_with(&r, || write(r.old.join("motifs/late"), "late"));
        assert!(!r.new.exists());
    }

    #[test]
    fn a_file_added_by_someone_else_survives_and_is_never_adopted() {
        let r = roots();
        let foreign = r.new.join("motifs/foreign");
        let error = run_with(&r, || write(foreign.clone(), "theirs"));
        assert!(error.contains("unexpectedly present"));
        assert_eq!(fs::read_to_string(&foreign).unwrap(), "theirs");
        assert!(!is_data_root(&r.new));
    }

    #[test]
    fn a_copy_cut_short_is_not_adopted() {
        let r = roots();
        let mut adoptable = Vec::new();
        migrate(&r.old, &r.new, &mut |_| {
            adoptable.push(is_data_root(&r.new))
        })
        .unwrap();
        assert!(!adoptable.contains(&true));
    }

    #[test]
    fn a_write_to_the_old_root_during_the_copy_fails_it() {
        let r = roots();
        let late = r.old.join("motifs/late/v1/index.html");
        let error = run_with(&r, || write(late.clone(), "late"));
        assert!(error.starts_with("verify failed: "));
        assert!(error.contains("changed during the copy"));
        assert!(!r.new.exists());
        assert_eq!(fs::read_to_string(late).unwrap(), "late");
    }

    #[test]
    fn verify_reads_the_content_of_every_file() {
        let r = roots();
        run(&r).unwrap();
        let source = listing(&r.old, |path| fs::metadata(path)).unwrap();
        verify(&r.old, &r.new, &source).unwrap();
        for (path, _) in source.iter().filter(|(_, file)| file.is_some()) {
            let copy = r.new.join(path);
            let text = fs::read(&copy).unwrap();
            // Same length, other bytes.
            fs::write(&copy, vec![b'?'; text.len()]).unwrap();
            let error = format!("{}", verify(&r.old, &r.new, &source).unwrap_err());
            assert!(error.contains(&format!("\"{}\" content differs", path.display())));
            fs::remove_file(&copy).unwrap();
            let error = format!("{}", verify(&r.old, &r.new, &source).unwrap_err());
            assert!(error.contains(&format!("\"{}\" missing", path.display())));
            fs::write(&copy, text).unwrap();
        }
        verify(&r.old, &r.new, &source).unwrap();
    }

    #[test]
    fn copies_what_a_link_holds_but_not_through_a_link_at_the_new_root() {
        let r = roots();
        let outside = r.dir.path().join("outside");
        write(outside.join("index.html"), "linked");
        link_folder(&outside, &r.old.join("motifs/linked"));
        run(&r).unwrap();
        let copied = r.new.join("motifs/linked/index.html");
        assert_eq!(fs::read_to_string(copied).unwrap(), "linked");

        let other = r.dir.path().join("other");
        let empty = r.dir.path().join("empty");
        fs::create_dir(&other).unwrap();
        fs::create_dir(&empty).unwrap();
        link_folder(&empty, &other.join("motifs"));
        assert!(migrate(&r.old, &other, &mut |_| {}).is_err());
        assert!(tree(&empty).is_empty());
    }

    fn mark(r: &Roots) {
        write_marker(
            &r.marker,
            r.old.to_str().unwrap().into(),
            r.new.to_str().unwrap().into(),
        )
        .unwrap();
    }

    #[test]
    fn the_marker_keeps_its_format_and_ignores_anything_else() {
        let r = roots();
        assert_eq!(pending(&r.marker, &r.new), None);
        write_marker(&r.marker, "a".into(), "b".into()).unwrap();
        assert_eq!(
            fs::read_to_string(&r.marker).unwrap(),
            "{\n  \"oldPath\": \"a\",\n  \"newPath\": \"b\",\n  \"status\": \"pending-delete\"\n}"
        );
        // Relative paths name no old copy.
        assert_eq!(pending(&r.marker, Path::new("b")), None);

        mark(&r);
        assert_eq!(pending(&r.marker, &r.new).as_deref(), r.old.to_str());
        // Offered only on the root that replaced it.
        assert_eq!(pending(&r.marker, &r.old), None);
        let done = fs::read_to_string(&r.marker)
            .unwrap()
            .replace("pending-delete", "done");
        fs::write(&r.marker, done).unwrap();
        assert_eq!(pending(&r.marker, &r.new), None);
        fs::write(&r.marker, "{ not json").unwrap();
        assert_eq!(pending(&r.marker, &r.new), None);

        remove(&r.marker).unwrap();
        remove(&r.marker).unwrap();
        assert!(!r.marker.exists());
    }

    #[test]
    fn deletes_only_the_buckets_of_a_chosen_folder() {
        let r = roots();
        write(r.old.join("notes.txt"), "mine");
        run(&r).unwrap();
        mark(&r);
        let copy = tree(&r.new);
        delete_old(&r.marker, &r.new, &r.dir.path().join("default")).unwrap();
        let kept = BTreeMap::from([(r.old.join("notes.txt"), Some("mine".into()))]);
        assert_eq!(tree(&r.old), kept);
        assert_eq!(tree(&r.new), copy);
        assert!(!r.marker.exists());
        // Without a marker there is nothing to delete.
        delete_old(&r.marker, &r.new, &r.old).unwrap();
        assert_eq!(tree(&r.old), kept);
    }

    #[test]
    fn the_default_root_goes_only_when_nothing_else_is_in_it() {
        let r = roots();
        mark(&r);
        fs::create_dir(&r.new).unwrap();
        delete_old(&r.marker, &r.new, &r.old).unwrap();
        assert!(!r.old.exists());

        let style = r.old.join("taste/styles/mine/style.json");
        write(style.clone(), "{}");
        write(r.old.join("motifs/a/v1/index.html"), "a");
        mark(&r);
        delete_old(&r.marker, &r.new, &r.old).unwrap();
        assert!(style.exists());
        assert!(!r.old.join("motifs").exists());
    }

    #[test]
    fn never_deletes_the_root_in_use() {
        let r = roots();
        let before = tree(&r.old);
        mark(&r);
        delete_old(&r.marker, &r.old, &r.old).unwrap();
        let old = || r.old.to_str().unwrap().to_owned();
        write_marker(&r.marker, old(), old()).unwrap();
        assert!(delete_old(&r.marker, &r.old, &r.old).is_err());
        assert_eq!(tree(&r.old), before);
    }

    #[test]
    fn keeps_an_old_copy_written_to_since() {
        let r = roots();
        run(&r).unwrap();
        mark(&r);
        let late = r.old.join("motifs/late/v1/index.html");
        write(late.clone(), "late");
        let marked = fs::metadata(&r.marker).unwrap().modified().unwrap();
        let file = File::options().write(true).open(&late).unwrap();
        file.set_modified(marked + Duration::from_secs(60)).unwrap();
        drop(file);
        let before = tree(&r.old);
        let error = delete_old(&r.marker, &r.new, &r.old).unwrap_err();
        assert!(format!("{error}").contains("changed after the copy"));
        assert_eq!(tree(&r.old), before);
        assert!(r.marker.exists());
    }

    #[test]
    fn an_interrupted_deletion_can_be_repeated() {
        let r = roots();
        mark(&r);
        fs::create_dir(&r.new).unwrap();
        fs::remove_dir_all(r.old.join("motifs/countdown")).unwrap();
        fs::remove_dir_all(r.old.join("cache")).unwrap();
        delete_old(&r.marker, &r.new, &r.old).unwrap();
        assert!(!r.old.exists());
    }

    #[test]
    fn deleting_removes_links_and_read_only_files_but_no_link_target() {
        let r = roots();
        let outside = r.dir.path().join("outside");
        write(outside.join("precious"), "keep");
        link_folder(&outside, &r.old.join("motifs/linked"));
        fs::remove_dir_all(r.old.join("downloads")).unwrap();
        link_folder(&outside, &r.old.join("downloads"));
        let file = r.old.join("motifs/countdown/v1/index.html");
        let mut permissions = fs::metadata(&file).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&file, permissions).unwrap();
        fs::create_dir(&r.new).unwrap();
        mark(&r);
        delete_old(&r.marker, &r.new, &r.old).unwrap();
        assert!(!r.old.exists());
        assert_eq!(
            fs::read_to_string(outside.join("precious")).unwrap(),
            "keep"
        );
    }
}
