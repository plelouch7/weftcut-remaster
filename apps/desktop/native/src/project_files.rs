//! Lists, stats and copies the files of a project folder off the caller's
//! thread. Which files those are is the host's to say
//! (`src/main/state/projectContent.ts`, `relink.ts`, `poolFiles.ts`).
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
use std::fs::{self, Metadata};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use napi_derive::napi;

use crate::synced_write::{errno, WriteFault};

#[napi(object)]
pub struct PathStat {
    pub is_file: bool,
    pub size: i64,
    /// Whole seconds, rounded down.
    pub mtime_secs: i64,
}

#[napi(object)]
#[derive(Debug, PartialEq)]
pub struct FolderFile {
    /// Below the listed folder, `/`-separated; empty for the listed path itself.
    pub path: String,
    pub size: i64,
}

#[napi(object)]
pub struct FolderListing {
    pub files: Vec<FolderFile>,
    pub fault: Option<WriteFault>,
}

#[napi(object)]
pub struct EntryCopy {
    /// Files placed; 0 when nothing is at the source.
    pub files: u32,
    pub fault: Option<WriteFault>,
}

/// What each path names, links followed; null when nothing readable is there.
#[napi]
pub async fn stat_paths(paths: Vec<String>) -> napi::Result<Vec<Option<PathStat>>> {
    off_thread(move || stats(&paths)).await
}

/// Every regular file under `dir` at any depth but links, hidden and `*.tmp`
/// names. What cannot be read is left out.
#[napi]
pub async fn walk_folder(dir: String) -> napi::Result<Vec<FolderFile>> {
    off_thread(move || {
        let mut out = Vec::new();
        // Without a fault to report: `lenient` swallows each where it happens.
        let _ = visit(
            Path::new(&dir),
            "",
            Walk {
                scratch: false,
                lenient: true,
            },
            &mut out,
        );
        out
    })
    .await
}

/// The files `copy_entry` would copy from `path`, in name order; `scratch`
/// adds the hidden and `*.tmp` names inside a folder. Nothing for a link or a
/// missing path.
#[napi]
pub async fn list_entry(path: String, scratch: bool) -> napi::Result<FolderListing> {
    off_thread(move || match list(Path::new(&path), scratch) {
        Ok(files) => FolderListing { files, fault: None },
        Err(failure) => FolderListing {
            files: Vec::new(),
            fault: Some(failure.fault()),
        },
    })
    .await
}

/// Copies a folder whole or one file, making the folders above it; nothing for
/// a link or a missing path. Stops at the first file that fails. `link` allows
/// hard links; `keep` leaves alone a `to` that is already there.
#[napi]
pub async fn copy_entry(
    from: String,
    to: String,
    link: bool,
    keep: bool,
) -> napi::Result<EntryCopy> {
    off_thread(move || {
        let link: Option<Link> = link.then_some(|src, dst| fs::hard_link(src, dst));
        match copy_root(Path::new(&from), Path::new(&to), link, keep) {
            Ok(files) => EntryCopy { files, fault: None },
            Err(failure) => EntryCopy {
                files: 0,
                fault: Some(failure.fault()),
            },
        }
    })
    .await
}

async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> napi::Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[derive(Debug)]
struct Failure {
    error: io::Error,
    doing: &'static str,
    path: PathBuf,
}

impl Failure {
    fn fault(&self) -> WriteFault {
        let code = errno(&self.error);
        let (error, doing, path) = (&self.error, self.doing, self.path.display());
        WriteFault {
            code: code.map(Into::into),
            message: match code {
                Some(code) => format!("{code}: {error}, {doing} '{path}'"),
                None => format!("{error}, {doing} '{path}'"),
            },
        }
    }
}

trait Doing<T> {
    fn doing(self, doing: &'static str, path: &Path) -> Result<T, Failure>;
}

impl<T> Doing<T> for io::Result<T> {
    fn doing(self, doing: &'static str, path: &Path) -> Result<T, Failure> {
        self.map_err(|error| Failure {
            error,
            doing,
            path: path.into(),
        })
    }
}

fn stats(paths: &[String]) -> Vec<Option<PathStat>> {
    // A few at once: on a network drive each stat is a round trip.
    std::thread::scope(|scope| {
        let parts: Vec<_> = paths
            .chunks(paths.len().div_ceil(4).max(64))
            .map(|part| scope.spawn(|| part.iter().map(|path| stat(path)).collect::<Vec<_>>()))
            .collect();
        parts
            .into_iter()
            .flat_map(|part| part.join().expect("a stat does not panic"))
            .collect()
    })
}

fn stat(path: &str) -> Option<PathStat> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    Some(PathStat {
        is_file: meta.is_file(),
        size: meta.len() as i64,
        mtime_secs: match modified.duration_since(UNIX_EPOCH) {
            Ok(after) => after.as_secs() as i64,
            Err(before) => -(before.duration().as_secs_f64().ceil() as i64),
        },
    })
}

