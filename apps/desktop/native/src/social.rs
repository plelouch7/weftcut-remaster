//! Posts a finished export to a social network: browser sign-in (OAuth
//! authorization code over a loopback redirect), token refresh and the upload.
//! `src/main/social.ts` is the caller and keeps the encrypted keys;
//! docs/export.md "Posting to social networks" holds the limits each network
//! puts on a developer app.
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::SeekFrom;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use napi::bindgen_prelude::{FnArgs, Promise};
use napi::threadsafe_function::ThreadsafeFunction;
use napi_derive::napi;
use parking_lot::Mutex;
use reqwest::header::{HeaderMap, AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, LOCATION, RANGE};
use reqwest::multipart::{Form, Part};
use reqwest::{Body, Method, RequestBuilder, StatusCode, Url};
use ring::rand::SecureRandom;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{sleep, timeout};
use tokio_util::io::{InspectReader, ReaderStream};
use tokio_util::sync::CancellationToken;

const MIB: u64 = 1024 * 1024;
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const PROCESSING_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const TARGET_TIMEOUT: Duration = Duration::from_secs(30);
const REVOKE_TIMEOUT: Duration = Duration::from_secs(10);
/// A request that neither sends file bytes nor is answered for this long failed.
const IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const REFRESH_MARGIN_MS: f64 = 60_000.0;
const ATTEMPTS: u32 = 5;
const YOUTUBE_CHUNK: u64 = 16 * MIB;
const TIKTOK_CHUNK: u64 = 10 * MIB;
const X_CHUNK: u64 = 4 * MIB;
const GRAPH: &str = "https://graph.facebook.com/v27.0";
const TIKTOK: &str = "https://open.tiktokapis.com/v2";
const X: &str = "https://api.x.com/2";

/// Twins of `SOCIAL_CHANGED` and `SOCIAL_PROGRESS` in `src/shared/social.ts`.
const EVENT_CHANGED: &str = "social:changed";
const EVENT_PROGRESS: &str = "social:progress";

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Network {
    Youtube,
    Tiktok,
    Facebook,
    X,
}

impl Network {
    fn parse(name: &str) -> Result<Self> {
        Ok(match name {
            "youtube" => Self::Youtube,
            "tiktok" => Self::Tiktok,
            "facebook" => Self::Facebook,
            "x" => Self::X,
            _ => return Err(other("Unknown social network")),
        })
    }

    fn name(self) -> &'static str {
        match self {
            Self::Youtube => "youtube",
            Self::Tiktok => "tiktok",
            Self::Facebook => "facebook",
            Self::X => "x",
        }
    }

    /// Twins of the tags `status` reads in `src/main/social.ts`.
    fn app_tag(self) -> String {
        format!("social-app:{}", self.name())
    }
    fn session_tag(self) -> String {
        format!("social-session:{}", self.name())
    }

    fn client_id_field(self) -> &'static str {
        if self == Self::Tiktok {
            "client_key"
        } else {
            "client_id"
        }
    }

    fn oauth(self) -> OAuth {
        match self {
            Self::Youtube => OAuth {
                authorize: "https://accounts.google.com/o/oauth2/v2/auth",
                token: "https://oauth2.googleapis.com/token".into(),
                scope: "https://www.googleapis.com/auth/youtube.upload",
                extra: &[
                    ("access_type", "offline"),
                    ("prompt", "consent select_account"),
                ],
            },
            Self::Tiktok => OAuth {
                authorize: "https://www.tiktok.com/v2/auth/authorize/",
                token: format!("{TIKTOK}/oauth/token/"),
                scope: "user.info.basic,video.publish",
                extra: &[],
            },
            Self::Facebook => OAuth {
                authorize: "https://www.facebook.com/v27.0/dialog/oauth",
                token: format!("{GRAPH}/oauth/access_token"),
                scope: "pages_show_list,pages_read_engagement,pages_manage_posts",
                extra: &[],
            },
            Self::X => OAuth {
                authorize: "https://x.com/i/oauth2/authorize",
                token: format!("{X}/oauth2/token"),
                scope: "tweet.read tweet.write users.read media.write offline.access",
                extra: &[],
            },
        }
    }
}

struct OAuth {
    authorize: &'static str,
    token: String,
    scope: &'static str,
    extra: &'static [(&'static str, &'static str)],
}

#[derive(Debug, thiserror::Error)]
enum Error {
    /// The request got no complete answer. The cause stays out of the message:
    /// it names the URL, which can carry an upload secret.
    #[error("fetch failed")]
    Transport,
    #[error("{message}")]
    Api { message: String, status: StatusCode },
    #[error("{0}")]
    Other(String),
}

type Result<T> = std::result::Result<T, Error>;

fn other(message: impl Into<String>) -> Error {
    Error::Other(message.into())
}
fn cancelled() -> Error {
    other("Cancelled")
}
fn timed_out<E>(_: E) -> Error {
    other("The operation was aborted due to timeout")
}

impl Error {
    fn transient(&self) -> bool {
        match self {
            Self::Transport => true,
            Self::Api { status, .. } => {
                status.is_server_error() || *status == StatusCode::TOO_MANY_REQUESTS
            }
            Self::Other(_) => false,
        }
    }
}

/// The developer app's keys.
#[derive(Serialize, Deserialize)]
struct App {
    id: String,
    #[serde(default)]
    secret: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    access: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh: Option<String>,
    /// Unix milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<f64>,
}

/// `SocialPostRequest` in `src/shared/social.ts`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Post {
    network: String,
    title: String,
    text: String,
    privacy: Option<String>,
    page_id: Option<String>,
    #[serde(default)]
    made_for_kids: bool,
    #[serde(default)]
    allow_comment: bool,
    #[serde(default)]
    allow_duet: bool,
    #[serde(default)]
    allow_stitch: bool,
    #[serde(default)]
    your_brand: bool,
    #[serde(default)]
    branded_content: bool,
}

