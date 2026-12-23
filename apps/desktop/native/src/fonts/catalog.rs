//! The font face catalog: every face of every font file in the system font
//! directories and in the open project's `Fonts/`, keyed by face, not family.
//! Owns scanning, the index, the record file and the bytes of one face.
//! Matching a request to a face is src/shared/fonts/resolve.ts. Not part of the
//! cross-OS determinism contract for system faces: different machines,
//! different files.
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use super::sfnt::{self, Identity, Weight};

/// How long a file must have been left alone for its stamp to be believed
/// (ADR 0164). Its twin is `STAMP_SETTLE_MS` in
/// src/main/motif/packageRevisions.ts.
const STAMP_SETTLE_MS: i64 = 2000;

/// The sfnt format's own limit: its offsets are 32-bit.
const MAX_FILE_BYTES: u64 = u32::MAX as u64;

/// A font file on disk without its bytes. Times are nanoseconds and `ino` the
/// file id (0 where the file system has none), as decimal strings: JavaScript
/// numbers do not hold them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stamp {
    size: u64,
    mtime_ns: String,
    ctime_ns: String,
    ino: String,
}

/// One face a font file holds.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileFace {
    /// The face's key. For a single-face file, the SHA-256 of the file. For a
    /// face of a collection, the SHA-256 of `<file digest hex>#<face index>`.
    pub sha256: String,
    /// Face index inside a collection; `None` for a single-face file.
    pub ttc_index: Option<u32>,
    #[serde(flatten)]
    pub identity: Identity,
}

/// What a font file's bytes came to: the file's SHA-256 and its readable faces.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileFaces {
    file_sha: String,
    faces: Vec<FileFace>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct FileRecord {
    stamp: Stamp,
    #[serde(flatten)]
    file: FileFaces,
}

#[derive(Clone)]
pub struct Entry {
    pub face: FileFace,
    /// Size of the file on disk (the whole collection for a collection face).
    pub size: u64,
    pub path: String,
    /// SHA-256 of the whole file, checked when the bytes are served by a file
    /// that no longer shows `stamp`.
    file_sha: String,
    /// The settled stamp the file was indexed under, or `None` when its bytes
    /// belong to no settled stamp and are hashed on every serve.
    stamp: Option<Stamp>,
}

#[derive(Default)]
struct State {
    /// Grows whenever the face set or `complete` changes.
    revision: u32,
    system: Vec<Entry>,
    system_scanned: bool,
    project_dir: Option<String>,
    /// Bumped by every project switch; a scan that finds it moved since it
    /// started drops its result.
    project_generation: u64,
    /// The project directory's first scan has landed; true with none.
    project_indexed: bool,
    project: Vec<Entry>,
}

/// The catalog at one moment, project faces first.
pub struct Index {
    pub revision: u32,
    /// The system scan has landed and the open project's `Fonts/` has been
    /// read once.
    pub complete: bool,
    pub project: Vec<Entry>,
    pub system: Vec<Entry>,
}

struct SystemScan {
    done: bool,
    records: FileRecords,
}

struct ProjectScan {
    /// The last `Catalog::project_asks` a landed scan answers.
    answered: u64,
    /// These last the process only: reopening a project reads its `Fonts/`
    /// once, which holds only the faces it collected, and no record of this
    /// machine's stamps is written into a folder that travels.
    records: FileRecords,
}

/// One per app. The system scan runs once; the project's faces are replaced by
/// each `rescan_project`. A project face and a system face with the same key
/// serve the same bytes, so `face_file` may answer either. A file is read and
/// hashed only when it does not show its recorded stamp: ADR 0164's rule,
/// applied to font files (`FileRecords`).
///
/// The scans and the byte reads block; the rest only takes `state`, which no
/// scan holds while it touches the disk.
pub struct Catalog {
    system_dirs: Vec<String>,
    settle_ms: i64,
    state: Mutex<State>,
    system_scan: Mutex<SystemScan>,
    project_scan: Mutex<ProjectScan>,
    project_asks: AtomicU64,
}

impl Catalog {
    /// `record_file` keeps the system files' records across launches; without
    /// one they last the process. `generation` names the code that derived them
    /// (the app version): a record file of another generation is dropped, so a
    /// release that reads fonts differently reads every file once.
    pub fn new(system_dirs: Vec<String>, record_file: Option<PathBuf>, generation: String) -> Self {
        Self {
            system_dirs,
            settle_ms: STAMP_SETTLE_MS,
            state: Mutex::new(State {
                project_indexed: true,
                ..State::default()
            }),
            system_scan: Mutex::new(SystemScan {
                done: false,
                records: FileRecords::new(record_file, generation),
            }),
            project_scan: Mutex::new(ProjectScan {
                answered: 0,
                records: FileRecords::new(None, String::new()),
            }),
            project_asks: AtomicU64::new(0),
        }
    }

