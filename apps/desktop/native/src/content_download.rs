//! App-managed content downloads (ADR 0039): stream, verify and install one
//! catalog item, plus its install state read from disk. The catalog, the queue
//! and the config auto-fill stay in main (`src/main/contentDownload.ts`,
//! `src/main/contentQueue.ts`).
//!
//! On disk, all of it readable by earlier releases:
//!
//! - `<downloads>/<id>/<version>/…`, with `manifest.json` written last: its
//!   presence marks a complete install.
//! - `<downloads>/<id>/.staging-<version>/`: extraction scratch, renamed into
//!   place.
//! - `<partials>/<id>.part`: the bytes landed so far, and `<id>.part.json`,
//!   naming the artifact they belong to.
//!
//! A transfer never throws away bytes it received: a network error, a stall or
//! a cancel leaves the partial, and the next attempt asks for the tail. Only a
//! failed verification or a failed install discards it.

use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use napi::bindgen_prelude::{FnArgs, Promise};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use reqwest::StatusCode;
use ring::digest;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

/// Pauses before the second and third attempt. Short: the common cause is a
/// dropped connection that is back within seconds, and the retry resumes.
const BACKOFF: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(4)];

/// Silence from the server before a transfer counts as stalled.
const STALL: Duration = Duration::from_secs(45);

/// Least time between two ticks of one phase. Under the queue's own broadcast
/// interval (`contentQueue.ts`), which is what the UI sees.
const TICK: Duration = Duration::from_millis(100);