struct Page {
    id: String,
    name: String,
    token: String,
}

/// The exported file, read again from disk for each request.
struct Video {
    path: PathBuf,
    size: u64,
    modified: Option<SystemTime>,
    mime: String,
}

struct Upload<'a> {
    post: &'a Post,
    video: &'a Video,
    run: &'a Run<'a>,
}

/// What stays in the main process: the encrypted keys, the browser and the
/// renderer's events.
#[async_trait::async_trait]
trait Host: Send + Sync {
    async fn load(&self, tag: &str) -> Result<Option<String>>;
    /// An empty value removes the entry.
    async fn save(&self, tag: &str, value: &str) -> Result<()>;
    async fn open_url(&self, url: &str) -> Result<()>;
    /// Returns once delivered, so an event never follows its call's own answer.
    async fn emit(&self, event: &str, payload: Value);
}

type Running = Mutex<HashMap<Network, (CancellationToken, bool)>>;

/// The one sign-in or post a network is running.
struct Run<'a> {
    running: &'a Running,
    network: Network,
    cancel: CancellationToken,
}

impl Run<'_> {
    /// From here the network holds the post, so a cancel no longer applies.
    fn commit(&self) -> Result<()> {
        let mut running = self.running.lock();
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        running.insert(self.network, (self.cancel.clone(), true));
        Ok(())
    }

    async fn until_cancelled<T>(&self, work: impl Future<Output = Result<T>>) -> Result<T> {
        tokio::select! {
            biased;
            () = self.cancel.cancelled() => Err(cancelled()),
            done = work => done,
        }
    }
}

impl Drop for Run<'_> {
    fn drop(&mut self) {
        self.running.lock().remove(&self.network);
    }
}

struct Core {
    host: Box<dyn Host>,
    http: reqwest::Client,
    running: Running,
    /// A refresh replaces the stored refresh token, so two at once would leave
    /// the later one holding a dead token.
    refreshing: [tokio::sync::Mutex<()>; 4],
    /// Held over each change of the stored sessions, which a refresh may only
    /// make while the session it started from is still the stored one.
    store: tokio::sync::Mutex<()>,
    /// Taken out of every message: a network may quote a token it refuses.
    secrets: Mutex<HashSet<String>>,
    /// File bytes read by any request, which is what keeps one from being idle.
    // ponytail: shared, so a stalled upload is noticed only once the others
    // pause too; count per request if that wait matters.
    sent: Arc<AtomicU64>,
    /// One second; the tests shorten every wait through it.
    second: Duration,
    /// The tests' server, which answers for every https host.
    loopback: Option<String>,
}

/// `URLSearchParams` text.
fn encode(pairs: &[(&str, &str)]) -> String {
    let mut url = Url::parse("http://localhost").expect("a constant URL");
    url.query_pairs_mut().extend_pairs(pairs);
    url.query().unwrap_or_default().to_owned()
}

/// `encodeURIComponent`.
fn component(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) => char::from(b).into(),
            b => format!("%{b:02X}"),
        })
        .collect()
}

fn text(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_owned)
}

fn number(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| value.as_str()?.parse().ok())
}

fn filled(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |d| d.as_millis() as f64)
}

/// The refusal in a response body. TikTok also refuses with status 200.
fn refusal(body: &Value, ok: bool) -> Option<String> {
    let e = &body["error"];
    if e.is_string() {
        let description = &body["error_description"];
        return Some(text(if description.is_null() {
            e
        } else {
            description
        }));
    }
    if e.is_object() && (e["code"] != "ok" || !ok) {
        return Some(filled(&e["message"]).unwrap_or_else(|| text(&e["code"])));
    }
    if ok {
        return None;
    }
    [
        &body["detail"],
        &body["errors"][0]["message"],
        &body["title"],
    ]
    .into_iter()
    .find(|v| !v.is_null())
    .map(text)
}

/// TikTok's desktop sign-in takes the PKCE challenge in hex, not RFC 7636's
/// base64url: the standard form fails its token exchange.
fn pkce_challenge(n: Network, verifier: &str) -> String {
    let hash = ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes());
    if n == Network::Tiktok {
        hash.as_ref().iter().map(|b| format!("{b:02x}")).collect()
    } else {
        URL_SAFE_NO_PAD.encode(hash)
    }
}

fn random<const N: usize>() -> Result<String> {
    let mut bytes = [0; N];
    ring::rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| other("The system gave no random bytes"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// The chunk size and count. TikTok folds the remainder into the last chunk,
/// which may then exceed the chunk size; a file under two chunks goes whole.
fn tiktok_chunks(size: u64) -> (u64, u64) {
    match size / TIKTOK_CHUNK {
        0 | 1 => (size, 1),
        count => (TIKTOK_CHUNK, count),
    }
}

const CALLBACK_PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>WeftCut</title><p style=\"font:16px system-ui;margin:3em\">WeftCut: you can close this tab.</p>";
const CALLBACK_HEAD_LIMIT: u64 = 16 * 1024;
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(10);
const CALLBACK_CONNECTIONS: usize = 32;

/// Serves the loopback redirect until it brings the code for `state`. The
/// connections are served side by side: a browser opens some it never uses.
async fn receive_code(listener: TcpListener, state: &str) -> Result<String> {
    let mut open = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            accepted = listener.accept(), if open.len() < CALLBACK_CONNECTIONS => match accepted {
                Ok((stream, _)) => { open.spawn(answer_callback(stream, state.to_owned())); }
                Err(_) => sleep(Duration::from_millis(100)).await,
            },
            Some(done) = open.join_next() => if let Ok(Some(code)) = done { return code },
        }
    }
}

