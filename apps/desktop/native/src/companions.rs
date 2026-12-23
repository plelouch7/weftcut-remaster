//! Puts what the app keeps for agent clients into its profile, off the caller's
//! thread: the `weftcut` binary and its launch record, the generated plugin and
//! extension files, and the skill folder. What goes in each belongs to
//! `src/main/mcp/{cli,dshPlugin,claudeExtension,skills}Install.ts`.
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

#[napi(object)]
pub struct CompanionFile {
    /// Relative to the folder, with `/`.
    pub path: String,
    pub content: Buffer,
}

#[napi(object)]
pub struct SkillFolder {
    /// `missing` | `incomplete` | `copy_failed`; null when the folder holds
    /// exactly the bundle.
    pub fault: Option<String>,
    /// The folder holds a skill, this version's or an earlier one's.
    pub usable: bool,
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> napi::Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

/// Refreshes the folder of `dest`: the binary at `source`, `launch.json`, and
/// nothing an earlier start left on its way, nor `retired`, a file name of an
/// earlier release. False when no binary is there afterwards.
#[napi]
pub async fn install_cli(
    source: String,
    dest: String,
    launch: String,
    retired: String,
) -> napi::Result<bool> {
    blocking(move || cli(Path::new(&source), Path::new(&dest), &launch, &retired)).await
}

/// Writes `files` into `dir`. A file whose bytes are already right is left
/// alone, and another is replaced by rename: a client reads the old file or the
/// new one, never a part of either.
#[napi]
pub async fn write_companion_files(dir: String, files: Vec<CompanionFile>) -> napi::Result<()> {
    blocking(move || {
        for file in &files {
            let dest = Path::new(&dir).join(&file.path);
            write_changed(&dest, &file.content)
                .map_err(|error| format!("{error}, write '{}'", dest.display()))?;
        }
        Ok(())
    })
    .await?
    .map_err(|error: String| napi::Error::from_reason(error))
}

/// Makes `dest` hold exactly what `source` does. The new tree is staged beside
/// it and swapped in, so a copy that fails halfway leaves the previous one whole.
#[napi]
pub async fn install_skills(
    source: String,
    dest: String,
    required: String,
) -> napi::Result<SkillFolder> {
    blocking(move || {
        let dest = Path::new(&dest);
        let usable = |root: &Path| root.join(&required).join("SKILL.md").exists();
        let fault = skills(Path::new(&source), dest, usable);
        SkillFolder {
            fault: fault.map(Into::into),
            usable: usable(dest),
        }
    })
    .await
}

fn cli(source: &Path, dest: &Path, launch: &str, retired: &str) -> bool {
    const LAUNCH: &str = "launch.json";
    let (Some(dir), Some(name)) = (dest.parent(), dest.file_name().and_then(|n| n.to_str())) else {
        return false;
    };
    // Each step stands alone: a failed one leaves what an earlier start put
    // there, which still serves, and the next start tries again.
    let _ = fs::create_dir_all(dir);
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let entry_name = entry.file_name();
        let scratch = |of: &str| {
            entry_name
                .to_str()
                .and_then(|entry| entry.strip_prefix(of))
                .is_some_and(|rest| rest.starts_with(".new-") || rest.starts_with(".old-"))
        };
        if entry_name == retired || scratch(name) || scratch(LAUNCH) {
            // Fails for a set-aside binary a session still runs.
            let _ = fs::remove_file(entry.path());
        }
    }
    let _ = write_changed(&dir.join(LAUNCH), launch.as_bytes());
    if source.exists() {
        let _ = replace_binary(source, dest);
    }
    dest.exists()
}

/// LANDMINE: never write into `dest`. An agent session may be running it:
/// Linux and macOS refuse to open a running executable for writing (ETXTBSY),
/// and Windows refuses to overwrite or delete one. A rename is allowed on all
/// three, and the running session keeps the file it started.
fn replace_binary(source: &Path, dest: &Path) -> io::Result<()> {
    if same_file(source, dest) {
        return executable(dest);
    }
    let temp = beside(dest, "new");
    let replaced = (|| {
        fs::copy(source, &temp)?;
        executable(&temp)?;
        if !cfg!(windows) || !dest.exists() {
            return fs::rename(&temp, dest);
        }
        // Windows cannot rename onto a running executable either, so the old
        // one steps aside first.
        let aside = beside(dest, "old");
        fs::rename(dest, &aside)?;
        if let Err(error) = fs::rename(&temp, dest) {
            fs::rename(&aside, dest)?;
            return Err(error);
        }
        // Fails while a session still runs it; the next start's sweep retries.
        let _ = fs::remove_file(&aside);
        Ok(())
    })();
    if replaced.is_err() {
        let _ = fs::remove_file(&temp);
    }
    replaced
}