fn lstat(path: &Path) -> Result<Option<Metadata>, Failure> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).doing("lstat", path),
    }
}

/// Not project content: hidden files and the temporary files of an import or
/// a copy still running.
fn is_scratch(name: &str) -> bool {
    name.starts_with('.') || name.ends_with(".tmp")
}

fn list(path: &Path, scratch: bool) -> Result<Vec<FolderFile>, Failure> {
    let mut out = Vec::new();
    match lstat(path)? {
        Some(meta) if meta.is_dir() => {
            visit(
                path,
                "",
                Walk {
                    scratch,
                    lenient: false,
                },
                &mut out,
            )?;
        }
        Some(meta) if meta.is_file() => out.push(FolderFile {
            path: String::new(),
            size: meta.len() as i64,
        }),
        _ => {}
    }
    // Name by name in UTF-16 order, as a JavaScript sort of each folder gives.
    out.sort_by_cached_key(|file| {
        file.path
            .split('/')
            .map(|name| name.encode_utf16().collect())
            .collect::<Vec<Vec<u16>>>()
    });
    Ok(out)
}

#[derive(Clone, Copy)]
struct Walk {
    scratch: bool,
    lenient: bool,
}

fn visit(dir: &Path, above: &str, walk: Walk, out: &mut Vec<FolderFile>) -> Result<(), Failure> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) if walk.lenient => return Ok(()),
        Err(error) => return Err(error).doing("scandir", dir),
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) if walk.lenient => continue,
            Err(error) => return Err(error).doing("scandir", dir),
        };
        // A name that is no Unicode cannot be a project path.
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !walk.scratch && is_scratch(&name) {
            continue;
        }
        let at = entry.path();
        // LANDMINE: a stat, never the size in the directory entry. NTFS does
        // not update that one when the file is written through another hard
        // link, and Save As links media.
        let meta = match lstat(&at) {
            Ok(Some(meta)) => meta,
            Ok(None) => continue,
            Err(_) if walk.lenient => continue,
            Err(failure) => return Err(failure),
        };
        let path = if above.is_empty() {
            name
        } else {
            format!("{above}/{name}")
        };
        if meta.is_dir() {
            visit(&at, &path, walk, out)?;
        } else if meta.is_file() {
            out.push(FolderFile {
                path,
                size: meta.len() as i64,
            });
        }
    }
    Ok(())
}

type Link = fn(&Path, &Path) -> io::Result<()>;

fn copy_root(from: &Path, to: &Path, link: Option<Link>, keep: bool) -> Result<u32, Failure> {
    if keep && lstat(to)?.is_some() {
        return Ok(0);
    }
    if let (Some(_), Some(above)) = (lstat(from)?, to.parent()) {
        fs::create_dir_all(above).doing("mkdir", above)?;
    }
    copy(from, to, link)
}

fn copy(src: &Path, dst: &Path, link: Option<Link>) -> Result<u32, Failure> {
    let Some(meta) = lstat(src)? else {
        return Ok(0);
    };
    if meta.is_dir() {
        fs::create_dir_all(dst).doing("mkdir", dst)?;
        let mut files = 0;
        for entry in fs::read_dir(src).doing("scandir", src)? {
            let name = entry.doing("scandir", src)?.file_name();
            if !is_scratch(&name.to_string_lossy()) {
                files += copy(&src.join(&name), &dst.join(&name), link)?;
            }
        }
        Ok(files)
    } else if meta.is_file() {
        place(src, dst, &meta, link)?;
        Ok(1)
    } else {
        Ok(0)
    }
}