    /// Scans the system font directories once; every caller waits for that one
    /// scan, and its result lasts until the app restarts.
    pub fn scan_system(&self) {
        let mut scan = self.system_scan.lock();
        if scan.done {
            return;
        }
        let mut files = Vec::new();
        for dir in &self.system_dirs {
            walk(Path::new(dir), &mut files);
        }
        scan.records.load();
        let entries = self.index_files(&files, &mut scan.records);
        scan.records.retain(&files);
        scan.records.save();
        scan.done = true;
        let mut state = self.state.lock();
        state.system = entries;
        state.system_scanned = true;
        state.revision += 1;
    }

    /// Points the project source at `dir` (the project's `Fonts/`), or at none.
    /// Drops the previous project's faces at once; `rescan_project` reads the
    /// new ones.
    pub fn set_project_dir(&self, dir: Option<String>) {
        let mut state = self.state.lock();
        if dir == state.project_dir {
            return;
        }
        let indexed = dir.is_none();
        state.project_dir = dir;
        state.project_generation += 1;
        if !state.project.is_empty() || indexed != state.project_indexed {
            state.project = Vec::new();
            state.project_indexed = indexed;
            state.revision += 1;
        }
    }

    /// Reads the project directory's top level again. Scans run one at a time;
    /// a call returns once a scan started after it has landed, so no caller
    /// resumes on an index older than the folder at its call, and calls made
    /// while one runs share the next. The revision moves only when the set of
    /// faces or their files changed.
    pub fn rescan_project(&self) {
        let ask = self.project_asks.fetch_add(1, Ordering::SeqCst) + 1;
        let mut scan = self.project_scan.lock();
        if scan.answered >= ask {
            return;
        }
        // Taken before the folder is read: a later ask gets a later scan.
        let answers = self.project_asks.load(Ordering::SeqCst);
        self.scan_project(&mut scan.records);
        scan.answered = answers;
    }

    fn scan_project(&self, records: &mut FileRecords) {
        let (generation, dir) = {
            let state = self.state.lock();
            (state.project_generation, state.project_dir.clone())
        };
        let files = dir.map_or_else(Vec::new, |dir| project_fonts(Path::new(&dir)));
        let entries = self.index_files(&files, records);
        records.retain(&files);
        self.land_project(generation, entries);
    }

    /// Takes a scan's result, unless the project was switched since it started.
    fn land_project(&self, generation: u64, entries: Vec<Entry>) {
        let mut state = self.state.lock();
        if generation != state.project_generation {
            return;
        }
        let faces = |entries: &[Entry]| -> BTreeSet<(String, String)> {
            let key = |e: &Entry| (e.face.sha256.clone(), e.path.clone());
            entries.iter().map(key).collect()
        };
        if faces(&entries) != faces(&state.project) || !state.project_indexed {
            state.revision += 1;
        }
        // Taken even when the faces did not move: the entries carry fresh stamps.
        state.project = entries;
        state.project_indexed = true;
    }

    pub fn revision(&self) -> u32 {
        self.state.lock().revision
    }

    pub fn index(&self) -> Index {
        let state = self.state.lock();
        Index {
            revision: state.revision,
            complete: state.system_scanned && state.project_indexed,
            project: state.project.clone(),
            system: state.system.clone(),
        }
    }

    pub fn face_file(&self, sha256: &str) -> Option<Entry> {
        let state = self.state.lock();
        let mut entries = state.project.iter().chain(&state.system);
        entries.find(|e| e.face.sha256 == sha256).cloned()
    }

    /// The face's bytes as a standalone font (a collection face is extracted).
    /// `None` when the face is unknown, or its file is gone or no longer holds
    /// the bytes it was indexed with.
    pub fn face_bytes(&self, sha256: &str) -> Option<Vec<u8>> {
        let entry = self.face_file(sha256)?;
        let buf = read_indexed(&entry)?;
        match entry.face.ttc_index {
            None => Some(buf),
            Some(index) => sfnt::extract_face(&buf, index),
        }
    }

    /// The code points the face draws (`sfnt::read_coverage`). `None` on the
    /// same terms as `face_bytes`, or when the face has no readable `cmap`.
    pub fn face_coverage(&self, sha256: &str) -> Option<Vec<u32>> {
        let entry = self.face_file(sha256)?;
        let buf = read_indexed(&entry)?;
        sfnt::read_coverage(&sfnt::read_face(&buf, entry.face.ttc_index)?)
    }

    /// Every face of every readable font file, one entry per face key: a file
    /// found twice (the same font in two directories) counts once.
    fn index_files(&self, files: &[String], records: &mut FileRecords) -> Vec<Entry> {
        let mut entries = Vec::new();
        let mut seen = HashSet::new();
        for path in files {
            let Some((file, stamp, size)) = self.index_file(path, records) else {
                continue;
            };
            for face in file.faces {
                if seen.insert(face.sha256.clone()) {
                    entries.push(Entry {
                        face,
                        size,
                        path: path.clone(),
                        file_sha: file.file_sha.clone(),
                        stamp: stamp.clone(),
                    });
                }
            }
        }
        entries
    }