#[cfg(unix)]
fn executable(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn executable(_: &Path) -> io::Result<()> {
    Ok(())
}

fn write_changed(dest: &Path, content: &[u8]) -> io::Result<()> {
    if fs::read(dest).is_ok_and(|current| current == content) {
        return Ok(());
    }
    if let Some(dir) = dest.parent() {
        fs::create_dir_all(dir)?;
    }
    let temp = beside(dest, "new");
    let written = fs::write(&temp, content).and_then(|()| fs::rename(&temp, dest));
    if written.is_err() {
        let _ = fs::remove_file(&temp);
    }
    written
}

/// A name in the same folder no other write uses.
fn beside(path: &Path, kind: &str) -> PathBuf {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    suffixed(
        path,
        &format!(".{kind}-{}-{:x}", std::process::id(), now.as_nanos()),
    )
}

fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn skills(source: &Path, dest: &Path, usable: impl Fn(&Path) -> bool) -> Option<&'static str> {
    if !source.exists() {
        return Some("missing");
    }
    // Judge the source, not the result: copying an empty tree over a previous
    // launch's good copy succeeds and leaves a usable destination.
    if !usable(source) {
        return Some("incomplete");
    }
    let staging = suffixed(dest, ".new");
    let retired = suffixed(dest, ".old");
    let copied = (|| {
        // Leftovers of a start that died mid-swap.
        remove(&staging)?;
        remove(&retired)?;
        if same_tree(source, dest).unwrap_or(false) {
            return Ok(());
        }
        copy_tree(source, &staging)?;
        if dest.exists() {
            fs::rename(dest, &retired)?;
        }
        if let Err(error) = fs::rename(&staging, dest) {
            if retired.exists() {
                fs::rename(&retired, dest)?;
            }
            return Err(error);
        }
        // A tree a file handle still pins is cleared at the next start.
        let _ = remove(&retired);
        Ok(())
    })();
    if copied.is_err() {
        let _ = remove(&staging);
    }
    (copied.is_err() || !usable(dest)).then_some("copy_failed")
}