/// Places the bytes of the file `src` at `dst`, with the source's times so the
/// next open finds it unchanged without reading it: a clone where the volume
/// makes one; else, when `link` allows and nothing is at `dst` yet, a hard
/// link; else a byte copy. A clone or copy is written under a temporary name
/// and renamed over `dst`, never into it: a file already at `dst` may be a
/// link into another folder, and writing into it would change that folder's
/// file. Any failure to clone or link means the volume makes none here (FAT
/// and exFAT report a link refusal under several codes), so the next way is
/// tried.
fn place(src: &Path, dst: &Path, meta: &Metadata, link: Option<Link>) -> Result<(), Failure> {
    let temp = dst.with_file_name(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let cloned = clone(src, &temp, meta).is_ok();
    if !cloned {
        let _ = fs::remove_file(&temp);
        if let Some(link) = link {
            // LANDMINE: the link is made at `dst` itself, never at a temporary
            // name renamed into place. On NTFS renaming any name of a file
            // needs delete access against every open handle of that file, and a
            // decoder holds the source open without FILE_SHARE_DELETE
            // (cache/mod.rs), so the rename of a fresh link fails while the
            // clip plays. A link is the source file itself: its times are
            // already the source's.
            if lstat(dst)?.is_none() && link(src, dst).is_ok() {
                return Ok(());
            }
        }
    }
    let placed = (|| {
        if !cloned {
            fs::copy(src, &temp).doing("copyfile", src)?;
        }
        copy_times(&temp, meta).doing("utime", &temp)?;
        fs::rename(&temp, dst).doing("rename", dst)
    })();
    if placed.is_err() {
        let _ = fs::remove_file(&temp);
    }
    placed
}

fn copy_times(file: &Path, from: &Metadata) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    // The least that sets a time: a copy keeps the source's read-only flag,
    // which refuses to be opened for writing.
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.access_mode(windows::Win32::Storage::FileSystem::FILE_WRITE_ATTRIBUTES.0);
    }
    #[cfg(not(windows))]
    options.read(true);
    options.open(file)?.set_times(
        fs::FileTimes::new()
            .set_accessed(from.accessed()?)
            .set_modified(from.modified()?),
    )
}