/// Any page can call this port; only the redirect we asked for has the state.
async fn answer_callback(mut stream: TcpStream, state: String) -> Option<Result<String>> {
    let (reader, mut writer) = stream.split();
    let mut head = Vec::new();
    let mut reader = reader.take(CALLBACK_HEAD_LIMIT);
    timeout(CALLBACK_TIMEOUT, async {
        while !head.windows(4).any(|w| w == b"\r\n\r\n") {
            if reader.read_buf(&mut head).await.ok()? == 0 {
                return None;
            }
        }
        Some(())
    })
    .await
    .ok()??;
    let code = callback_code(&head, &state);
    let reply = if code.is_some() {
        format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{CALLBACK_PAGE}", CALLBACK_PAGE.len())
    } else {
        "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".into()
    };
    let _ = timeout(CALLBACK_TIMEOUT, async {
        writer.write_all(reply.as_bytes()).await?;
        writer.shutdown().await
    })
    .await;
    code
}

fn callback_code(head: &[u8], state: &str) -> Option<Result<String>> {
    let line = head.split(|b| *b == b'\r').next()?;
    let target = std::str::from_utf8(line).ok()?.strip_prefix("GET ")?;
    let target = target.split(' ').next()?;
    if !target.starts_with('/') {
        return None;
    }
    let url = Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    let find = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    if url.path() != "/callback" || find("state")? != state {
        return None;
    }
    Some(match find("code").filter(|code| !code.is_empty()) {
        Some(code) => Ok(code),
        None => Err(other(
            find("error_description")
                .or_else(|| find("error"))
                .unwrap_or_else(|| "The sign-in returned no code".into()),
        )),
    })
}

/// An answer to a YouTube upload request.
enum Put {
    Next(u64),
    Done(String),
}

impl Core {
    fn new(host: Box<dyn Host>) -> reqwest::Result<Self> {
        Ok(Self {
            host,
            http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .referer(false)
                .build()?,
            running: Mutex::default(),
            refreshing: Default::default(),
            store: Default::default(),
            secrets: Mutex::default(),
            sent: Arc::default(),
            second: Duration::from_secs(1),
            loopback: None,
        })
    }

    /// Keeps `secret` out of `describe`. A shorter one would blank ordinary words.
    fn hide(&self, secret: &str) {
        if secret.len() >= 8 {
            self.secrets.lock().insert(secret.to_owned());
        }
    }

    /// The error's text for logs and the renderer.
    fn describe(&self, error: &Error) -> String {
        let secrets = self.secrets.lock();
        let mut secrets: Vec<_> = secrets.iter().collect();
        // Longest first: one may begin with another.
        secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
        secrets
            .into_iter()
            .fold(error.to_string(), |message, secret| {
                message.replace(secret, "[redacted]")
            })
    }