fn remove(path: &Path) -> io::Result<()> {
    let removed = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    match removed {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Both hold the same names and the same bytes. Anything but folders and plain
/// files counts as a difference.
fn same_tree(a: &Path, b: &Path) -> io::Result<bool> {
    let list = |dir: &Path| -> io::Result<Vec<_>> {
        let mut entries = fs::read_dir(dir)?
            .map(|entry| entry.and_then(|e| Ok((e.file_name(), e.file_type()?))))
            .collect::<io::Result<Vec<_>>>()?;
        entries.sort_by(|x, y| x.0.cmp(&y.0));
        Ok(entries)
    };
    let (left, right) = (list(a)?, list(b)?);
    if left.len() != right.len() {
        return Ok(false);
    }
    for ((name, kind), (other_name, other_kind)) in left.iter().zip(&right) {
        let (x, y) = (a.join(name), b.join(name));
        let same = name == other_name
            && if kind.is_dir() && other_kind.is_dir() {
                same_tree(&x, &y)?
            } else {
                kind.is_file() && other_kind.is_file() && same_file(&x, &y)
            };
        if !same {
            return Ok(false);
        }
    }
    Ok(true)
}

/// False as well when either cannot be read.
fn same_file(a: &Path, b: &Path) -> bool {
    let size = |path: &Path| fs::metadata(path).map(|meta| meta.len()).ok();
    size(a).is_some()
        && size(a) == size(b)
        && matches!((fs::read(a), fs::read(b)), (Ok(a), Ok(b)) if a == b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::io::Read;

    const NAME: &str = if cfg!(windows) {
        "weftcut.exe"
    } else {
        "weftcut"
    };

    fn names(dir: &Path) -> BTreeSet<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect()
    }

    fn set(names: &[&str]) -> BTreeSet<String> {
        names.iter().map(ToString::to_string).collect()
    }

    fn put(path: PathBuf, text: &str) -> PathBuf {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        path
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    #[test]
    fn the_binary_is_copied_then_replaced_and_leftovers_are_swept() {
        let root = tempfile::tempdir().unwrap();
        let source = put(root.path().join("shipped"), "binary v1");
        let dir = root.path().join("cli");
        let dest = dir.join(NAME);
        for old in [
            "old-shim.cjs",
            "notes.txt",
            "launch.json.new-41-abc",
            &format!("{NAME}.old-41-abc"),
            &format!("{NAME}.new-41-abc"),
        ] {
            put(dir.join(old), "x");
        }
        assert!(cli(&source, &dest, "{1}", "old-shim.cjs"));
        assert_eq!(read(&dest), "binary v1");
        assert_eq!(names(&dir), set(&[NAME, "launch.json", "notes.txt"]));

        fs::write(&source, "binary v2").unwrap();
        assert!(cli(&source, &dest, "{2}", "old-shim.cjs"));
        assert_eq!(read(&dest), "binary v2");
        assert_eq!(read(&dir.join("launch.json")), "{2}");
        assert_eq!(names(&dir), set(&[NAME, "launch.json", "notes.txt"]));
    }

    #[test]
    fn a_session_keeps_the_binary_it_started() {
        let root = tempfile::tempdir().unwrap();
        let source = put(root.path().join("shipped"), "binary v1");
        let dest = root.path().join("cli").join(NAME);
        cli(&source, &dest, "{}", "");
        let mut held = fs::File::open(&dest).unwrap();
        fs::write(&source, "binary v2").unwrap();
        cli(&source, &dest, "{}", "");
        let mut kept = String::new();
        held.read_to_string(&mut kept).unwrap();
        assert_eq!(kept, "binary v1");
        assert_eq!(read(&dest), "binary v2");
    }

    /// The set-aside path for what it exists for: an executable that runs.
    #[cfg(windows)]
    #[test]
    fn a_running_binary_is_replaced() {
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("cli").join(NAME);
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
        assert!(cli(&system.join("PING.EXE"), &dest, "{}", ""));
        let mut session = std::process::Command::new(&dest)
            .args(["-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let next = put(root.path().join("shipped"), "binary v2");
        let installed = cli(&next, &dest, "{}", "");
        let running = session.try_wait().unwrap().is_none();
        session.kill().unwrap();
        session.wait().unwrap();
        assert!(installed && running);
        assert_eq!(read(&dest), "binary v2");
    }

    #[test]
    fn without_a_shipped_binary_an_earlier_copy_serves_and_the_launch_is_recorded() {
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("cli").join(NAME);
        let missing = root.path().join("nope");
        assert!(!cli(&missing, &dest, "{1}", ""));
        assert_eq!(read(&dest.with_file_name("launch.json")), "{1}");
        fs::write(&dest, "an earlier copy").unwrap();
        assert!(cli(&missing, &dest, "{1}", ""));
        assert_eq!(read(&dest), "an earlier copy");
    }

    #[cfg(unix)]
    #[test]
    fn the_binary_is_executable_whatever_the_shipped_file_was() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let source = put(root.path().join("shipped"), "binary");
        let dest = root.path().join("cli").join(NAME);
        let narrow = fs::Permissions::from_mode(0o644);
        fs::set_permissions(&source, narrow.clone()).unwrap();
        for _ in 0..2 {
            cli(&source, &dest, "{}", "");
            let mode = fs::metadata(&dest).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o755);
            fs::set_permissions(&dest, narrow.clone()).unwrap();
        }
    }

    #[test]
    fn only_a_changed_file_is_written() {
        let root = tempfile::tempdir().unwrap();
        let dest = root.path().join("plugin/locale/en.json");
        write_changed(&dest, b"one").unwrap();
        // A replaced file would carry a new time.
        let then = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        fs::File::options()
            .write(true)
            .open(&dest)
            .unwrap()
            .set_modified(then)
            .unwrap();
        write_changed(&dest, b"one").unwrap();
        assert_eq!(fs::metadata(&dest).unwrap().modified().unwrap(), then);
        write_changed(&dest, b"two").unwrap();
        assert_eq!(read(&dest), "two");
        assert_eq!(names(dest.parent().unwrap()), set(&["en.json"]));
        // A file where the folder should be.
        put(root.path().join("taken"), "");
        assert!(write_changed(&root.path().join("taken/en.json"), b"x").is_err());
    }

    fn usable(root: &Path) -> bool {
        root.join("weftcut/SKILL.md").exists()
    }

    #[test]
    fn the_skill_folder_mirrors_the_bundle() {
        let root = tempfile::tempdir().unwrap();
        let (source, dest) = (root.path().join("bundle"), root.path().join("skills"));
        put(source.join("weftcut/SKILL.md"), "skill v1");
        put(source.join("weftcut/craft/retired.md"), "dropped in v2");
        // Left by a start that died mid-swap.
        put(root.path().join("skills.new/half.md"), "x");
        put(root.path().join("skills.old/weftcut/SKILL.md"), "x");
        assert_eq!(skills(&source, &dest, usable), None);
        assert_eq!(
            read(&dest.join("weftcut/craft/retired.md")),
            "dropped in v2"
        );
        assert!(same_tree(&source, &dest).unwrap());

        fs::remove_dir_all(source.join("weftcut/craft")).unwrap();
        assert_eq!(skills(&source, &dest, usable), None);
        assert!(!dest.join("weftcut/craft").exists());
        // Same size, other bytes.
        put(dest.join("weftcut/SKILL.md"), "skill v0");
        assert_eq!(skills(&source, &dest, usable), None);
        assert_eq!(read(&dest.join("weftcut/SKILL.md")), "skill v1");
        assert_eq!(names(root.path()), set(&["bundle", "skills"]));
    }

    #[test]
    fn a_bundle_that_cannot_be_installed_leaves_the_earlier_copy() {
        let root = tempfile::tempdir().unwrap();
        let (source, dest) = (root.path().join("bundle"), root.path().join("skills"));
        put(dest.join("weftcut/SKILL.md"), "earlier");
        assert_eq!(skills(&source, &dest, usable), Some("missing"));
        put(
            source.join("weftcut/motif-authoring.md"),
            "no skill beside it",
        );
        assert_eq!(skills(&source, &dest, usable), Some("incomplete"));
        assert_eq!(read(&dest.join("weftcut/SKILL.md")), "earlier");

        // A plain file where the profile belongs.
        put(source.join("weftcut/SKILL.md"), "skill");
        let blocked = put(root.path().join("profile"), "").join("skills");
        assert_eq!(skills(&source, &blocked, usable), Some("copy_failed"));
    }
}