/// `dst` must not exist; a failure may leave it behind.
#[cfg(target_os = "linux")]
fn clone(src: &Path, dst: &Path, meta: &Metadata) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let from = fs::File::open(src)?;
    let to = fs::File::create_new(dst)?;
    // SAFETY: both descriptors are open for the whole call.
    if unsafe { libc::ioctl(to.as_raw_fd(), libc::FICLONE, from.as_raw_fd()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    fs::set_permissions(dst, meta.permissions())
}

#[cfg(target_os = "macos")]
fn clone(src: &Path, dst: &Path, _: &Metadata) -> io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let [src, dst] = [src, dst].map(|path| CString::new(path.as_os_str().as_bytes()));
    let (src, dst) = (src?, dst?);
    // SAFETY: both are NUL-terminated and outlive the call.
    if unsafe { libc::clonefile(src.as_ptr(), dst.as_ptr(), 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn clone(_: &Path, _: &Path, _: &Metadata) -> io::Result<()> {
    Err(ErrorKind::Unsupported.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    const LINK: Option<Link> = Some(|src, dst| fs::hard_link(src, dst));

    fn put(root: &Path, path: &str, text: &str) -> PathBuf {
        let at = root.join(path);
        fs::create_dir_all(at.parent().unwrap()).unwrap();
        fs::write(&at, text).unwrap();
        at
    }

    fn names(files: &[FolderFile]) -> Vec<&str> {
        files.iter().map(|file| file.path.as_str()).collect()
    }

    /// Every name in the folder, temporary ones included.
    fn held(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[cfg(windows)]
    fn link_folder(target: &Path, at: &Path) {
        // A junction: a symbolic link needs a privilege the test may not have.
        let made = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .args([at, target])
            .output()
            .unwrap();
        assert!(made.status.success());
    }
    #[cfg(unix)]
    fn link_folder(target: &Path, at: &Path) {
        std::os::unix::fs::symlink(target, at).unwrap();
    }

    #[test]
    fn stats_come_back_in_order_and_null_where_nothing_is() {
        let dir = tempfile::tempdir().unwrap();
        let paths: Vec<String> = (0..300)
            .map(|i| {
                let at = dir.path().join(format!("{i}"));
                if i % 3 > 0 {
                    fs::write(&at, "x".repeat(i)).unwrap();
                }
                at.to_str().unwrap().into()
            })
            .collect();
        for (i, found) in stats(&paths).iter().enumerate() {
            let size = found.as_ref().map(|found| found.size);
            assert_eq!(size, (i % 3 > 0).then_some(i as i64));
        }
        let folder = stat(dir.path().to_str().unwrap()).unwrap();
        assert!(!folder.is_file);
        assert!(stats(&[]).is_empty());
    }

    #[test]
    fn a_time_is_rounded_down_on_both_sides_of_1970() {
        let dir = tempfile::tempdir().unwrap();
        let file = put(dir.path(), "a", "a");
        for (time, secs) in [
            (
                UNIX_EPOCH + Duration::from_millis(1_700_000_000_900),
                1_700_000_000,
            ),
            (UNIX_EPOCH - Duration::from_millis(1_500), -2),
        ] {
            let open = fs::File::options().write(true).open(&file).unwrap();
            open.set_modified(time).unwrap();
            drop(open);
            assert_eq!(stat(file.to_str().unwrap()).unwrap().mtime_secs, secs);
        }
    }

    #[test]
    fn a_list_is_what_a_copy_makes() {
        let dir = tempfile::tempdir().unwrap();
        let from = dir.path().join("from");
        for path in ["b.mp4", "a/z.wav", "a/é.wav", "C.mp4", "a/deep/y.png"] {
            put(&from, path, path);
        }
        for path in [".DS_Store", "new.mp4.tmp", ".cache/x", "a/.voice"] {
            put(&from, path, "scratch");
        }
        let outside = dir.path().join("outside");
        put(&outside, "theirs.mp4", "theirs");
        link_folder(&outside, &from.join("linked"));

        let listed = list(&from, false).unwrap();
        assert_eq!(
            names(&listed),
            ["C.mp4", "a/deep/y.png", "a/z.wav", "a/é.wav", "b.mp4"]
        );
        for file in &listed {
            assert_eq!(file.size, file.path.len() as i64);
        }
        let to = dir.path().join("to");
        assert_eq!(copy(&from, &to, LINK).unwrap(), 5);
        assert_eq!(list(&to, true).unwrap(), listed);
        assert_eq!(names(&list(&from, true).unwrap()).len(), 9);

        // Of a file, itself; of a link or nothing, nothing.
        assert_eq!(names(&list(&from.join("b.mp4"), false).unwrap()), [""]);
        for none in ["linked", "gone"] {
            assert!(list(&from.join(none), false).unwrap().is_empty());
            assert_eq!(copy(&from.join(none), &to.join(none), LINK).unwrap(), 0);
            assert!(lstat(&to.join(none)).unwrap().is_none());
        }
    }

    #[test]
    fn a_walk_starts_through_a_link_and_follows_none_below() {
        let dir = tempfile::tempdir().unwrap();
        let media = dir.path().join("drive");
        put(&media, "sub/clip.mp4", "clip");
        put(&media, "sub/half.mp4.tmp", "half");
        link_folder(&media, &dir.path().join("Media"));
        link_folder(dir.path(), &media.join("loop"));
        let mut out = Vec::new();
        let walk = Walk {
            scratch: false,
            lenient: true,
        };
        visit(&dir.path().join("Media"), "", walk, &mut out).unwrap();
        assert_eq!(names(&out), ["sub/clip.mp4"]);
        visit(&dir.path().join("gone"), "", walk, &mut out).unwrap();
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn a_size_is_the_one_written_through_another_link() {
        let dir = tempfile::tempdir().unwrap();
        let here = put(dir.path(), "here/clip.mp4", "clip");
        fs::create_dir(dir.path().join("there")).unwrap();
        fs::hard_link(&here, dir.path().join("there/clip.mp4")).unwrap();
        fs::write(&here, "a longer clip").unwrap();
        assert_eq!(list(&dir.path().join("there"), false).unwrap()[0].size, 13);
    }

    #[test]
    fn a_copy_keeps_the_time_and_the_source_apart() {
        let dir = tempfile::tempdir().unwrap();
        let src = put(dir.path(), "a.md", "taste");
        let time = SystemTime::now() - Duration::from_secs(90_000);
        let open = fs::File::options().write(true).open(&src).unwrap();
        open.set_modified(time).unwrap();
        drop(open);
        let mut only_read = fs::metadata(&src).unwrap().permissions();
        only_read.set_readonly(true);
        fs::set_permissions(&src, only_read.clone()).unwrap();

        let dst = dir.path().join("new/a.md");
        copy_root(&src, &dst, None, false).unwrap();
        let [from, to] = [&src, &dst].map(|path| fs::metadata(path).unwrap());
        assert_eq!(to.modified().unwrap(), from.modified().unwrap());
        #[allow(clippy::permissions_set_readonly_false)]
        only_read.set_readonly(false);
        for path in [&src, &dst] {
            fs::set_permissions(path, only_read.clone()).unwrap();
        }
        fs::write(&dst, "edited").unwrap();
        assert_eq!(fs::read_to_string(&src).unwrap(), "taste");
        assert_eq!(held(dst.parent().unwrap()), ["a.md"]);
    }

    #[test]
    fn a_volume_that_makes_no_link_gets_the_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let src = put(dir.path(), "clip.mp4", "clip");
        let dst = dir.path().join("to/clip.mp4");
        copy_root(
            &src,
            &dst,
            Some(|_, _| Err(ErrorKind::IsADirectory.into())),
            false,
        )
        .unwrap();
        fs::write(&src, "other").unwrap();
        assert_eq!(fs::read_to_string(&dst).unwrap(), "clip");
        assert_eq!(held(dst.parent().unwrap()), ["clip.mp4"]);
    }

    #[test]
    fn a_file_at_the_target_is_replaced_never_written_into() {
        let dir = tempfile::tempdir().unwrap();
        let src = put(dir.path(), "from/clip.mp4", "clip");
        let theirs = put(dir.path(), "elsewhere/clip.mp4", "theirs");
        fs::create_dir(dir.path().join("to")).unwrap();
        let dst = dir.path().join("to/clip.mp4");
        fs::hard_link(&theirs, &dst).unwrap();

        assert_eq!(copy_root(&src, &dst, LINK, true).unwrap(), 0);
        assert_eq!(fs::read_to_string(&dst).unwrap(), "theirs");
        assert_eq!(copy_root(&src, &dst, LINK, false).unwrap(), 1);
        assert_eq!(fs::read_to_string(&dst).unwrap(), "clip");
        assert_eq!(fs::read_to_string(&theirs).unwrap(), "theirs");
    }

    #[test]
    fn a_failure_names_the_file_and_leaves_no_part_of_it() {
        let dir = tempfile::tempdir().unwrap();
        let src = put(dir.path(), "from/clip.mp4", "clip");
        // A folder is where the file must go.
        put(dir.path(), "to/clip.mp4/inside", "kept");
        let to = dir.path().join("to");
        let failure = copy(&dir.path().join("from"), &to, None).unwrap_err();
        assert!(failure.fault().message.contains("clip.mp4"));
        assert_eq!(held(&to), ["clip.mp4"]);
        assert!(to.join("clip.mp4/inside").exists());
        assert!(src.exists());
    }

    #[cfg(windows)]
    mod windows {
        use super::*;
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

        fn linked(a: &Path, b: &Path) -> bool {
            // Written through one name, read through the other.
            fs::write(a, "written through one").unwrap();
            fs::read_to_string(b).unwrap() == "written through one"
        }

        #[test]
        fn media_is_linked_even_while_a_decoder_holds_it() {
            let dir = tempfile::tempdir().unwrap();
            let src = put(dir.path(), "clip.mp4", "clip");
            let (read, write) = (1, 2);
            let held_open = fs::OpenOptions::new()
                .read(true)
                .share_mode(read | write)
                .open(&src)
                .unwrap();
            let dst = dir.path().join("to/clip.mp4");
            copy_root(&src, &dst, LINK, false).unwrap();
            assert_eq!(
                fs::metadata(&src).unwrap().last_write_time(),
                fs::metadata(&dst).unwrap().last_write_time()
            );
            assert_eq!(held(dst.parent().unwrap()), ["clip.mp4"]);
            drop(held_open);
            assert!(linked(&src, &dst));
        }

        #[test]
        fn a_file_another_program_holds_fails_the_copy_as_busy() {
            let dir = tempfile::tempdir().unwrap();
            let src = put(dir.path(), "from/clip.mp4", "clip");
            let _held = fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&src)
                .unwrap();
            let to = dir.path().join("to");
            let fault = copy(&dir.path().join("from"), &to, None)
                .unwrap_err()
                .fault();
            assert_eq!(fault.code.as_deref(), Some("EBUSY"));
            assert!(held(&to).is_empty());
        }
    }
}