    /// A file's faces, its settled stamp and its size: from its record when the
    /// file shows the recorded stamp, settled; else read and hashed once, and
    /// recorded when the stamp held across the read and has settled. `None`
    /// when the file cannot be read.
    fn index_file(
        &self,
        path: &str,
        records: &mut FileRecords,
    ) -> Option<(FileFaces, Option<Stamp>, u64)> {
        let taken_ms = now_ms();
        let stamp = stamp_file(path)?;
        let settled = self.settled(&stamp, taken_ms);
        if let Some(file) = records.get(path, &stamp).filter(|_| settled) {
            let size = stamp.size;
            return Some((file, Some(stamp), size));
        }
        let Some(buf) = read_file(path) else {
            records.forget(path);
            return None;
        };
        let file = faces_of(&buf);
        let size = buf.len() as u64;
        if settled && stamp_file(path).as_ref() == Some(&stamp) {
            records.put(path, stamp.clone(), file.clone());
            Some((file, Some(stamp), size))
        } else {
            records.forget(path);
            Some((file, None, size))
        }
    }

    /// Whether a stamp taken at `taken_ms` may be believed: a file modified or
    /// changed less than the settle window before can change again without its
    /// times moving (ADR 0164).
    fn settled(&self, stamp: &Stamp, taken_ms: i64) -> bool {
        let limit_ns = i128::from(taken_ms - self.settle_ms) * 1_000_000;
        let past = |ns: &str| ns.parse::<i128>().is_ok_and(|ns| ns <= limit_ns);
        past(&stamp.mtime_ns) && past(&stamp.ctime_ns)
    }
}

/// What font files' bytes came to, keyed by path and believed while a file
/// shows the recorded stamp. Derived data: with a `file` the records last
/// across launches, written whole and atomically, and a file of another
/// `generation` is dropped. A missing, unreadable or unwritable file costs
/// reads, never an error.
struct FileRecords {
    file: Option<PathBuf>,
    generation: String,
    entries: BTreeMap<String, FileRecord>,
    dirty: bool,
}

#[derive(Serialize, Deserialize)]
struct SavedRecords<R> {
    generation: String,
    files: BTreeMap<String, R>,
}

impl FileRecords {
    fn new(file: Option<PathBuf>, generation: String) -> Self {
        Self {
            file,
            generation,
            entries: BTreeMap::new(),
            dirty: false,
        }
    }

    fn load(&mut self) {
        // Absent or unreadable: every file is read once.
        let Some(saved) = self.file.as_ref().and_then(|file| fs::read(file).ok()) else {
            return;
        };
        let Ok(saved) = serde_json::from_slice::<SavedRecords<serde_json::Value>>(&saved) else {
            return;
        };
        if saved.generation != self.generation {
            return;
        }
        for (path, record) in saved.files {
            if let Some(record) = checked_record(record) {
                self.entries.insert(path, record);
            }
        }
    }

    fn get(&self, path: &str, stamp: &Stamp) -> Option<FileFaces> {
        let record = self.entries.get(path)?;
        (record.stamp == *stamp).then(|| record.file.clone())
    }

    /// `stamp` must be settled and the one the bytes were read under.
    fn put(&mut self, path: &str, stamp: Stamp, file: FileFaces) {
        self.entries
            .insert(path.to_owned(), FileRecord { stamp, file });
        self.dirty = true;
    }

    fn forget(&mut self, path: &str) {
        self.dirty |= self.entries.remove(path).is_some();
    }

    /// Drops the records of every file not in `files`.
    fn retain(&mut self, files: &[String]) {
        let kept: HashSet<&String> = files.iter().collect();
        let before = self.entries.len();
        self.entries.retain(|path, _| kept.contains(path));
        self.dirty |= self.entries.len() != before;
    }

    fn save(&mut self) {
        let Some(file) = self.file.as_ref().filter(|_| self.dirty) else {
            return;
        };
        self.dirty = false;
        let mut temp = file.clone().into_os_string();
        temp.push(format!(".{}.tmp", std::process::id()));
        let written = (|| -> io::Result<()> {
            if let Some(dir) = file.parent() {
                fs::create_dir_all(dir)?;
            }
            let records = SavedRecords {
                generation: self.generation.clone(),
                files: self.entries.iter().map(|(k, v)| (k.clone(), v)).collect(),
            };
            fs::write(&temp, serde_json::to_vec(&records)?)?;
            fs::rename(&temp, file)
        })();
        if written.is_err() {
            let _ = fs::remove_file(&temp);
        }
    }
}

fn checked_record(record: serde_json::Value) -> Option<FileRecord> {
    let mut record: FileRecord = serde_json::from_value(record).ok()?;
    let faces = &mut record.file.faces;
    if faces.iter().any(|face| face.identity.families.is_empty()) {
        return None;
    }
    // A bound is 16.16 fixed point; reading it from JSON may miss it by one ulp.
    for face in faces {
        if let Weight::Range(bounds) = &mut face.identity.weight {
            *bounds = bounds.map(|w| (w * 65536.0).round() / 65536.0);
        }
    }
    Some(record)
}