    fn begin(&self, n: Network) -> Result<Run<'_>> {
        let mut running = self.running.lock();
        if running.contains_key(&n) {
            return Err(other("This network is already busy"));
        }
        let cancel = CancellationToken::new();
        running.insert(n, (cancel.clone(), false));
        Ok(Run {
            running: &self.running,
            network: n,
            cancel,
        })
    }

    fn cancel(&self, n: Network) {
        if let Some((cancel, false)) = self.running.lock().get(&n) {
            cancel.cancel();
        }
    }

    async fn load<T: DeserializeOwned>(&self, tag: &str) -> Result<(Option<String>, Option<T>)> {
        let raw = self.host.load(tag).await?;
        // An unreadable entry counts as none, so connecting again replaces it.
        let value = raw
            .as_deref()
            .and_then(|raw| serde_json::from_str(raw).ok());
        Ok((raw, value))
    }

    async fn app(&self, n: Network) -> Result<Option<App>> {
        let app = self.load::<App>(&n.app_tag()).await?.1;
        if let Some(app) = &app {
            self.hide(&app.secret);
        }
        Ok(app)
    }

    /// The stored session and its text.
    async fn session(&self, n: Network) -> Result<(Option<String>, Option<Session>)> {
        let (raw, session) = self.load::<Session>(&n.session_tag()).await?;
        if let Some(session) = &session {
            self.hide_session(session);
        }
        Ok((raw, session))
    }

    fn hide_session(&self, session: &Session) {
        self.hide(&session.access);
        if let Some(refresh) = &session.refresh {
            self.hide(refresh);
        }
    }

    /// The caller holds `store`.
    async fn save_session(&self, n: Network, session: Option<&Session>) -> Result<()> {
        let value = session.map(|s| json!(s).to_string()).unwrap_or_default();
        self.host.save(&n.session_tag(), &value).await?;
        self.host.emit(EVENT_CHANGED, json!({})).await;
        Ok(())
    }

    /// Stores what a refresh of `from` gave. False when the account was
    /// disconnected or connected again meanwhile.
    async fn replace_session(
        &self,
        n: Network,
        from: &Option<String>,
        session: Option<&Session>,
    ) -> Result<bool> {
        let _store = self.store.lock().await;
        if self.host.load(&n.session_tag()).await? != *from {
            return Ok(false);
        }
        self.save_session(n, session).await?;
        Ok(true)
    }

    fn request(&self, method: Method, url: &str) -> RequestBuilder {
        match (&self.loopback, url.strip_prefix("https://")) {
            (Some(server), Some(rest)) => self.http.request(method, format!("{server}/{rest}")),
            _ => self.http.request(method, url),
        }
    }
    fn get(&self, url: &str, token: &str) -> RequestBuilder {
        self.request(Method::GET, url).bearer_auth(token)
    }
    fn post_form(&self, url: &str, pairs: &[(&str, &str)]) -> RequestBuilder {
        self.request(Method::POST, url)
            .header(
                CONTENT_TYPE,
                "application/x-www-form-urlencoded;charset=UTF-8",
            )
            .body(encode(pairs))
    }
    fn post_json(&self, url: &str, token: &str, body: &Value) -> RequestBuilder {
        self.request(Method::POST, url)
            .bearer_auth(token)
            .header(CONTENT_TYPE, "application/json; charset=UTF-8")
            .body(body.to_string())
    }

    async fn send(&self, request: RequestBuilder) -> Result<(StatusCode, HeaderMap, Value)> {
        let exchange = async {
            let response = request.send().await?;
            let (status, headers) = (response.status(), response.headers().clone());
            Ok::<_, reqwest::Error>((status, headers, response.text().await?))
        };
        tokio::pin!(exchange);
        loop {
            let sent = self.sent.load(Ordering::Relaxed);
            tokio::select! {
                done = &mut exchange => {
                    let (status, headers, text) = done.map_err(|_| Error::Transport)?;
                    // Without a readable body the status still speaks.
                    return Ok((status, headers, serde_json::from_str(&text).unwrap_or_default()));
                }
                () = sleep(IDLE_TIMEOUT) => if sent == self.sent.load(Ordering::Relaxed) {
                    return Err(Error::Transport);
                },
            }
        }
    }

    async fn api_with_headers(&self, request: RequestBuilder) -> Result<(Value, HeaderMap)> {
        let (status, headers, body) = self.send(request).await?;
        match refusal(&body, status.is_success()) {
            None if status.is_success() => Ok((body, headers)),
            message => Err(Error::Api {
                message: message
                    .unwrap_or_else(|| format!("The network answered HTTP {}", status.as_u16())),
                status,
            }),
        }
    }
    async fn api(&self, request: RequestBuilder) -> Result<Value> {
        Ok(self.api_with_headers(request).await?.0)
    }

    async fn back_off(&self, failures: u32) {
        sleep(self.second * 2u32.pow(failures)).await;
    }

    async fn retry<T, F: Future<Output = Result<T>>>(&self, run: impl Fn() -> F) -> Result<T> {
        let mut attempt = 1;
        loop {
            match run().await {
                Err(e) if e.transient() && attempt < ATTEMPTS => self.back_off(attempt).await,
                done => return done,
            }
            attempt += 1;
        }
    }

    async fn token_call(&self, n: Network, app: &App, params: &[(&str, &str)]) -> Result<Session> {
        let mut form = params.to_vec();
        let basic = n == Network::X && !app.secret.is_empty();
        if !basic {
            form.push((n.client_id_field(), &app.id));
            if !app.secret.is_empty() {
                form.push(("client_secret", &app.secret));
            }
        }
        let mut request = self.post_form(&n.oauth().token, &form);
        if basic {
            request = request.header(AUTHORIZATION, basic_auth(app));
        }
        let body = self.api(request).await?;
        let session = Session {
            access: body["access_token"]
                .as_str()
                .ok_or_else(|| other("The network returned no access token"))?
                .to_owned(),
            refresh: filled(&body["refresh_token"]),
            expires_at: number(&body["expires_in"])
                .filter(|seconds| *seconds != 0.0)
                .map(|seconds| now_ms() + seconds * 1000.0),
        };
        self.hide_session(&session);
        Ok(session)
    }

    async fn access_token(self: &Arc<Self>, n: Network) -> Result<String> {
        let core = self.clone();
        // On its own task: a cancelled post must not drop the answer that
        // carries the only refresh token still valid.
        tokio::spawn(async move { core.fresh_token(n).await })
            .await
            .unwrap_or_else(|_| Err(other("The sign-in could not be renewed")))
    }

    async fn fresh_token(&self, n: Network) -> Result<String> {
        let _one = self.refreshing[n as usize].lock().await;
        let not_connected = || other("This account is not connected");
        let (stored, session) = self.session(n).await?;
        let (Some(session), Some(app)) = (session, self.app(n).await?) else {
            return Err(not_connected());
        };
        if session
            .expires_at
            .is_none_or(|at| at - REFRESH_MARGIN_MS > now_ms())
        {
            return Ok(session.access);
        }
        let renewed = match &session.refresh {
            None => None,
            Some(refresh) => {
                let params = [
                    ("grant_type", "refresh_token"),
                    ("refresh_token", refresh.as_str()),
                ];
                match self.token_call(n, &app, &params).await {
                    Ok(next) => Some(Session {
                        refresh: next.refresh.or_else(|| Some(refresh.clone())),
                        ..next
                    }),
                    // TikTok refuses with status 200.
                    Err(e @ Error::Api { .. }) if !e.transient() => None,
                    Err(e) => return Err(e),
                }
            }
        };
        let current = self.replace_session(n, &stored, renewed.as_ref()).await?;
        match renewed {
            None => Err(other("The sign-in expired: connect the account again")),
            Some(session) if current => Ok(session.access),
            Some(_) => Err(not_connected()),
        }
    }

    async fn connect(
        &self,
        n: Network,
        redirect: &str,
        id: Option<String>,
        secret: Option<String>,
    ) -> Result<()> {
        let id = id
            .map(|id| id.trim().to_owned())
            .filter(|id| !id.is_empty());
        let app = match id {
            Some(id) => App {
                id,
                secret: secret.unwrap_or_default().trim().to_owned(),
            },
            None => self
                .app(n)
                .await?
                .ok_or_else(|| other("Enter the developer app keys first"))?,
        };
        self.hide(&app.secret);
        let run = self.begin(n)?;
        let session = run
            .until_cancelled(async {
                timeout(SIGN_IN_TIMEOUT, self.sign_in(n, &app, redirect))
                    .await
                    .map_err(timed_out)?
            })
            .await?;
        run.commit()?;
        let _store = self.store.lock().await;
        self.host
            .save(&n.app_tag(), &json!(app).to_string())
            .await?;
        self.save_session(n, Some(&session)).await
    }

    async fn sign_in(&self, n: Network, app: &App, redirect: &str) -> Result<Session> {
        let state = random::<24>()?;
        let verifier = random::<48>()?;
        self.hide(&state);
        self.hide(&verifier);
        let challenge = pkce_challenge(n, &verifier);
        let oauth = n.oauth();
        // Facebook has no PKCE.
        let pkce = n != Network::Facebook;
        let mut query = vec![
            (n.client_id_field(), app.id.as_str()),
            ("redirect_uri", redirect),
            ("response_type", "code"),
            ("scope", oauth.scope),
            ("state", &state),
        ];
        if pkce {
            query.push(("code_challenge", &challenge));
            query.push(("code_challenge_method", "S256"));
        }
        query.extend(oauth.extra);
        let url = format!("{}?{}", oauth.authorize, encode(&query));

        let port = Url::parse(redirect)
            .ok()
            .and_then(|url| url.port())
            .ok_or_else(|| other("The sign-in has no redirect port"))?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
            .await
            .map_err(|e| {
                other(format!(
                    "Port {port} is needed for the sign-in and is not available: {e}"
                ))
            })?;
        let ((), code) =
            tokio::try_join!(self.host.open_url(&url), receive_code(listener, &state))?;
        self.hide(&code);

        let mut params = vec![
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", redirect),
        ];
        if pkce {
            params.push(("code_verifier", &verifier));
        }
        let session = self.token_call(n, app, &params).await?;
        if n != Network::Facebook {
            return Ok(session);
        }
        // The code buys an hours-long token; this one lasts about 60 days.
        let params = [
            ("grant_type", "fb_exchange_token"),
            ("fb_exchange_token", session.access.as_str()),
        ];
        self.token_call(n, app, &params).await
    }

    /// Withdraws the grant at the network when it can be reached; the stored
    /// tokens go either way.
    async fn disconnect(&self, n: Network, forget: bool) -> Result<()> {
        if self.running.lock().contains_key(&n) {
            return Err(other("This network is already busy"));
        }
        let (session, app) = {
            let _store = self.store.lock().await;
            let stored = (self.session(n).await?.1, self.app(n).await?);
            if forget {
                self.host.save(&n.app_tag(), "").await?;
            }
            self.save_session(n, None).await?;
            stored
        };
        let (Some(session), Some(app)) = (session, app) else {
            return Ok(());
        };
        let access = session.access.as_str();
        let token = session.refresh.as_deref().unwrap_or(access);
        let request = match n {
            Network::Youtube => {
                self.post_form("https://oauth2.googleapis.com/revoke", &[("token", token)])
            }
            Network::Tiktok => self.post_form(
                &format!("{TIKTOK}/oauth/revoke/"),
                &[
                    ("client_key", &app.id),
                    ("client_secret", &app.secret),
                    ("token", access),
                ],
            ),
            Network::Facebook => self
                .request(Method::DELETE, &format!("{GRAPH}/me/permissions"))
                .bearer_auth(access),
            Network::X => {
                let url = format!("{X}/oauth2/revoke");
                if app.secret.is_empty() {
                    self.post_form(&url, &[("token", token), ("client_id", &app.id)])
                } else {
                    self.post_form(&url, &[("token", token)])
                        .header(AUTHORIZATION, basic_auth(&app))
                }
            }
        };
        let revoked = timeout(REVOKE_TIMEOUT, self.api(request)).await;
        if let Err(e) = revoked.map_err(timed_out).and_then(|done| done) {
            tracing::warn!("[social] {} revoke failed: {}", n.name(), self.describe(&e));
        }
        Ok(())
    }

    async fn facebook_pages(self: &Arc<Self>) -> Result<Vec<Page>> {
        let token = self.access_token(Network::Facebook).await?;
        let url = format!("{GRAPH}/me/accounts?fields=id,name,access_token,tasks&limit=100");
        let body = self.api(self.get(&url, &token)).await?;
        let pages = body["data"].as_array().into_iter().flatten();
        Ok(pages
            .filter(|page| match &page["tasks"] {
                Value::Array(tasks) => tasks.iter().any(|task| task == "CREATE_CONTENT"),
                _ => true,
            })
            .map(|page| {
                let token = text(&page["access_token"]);
                self.hide(&token);
                Page {
                    id: text(&page["id"]),
                    name: text(&page["name"]),
                    token,
                }
            })
            .collect())
    }

    /// `SocialTarget` in `src/shared/social.ts`.
    async fn target(self: &Arc<Self>, n: Network) -> Result<Value> {
        let target = async {
            Ok(match n {
                // The upload scope cannot read the channel; Google's own page chose it.
                Network::Youtube => json!({}),
                Network::X => {
                    let token = self.access_token(n).await?;
                    let body = self.api(self.get(&format!("{X}/users/me"), &token)).await?;
                    json!({ "account": format!("@{}", text(&body["data"]["username"])) })
                }
                Network::Facebook => {
                    let pages = self.facebook_pages().await?;
                    let pages: Vec<_> = pages
                        .iter()
                        .map(|page| json!({ "id": page.id, "name": page.name }))
                        .collect();
                    json!({ "pages": pages })
                }
                Network::Tiktok => {
                    let url = format!("{TIKTOK}/post/publish/creator_info/query/");
                    let token = self.access_token(n).await?;
                    let body = self.api(self.post_json(&url, &token, &json!({}))).await?;
                    let data = &body["data"];
                    let allowed = |field: &str| data[field] != true;
                    json!({ "account": text(&data["creator_nickname"]), "tiktok": {
                        "privacy": data["privacy_level_options"],
                        "comment": allowed("comment_disabled"),
                        "duet": allowed("duet_disabled"),
                        "stitch": allowed("stitch_disabled"),
                        "maxDurationS": data["max_video_post_duration_sec"],
                    } })
                }
            })
        };
        timeout(TARGET_TIMEOUT, target).await.map_err(timed_out)?
    }

    async fn report(&self, n: Network, phase: &str, progress: Option<f64>) {
        let mut payload = json!({ "network": n.name(), "phase": phase });
        if let Some(progress) = progress {
            payload["progress"] = json!(progress);
        }
        self.host.emit(EVENT_PROGRESS, payload).await;
    }

    /// `len` bytes of the file from `start`, streamed from disk. The request
    /// must say the length itself: a stream alone is sent chunked, which the
    /// upload endpoints refuse.
    async fn bytes(&self, video: &Video, start: u64, len: u64) -> Result<Body> {
        let changed = |_| other("The exported file changed during the upload");
        let mut file = tokio::fs::File::open(&video.path).await.map_err(changed)?;
        let meta = file.metadata().await.map_err(changed)?;
        if meta.len() != video.size || meta.modified().ok() != video.modified {
            return Err(other("The exported file changed during the upload"));
        }
        file.seek(SeekFrom::Start(start)).await.map_err(changed)?;
        let sent = self.sent.clone();
        let counted = InspectReader::new(file.take(len), move |read: &[u8]| {
            sent.fetch_add(read.len() as u64, Ordering::Relaxed);
        });
        Ok(Body::wrap_stream(ReaderStream::with_capacity(
            counted,
            256 * 1024,
        )))
    }

    async fn post_youtube(self: &Arc<Self>, up: &Upload<'_>) -> Result<Value> {
        let (n, post, video) = (Network::Youtube, up.post, up.video);
        let size = video.size;
        let request = self
            .post_json(
                "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
                &self.access_token(n).await?,
                &json!({
                    "snippet": { "title": post.title, "description": post.text },
                    "status": { "privacyStatus": post.privacy, "selfDeclaredMadeForKids": post.made_for_kids },
                }),
            )
            .header("X-Upload-Content-Length", size)
            .header("X-Upload-Content-Type", &video.mime);
        let (_, headers) = self.api_with_headers(request).await?;
        let session = headers
            .get(LOCATION)
            .and_then(|url| url.to_str().ok())
            .ok_or_else(|| other("YouTube opened no upload session"))?;
        let (mut offset, mut failures) = (0, 0);
        loop {
            self.report(n, "upload", Some(offset as f64 / size as f64))
                .await;
            let end = (offset + YOUTUBE_CHUNK).min(size);
            let answer = match self.put_youtube(session, video, Some((offset, end))).await {
                Err(e) if e.transient() && failures + 1 < ATTEMPTS => {
                    failures += 1;
                    self.back_off(failures).await;
                    // Part of the chunk may have arrived, or all of it with its answer lost.
                    self.retry(|| self.put_youtube(session, video, None)).await
                }
                answer => answer,
            }?;
            let next = match answer {
                Put::Done(id) => {
                    return Ok(json!({ "url": format!("https://youtu.be/{}", component(&id)) }))
                }
                Put::Next(next) => next.min(size),
            };
            if next > offset {
                failures = 0;
            } else {
                failures += 1;
                if failures >= ATTEMPTS {
                    return Err(other("YouTube stopped accepting the upload"));
                }
            }
            offset = next;
        }
    }

    /// Sends a chunk, or asks how far the upload got: status 308 answers that,
    /// success answers the video.
    async fn put_youtube(
        self: &Arc<Self>,
        session: &str,
        video: &Video,
        chunk: Option<(u64, u64)>,
    ) -> Result<Put> {
        let size = video.size;
        let (range, len, body) = match chunk {
            Some((start, end)) => (
                format!("bytes {start}-{}/{size}", end - 1),
                end - start,
                self.bytes(video, start, end - start).await?,
            ),
            None => (format!("bytes */{size}"), 0, Body::default()),
        };
        let request = self
            .request(Method::PUT, session)
            .bearer_auth(self.access_token(Network::Youtube).await?)
            .header("Content-Range", range)
            .header(CONTENT_LENGTH, len)
            .body(body);
        let (status, headers, body) = self.send(request).await?;
        if status == StatusCode::PERMANENT_REDIRECT {
            let held = headers
                .get(RANGE)
                .and_then(|range| range.to_str().ok()?.rsplit_once('-')?.1.parse::<u64>().ok());
            return Ok(Put::Next(held.map_or(0, |last| last.saturating_add(1))));
        }
        if !status.is_success() {
            let message = refusal(&body, false)
                .unwrap_or_else(|| format!("YouTube answered HTTP {}", status.as_u16()));
            return Err(Error::Api { message, status });
        }
        Ok(Put::Done(text(&body["id"])))
    }

    async fn post_tiktok(self: &Arc<Self>, up: &Upload<'_>) -> Result<Value> {
        let (n, post, video) = (Network::Tiktok, up.post, up.video);
        let size = video.size;
        let (chunk, count) = tiktok_chunks(size);
        let request = self.post_json(
            &format!("{TIKTOK}/post/publish/video/init/"),
            &self.access_token(n).await?,
            &json!({
                "post_info": {
                    "title": post.text, "privacy_level": post.privacy,
                    "disable_comment": !post.allow_comment, "disable_duet": !post.allow_duet,
                    "disable_stitch": !post.allow_stitch,
                    "brand_organic_toggle": post.your_brand, "brand_content_toggle": post.branded_content,
                },
                "source_info": {
                    "source": "FILE_UPLOAD", "video_size": size, "chunk_size": chunk, "total_chunk_count": count,
                },
            }),
        );
        let body = self.api(request).await?;
        let data = &body["data"];
        let url = data["upload_url"]
            .as_str()
            .ok_or_else(|| other("TikTok opened no upload session"))?;
        for i in 0..count {
            self.report(n, "upload", Some(i as f64 / count as f64))
                .await;
            let start = i * chunk;
            let end = if i == count - 1 { size } else { start + chunk };
            self.retry(|| async move {
                let request = self
                    .request(Method::PUT, url)
                    .header(CONTENT_TYPE, &video.mime)
                    .header("Content-Range", format!("bytes {start}-{}/{size}", end - 1))
                    .header(CONTENT_LENGTH, end - start)
                    .body(self.bytes(video, start, end - start).await?);
                self.api(request).await
            })
            .await?;
        }
        // The last chunk made TikTok post the video.
        up.run.commit()?;
        self.report(n, "posting", None).await;
        let url = format!("{TIKTOK}/post/publish/status/fetch/");
        let query = json!({ "publish_id": data["publish_id"] });
        let started = Instant::now();
        while started.elapsed() < PROCESSING_TIMEOUT {
            sleep(self.second * 5).await;
            let body = self
                .retry(|| async {
                    let token = self.access_token(n).await?;
                    self.api(self.post_json(&url, &token, &query)).await
                })
                .await?;
            let status = &body["data"];
            if status["status"] == "PUBLISH_COMPLETE" {
                return Ok(json!({}));
            }
            if status["status"] == "FAILED" {
                return Err(other(format!(
                    "TikTok refused the video: {}",
                    text(&status["fail_reason"])
                )));
            }
        }
        Ok(json!({ "pending": true }))
    }

    async fn post_facebook(self: &Arc<Self>, up: &Upload<'_>) -> Result<Value> {
        let (n, post, video) = (Network::Facebook, up.post, up.video);
        let size = video.size;
        let pages = self.facebook_pages().await?;
        let page = pages
            .into_iter()
            .find(|page| Some(&page.id) == post.page_id.as_ref())
            .ok_or_else(|| other("This Facebook Page is not available to the connected account"))?;
        let token = self.access_token(n).await?;
        let app = self
            .app(n)
            .await?
            .ok_or_else(|| other("This account is not connected"))?;
        let name = video.path.file_name().unwrap_or_default().to_string_lossy();
        let session = self
            .api(self.post_form(
                &format!("{GRAPH}/{}/uploads", component(&app.id)),
                &[
                    ("file_name", &name),
                    ("file_length", &size.to_string()),
                    ("file_type", &video.mime),
                    ("access_token", &token),
                ],
            ))
            .await?;
        let url = format!("{GRAPH}/{}", text(&session["id"]));
        let authorization = format!("OAuth {token}");
        // One request carries the whole file, so there is no fraction to report.
        self.report(n, "upload", None).await;
        let upload = self
            .retry(|| async {
                let request = self
                    .request(Method::GET, &url)
                    .header(AUTHORIZATION, &authorization);
                let at = self.api(request).await?;
                let offset = number(&at["file_offset"])
                    .map_or(0, |at| at as u64)
                    .min(size);
                let request = self
                    .request(Method::POST, &url)
                    .header(AUTHORIZATION, &authorization)
                    .header("file_offset", offset)
                    .header(CONTENT_LENGTH, size - offset)
                    .body(self.bytes(video, offset, size - offset).await?);
                self.api(request).await
            })
            .await?;
        up.run.commit()?;
        self.report(n, "posting", None).await;
        let mut form = Form::new().text("access_token", page.token);
        if !post.title.is_empty() {
            form = form.text("title", post.title.clone());
        }
        form = form
            .text("description", post.text.clone())
            .text("fbuploader_video_file_chunk", text(&upload["h"]));
        let url = format!("{GRAPH}/{}/videos", component(&page.id));
        let body = self
            .api(self.request(Method::POST, &url).multipart(form))
            .await?;
        let id = component(&text(&body["id"]));
        Ok(json!({ "url": format!("https://www.facebook.com/{id}") }))
    }

    async fn post_x(self: &Arc<Self>, up: &Upload<'_>) -> Result<Value> {
        let (n, post, video) = (Network::X, up.post, up.video);
        let size = video.size;
        let request = self.post_json(
            &format!("{X}/media/upload/initialize"),
            &self.access_token(n).await?,
            &json!({ "media_type": video.mime, "total_bytes": size, "media_category": "tweet_video" }),
        );
        let media = text(&self.api(request).await?["data"]["id"]);
        let id = component(&media);
        let url = format!("{X}/media/upload/{id}/append");
        for i in 0..size.div_ceil(X_CHUNK) {
            let start = i * X_CHUNK;
            let len = X_CHUNK.min(size - start);
            self.report(n, "upload", Some(start as f64 / size as f64))
                .await;
            self.retry(|| async {
                let chunk = Part::stream_with_length(self.bytes(video, start, len).await?, len)
                    .file_name("chunk")
                    .mime_str("application/octet-stream")
                    .map_err(|_| Error::Transport)?;
                let form = Form::new()
                    .text("segment_index", i.to_string())
                    .part("media", chunk);
                let request = self
                    .request(Method::POST, &url)
                    .bearer_auth(self.access_token(n).await?)
                    .multipart(form);
                self.api(request).await
            })
            .await?;
        }
        self.report(n, "processing", None).await;
        let request = self
            .request(Method::POST, &format!("{X}/media/upload/{id}/finalize"))
            .bearer_auth(self.access_token(n).await?)
            .header(CONTENT_LENGTH, 0);
        let mut body = self.api(request).await?;
        let url = format!("{X}/media/upload?command=STATUS&media_id={id}");
        let started = Instant::now();
        loop {
            let info = &body["data"]["processing_info"];
            if info.is_null() || info["state"] == "succeeded" {
                break;
            }
            if info["state"] == "failed" {
                let reason = &info["error"]["message"];
                return Err(other(format!(
                    "X could not process the video: {}",
                    reason.as_str().unwrap_or("no reason given")
                )));
            }
            if started.elapsed() > PROCESSING_TIMEOUT {
                return Err(other("X took too long to process the video"));
            }
            let wait = number(&info["check_after_secs"]).unwrap_or(5.0);
            let wait = wait.clamp(0.0, PROCESSING_TIMEOUT.as_secs_f64());
            sleep(self.second.mul_f64(wait)).await;
            body = self
                .retry(|| async {
                    let token = self.access_token(n).await?;
                    self.api(self.get(&url, &token)).await
                })
                .await?;
        }
        up.run.commit()?;
        self.report(n, "posting", None).await;
        let request = self.post_json(
            &format!("{X}/tweets"),
            &self.access_token(n).await?,
            &json!({ "text": post.text, "media": { "media_ids": [media] } }),
        );
        let body = self.api(request).await?;
        let id = component(&text(&body["data"]["id"]));
        Ok(json!({ "url": format!("https://x.com/i/status/{id}") }))
    }

    /// `SocialPostResult` in `src/shared/social.ts`.
    async fn post(self: &Arc<Self>, post: &Post, file: &Path, mime: String) -> Result<Value> {
        let n = Network::parse(&post.network)?;
        if n == Network::Youtube && post.title.trim().is_empty() {
            return Err(other("YouTube needs a title"));
        }
        if matches!(n, Network::Youtube | Network::Tiktok)
            && post.privacy.as_deref().unwrap_or_default().is_empty()
        {
            return Err(other("Choose who can see the video"));
        }
        let run = self.begin(n)?;
        run.until_cancelled(async {
            let meta = tokio::fs::metadata(file)
                .await
                .map_err(|_| other("The exported file could not be read"))?;
            if meta.len() == 0 {
                return Err(other("The exported file is empty"));
            }
            let video = Video {
                path: file.to_owned(),
                size: meta.len(),
                modified: meta.modified().ok(),
                mime,
            };
            let up = Upload {
                post,
                video: &video,
                run: &run,
            };
            match n {
                Network::Youtube => self.post_youtube(&up).await,
                Network::Tiktok => self.post_tiktok(&up).await,
                Network::Facebook => self.post_facebook(&up).await,
                Network::X => self.post_x(&up).await,
            }
        })
        .await
    }
}