/// The phase and the bytes received so far.
type OnTick = ThreadsafeFunction<
    FnArgs<(&'static str, i64)>,
    (),
    FnArgs<(&'static str, i64)>,
    napi::Status,
    false,
>;
type Seal = ThreadsafeFunction<String, Promise<Option<String>>, String, napi::Status, false>;

#[napi(object)]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentLicense {
    pub name: String,
    pub upstream_url: String,
}

/// One catalog item with its artifact for this platform.
#[napi(object)]
#[derive(Clone)]
pub struct ContentPayload {
    pub id: String,
    pub version: String,
    pub url: String,
    pub sha256: String,
    pub bytes: i64,
    /// `zip`, `tar.bz2`, `tar.gz` or `none`.
    pub archive: String,
    pub entry_path: String,
    pub license: ContentLicense,
}

#[napi(object)]
#[derive(Debug, PartialEq)]
pub struct ContentInstallState {
    #[napi(ts_type = "'not_installed' | 'installed' | 'corrupt'")]
    pub state: String,
    /// Absolute path of the entry point, when installed.
    pub entry_path: Option<String>,
    /// Absolute install folder, when installed.
    pub install_dir: Option<String>,
}

/// `entryPath` when installed, `error` when failed, neither when cancelled.
#[napi(object)]
pub struct ContentOutcome {
    pub entry_path: Option<String>,
    pub error: Option<String>,
}

/// Cheap install check: the manifest, the entry point, and the exact size of a
/// raw payload. An archive's members have no pinned size, so theirs is
/// existence only; the full hash ran at install.
#[napi]
pub fn content_install_state(downloads_dir: String, item: ContentPayload) -> ContentInstallState {
    install_state(Path::new(&downloads_dir), &item)
}

/// Clears the partials folder of everything but resumable partials of `items`.
/// Runs at start, before any transfer opens.
#[napi]
pub fn content_sweep_partials(partials_dir: String, items: Vec<ContentPayload>) {
    sweep_partials(Path::new(&partials_dir), &items);
}

/// One cancellable run.
#[napi]
pub struct ContentDownload {
    cancel: watch::Sender<bool>,
}

#[napi]
impl ContentDownload {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self {
            cancel: watch::Sender::new(false),
        }
    }

    /// Stops the transfer and keeps its partial. An install under way finishes.
    #[napi]
    pub fn cancel(&self) {
        self.cancel.send_replace(true);
    }

    /// Downloads, verifies and installs `item`. `seal` runs on the staged
    /// payload before it is renamed into place; the message it resolves to
    /// fails the install.
    #[napi(
        ts_args_type = "downloadsDir: string, partialsDir: string, item: ContentPayload, onTick: (phase: 'resume' | 'download' | 'verify' | 'extract', receivedBytes: number) => void, seal?: ((stagingDir: string) => Promise<string | null>) | null"
    )]
    pub async fn run(
        &self,
        downloads_dir: String,
        partials_dir: String,
        item: ContentPayload,
        on_tick: OnTick,
        seal: Option<Seal>,
    ) -> napi::Result<ContentOutcome> {
        let job = Job {
            downloads: downloads_dir.into(),
            partials: partials_dir.into(),
            item,
            stall: STALL,
            backoff: BACKOFF,
        };
        let mut cancel = self.cancel.subscribe();
        let runtime = tokio::runtime::Handle::current();
        // The run alternates disk, hashing and network, so it holds a blocking
        // thread rather than stalling a runtime worker on the disk.
        let outcome = tokio::task::spawn_blocking(move || {
            let mut throttle = Throttle::default();
            let mut tick = |phase: Phase, received: u64| {
                if throttle.passes(phase, Instant::now()) {
                    on_tick.call(
                        (phase.as_str(), received as i64).into(),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }
            };
            let seal = async |dir: &Path| {
                let Some(seal) = &seal else { return Ok(()) };
                let answer = seal
                    .call_async(dir.to_string_lossy().into_owned())
                    .await
                    .map_err(|e| e.to_string())?;
                match answer.await.map_err(|e| e.to_string())? {
                    Some(message) => Err(message),
                    None => Ok(()),
                }
            };
            runtime.block_on(job.run(&mut tick, &mut cancel, seal))
        })
        .await
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
        Ok(match outcome {
            Outcome::Installed(entry) => ContentOutcome {
                entry_path: Some(entry.to_string_lossy().into_owned()),
                error: None,
            },
            Outcome::Failed(message) => ContentOutcome {
                entry_path: None,
                error: Some(message),
            },
            Outcome::Cancelled => ContentOutcome {
                entry_path: None,
                error: None,
            },
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    /// Re-hashing the bytes an earlier attempt landed.
    Resume,
    Download,
    Verify,
    Extract,
}

impl Phase {
    fn as_str(self) -> &'static str {
        match self {
            Self::Resume => "resume",
            Self::Download => "download",
            Self::Verify => "verify",
            Self::Extract => "extract",
        }
    }
}

/// Lets every phase change through, and one tick per [`TICK`] within a phase.
#[derive(Default)]
struct Throttle(Option<(Phase, Instant)>);

impl Throttle {
    fn passes(&mut self, phase: Phase, now: Instant) -> bool {
        if self
            .0
            .is_some_and(|(last, at)| last == phase && now.duration_since(at) < TICK)
        {
            return false;
        }
        self.0 = Some((phase, now));
        true
    }
}

#[derive(Debug, PartialEq)]
enum Outcome {
    Installed(PathBuf),
    Cancelled,
    Failed(String),
}

enum Failure {
    /// Retried, and the partial kept for the retry to resume.
    Transfer(String),
    /// Retried from nothing: the bytes are wrong, so resuming them would fail
    /// the same way forever.
    Integrity(String),
    /// Never retried: the bytes hashed clean, so a new download brings the
    /// same archive.
    Install(String),
}

/// What a partial's bytes were fetched for. All of it must match the catalog
/// for them to be resumable.
#[derive(PartialEq, Serialize, Deserialize)]
struct PartialMeta {
    url: String,
    sha256: String,
    bytes: u64,
    version: String,
}

impl PartialMeta {
    fn of(item: &ContentPayload) -> Self {
        Self {
            url: item.url.clone(),
            sha256: item.sha256.clone(),
            bytes: item.bytes as u64,
            version: item.version.clone(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest<'a> {
    id: &'a str,
    version: &'a str,
    url: &'a str,
    sha256: &'a str,
    bytes: i64,
    license: &'a ContentLicense,
    installed_at: String,
}

fn install_dir(downloads: &Path, item: &ContentPayload) -> PathBuf {
    downloads.join(&item.id).join(&item.version)
}

/// `/`-separated in the catalog, native on disk.
fn entry_in(dir: &Path, item: &ContentPayload) -> PathBuf {
    let mut path = dir.to_path_buf();
    path.extend(item.entry_path.split('/'));
    path
}

fn file_size(path: &Path) -> Option<u64> {
    fs::metadata(path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
}

/// Removes a file or a whole folder; nothing there is success.
fn remove(path: &Path) -> io::Result<()> {
    let removed = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(e) => Err(e),
    };
    match removed {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

fn at(path: &Path) -> impl Fn(io::Error) -> String + '_ {
    move |e| format!("{}: {e}", path.display())
}

fn install_state(downloads: &Path, item: &ContentPayload) -> ContentInstallState {
    let dir = install_dir(downloads, item);
    let entry = entry_in(&dir, item);
    let bare = |state: &str| ContentInstallState {
        state: state.into(),
        entry_path: None,
        install_dir: None,
    };
    if file_size(&dir.join("manifest.json")).is_none() {
        return bare("not_installed");
    }
    match file_size(&entry) {
        Some(size) if item.archive != "none" || size == item.bytes as u64 => ContentInstallState {
            state: "installed".into(),
            entry_path: Some(entry.to_string_lossy().into_owned()),
            install_dir: Some(dir.to_string_lossy().into_owned()),
        },
        _ => bare("corrupt"),
    }
}

fn partial_paths(partials: &Path, id: &str) -> (PathBuf, PathBuf) {
    (
        partials.join(format!("{id}.part")),
        partials.join(format!("{id}.part.json")),
    )
}

/// The size of an item's partial when its sidecar proves the bytes belong to
/// this artifact and the size is plausible, else 0: start over.
fn resumable_offset(partials: &Path, item: &ContentPayload) -> u64 {
    let (part, meta) = partial_paths(partials, &item.id);
    let recorded = fs::read(meta)
        .ok()
        .and_then(|text| serde_json::from_slice::<PartialMeta>(&text).ok());
    if recorded != Some(PartialMeta::of(item)) {
        return 0;
    }
    file_size(&part)
        .filter(|&size| size <= item.bytes as u64)
        .unwrap_or(0)
}

fn sweep_partials(partials: &Path, items: &[ContentPayload]) {
    let _ = fs::create_dir_all(partials);
    let keep: Vec<PathBuf> = items
        .iter()
        .filter(|item| resumable_offset(partials, item) > 0)
        .flat_map(|item| <[PathBuf; 2]>::from(partial_paths(partials, &item.id)))
        .collect();
    for found in fs::read_dir(partials).into_iter().flatten().flatten() {
        if !keep.contains(&found.path()) {
            let _ = remove(&found.path());
        }
    }
}

/// Resolves once `cancel` turns true, and never if its sender goes first.
async fn cancelled(cancel: &mut watch::Receiver<bool>) {
    if cancel.wait_for(|c| *c).await.is_err() {
        std::future::pending::<()>().await;
    }
}

struct Job {
    downloads: PathBuf,
    partials: PathBuf,
    item: ContentPayload,
    stall: Duration,
    backoff: [Duration; 2],
}

impl Job {
    async fn run(
        &self,
        tick: &mut dyn FnMut(Phase, u64),
        cancel: &mut watch::Receiver<bool>,
        seal: impl AsyncFn(&Path) -> Result<(), String>,
    ) -> Outcome {
        let mut backoff = self.backoff.iter();
        loop {
            let failure = match self.attempt(tick, cancel, &seal).await {
                Ok(entry) => return Outcome::Installed(entry),
                Err(failure) => failure,
            };
            let _ = remove(&self.staging());
            // Before the failure is read: a cancel is a pause, so it keeps the
            // partial whatever the aborted work reported.
            if *cancel.borrow() {
                return Outcome::Cancelled;
            }
            let message = match failure {
                Failure::Transfer(message) => message,
                Failure::Integrity(message) => {
                    self.remove_partial();
                    message
                }
                Failure::Install(message) => {
                    self.remove_partial();
                    return Outcome::Failed(message);
                }
            };
            let Some(pause) = backoff.next() else {
                return Outcome::Failed(message);
            };
            tokio::select! {
                () = cancelled(cancel) => return Outcome::Cancelled,
                () = tokio::time::sleep(*pause) => {}
            }
        }
    }

    async fn attempt(
        &self,
        tick: &mut dyn FnMut(Phase, u64),
        cancel: &mut watch::Receiver<bool>,
        seal: &impl AsyncFn(&Path) -> Result<(), String>,
    ) -> Result<PathBuf, Failure> {
        self.fetch(tick, cancel).await?;
        tick(Phase::Extract, self.item.bytes as u64);
        let entry = self.install(seal).await.map_err(Failure::Install)?;
        self.remove_partial();
        Ok(entry)
    }

    fn staging(&self) -> PathBuf {
        self.downloads
            .join(&self.item.id)
            .join(format!(".staging-{}", self.item.version))
    }

    fn remove_partial(&self) {
        let (part, meta) = partial_paths(&self.partials, &self.item.id);
        let _ = remove(&part);
        let _ = remove(&meta);
    }

    /// Awaits the server, up to the stall budget or a cancel.
    async fn answer<T>(
        &self,
        cancel: &mut watch::Receiver<bool>,
        work: impl Future<Output = reqwest::Result<T>>,
    ) -> Result<T, Failure> {
        tokio::select! {
            biased;
            () = cancelled(cancel) => Err(Failure::Transfer("cancelled".into())),
            result = tokio::time::timeout(self.stall, work) => match result {
                Err(_) => Err(Failure::Transfer(format!(
                    "no data received for {} ms",
                    self.stall.as_millis()
                ))),
                // Without the URL: a release asset redirects to a signed one.
                Ok(result) => result.map_err(|e| {
                    Failure::Transfer(format!("{:#}", anyhow::Error::from(e.without_url())))
                }),
            },
        }
    }

    async fn get(
        &self,
        cancel: &mut watch::Receiver<bool>,
        offset: u64,
    ) -> Result<reqwest::Response, Failure> {
        let mut request = crate::inference::http::shared_client().get(&self.item.url);
        if offset > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
        }
        self.answer(cancel, request.send()).await
    }

    /// Brings the partial to the full, verified payload. The Range request goes
    /// out before the prefix is hashed again, so a server that ignores the
    /// range costs no wasted pass over the disk.
    async fn fetch(
        &self,
        tick: &mut dyn FnMut(Phase, u64),
        cancel: &mut watch::Receiver<bool>,
    ) -> Result<(), Failure> {
        let (id, total) = (&self.item.id, self.item.bytes as u64);
        let (part, meta) = partial_paths(&self.partials, id);
        let disk = |e: String| Failure::Transfer(e);
        let drop_part = || remove(&part).map_err(at(&part)).map_err(disk);

        fs::create_dir_all(&self.partials)
            .map_err(at(&self.partials))
            .map_err(disk)?;
        let mut offset = resumable_offset(&self.partials, &self.item);
        if offset == 0 {
            // The sidecar goes first, so a crash at any point leaves a partial
            // the next start can vouch for.
            drop_part()?;
            let text = serde_json::to_string(&PartialMeta::of(&self.item))
                .map_err(|e| disk(e.to_string()))?;
            fs::write(&meta, text).map_err(at(&meta)).map_err(disk)?;
        }

        let mut response = None;
        // At the full size every byte already landed: only the check is left.
        if offset < total {
            let mut answer = self.get(cancel, offset).await?;
            if offset > 0 && answer.status() == StatusCode::OK {
                offset = 0;
                drop_part()?;
            } else if offset > 0 && answer.status() == StatusCode::RANGE_NOT_SATISFIABLE {
                // The server has less than the partial: it is not what the
                // sidecar claims.
                offset = 0;
                drop_part()?;
                answer = self.get(cancel, 0).await?;
            }
            let expected = if offset > 0 {
                StatusCode::PARTIAL_CONTENT
            } else {
                StatusCode::OK
            };
            if answer.status() != expected {
                return Err(Failure::Transfer(format!(
                    "HTTP {} for {}",
                    answer.status().as_u16(),
                    self.item.url
                )));
            }
            response = Some(answer);
        }

        let mut hash = digest::Context::new(&digest::SHA256);
        let mut received = 0u64;
        if offset > 0 {
            tick(Phase::Resume, 0);
            let mut file = File::open(&part).map_err(at(&part)).map_err(disk)?;
            let mut buffer = vec![0u8; 1 << 20];
            loop {
                if *cancel.borrow() {
                    return Err(Failure::Transfer("cancelled".into()));
                }
                let n = file.read(&mut buffer).map_err(at(&part)).map_err(disk)?;
                if n == 0 {
                    break;
                }
                hash.update(&buffer[..n]);
                received += n as u64;
                tick(Phase::Resume, received);
            }
            if received != offset {
                return Err(Failure::Integrity(format!(
                    "partial for {id} changed underfoot: expected {offset} bytes, read {received}"
                )));
            }
        }

        if let Some(mut response) = response {
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&part)
                .map_err(at(&part))
                .map_err(disk)?;
            while let Some(chunk) = self.answer(cancel, response.chunk()).await? {
                file.write_all(&chunk).map_err(at(&part)).map_err(disk)?;
                hash.update(&chunk);
                received += chunk.len() as u64;
                tick(Phase::Download, received);
            }
        }

        tick(Phase::Verify, received);
        if received != total {
            return Err(Failure::Integrity(format!(
                "size mismatch for {id}: expected {total} bytes, got {received}"
            )));
        }
        let digest = hex(hash.finish().as_ref());
        if digest != self.item.sha256 {
            return Err(Failure::Integrity(format!(
                "sha256 mismatch for {id}: expected {}, got {digest}",
                self.item.sha256
            )));
        }
        Ok(())
    }

    /// Turns the verified partial into the install. A crash at any point leaves
    /// scratch or a folder without a manifest, never a half install that claims
    /// to be whole.
    async fn install(
        &self,
        seal: &impl AsyncFn(&Path) -> Result<(), String>,
    ) -> Result<PathBuf, String> {
        let item = &self.item;
        let (part, _) = partial_paths(&self.partials, &item.id);
        let staging = self.staging();
        let target = install_dir(&self.downloads, item);

        remove(&staging).map_err(at(&staging))?;
        fs::create_dir_all(&staging).map_err(at(&staging))?;
        match item.archive.as_str() {
            "zip" => extract_zip(&part, &staging)?,
            "tar.bz2" | "tar.gz" => {
                crate::commands::content::extract_tar(
                    part.to_string_lossy().into_owned(),
                    staging.to_string_lossy().into_owned(),
                )
                .await?;
            }
            _ => fs::rename(&part, entry_in(&staging, item)).map_err(at(&part))?,
        }
        seal(&staging).await?;

        remove(&target).map_err(at(&target))?;
        fs::rename(&staging, &target).map_err(at(&target))?;
        let manifest = serde_json::to_string_pretty(&Manifest {
            id: &item.id,
            version: &item.version,
            url: &item.url,
            sha256: &item.sha256,
            bytes: item.bytes,
            license: &item.license,
            installed_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        })
        .map_err(|e| e.to_string())?;
        let manifest_path = target.join("manifest.json");
        fs::write(&manifest_path, manifest).map_err(at(&manifest_path))?;
        Ok(entry_in(&target, item))
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Unpacks every file of a zip. Entry modes and links are not carried over: the
/// catalog's zips are Windows payloads.
fn extract_zip(archive: &Path, dest: &Path) -> Result<(), String> {
    let file = File::open(archive).map_err(at(archive))?;
    let mut zip =
        zip::ZipArchive::new(io::BufReader::new(file)).map_err(|e| format!("read archive: {e}"))?;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| format!("read entry: {e}"))?;
        let name = entry
            .name()
            .map_err(|e| format!("entry name: {e}"))?
            .into_owned();
        // A folder has no payload; its files create it.
        if name.ends_with('/') {
            continue;
        }
        let relative = contained_path(&name)?;
        if relative.as_os_str().is_empty() {
            continue;
        }
        let path = dest.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(at(parent))?;
        }
        let mut out = File::create(&path).map_err(at(&path))?;
        io::copy(&mut entry, &mut out).map_err(|e| format!("unpack {name}: {e}"))?;
    }
    Ok(())
}

/// A zip entry's path relative to the folder it unpacks into, refused when it
/// would land outside. `\` separates too, so an archive written that way still
/// unpacks.
fn contained_path(name: &str) -> Result<PathBuf, String> {
    let absolute = || format!("absolute zip entry path: {name}");
    let normalized = name.replace('\\', "/");
    // By hand for the first segment: a drive letter is an ordinary name to
    // `Path` outside Windows.
    let drive = matches!(normalized.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic());
    if drive || normalized.starts_with('/') {
        return Err(absolute());
    }
    let mut path = PathBuf::new();
    for segment in normalized.split('/') {
        match Path::new(segment).components().next() {
            None | Some(Component::CurDir) => {}
            Some(Component::Normal(_)) => path.push(segment),
            Some(Component::ParentDir) => {
                return Err(format!("traversal in zip entry path: {name}"));
            }
            // `push` would replace the whole path with a drive.
            Some(Component::Prefix(_) | Component::RootDir) => return Err(absolute()),
        }
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};

    const PAYLOAD: &[u8] = b"model-bytes-0123456789";
    const WRONG: &[u8] = b"not-the-model-bytes---";
    /// How many transfers a run makes before it gives up.
    const ATTEMPTS: usize = BACKOFF.len() + 1;

    #[derive(Clone)]
    enum Answer {
        /// The body, or its tail as a 206 when a range is asked for.
        Ranged(&'static [u8]),
        /// The whole body as a 200, whatever was asked.
        Whole(Vec<u8>),
        /// The first bytes of the body, then a closed connection.
        Dropped(&'static [u8], usize),
        /// The first bytes of the body, then silence.
        Silent(&'static [u8], usize),
        /// An unannounced length, so only the pinned size can tell it is short.
        Unsized(&'static [u8]),
        Status(u16),
    }

    /// Answers one request per connection from a script, on loopback.
    struct Server {
        url: String,
        /// The range start of every request, in order.
        requests: Arc<Mutex<Vec<Option<u64>>>>,
        /// Silent connections, open for as long as the test runs.
        _open: Arc<Mutex<Vec<TcpStream>>>,
    }

    impl Server {
        fn start(script: Vec<Answer>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/model.bin", listener.local_addr().unwrap());
            let requests = Arc::new(Mutex::new(Vec::new()));
            let open = Arc::new(Mutex::new(Vec::new()));
            let (log, held) = (requests.clone(), open.clone());
            std::thread::spawn(move || {
                for answer in script {
                    let (mut socket, _) = listener.accept().unwrap();
                    let range = range_start(&socket);
                    log.lock().unwrap().push(range);
                    if let Some(silent) = reply(&mut socket, answer, range) {
                        held.lock().unwrap().push(silent);
                    }
                }
            });
            Self {
                url,
                requests,
                _open: open,
            }
        }

        fn requests(&self) -> Vec<Option<u64>> {
            self.requests.lock().unwrap().clone()
        }
    }

    fn range_start(socket: &TcpStream) -> Option<u64> {
        let mut range = None;
        for line in BufReader::new(socket).lines() {
            let line = line.unwrap().to_ascii_lowercase();
            if line.is_empty() {
                break;
            }
            if let Some(value) = line.strip_prefix("range: bytes=") {
                range = value.trim_end_matches('-').parse().ok();
            }
        }
        range
    }

    fn reply(socket: &mut TcpStream, answer: Answer, range: Option<u64>) -> Option<TcpStream> {
        let mut send = |status: u16, length: Option<usize>, body: &[u8]| {
            let length = length.map_or(String::new(), |n| format!("Content-Length: {n}\r\n"));
            let head = format!("HTTP/1.1 {status} X\r\n{length}Connection: close\r\n\r\n");
            // The client may have hung up already: that is its right.
            let _ = socket.write_all(&[head.as_bytes(), body].concat());
        };
        match answer {
            Answer::Ranged(body) => {
                let tail = &body[range.unwrap_or(0) as usize..];
                let status = if range.is_some() { 206 } else { 200 };
                send(status, Some(tail.len()), tail);
            }
            Answer::Whole(body) => send(200, Some(body.len()), &body),
            Answer::Dropped(body, n) => send(200, Some(body.len()), &body[..n]),
            Answer::Unsized(body) => send(200, None, body),
            Answer::Status(status) => send(status, Some(0), b""),
            Answer::Silent(body, n) => {
                send(200, Some(body.len()), &body[..n]);
                return Some(socket.try_clone().unwrap());
            }
        }
        None
    }

    struct Fixture {
        _dir: tempfile::TempDir,
        job: Job,
        server: Server,
    }

    impl Fixture {
        fn new(script: Vec<Answer>, payload: &[u8], archive: &str, entry_path: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let server = Server::start(script);
            let job = Job {
                downloads: dir.path().join("downloads"),
                partials: dir.path().join("partials"),
                item: ContentPayload {
                    id: "test-model".into(),
                    version: "rev1".into(),
                    url: server.url.clone(),
                    sha256: hex(digest::digest(&digest::SHA256, payload).as_ref()),
                    bytes: payload.len() as i64,
                    archive: archive.into(),
                    entry_path: entry_path.into(),
                    license: ContentLicense {
                        name: "MIT".into(),
                        upstream_url: "https://example.com".into(),
                    },
                },
                // A liveness bound here; the stall test sets its own.
                stall: STALL,
                backoff: [Duration::ZERO; 2],
            };
            Self {
                _dir: dir,
                job,
                server,
            }
        }

        fn raw(script: Vec<Answer>) -> Self {
            Self::new(script, PAYLOAD, "none", "model.bin")
        }

        fn part(&self) -> PathBuf {
            partial_paths(&self.job.partials, "test-model").0
        }

        fn installed(&self, relative: &str) -> PathBuf {
            install_dir(&self.job.downloads, &self.job.item).join(relative)
        }

        /// Leaves `bytes` behind as an earlier run would have.
        fn seed(&self, bytes: &[u8]) {
            seed(&self.job.partials, &self.job.item, bytes);
        }

        async fn run(&self) -> (Outcome, Vec<(Phase, u64)>) {
            let mut ticks = Vec::new();
            let mut cancel = watch::Sender::new(false).subscribe();
            let outcome = self
                .job
                .run(
                    &mut |phase, n| ticks.push((phase, n)),
                    &mut cancel,
                    async |_: &Path| Ok(()),
                )
                .await;
            (outcome, ticks)
        }

        async fn installs(&self) -> Vec<(Phase, u64)> {
            let (outcome, ticks) = self.run().await;
            let entry = entry_in(
                &install_dir(&self.job.downloads, &self.job.item),
                &self.job.item,
            );
            assert_eq!(outcome, Outcome::Installed(entry));
            assert_eq!(names(&self.job.partials), Vec::<String>::new());
            ticks
        }

        async fn fails(&self) -> String {
            let (outcome, _) = self.run().await;
            assert!(!self.installed("manifest.json").exists());
            assert!(!self.job.staging().exists());
            match outcome {
                Outcome::Failed(message) => message,
                other => panic!("expected a failure, got {other:?}"),
            }
        }
    }

    fn seed(partials: &Path, item: &ContentPayload, bytes: &[u8]) {
        let (part, meta) = partial_paths(partials, &item.id);
        fs::create_dir_all(partials).unwrap();
        fs::write(part, bytes).unwrap();
        fs::write(meta, serde_json::to_string(&PartialMeta::of(item)).unwrap()).unwrap();
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in entries {
            if name.ends_with('/') {
                zip.add_directory(*name, options).unwrap();
            } else {
                zip.start_file(*name, options).unwrap();
                zip.write_all(data).unwrap();
            }
        }
        zip.finish().unwrap().into_inner()
    }

    fn tar_of(name: &str, data: &[u8]) -> Vec<u8> {
        let encoder = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
        let mut tar = tar::Builder::new(encoder);
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        // Raw bytes, so a hostile name gets past the builder's own check.
        header.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
        header.set_cksum();
        tar.append(&header, data).unwrap();
        tar.into_inner().unwrap().finish().unwrap()
    }

    #[tokio::test]
    async fn a_raw_payload_installs_and_reports_its_phases_in_order() {
        let f = Fixture::raw(vec![Answer::Ranged(PAYLOAD)]);
        let ticks = f.installs().await;
        assert_eq!(fs::read(f.installed("model.bin")).unwrap(), PAYLOAD);
        let mut phases: Vec<_> = ticks.iter().map(|(phase, _)| *phase).collect();
        phases.dedup();
        assert_eq!(phases, [Phase::Download, Phase::Verify, Phase::Extract]);
    }

    /// Earlier releases wrote these files, and later ones must read them.
    #[tokio::test]
    async fn the_manifest_and_the_sidecar_keep_their_text() {
        let f = Fixture::raw(vec![Answer::Ranged(PAYLOAD)]);
        let (url, sha) = (&f.job.item.url, &f.job.item.sha256);
        assert_eq!(
            serde_json::to_string(&PartialMeta::of(&f.job.item)).unwrap(),
            format!(r#"{{"url":"{url}","sha256":"{sha}","bytes":22,"version":"rev1"}}"#)
        );
        f.installs().await;
        let text = fs::read_to_string(f.installed("manifest.json")).unwrap();
        let (head, installed_at) = text.split_once("  \"installedAt\": \"").unwrap();
        assert_eq!(
            head,
            format!(
                "{{\n  \"id\": \"test-model\",\n  \"version\": \"rev1\",\n  \"url\": \"{url}\",\n  \
                 \"sha256\": \"{sha}\",\n  \"bytes\": 22,\n  \"license\": {{\n    \
                 \"name\": \"MIT\",\n    \"upstreamUrl\": \"https://example.com\"\n  }},\n"
            )
        );
        let stamp = installed_at.strip_suffix("\"\n}").unwrap();
        // `2026-01-31T00:00:00.000Z`, what `Date.toISOString` writes.
        assert_eq!(stamp.len(), 24);
        assert!(stamp.ends_with('Z'));
        assert!(chrono::DateTime::parse_from_rfc3339(stamp).is_ok());
    }

    #[tokio::test]
    async fn wrong_bytes_are_fetched_whole_again_up_to_the_cap() {
        // One answer past the cap: a further attempt would take it.
        let f = Fixture::raw(vec![Answer::Whole(WRONG.to_vec()); ATTEMPTS + 1]);
        assert!(f.fails().await.contains("sha256 mismatch"));
        assert_eq!(f.server.requests(), vec![None; ATTEMPTS]);
        assert_eq!(names(&f.job.partials), Vec::<String>::new());
    }

    #[tokio::test]
    async fn a_short_body_fails_on_its_size() {
        let f = Fixture::raw(vec![Answer::Unsized(&PAYLOAD[..10]); ATTEMPTS]);
        assert!(f.fails().await.contains("size mismatch"));
    }

    #[tokio::test]
    async fn an_error_status_is_retried_to_the_cap_and_named() {
        let f = Fixture::raw(vec![Answer::Status(503); ATTEMPTS + 1]);
        assert!(f.fails().await.contains("HTTP 503"));
        assert_eq!(f.server.requests().len(), ATTEMPTS);
    }

    #[tokio::test]
    async fn a_dropped_connection_resumes_from_the_bytes_on_disk() {
        let f = Fixture::raw(vec![Answer::Dropped(PAYLOAD, 8), Answer::Ranged(PAYLOAD)]);
        let ticks = f.installs().await;
        assert_eq!(f.server.requests(), [None, Some(8)]);
        assert_eq!(fs::read(f.installed("model.bin")).unwrap(), PAYLOAD);
        // The count goes on from the prefix instead of starting over.
        let resumed = ticks
            .iter()
            .rposition(|&t| t == (Phase::Resume, 8))
            .unwrap();
        let (phase, received) = ticks[resumed + 1];
        assert_eq!(phase, Phase::Download);
        assert!(received > 8);
    }

    #[tokio::test]
    async fn a_silent_server_is_cut_off_and_the_retry_resumes() {
        let mut f = Fixture::raw(vec![Answer::Silent(PAYLOAD, 8), Answer::Ranged(PAYLOAD)]);
        f.job.stall = Duration::from_secs(2);
        f.installs().await;
        assert_eq!(f.server.requests(), [None, Some(8)]);
    }

    #[tokio::test]
    async fn a_cancel_keeps_the_partial_and_the_next_run_resumes_it() {
        let f = Fixture::raw(vec![Answer::Silent(PAYLOAD, 8), Answer::Ranged(PAYLOAD)]);
        let sender = watch::Sender::new(false);
        let outcome = f
            .job
            .run(
                &mut |phase, _| {
                    if phase == Phase::Download {
                        sender.send_replace(true);
                    }
                },
                &mut sender.subscribe(),
                async |_: &Path| Ok(()),
            )
            .await;
        assert_eq!(outcome, Outcome::Cancelled);
        assert!(!f.installed("manifest.json").exists());
        let landed = fs::metadata(f.part()).unwrap().len();
        assert!(landed > 0);
        f.installs().await;
        assert_eq!(f.server.requests(), [None, Some(landed)]);
    }

    #[tokio::test]
    async fn a_cancel_ends_the_pause_between_attempts() {
        let mut f = Fixture::raw(vec![Answer::Status(503)]);
        // Never elapses: only the cancel can end the run.
        f.job.backoff = [Duration::from_secs(86_400); 2];
        let sender = watch::Sender::new(false);
        let mut cancel = sender.subscribe();
        let requests = f.server.requests.clone();
        let stop = async {
            while requests.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            sender.send_replace(true);
        };
        let mut tick = |_, _| {};
        let (outcome, ()) = tokio::join!(
            f.job.run(&mut tick, &mut cancel, async |_: &Path| Ok(())),
            stop
        );
        assert_eq!(outcome, Outcome::Cancelled);
    }

    #[tokio::test]
    async fn a_server_that_ignores_the_range_restarts_from_zero() {
        let f = Fixture::raw(vec![Answer::Whole(PAYLOAD.to_vec())]);
        f.seed(&PAYLOAD[..8]);
        f.installs().await;
        assert_eq!(f.server.requests(), [Some(8)]);
        assert_eq!(fs::read(f.installed("model.bin")).unwrap(), PAYLOAD);
    }

    #[tokio::test]
    async fn an_unsatisfiable_range_discards_the_partial_and_fetches_whole() {
        let f = Fixture::raw(vec![Answer::Status(416), Answer::Ranged(PAYLOAD)]);
        f.seed(&PAYLOAD[..8]);
        f.installs().await;
        assert_eq!(f.server.requests(), [Some(8), None]);
    }

    #[tokio::test]
    async fn a_sidecar_for_another_artifact_does_not_vouch_for_the_bytes() {
        let f = Fixture::raw(vec![Answer::Ranged(PAYLOAD)]);
        let mut other = f.job.item.clone();
        other.sha256 = "0".repeat(64);
        seed(&f.job.partials, &other, &PAYLOAD[..8]);
        f.installs().await;
        assert_eq!(f.server.requests(), [None]);
    }

    #[tokio::test]
    async fn a_complete_partial_is_verified_without_the_network() {
        let f = Fixture::raw(vec![]);
        f.seed(PAYLOAD);
        let ticks = f.installs().await;
        assert_eq!(ticks[0].0, Phase::Resume);
        assert!(ticks.iter().all(|(phase, _)| *phase != Phase::Download));
        assert_eq!(f.server.requests(), []);
    }

    #[tokio::test]
    async fn a_complete_but_wrong_partial_is_fetched_whole() {
        let f = Fixture::raw(vec![Answer::Ranged(PAYLOAD)]);
        f.seed(WRONG);
        f.installs().await;
        assert_eq!(f.server.requests(), [None]);
    }

    fn zip_fixture(entries: &[(&str, &[u8])]) -> Fixture {
        let archive = zip_of(entries);
        let script = vec![Answer::Whole(archive.clone()); ATTEMPTS];
        Fixture::new(script, &archive, "zip", "Release/tool.exe")
    }

    #[tokio::test]
    async fn a_zip_unpacks_into_the_version_folder() {
        // Compressible, so the entry really goes through the decoder.
        let tool = [7u8; 4096];
        let f = zip_fixture(&[
            ("Release/", b""),
            ("Release/tool.exe", &tool),
            ("Release/dep.dll", b"dll"),
        ]);
        f.installs().await;
        assert_eq!(fs::read(f.installed("Release/tool.exe")).unwrap(), tool);
        assert_eq!(fs::read(f.installed("Release/dep.dll")).unwrap(), b"dll");
    }

    #[tokio::test]
    async fn a_zip_entry_that_escapes_fails_without_a_retry() {
        let f = zip_fixture(&[("../outside.exe", b"bad")]);
        assert!(f.fails().await.contains("traversal"));
        assert_eq!(f.server.requests().len(), 1);
        assert!(!f.job.staging().with_file_name("outside.exe").exists());
        assert_eq!(names(&f.job.partials), Vec::<String>::new());
    }

    #[test]
    fn zip_entry_paths_stay_inside() {
        for bad in ["../x", "a/../../x", "a\\..\\x", "/x", "\\x", "C:/x", "C:x"] {
            assert!(contained_path(bad).is_err(), "{bad}");
        }
        #[cfg(windows)]
        assert!(contained_path("a/C:x").is_err());
        let expected = Path::new("Release").join("tool.exe");
        for good in [
            "Release/tool.exe",
            "Release\\tool.exe",
            "./Release//tool.exe",
        ] {
            assert_eq!(contained_path(good).unwrap(), expected, "{good}");
        }
    }

    fn tar_fixture(name: &str) -> Fixture {
        let archive = tar_of(name, b"exe");
        let script = vec![Answer::Whole(archive.clone()); ATTEMPTS];
        Fixture::new(script, &archive, "tar.bz2", "bundle/bin/tool.exe")
    }

    #[tokio::test]
    async fn a_tarball_unpacks_and_is_sealed_before_it_counts_as_installed() {
        let f = tar_fixture("bundle/bin/tool.exe");
        let mut cancel = watch::Sender::new(false).subscribe();
        let sealed = Mutex::new(Vec::new());
        let seal = async |dir: &Path| {
            sealed.lock().unwrap().push((
                dir.to_path_buf(),
                fs::read(dir.join("bundle/bin/tool.exe")).unwrap(),
                f.installed("manifest.json").exists(),
            ));
            Ok(())
        };
        let outcome = f.job.run(&mut |_, _| {}, &mut cancel, seal).await;
        assert!(matches!(outcome, Outcome::Installed(_)), "{outcome:?}");
        assert_eq!(
            sealed.into_inner().unwrap(),
            [(f.job.staging(), b"exe".to_vec(), false)]
        );
        assert!(f.installed("bundle/bin/tool.exe").exists());
    }

    #[tokio::test]
    async fn a_failed_seal_fails_the_install_without_a_retry() {
        let f = tar_fixture("bundle/bin/tool.exe");
        let mut cancel = watch::Sender::new(false).subscribe();
        let seal = async |_: &Path| Err("codesign exited 1".to_string());
        let outcome = f.job.run(&mut |_, _| {}, &mut cancel, seal).await;
        assert_eq!(outcome, Outcome::Failed("codesign exited 1".into()));
        assert_eq!(f.server.requests().len(), 1);
        assert_eq!(
            install_state(&f.job.downloads, &f.job.item).state,
            "not_installed"
        );
    }

    #[tokio::test]
    async fn a_tarball_that_escapes_fails_without_a_retry() {
        let f = tar_fixture("../escape.txt");
        assert!(f.fails().await.contains("escapes the destination"));
        assert_eq!(f.server.requests().len(), 1);
    }

    #[tokio::test]
    async fn the_install_state_follows_the_files() {
        let f = Fixture::raw(vec![Answer::Ranged(PAYLOAD)]);
        let state = || install_state(&f.job.downloads, &f.job.item);
        assert_eq!(state().state, "not_installed");
        f.installs().await;
        let entry = f.installed("model.bin");
        assert_eq!(
            state(),
            ContentInstallState {
                state: "installed".into(),
                entry_path: Some(entry.to_string_lossy().into_owned()),
                install_dir: Some(f.installed("").components().as_path().display().to_string()),
            }
        );
        // The pinned size is the raw payload's own size.
        fs::write(&entry, b"abc").unwrap();
        assert_eq!(state().state, "corrupt");
        // The manifest still claims an install, so a missing payload is not
        // the same as nothing installed.
        fs::remove_file(&entry).unwrap();
        assert_eq!(state().state, "corrupt");
    }

    #[test]
    fn the_sweep_keeps_only_what_a_current_item_can_resume() {
        let f = Fixture::raw(vec![]);
        let (dir, item) = (&f.job.partials, &f.job.item);
        let kept = ["test-model.part", "test-model.part.json"];
        f.seed(&PAYLOAD[..8]);
        let mut retired = item.clone();
        retired.id = "retired".into();
        seed(dir, &retired, b"x");
        fs::write(dir.join("orphan.part"), b"x").unwrap();
        fs::write(dir.join("lonely.part.json"), b"{}").unwrap();
        fs::write(dir.join("junk.tmp"), b"x").unwrap();
        sweep_partials(dir, std::slice::from_ref(item));
        assert_eq!(names(dir), kept);

        // No item for this platform keeps nothing.
        sweep_partials(dir, &[]);
        assert_eq!(names(dir), Vec::<String>::new());

        let mut older = item.clone();
        older.version = "rev0".into();
        for (meta, bytes) in [
            (&older, &PAYLOAD[..8]),
            (item, &[PAYLOAD, PAYLOAD].concat()[..]),
            (item, &[][..]),
        ] {
            seed(dir, meta, bytes);
            sweep_partials(dir, std::slice::from_ref(item));
            assert_eq!(names(dir), Vec::<String>::new());
        }
    }

    #[test]
    fn ticks_are_spaced_within_a_phase_and_never_across_phases() {
        let mut throttle = Throttle::default();
        let start = Instant::now();
        assert!(throttle.passes(Phase::Resume, start));
        assert!(throttle.passes(Phase::Download, start));
        assert!(!throttle.passes(Phase::Download, start + TICK / 2));
        assert!(throttle.passes(Phase::Download, start + TICK));
        assert!(throttle.passes(Phase::Verify, start + TICK));
    }
}