fn now_ms() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |d| d.as_millis() as i64)
}

/// The stamp of the regular file at `path`, links followed.
#[cfg(unix)]
fn stamp_file(path: &str) -> Option<Stamp> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::metadata(path).ok().filter(fs::Metadata::is_file)?;
    let ns =
        |secs: i64, nanos: i64| (i128::from(secs) * 1_000_000_000 + i128::from(nanos)).to_string();
    Some(Stamp {
        size: meta.size(),
        mtime_ns: ns(meta.mtime(), meta.mtime_nsec()),
        ctime_ns: ns(meta.ctime(), meta.ctime_nsec()),
        ino: meta.ino().to_string(),
    })
}

/// The stamp of the regular file at `path`, links followed. Asked of Windows
/// directly: std does not give the change time or the file id. A
/// directory does not open this way.
#[cfg(windows)]
fn stamp_file(path: &str) -> Option<Stamp> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FILE_READ_ATTRIBUTES,
    };
    let file = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES.0)
        .open(path)
        .ok()?;
    let handle = HANDLE(file.as_raw_handle());
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut times = FILE_BASIC_INFO::default();
    // SAFETY: `file` keeps the handle open, and each call gets a live struct
    // of the size it is told.
    unsafe {
        GetFileInformationByHandle(handle, &mut info).ok()?;
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&raw mut times).cast(),
            size_of::<FILE_BASIC_INFO>() as u32,
        )
        .ok()?;
    }
    // 100 ns ticks since 1601.
    let ns = |ticks: i64| ((i128::from(ticks) - 116_444_736_000_000_000) * 100).to_string();
    let wide = |high: u32, low: u32| u64::from(high) << 32 | u64::from(low);
    Some(Stamp {
        size: wide(info.nFileSizeHigh, info.nFileSizeLow),
        mtime_ns: ns(times.LastWriteTime),
        ctime_ns: ns(times.ChangeTime),
        ino: wide(info.nFileIndexHigh, info.nFileIndexLow).to_string(),
    })
}

/// A file's bytes, or `None` when it cannot be read whole.
fn read_file(path: &str) -> Option<Vec<u8>> {
    #[cfg(test)]
    tests::READS.with(|n| n.set(n.get() + 1));
    let file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size > MAX_FILE_BYTES {
        return None;
    }
    let mut buf = Vec::new();
    buf.try_reserve_exact(size as usize).ok()?;
    file.take(size).read_to_end(&mut buf).ok()?;
    (buf.len() as u64 == size).then_some(buf)
}

/// The entry's file, or `None` when it is gone or no longer holds the bytes it
/// was indexed with (the index is stale until the next scan). A file showing
/// its indexed stamp before and after the read is served unhashed: the stamp
/// had settled when it was taken, and times only move forward.
fn read_indexed(entry: &Entry) -> Option<Vec<u8>> {
    let shows_stamp = || entry.stamp.is_some() && stamp_file(&entry.path) == entry.stamp;
    let stamped = shows_stamp();
    let buf = read_file(&entry.path)?;
    ((stamped && shows_stamp()) || sha256_hex(&buf) == entry.file_sha).then_some(buf)
}

fn sha256_hex(data: &[u8]) -> String {
    #[cfg(test)]
    tests::HASHES.with(|n| n.set(n.get() + 1));
    let digest = ring::digest::digest(&ring::digest::SHA256, data);
    digest.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn faces_of(buf: &[u8]) -> FileFaces {
    let file_sha = sha256_hex(buf);
    let faces = sfnt::read_faces(buf)
        .filter_map(|face| {
            Some(FileFace {
                identity: sfnt::read_identity(&face)?,
                sha256: match face.ttc_index {
                    None => file_sha.clone(),
                    Some(index) => sha256_hex(format!("{file_sha}#{index}").as_bytes()),
                },
                ttc_index: face.ttc_index,
            })
        })
        .collect();
    FileFaces { file_sha, faces }
}

/// Every family name in the font file at `path`; none when it cannot be read.
pub fn file_families(path: &str) -> Vec<String> {
    let buf = read_file(path).unwrap_or_default();
    sfnt::read_faces(&buf)
        .filter_map(|face| sfnt::read_identity(&face))
        .flat_map(|identity| identity.families)
        .collect()
}

/// WOFF/WOFF2 are left out: their tables are compressed. Its twin is
/// `FONT_FILE` in src/main/fonts/projectFonts.ts.
fn is_font_file(name: &str) -> bool {
    let extension = name.rsplit_once('.').map_or("", |(_, ext)| ext);
    ["ttf", "otf", "ttc", "otc"]
        .iter()
        .any(|known| extension.eq_ignore_ascii_case(known))
}

/// A directory's entries, none when it cannot be read, in the order of
/// JavaScript's string comparison: index order decides `resolve`'s ties. A name
/// that is not Unicode is left out.
fn sorted_entries(dir: &Path) -> Vec<(String, fs::DirEntry)> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| Some((e.file_name().into_string().ok()?, e)))
        .collect();
    entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    entries
}