fn basic_auth(app: &App) -> String {
    let pair = STANDARD.encode(format!("{}:{}", app.id, app.secret));
    format!("Basic {pair}")
}

/// Each callback returns a promise: what a plain function throws arrives here
/// with its stack in the message.
type Callback<Args, Return> = ThreadsafeFunction<Args, Promise<Return>, Args, napi::Status, false>;

struct NodeHost {
    load: Callback<String, Option<String>>,
    save: Callback<FnArgs<(String, String)>, ()>,
    open_url: Callback<String, ()>,
    emit: Callback<FnArgs<(String, String)>, ()>,
}

/// The rejection's own message, without the class name its text starts with.
fn rejected(error: napi::Error) -> Error {
    let reason = error.reason.as_str();
    other(reason.strip_prefix("Error: ").unwrap_or(reason))
}

#[async_trait::async_trait]
impl Host for NodeHost {
    async fn load(&self, tag: &str) -> Result<Option<String>> {
        let value = self.load.call_async_catch(tag.into()).await;
        value.map_err(rejected)?.await.map_err(rejected)
    }
    async fn save(&self, tag: &str, value: &str) -> Result<()> {
        let args = (tag.to_owned(), value.to_owned()).into();
        let saved = self.save.call_async_catch(args).await;
        saved.map_err(rejected)?.await.map_err(rejected)
    }
    async fn open_url(&self, url: &str) -> Result<()> {
        let opened = self.open_url.call_async_catch(url.into()).await;
        opened.map_err(rejected)?.await.map_err(rejected)
    }
    async fn emit(&self, event: &str, payload: Value) {
        let args = (event.to_owned(), payload.to_string()).into();
        if let Ok(delivered) = self.emit.call_async_catch(args).await {
            let _ = delivered.await;
        }
    }
}