fn path_string(entry: &fs::DirEntry) -> Option<String> {
    entry.path().into_os_string().into_string().ok()
}

/// The font files under `dir`, links not followed.
fn walk(dir: &Path, files: &mut Vec<String>) {
    for (name, entry) in sorted_entries(dir) {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            walk(&entry.path(), files);
        } else if kind.is_file() && is_font_file(&name) {
            files.extend(path_string(&entry));
        }
    }
}

/// The font files at the top of a project's `Fonts/`. Dot-files (copies being
/// written among them) are ignored.
fn project_fonts(dir: &Path) -> Vec<String> {
    sorted_entries(dir)
        .into_iter()
        .filter(|(name, entry)| {
            !name.starts_with('.')
                && is_font_file(name)
                && entry.file_type().is_ok_and(|kind| kind.is_file())
        })
        .filter_map(|(_, entry)| path_string(&entry))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::synthetic::{cmap_format12, cmap_table, face_tables, font, ttc, FontSpec};
    use super::*;
    use std::cell::Cell;
    use tempfile::TempDir;

    // What the calling thread read and hashed, so a test can tell that nothing was.
    thread_local! {
        pub static READS: Cell<usize> = const { Cell::new(0) };
        pub static HASHES: Cell<usize> = const { Cell::new(0) };
    }

    fn counted<T>(work: impl FnOnce() -> T) -> (T, usize, usize) {
        let (reads, hashes) = (READS.get(), HASHES.get());
        let out = work();
        (out, READS.get() - reads, HASHES.get() - hashes)
    }

    /// Settle windows that take every stamp, or none, for settled: change
    /// times cannot be set.
    const ALWAYS: i64 = -3_600_000;
    const NEVER: i64 = 3_600_000;

    struct Dirs {
        root: TempDir,
    }

    impl Dirs {
        fn new() -> Self {
            let dirs = Self {
                root: tempfile::tempdir().unwrap(),
            };
            fs::create_dir_all(dirs.system().join("nested")).unwrap();
            fs::create_dir_all(dirs.project()).unwrap();
            dirs
        }

        fn system(&self) -> PathBuf {
            self.root.path().join("system")
        }

        fn project(&self) -> PathBuf {
            self.root.path().join("project").join("Fonts")
        }

        fn catalog(&self) -> Catalog {
            Catalog::new(vec![text(self.system())], None, String::new())
        }

        fn recorded(&self, generation: &str, settle_ms: i64) -> Catalog {
            let file = self.root.path().join("cache").join("font-records.json");
            Catalog {
                settle_ms,
                ..Catalog::new(vec![text(self.system())], Some(file), generation.into())
            }
        }

        /// No system fonts; the project folder scanned once.
        fn opened(&self, settle_ms: i64) -> Catalog {
            let catalog = Catalog {
                settle_ms,
                ..Catalog::new(vec![], None, String::new())
            };
            catalog.set_project_dir(Some(text(self.project())));
            catalog.rescan_project();
            catalog
        }
    }

    fn text(path: PathBuf) -> String {
        path.into_os_string().into_string().unwrap()
    }

    fn write(dir: PathBuf, name: &str, bytes: Vec<u8>) -> String {
        let file = dir.join(name);
        fs::write(&file, bytes).unwrap();
        text(file)
    }

    /// Rewrites `file` in place with a stamp sure to differ: a file system's
    /// timestamp tick can hold two quick writes of one size, which the catalog
    /// rightly reads as one unchanged file.
    fn rewrite(file: &str, bytes: Vec<u8>) {
        let before = fs::metadata(file).unwrap().modified().unwrap();
        fs::write(file, bytes).unwrap();
        let earlier = before - std::time::Duration::from_secs(1);
        let file = File::options().write(true).open(file).unwrap();
        file.set_modified(earlier).unwrap();
    }

    fn named(family: &'static str) -> Vec<u8> {
        weighted(family, 400)
    }

    fn weighted(family: &'static str, weight: u16) -> Vec<u8> {
        font(&spec(family, weight))
    }

    fn spec(family: &'static str, weight: u16) -> FontSpec {
        FontSpec {
            family,
            weight,
            ..FontSpec::default()
        }
    }

    fn pair() -> Vec<u8> {
        ttc(&[
            face_tables(&spec("Pair", 400)),
            face_tables(&FontSpec {
                italic: true,
                ..spec("Pair", 700)
            }),
        ])
    }

    fn all(index: Index) -> Vec<Entry> {
        index.project.into_iter().chain(index.system).collect()
    }

    fn families(catalog: &Catalog) -> Vec<String> {
        let first = |e: Entry| e.face.identity.families[0].clone();
        all(catalog.index()).into_iter().map(first).collect()
    }

    fn keys(catalog: &Catalog) -> Vec<String> {
        let entries = all(catalog.index());
        entries.into_iter().map(|e| e.face.sha256).collect()
    }

    fn of_weight(catalog: &Catalog, weight: f64) -> Entry {
        let entries = all(catalog.index());
        let is = |e: &Entry| e.face.identity.weight == Weight::One(weight);
        entries.into_iter().find(is).unwrap()
    }

    #[test]
    fn indexes_each_face_of_each_font_file_in_a_stable_order() {
        let dirs = Dirs::new();
        write(dirs.system(), "b.ttf", weighted("Example", 400));
        write(
            dirs.system().join("nested"),
            "Bold.OTF",
            weighted("Example", 700),
        );
        write(dirs.system(), "a.ttc", pair());
        write(dirs.system(), "broken.ttf", b"not a font".to_vec());
        write(dirs.system(), "notes.txt", named("Not A Font File"));
        let catalog = Catalog::new(
            vec![text(dirs.root.path().join("missing")), text(dirs.system())],
            None,
            String::new(),
        );
        assert!(!catalog.index().complete);
        catalog.scan_system();
        let index = catalog.index();
        assert!(index.complete);
        let faces: Vec<_> = all(index)
            .into_iter()
            .map(|e| {
                (
                    e.face.ttc_index,
                    e.face.identity.weight,
                    e.face.identity.italic,
                )
            })
            .collect();
        assert_eq!(
            faces,
            [
                (Some(0), Weight::One(400.0), false),
                (Some(1), Weight::One(700.0), true),
                (None, Weight::One(400.0), false),
                (None, Weight::One(700.0), false),
            ]
        );
    }

    #[test]
    fn a_face_is_keyed_by_its_files_digest_and_its_place_in_a_collection() {
        let dirs = Dirs::new();
        write(dirs.system(), "a.ttc", pair());
        write(dirs.system(), "b.ttf", named("Example"));
        write(dirs.system(), "copy.ttf", named("Example"));
        let catalog = dirs.catalog();
        catalog.scan_system();
        let collection = sha256_hex(&pair());
        assert_eq!(
            keys(&catalog),
            [
                sha256_hex(format!("{collection}#0").as_bytes()),
                sha256_hex(format!("{collection}#1").as_bytes()),
                sha256_hex(&named("Example")),
            ]
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn serves_a_collection_face_as_a_standalone_font_of_that_face() {
        let dirs = Dirs::new();
        write(dirs.system(), "Pair.ttc", pair());
        let catalog = dirs.catalog();
        catalog.scan_system();
        let bold = of_weight(&catalog, 700.0);
        let bytes = catalog.face_bytes(&bold.face.sha256).unwrap();
        let faces: Vec<_> = sfnt::read_faces(&bytes).collect();
        assert_eq!(faces.len(), 1);
        assert_eq!(faces[0].ttc_index, None);
        assert_eq!(sfnt::read_identity(&faces[0]), Some(bold.face.identity));
    }

    #[test]
    fn a_file_changed_on_disk_since_the_scan_serves_no_bytes() {
        let dirs = Dirs::new();
        let file = write(dirs.system(), "Example.ttf", named("Example"));
        let catalog = dirs.catalog();
        catalog.scan_system();
        let key = &keys(&catalog)[0];
        assert_eq!(catalog.face_bytes(key), Some(named("Example")));
        rewrite(&file, weighted("Example", 500));
        assert_eq!(catalog.face_bytes(key), None);
        assert_eq!(catalog.face_coverage(key), None);
        fs::remove_file(&file).unwrap();
        assert_eq!(catalog.face_bytes(key), None);
        assert_eq!(catalog.face_bytes("unknown"), None);
    }

    #[test]
    fn reads_the_coverage_of_the_asked_collection_face() {
        let dirs = Dirs::new();
        let han = FontSpec {
            cmap: Some(cmap_table(&[(
                3,
                10,
                cmap_format12(&[(0x4e00, 0x4e2d, 1)]),
            )])),
            ..spec("Han", 700)
        };
        let faces = [face_tables(&spec("Fallback", 400)), face_tables(&han)];
        write(dirs.system(), "Han.ttc", ttc(&faces));
        let catalog = dirs.catalog();
        catalog.scan_system();
        let key = of_weight(&catalog, 700.0).face.sha256;
        assert_eq!(catalog.face_coverage(&key), Some(vec![0x4e00, 0x4e2d]));
    }

    #[test]
    fn concurrent_callers_share_one_system_scan() {
        let dirs = Dirs::new();
        write(dirs.system(), "Example.ttf", named("Example"));
        let catalog = dirs.catalog();
        let reads: usize = std::thread::scope(|scope| {
            let scan = || counted(|| catalog.scan_system()).1;
            let scans = [scope.spawn(scan), scope.spawn(scan)];
            scans.map(|scan| scan.join().unwrap()).iter().sum()
        });
        assert_eq!(reads, 1);
        assert_eq!(catalog.revision(), 1);
    }

    #[test]
    fn every_family_of_a_file_is_told_by_its_path() {
        let dirs = Dirs::new();
        let spec = FontSpec {
            typographic_family: Some("Alpha"),
            ..spec("Alpha SemiBold", 600)
        };
        let file = write(dirs.project(), "a.ttf", font(&spec));
        assert_eq!(file_families(&file), ["Alpha", "Alpha SemiBold"]);
        assert!(file_families(&text(dirs.project().join("gone.ttf"))).is_empty());
    }

    #[test]
    fn project_faces_come_first_and_answer_for_a_shared_key() {
        let dirs = Dirs::new();
        write(dirs.system(), "Example.ttf", named("Example"));
        let file = write(dirs.project(), "Copied.ttf", named("Example"));
        let catalog = dirs.catalog();
        catalog.scan_system();
        catalog.set_project_dir(Some(text(dirs.project())));
        catalog.rescan_project();
        let index = catalog.index();
        assert_eq!((index.project.len(), index.system.len()), (1, 1));
        let key = &index.project[0].face.sha256;
        assert_eq!(catalog.face_file(key).unwrap().path, file);
    }

    #[test]
    fn the_project_source_ignores_dot_files_partial_copies_and_subfolders() {
        let dirs = Dirs::new();
        write(dirs.project(), ".Hidden.ttf", named("Hidden"));
        write(dirs.project(), ".Example.ttf.1234.part", named("Temp"));
        write(dirs.project(), "Example.ttf.part", named("Partial"));
        fs::create_dir(dirs.project().join("sub")).unwrap();
        write(dirs.project().join("sub"), "Nested.ttf", named("Nested"));
        write(dirs.project(), "Kept.otf", named("Kept"));
        assert_eq!(families(&dirs.opened(STAMP_SETTLE_MS)), ["Kept"]);
    }

    #[test]
    fn is_not_complete_until_the_project_folders_first_scan_lands_even_an_empty_one() {
        let dirs = Dirs::new();
        let catalog = dirs.catalog();
        catalog.scan_system();
        let scanned = catalog.revision();
        catalog.set_project_dir(Some(text(dirs.project())));
        let pointed = catalog.index();
        assert!(!pointed.complete && pointed.revision > scanned);
        catalog.rescan_project();
        let landed = catalog.index();
        assert!(landed.complete && landed.revision > pointed.revision);
        catalog.set_project_dir(None);
        assert!(catalog.index().complete);
    }

    #[test]
    fn the_revision_moves_when_the_face_set_changes_and_only_then() {
        let dirs = Dirs::new();
        write(dirs.project(), "A.ttf", named("A"));
        let catalog = dirs.opened(STAMP_SETTLE_MS);
        let first = catalog.revision();
        catalog.rescan_project();
        assert_eq!(catalog.revision(), first);
        write(dirs.project(), "B.ttf", named("B"));
        catalog.rescan_project();
        assert!(catalog.revision() > first);
    }

    #[test]
    fn a_rescan_made_while_one_runs_sees_the_folder_at_its_call() {
        let dirs = Dirs::new();
        write(dirs.project(), "A.ttf", named("A"));
        let catalog = dirs.opened(STAMP_SETTLE_MS);
        std::thread::scope(|scope| {
            // A scan under way: it holds the gate, its folder read already.
            let running = catalog.project_scan.lock();
            write(dirs.project(), "B.ttf", named("B"));
            let calls = [(); 3].map(|()| {
                scope.spawn(|| {
                    let ((), reads, _) = counted(|| catalog.rescan_project());
                    assert_eq!(families(&catalog), ["A", "B"]);
                    reads
                })
            });
            while catalog.project_asks.load(Ordering::SeqCst) < 4 {
                std::thread::yield_now();
            }
            drop(running);
            let reads: usize = calls.map(|call| call.join().unwrap()).iter().sum();
            assert_eq!(reads, 2, "the waiting calls share one scan of two files");
        });
    }

    #[test]
    fn switching_projects_drops_the_old_faces_even_from_a_scan_still_running() {
        let dirs = Dirs::new();
        write(dirs.project(), "Old.ttf", named("Old"));
        let catalog = dirs.opened(STAMP_SETTLE_MS);
        catalog.set_project_dir(None);
        assert!(families(&catalog).is_empty());
        catalog.set_project_dir(Some(text(dirs.project())));
        // A scan under way: its files are indexed, its result not landed.
        let generation = catalog.state.lock().project_generation;
        let files = project_fonts(&dirs.project());
        let entries = catalog.index_files(&files, &mut catalog.project_scan.lock().records);
        assert_eq!(entries.len(), 1);
        catalog.set_project_dir(None);
        catalog.land_project(generation, entries);
        assert!(families(&catalog).is_empty());
        assert!(catalog.state.lock().project_indexed);
    }

    #[test]
    fn an_unchanged_recorded_file_is_indexed_without_reading_or_hashing_it() {
        let dirs = Dirs::new();
        write(dirs.system(), "Pair.ttc", pair());
        let flex = FontSpec {
            weight_axis: Some((100.1, 900.3)),
            ..spec("Flex", 400)
        };
        write(dirs.system(), "Flex.ttf", font(&flex));
        let first = dirs.recorded("test", ALWAYS);
        first.scan_system();
        let second = dirs.recorded("test", ALWAYS);
        let ((), reads, hashes) = counted(|| second.scan_system());
        assert_eq!((reads, hashes), (0, 0));
        let told = |catalog: &Catalog| -> Vec<_> {
            let entries = all(catalog.index());
            let told = |e: Entry| {
                (
                    e.face.sha256,
                    e.face.identity,
                    e.face.ttc_index,
                    e.size,
                    e.path,
                )
            };
            entries.into_iter().map(told).collect()
        };
        assert_eq!(told(&second), told(&first));
    }

    #[test]
    fn a_record_of_another_generation_or_of_another_shape_is_not_believed() {
        let dirs = Dirs::new();
        write(dirs.system(), "Example.ttf", named("Example"));
        dirs.recorded("test", ALWAYS).scan_system();
        let other = dirs.recorded("other", ALWAYS);
        assert_eq!(counted(|| other.scan_system()).1, 1);
        let file = dirs.root.path().join("cache").join("font-records.json");
        let saved = fs::read_to_string(&file).unwrap();
        fs::write(
            &file,
            saved.replace(r#""families":["Example"]"#, r#""families":[]"#),
        )
        .unwrap();
        let again = dirs.recorded("other", ALWAYS);
        assert_eq!(counted(|| again.scan_system()).1, 1);
        assert_eq!(families(&again), ["Example"]);
    }

    #[test]
    fn a_record_leaves_with_its_file() {
        let dirs = Dirs::new();
        let file = write(dirs.system(), "Example.ttf", named("Example"));
        dirs.recorded("test", ALWAYS).scan_system();
        fs::remove_file(&file).unwrap();
        dirs.recorded("test", ALWAYS).scan_system();
        let mut records = dirs
            .recorded("test", ALWAYS)
            .system_scan
            .into_inner()
            .records;
        records.load();
        assert!(records.entries.is_empty());
    }

    #[test]
    fn a_stamp_within_the_settle_window_is_neither_recorded_nor_believed() {
        let dirs = Dirs::new();
        write(dirs.system(), "Example.ttf", named("Example"));
        let reads = |settle_ms| counted(|| dirs.recorded("test", settle_ms).scan_system()).1;
        assert_eq!(reads(NEVER), 1);
        assert_eq!(reads(ALWAYS), 1, "an unsettled stamp leaves no record");
        assert_eq!(reads(ALWAYS), 0);
        assert_eq!(
            reads(NEVER),
            1,
            "a recorded stamp that has not settled is read again"
        );
    }

    #[test]
    fn a_file_is_settled_once_the_window_has_passed_since_both_its_times() {
        let catalog = Catalog::new(vec![], None, String::new());
        let stamp = |mtime_ms: i64, ctime_ms: i64| Stamp {
            size: 1,
            mtime_ns: (mtime_ms * 1_000_000).to_string(),
            ctime_ns: (ctime_ms * 1_000_000).to_string(),
            ino: "0".into(),
        };
        let now = 10_000;
        assert!(catalog.settled(&stamp(8000, 8000), now));
        assert!(!catalog.settled(&stamp(8001, 8000), now));
        assert!(!catalog.settled(&stamp(8000, 8001), now));
    }

    #[test]
    fn a_project_file_whose_stamp_changed_is_read_once_under_a_new_key() {
        let dirs = Dirs::new();
        let file = write(dirs.project(), "A.ttf", weighted("A", 400));
        let catalog = dirs.opened(ALWAYS);
        let (key, revision) = (keys(&catalog), catalog.revision());
        rewrite(&file, weighted("A", 500));
        let twice = || [(); 2].map(|()| catalog.rescan_project());
        assert_eq!(counted(twice).1, 1);
        assert_ne!(keys(&catalog), key);
        assert!(catalog.revision() > revision);
    }

    #[test]
    fn a_face_of_an_unchanged_file_is_served_unhashed_and_not_once_the_file_changed() {
        let dirs = Dirs::new();
        let file = write(dirs.system(), "Pair.ttc", pair());
        let catalog = Catalog {
            settle_ms: ALWAYS,
            ..dirs.catalog()
        };
        catalog.scan_system();
        let key = of_weight(&catalog, 700.0).face.sha256;
        let (bytes, _, hashes) = counted(|| catalog.face_bytes(&key));
        assert!(bytes.is_some());
        assert_eq!(hashes, 0);
        rewrite(&file, weighted("Pair", 700));
        assert_eq!(catalog.face_bytes(&key), None);
    }
}