#[napi]
pub struct Social {
    core: Arc<Core>,
}

#[napi]
impl Social {
    /// `load` and `save` reach the encrypted keys; `emit` takes an event and
    /// its payload as JSON.
    #[napi(constructor)]
    pub fn new(
        load: ThreadsafeFunction<String, Promise<Option<String>>, String, napi::Status, false>,
        save: ThreadsafeFunction<
            FnArgs<(String, String)>,
            Promise<()>,
            FnArgs<(String, String)>,
            napi::Status,
            false,
        >,
        open_url: ThreadsafeFunction<String, Promise<()>, String, napi::Status, false>,
        emit: ThreadsafeFunction<
            FnArgs<(String, String)>,
            Promise<()>,
            FnArgs<(String, String)>,
            napi::Status,
            false,
        >,
    ) -> napi::Result<Self> {
        let host = NodeHost {
            load,
            save,
            open_url,
            emit,
        };
        let core = Core::new(Box::new(host))
            .map_err(|error| napi::Error::from_reason(error.to_string()))?;
        Ok(Self {
            core: Arc::new(core),
        })
    }

    fn answer<T>(&self, done: Result<T>) -> napi::Result<T> {
        done.map_err(|error| napi::Error::from_reason(self.core.describe(&error)))
    }

    /// Resolves once the account is signed in and stored. Without `client_id`
    /// the stored developer app is used.
    #[napi]
    pub async fn connect(
        &self,
        network: String,
        redirect_uri: String,
        client_id: Option<String>,
        client_secret: Option<String>,
    ) -> napi::Result<()> {
        let n = self.answer(Network::parse(&network))?;
        let done = self
            .core
            .connect(n, &redirect_uri, client_id, client_secret);
        self.answer(done.await)
    }

    /// `forget` also drops the developer app's keys.
    #[napi]
    pub async fn disconnect(&self, network: String, forget: bool) -> napi::Result<()> {
        let n = self.answer(Network::parse(&network))?;
        self.answer(self.core.disconnect(n, forget).await)
    }

    /// `SocialTarget` as JSON.
    #[napi]
    pub async fn target(&self, network: String) -> napi::Result<String> {
        let n = self.answer(Network::parse(&network))?;
        self.answer(self.core.target(n).await.map(|target| target.to_string()))
    }

    /// `request` is a `SocialPostRequest` as JSON; the answer is a
    /// `SocialPostResult`.
    #[napi]
    pub async fn post(&self, request: String, file: String, mime: String) -> napi::Result<String> {
        let post = serde_json::from_str::<Post>(&request)
            .map_err(|_| napi::Error::from_reason("The post request is not valid"))?;
        let done = self.core.post(&post, Path::new(&file), mime).await;
        self.answer(done.map(|result| result.to_string()))
    }

    #[napi]
    pub fn cancel(&self, network: String) -> napi::Result<()> {
        self.core.cancel(self.answer(Network::parse(&network))?);
        Ok(())
    }
}

#[cfg(test)]
mod tests;
