use super::*;
use std::pin::Pin;
use tokio::sync::Notify;

const ACCESS: &str = "invented-access-token";
const SECRET: &str = "invented-client-secret";

type Opened = Pin<Box<dyn Future<Output = Result<()>> + Send>>;
type Stored = Arc<Mutex<HashMap<String, String>>>;

struct TestHost {
    stored: Stored,
    progress: Arc<Mutex<Vec<Value>>>,
    open: Box<dyn Fn(String) -> Opened + Send + Sync>,
}

#[async_trait::async_trait]
impl Host for TestHost {
    async fn load(&self, tag: &str) -> Result<Option<String>> {
        Ok(self.stored.lock().get(tag).cloned())
    }
    async fn save(&self, tag: &str, value: &str) -> Result<()> {
        let mut stored = self.stored.lock();
        if value.is_empty() {
            stored.remove(tag);
        } else {
            stored.insert(tag.into(), value.into());
        }
        Ok(())
    }
    async fn open_url(&self, url: &str) -> Result<()> {
        (self.open)(url.to_owned()).await
    }
    async fn emit(&self, event: &str, payload: Value) {
        if event == EVENT_PROGRESS {
            self.progress.lock().push(payload);
        }
    }
}

struct Seen {
    method: String,
    /// The host the request was for, then its path and query.
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl Seen {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }
    fn form(&self) -> HashMap<String, String> {
        let body = std::str::from_utf8(&self.body).unwrap();
        let url = Url::parse(&format!("http://localhost/?{body}")).unwrap();
        url.query_pairs().into_owned().collect()
    }
    fn is(&self, method: &str, end: &str) -> bool {
        self.method == method && self.target.ends_with(end)
    }
    fn range_start(&self) -> Option<usize> {
        let range = self.headers["content-range"].strip_prefix("bytes ")?;
        range.split_once('-')?.0.parse().ok()
    }
}

struct Reply(u16, &'static str, String);

fn ok(body: Value) -> Option<Reply> {
    Some(Reply(200, "", body.to_string()))
}
fn status(status: u16, body: Value) -> Option<Reply> {
    Some(Reply(status, "", body.to_string()))
}

struct Fixture {
    core: Arc<Core>,
    stored: Stored,
    progress: Arc<Mutex<Vec<Value>>>,
    seen: Arc<Mutex<Vec<Seen>>>,
    server: String,
}

/// A network that answers each request from `answer`, or drops the connection
/// on `None`; every request is kept.
async fn social(
    answer: impl Fn(&Seen, &str) -> Option<Reply> + Send + Sync + 'static,
    open: impl Fn(String) -> Opened + Send + Sync + 'static,
) -> Fixture {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let server = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (answer, log, base) = (Arc::new(answer), seen.clone(), server.clone());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let (answer, log, base) = (answer.clone(), log.clone(), base.clone());
            tokio::spawn(async move {
                let request = read_request(&mut stream).await?;
                let reply = answer(&request, &base);
                log.lock().push(request);
                if let Some(Reply(status, headers, body)) = reply {
                    let head = format!(
                        "HTTP/1.1 {status} X\r\n{headers}Connection: close\r\nContent-Length: {}\r\n\r\n",
                        body.len()
                    );
                    stream.write_all((head + &body).as_bytes()).await.ok()?;
                }
                Some(())
            });
        }
    });
    let (stored, progress) = (Stored::default(), Arc::<Mutex<Vec<Value>>>::default());
    let host = TestHost {
        stored: stored.clone(),
        progress: progress.clone(),
        open: Box::new(open),
    };
    let mut core = Core::new(Box::new(host)).unwrap();
    core.second = Duration::from_millis(1);
    core.loopback = Some(server.clone());
    Fixture {
        core: Arc::new(core),
        stored,
        progress,
        seen,
        server,
    }
}

async fn network(answer: impl Fn(&Seen, &str) -> Option<Reply> + Send + Sync + 'static) -> Fixture {
    social(answer, |_| Box::pin(async { Ok(()) })).await
}

async fn read_request(stream: &mut TcpStream) -> Option<Seen> {
    let mut data = Vec::new();
    let end = loop {
        if stream.read_buf(&mut data).await.ok()? == 0 {
            return None;
        }
        if let Some(at) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
    };
    let head = String::from_utf8(data[..end].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let (method, target) = (first.next()?.to_owned(), first.next()?.to_owned());
    let headers: HashMap<_, _> = lines
        .filter_map(|line| line.split_once(": "))
        .map(|(name, value)| (name.to_ascii_lowercase(), value.to_owned()))
        .collect();
    let mut body = data.split_off(end + 4);
    let length = headers
        .get("content-length")
        .map_or(0, |length| length.parse().unwrap());
    while body.len() < length {
        if stream.read_buf(&mut body).await.ok()? == 0 {
            return None;
        }
    }
    Some(Seen {
        method,
        target,
        headers,
        body,
    })
}

impl Fixture {
    fn sign_in(&self, n: Network, session: Value) {
        let app = json!({ "id": "app", "secret": SECRET }).to_string();
        let mut stored = self.stored.lock();
        stored.insert(n.app_tag(), app);
        stored.insert(n.session_tag(), session.to_string());
    }
    fn connected(&self, n: Network) {
        self.sign_in(n, json!({ "access": ACCESS }));
    }
    fn expired(&self, n: Network) {
        self.sign_in(
            n,
            json!({ "access": "old", "refresh": "invented-refresh-1", "expiresAt": 0 }),
        );
    }
    fn session(&self, n: Network) -> Option<Value> {
        let stored = self.stored.lock();
        Some(serde_json::from_str(stored.get(&n.session_tag())?).unwrap())
    }
    fn count(&self, method: &str, end: &str) -> usize {
        let seen = self.seen.lock();
        seen.iter().filter(|call| call.is(method, end)).count()
    }
    async fn connect(&self, n: Network, redirect: &str) -> std::result::Result<(), String> {
        let secret = Some(format!(" {SECRET} "));
        let done = self.core.connect(n, redirect, Some(" app ".into()), secret);
        done.await.map_err(|e| self.core.describe(&e))
    }
    async fn post(&self, more: Value, film: &Film) -> std::result::Result<Value, String> {
        let mut request = json!({ "title": "Title", "text": "Words", "jobId": "job" });
        for (key, value) in more.as_object().unwrap() {
            request[key] = value.clone();
        }
        let post = serde_json::from_value(request).unwrap();
        let done = self.core.post(&post, &film.path, "video/mp4".into());
        done.await.map_err(|e| self.core.describe(&e))
    }
}

struct Film {
    path: PathBuf,
    bytes: Vec<u8>,
    _dir: tempfile::TempDir,
}

/// Over one chunk on every network, with no two chunks alike.
fn film() -> Film {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("film.mp4");
    let words = (0..(20 * MIB as u32 + 4) / 4).flat_map(u32::to_le_bytes);
    let bytes: Vec<u8> = words.collect();
    std::fs::write(&path, &bytes).unwrap();
    Film {
        path,
        bytes,
        _dir: dir,
    }
}

fn redirect() -> String {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    format!("http://{}/callback", probe.local_addr().unwrap())
}

fn query(url: &str) -> HashMap<String, String> {
    let url = Url::parse(url).unwrap();
    url.query_pairs().into_owned().collect()
}

#[tokio::test]
async fn only_the_redirect_with_our_state_ends_a_sign_in_and_the_verifier_proves_the_challenge() {
    for n in [Network::Youtube, Network::Tiktok, Network::X] {
        let challenge = Arc::new(Mutex::new(String::new()));
        let shown = challenge.clone();
        let net = social(
            |_, _| {
                ok(json!({ "access_token": "new", "refresh_token": "again", "expires_in": 3600 }))
            },
            move |url| {
                let shown = shown.clone();
                Box::pin(async move {
                    let q = query(&url);
                    *shown.lock() = q["code_challenge"].clone();
                    let (back, state) = (&q["redirect_uri"], &q["state"]);
                    // A browser opens connections it never uses.
                    let address = back.strip_prefix("http://").unwrap();
                    let address = address.strip_suffix("/callback").unwrap();
                    let _unused = TcpStream::connect(address).await.unwrap();
                    let visit = |url: String| async { reqwest::get(url).await.unwrap().status() };
                    assert_eq!(visit(format!("{back}?code=forged&state=guess")).await, 404);
                    assert_eq!(visit(format!("{back}?code=forged")).await, 404);
                    assert_eq!(
                        visit(format!("http://{address}/other?code=forged&state={state}")).await,
                        404
                    );
                    assert_eq!(visit(format!("{back}?code=real&state={state}")).await, 200);
                    Ok(())
                })
            },
        )
        .await;
        net.connect(n, &redirect()).await.unwrap();
        let sent = net.seen.lock()[0].form();
        assert_eq!(sent["code"], "real");
        assert_eq!(pkce_challenge(n, &sent["code_verifier"]), *challenge.lock());
        assert_eq!(net.session(n).unwrap()["refresh"], "again");
        let app: Value = serde_json::from_str(&net.stored.lock()[&n.app_tag()]).unwrap();
        assert_eq!(app, json!({ "id": "app", "secret": SECRET }));
    }
}

#[test]
fn the_challenge_is_the_one_rfc_7636_gives() {
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    let challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    assert_eq!(pkce_challenge(Network::X, verifier), challenge);
    let hex = pkce_challenge(Network::Tiktok, verifier);
    assert!(hex.starts_with("13d31e961a1ad8ec") && hex.len() == 64);
}

#[tokio::test]
async fn facebook_stores_the_long_lived_token_the_first_one_buys() {
    let net = social(
        |call, _| {
            let long = call.form()["grant_type"] == "fb_exchange_token";
            ok(json!({ "access_token": if long { "long" } else { "short" } }))
        },
        |url| {
            Box::pin(async move {
                let q = query(&url);
                assert!(!q.contains_key("code_challenge"));
                let back = format!("{}?code=real&state={}", q["redirect_uri"], q["state"]);
                reqwest::get(back).await.unwrap();
                Ok(())
            })
        },
    )
    .await;
    net.connect(Network::Facebook, &redirect()).await.unwrap();
    assert_eq!(net.seen.lock()[1].form()["fb_exchange_token"], "short");
    assert_eq!(net.session(Network::Facebook).unwrap()["access"], "long");
}

#[tokio::test]
async fn a_refused_sign_in_keeps_nothing() {
    let net = social(
        |_, _| ok(json!({})),
        |url| {
            Box::pin(async move {
                let q = query(&url);
                let back = format!(
                    "{}?error=access_denied&state={}",
                    q["redirect_uri"], q["state"]
                );
                reqwest::get(back).await.unwrap();
                Ok(())
            })
        },
    )
    .await;
    let refused = net.connect(Network::X, &redirect()).await;
    assert_eq!(refused.unwrap_err(), "access_denied");
    assert!(net.stored.lock().is_empty());
}

#[tokio::test]
async fn a_cancel_ends_the_wait_and_frees_the_port() {
    let opened = Arc::new(Notify::new());
    let open = opened.clone();
    let net = social(
        |_, _| ok(json!({})),
        move |_| {
            open.notify_one();
            Box::pin(async { Ok(()) })
        },
    )
    .await;
    let redirect = redirect();
    // The second wait is reached only when the first freed the port.
    for _ in 0..2 {
        let cancel = async {
            opened.notified().await;
            net.core.cancel(Network::X);
        };
        let (done, ()) = tokio::join!(net.connect(Network::X, &redirect), cancel);
        assert_eq!(done.unwrap_err(), "Cancelled");
    }
}

#[tokio::test]
async fn an_endless_request_head_is_dropped() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut browser = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let serving = tokio::spawn(async move { receive_code(listener, "state").await });
    let head = format!(
        "GET /callback?code=real&state=state HTTP/1.1\r\nCookie: {}",
        "a".repeat(CALLBACK_HEAD_LIMIT as usize)
    );
    let _ = browser.write_all(head.as_bytes()).await;
    let mut answer = Vec::new();
    let _ = browser.read_to_end(&mut answer).await;
    assert!(answer.is_empty());
    assert!(!serving.is_finished());
    serving.abort();
}

#[tokio::test]
async fn an_expired_token_is_refreshed_once_and_stored_before_its_use() {
    let stored_at_use = Arc::new(Mutex::new(Vec::new()));
    let (record, keys) = (
        stored_at_use.clone(),
        Arc::new(Mutex::new(Stored::default())),
    );
    let store = keys.clone();
    let net = network(move |call, _| {
        if call.is("POST", "/token") {
            let next = json!({ "access_token": "new", "refresh_token": "r2", "expires_in": 7200 });
            return ok(next);
        }
        assert_eq!(call.headers["authorization"], "Bearer new");
        let session = store.lock().lock()[&Network::X.session_tag()].clone();
        record.lock().push(session);
        ok(json!({ "data": { "username": "maker" } }))
    })
    .await;
    *keys.lock() = net.stored.clone();
    net.expired(Network::X);
    let (first, second) = tokio::join!(net.core.target(Network::X), net.core.target(Network::X));
    assert_eq!(first.unwrap(), json!({ "account": "@maker" }));
    second.unwrap();
    assert_eq!(net.count("POST", "/token"), 1);
    for session in stored_at_use.lock().iter() {
        assert!(session.contains("r2"));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_post_keeps_the_refresh_token_it_was_given() {
    let asked = Arc::new(Notify::new());
    let (release, held) = std::sync::mpsc::channel::<()>();
    let (ask, held) = (asked.clone(), Mutex::new(held));
    let net = network(move |_, _| {
        ask.notify_one();
        // Lets the runtime move this thread's other tasks elsewhere.
        tokio::task::block_in_place(|| held.lock().recv()).unwrap();
        ok(json!({ "access_token": "new", "refresh_token": "r2", "expires_in": 7200 }))
    })
    .await;
    net.expired(Network::X);
    let film = film();
    let cancel = async {
        asked.notified().await;
        net.core.cancel(Network::X);
    };
    let (done, ()) = tokio::join!(net.post(json!({ "network": "x" }), &film), cancel);
    assert_eq!(done.unwrap_err(), "Cancelled");
    release.send(()).unwrap();
    // The refresh holds this lock until its answer is stored.
    let _done = net.core.refreshing[Network::X as usize].lock().await;
    assert_eq!(net.session(Network::X).unwrap()["refresh"], "r2");
}

#[tokio::test]
async fn a_refused_refresh_signs_out_and_an_outage_does_not() {
    let down = Arc::new(Mutex::new(true));
    let outage = down.clone();
    let net = network(move |_, _| {
        if *outage.lock() {
            status(503, json!({}))
        } else {
            status(400, json!({ "error": "invalid_grant" }))
        }
    })
    .await;
    net.expired(Network::X);
    assert!(net.core.target(Network::X).await.is_err());
    assert!(net.session(Network::X).is_some());
    *down.lock() = false;
    let refused = net.core.target(Network::X).await.unwrap_err();
    assert!(refused.to_string().contains("connect the account again"));
    assert!(net.session(Network::X).is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refresh_does_not_bring_back_a_disconnected_account() {
    let asked = Arc::new(Notify::new());
    let (release, held) = std::sync::mpsc::channel::<()>();
    let (ask, held) = (asked.clone(), Mutex::new(held));
    let net = network(move |call, _| {
        if call.is("POST", "/revoke") {
            return ok(json!({}));
        }
        ask.notify_one();
        // Lets the runtime move this thread's other tasks elsewhere.
        tokio::task::block_in_place(|| held.lock().recv()).unwrap();
        ok(json!({ "access_token": "new", "refresh_token": "r2", "expires_in": 7200 }))
    })
    .await;
    net.expired(Network::X);
    let disconnect = async {
        asked.notified().await;
        net.core.disconnect(Network::X, false).await.unwrap();
        release.send(()).unwrap();
    };
    let (target, ()) = tokio::join!(net.core.target(Network::X), disconnect);
    assert!(target.is_err());
    assert!(net.session(Network::X).is_none());
}

#[tokio::test]
async fn disconnecting_drops_the_session_even_when_the_network_is_unreachable() {
    let net = network(|_, _| None).await;
    net.connected(Network::Youtube);
    let done = net.core.disconnect(Network::Youtube, true).await;
    done.unwrap();
    assert!(net.stored.lock().is_empty());
    assert_eq!(net.count("POST", "/revoke"), 1);
}

#[tokio::test]
async fn no_message_carries_a_token_or_a_url() {
    let refusing = network(|_, _| {
        let message = format!("Malformed access token {ACCESS}");
        status(400, json!({ "error": { "message": message } }))
    })
    .await;
    refusing.connected(Network::X);
    let error = refusing.core.target(Network::X).await.unwrap_err();
    assert_eq!(
        refusing.core.describe(&error),
        "Malformed access token [redacted]"
    );
    let gone = network(|_, _| None).await;
    gone.connected(Network::X);
    let error = gone.core.target(Network::X).await.unwrap_err();
    assert_eq!(error.to_string(), "fetch failed");
}

#[tokio::test]
async fn youtube_resumes_from_what_the_server_holds_after_a_lost_answer() {
    let film = film();
    let size = film.bytes.len();
    let held = Arc::new(Mutex::new(Vec::<u8>::new()));
    let (server_held, dropped) = (held.clone(), Mutex::new(false));
    let net = network(move |call, base| {
        if call.method == "POST" {
            let location: &'static str = format!("Location: {base}/session\r\n").leak();
            return Some(Reply(200, location, "{}".into()));
        }
        assert!(!call.headers.contains_key("transfer-encoding"));
        let mut held = server_held.lock();
        match call.range_start() {
            Some(start) => {
                assert_eq!(start, held.len());
                // The first chunk arrives in part and its answer is lost.
                if !std::mem::replace(&mut *dropped.lock(), true) {
                    held.extend(&call.body[..MIB as usize]);
                    return None;
                }
                held.extend(&call.body);
            }
            None => assert_eq!(call.headers["content-length"], "0"),
        }
        if held.len() == size {
            return status(201, json!({ "id": "vid" }));
        }
        let range: &'static str = format!("Range: bytes=0-{}\r\n", held.len() - 1).leak();
        Some(Reply(308, range, String::new()))
    })
    .await;
    net.connected(Network::Youtube);
    let request = json!({ "network": "youtube", "privacy": "private", "madeForKids": true });
    let posted = net.post(request, &film).await.unwrap();
    assert_eq!(posted, json!({ "url": "https://youtu.be/vid" }));
    assert!(*held.lock() == film.bytes);
    let seen = net.seen.lock();
    assert_eq!(seen[0].headers["x-upload-content-length"], size.to_string());
    assert_eq!(
        seen[0].json()["status"],
        json!({ "privacyStatus": "private", "selfDeclaredMadeForKids": true })
    );
}

#[tokio::test]
async fn tiktok_gets_every_byte_once_and_what_was_not_allowed_is_disabled() {
    let net = network(|call, base| match call.method.as_str() {
        "PUT" => Some(Reply(201, "", String::new())),
        _ if call.target.ends_with("/init/") => ok(json!({
            "data": { "publish_id": "p", "upload_url": format!("{base}/upload") }, "error": { "code": "ok" },
        })),
        _ => ok(json!({ "data": { "status": "PUBLISH_COMPLETE" }, "error": { "code": "ok" } })),
    })
    .await;
    net.connected(Network::Tiktok);
    let film = film();
    let request = json!({ "network": "tiktok", "privacy": "SELF_ONLY", "allowComment": true });
    assert_eq!(net.post(request, &film).await.unwrap(), json!({}));
    let seen = net.seen.lock();
    let init = seen[0].json();
    let info = &init["post_info"];
    assert_eq!(info["privacy_level"], "SELF_ONLY");
    assert_eq!(info["disable_comment"], false);
    assert_eq!(info["disable_duet"], true);
    assert_eq!(info["disable_stitch"], true);
    let puts: Vec<_> = seen.iter().filter(|call| call.method == "PUT").collect();
    assert_eq!(init["source_info"]["total_chunk_count"], puts.len());
    let mut sent = Vec::<u8>::new();
    for put in puts {
        assert!(!put.headers.contains_key("authorization"));
        let end = sent.len() + put.body.len() - 1;
        let range = format!("bytes {}-{end}/{}", sent.len(), film.bytes.len());
        assert_eq!(put.headers["content-range"], range);
        sent.extend(&put.body);
    }
    assert!(sent == film.bytes);
}

#[tokio::test]
async fn a_tiktok_refusal_with_status_200_is_a_failure() {
    let net = network(|_, _| {
        ok(json!({ "error": { "code": "spam_risk_too_many_posts", "message": "" } }))
    })
    .await;
    net.connected(Network::Tiktok);
    let request = json!({ "network": "tiktok", "privacy": "SELF_ONLY" });
    let refused = net.post(request, &film()).await.unwrap_err();
    assert_eq!(refused, "spam_risk_too_many_posts");
}

#[tokio::test]
async fn x_posts_only_once_its_processing_succeeded_and_never_repeats_the_post() {
    let checks = AtomicU64::new(0);
    let net = network(move |call, _| {
        let processing = |state: &str| {
            ok(json!({ "data": { "processing_info": { "state": state, "check_after_secs": 1 } } }))
        };
        match call.target.rsplit('/').next().unwrap() {
            "initialize" => ok(json!({ "data": { "id": "9007199254740993" } })),
            "append" => Some(Reply(204, "", String::new())),
            "finalize" => processing("pending"),
            "tweets" => status(503, json!({ "title": "Unavailable" })),
            _ if checks.fetch_add(1, Ordering::Relaxed) == 0 => processing("in_progress"),
            _ => processing("succeeded"),
        }
    })
    .await;
    net.connected(Network::X);
    let film = film();
    let refused = net.post(json!({ "network": "x" }), &film).await;
    assert_eq!(refused.unwrap_err(), "Unavailable");
    assert_eq!(net.count("POST", "/tweets"), 1);
    assert_eq!(
        net.count("GET", "/upload?command=STATUS&media_id=9007199254740993"),
        2
    );
    let seen = net.seen.lock();
    let last = seen.last().unwrap();
    assert_eq!(
        last.json()["media"]["media_ids"],
        json!(["9007199254740993"])
    );
    let appends = seen.iter().filter(|call| call.is("POST", "/append"));
    let chunks = film.bytes.chunks(X_CHUNK as usize).enumerate();
    assert_eq!(appends.clone().count(), chunks.len());
    for (call, (i, chunk)) in appends.zip(chunks) {
        assert!(!call.headers.contains_key("transfer-encoding"));
        let fields = String::from_utf8_lossy(&call.body[..call.body.len().min(1024)]);
        assert!(fields.contains(&format!("name=\"segment_index\"\r\n\r\n{i}\r\n")));
        assert!(fields.contains("name=\"media\"; filename=\"chunk\""));
        let at = call.body.len() - chunk.len();
        assert!((at.saturating_sub(1024)..at).any(|at| call.body[at..].starts_with(chunk)));
    }
    assert_eq!(net.progress.lock().last().unwrap()["phase"], "posting");
}

#[tokio::test]
async fn facebook_posts_with_the_chosen_pages_own_token() {
    let net = network(|call, _| {
        if call.target.contains("/me/accounts") {
            return ok(json!({ "data": [
                { "id": "1", "name": "One", "access_token": "invented-page-1", "tasks": ["CREATE_CONTENT"] },
                { "id": "2", "name": "Two", "access_token": "invented-page-2", "tasks": ["ANALYZE"] },
            ] }));
        }
        match (call.method.as_str(), call.target.rsplit('/').next().unwrap()) {
            (_, "uploads") => ok(json!({ "id": "upload:s" })),
            (_, "videos") => ok(json!({ "id": "77" })),
            ("GET", _) => ok(json!({ "file_offset": "5" })),
            _ => ok(json!({ "h": "handle" })),
        }
    })
    .await;
    net.connected(Network::Facebook);
    let pages = net.core.target(Network::Facebook).await.unwrap();
    assert_eq!(pages, json!({ "pages": [{ "id": "1", "name": "One" }] }));
    let film = film();
    let request = json!({ "network": "facebook", "pageId": "1" });
    let posted = net.post(request, &film).await.unwrap();
    assert_eq!(posted, json!({ "url": "https://www.facebook.com/77" }));
    {
        let seen = net.seen.lock();
        let sent = String::from_utf8_lossy(&seen.last().unwrap().body);
        assert!(sent.contains("name=\"access_token\"\r\n\r\ninvented-page-1\r\n"));
        assert!(sent.contains("name=\"fbuploader_video_file_chunk\"\r\n\r\nhandle\r\n"));
        let upload = seen.iter().find(|call| call.is("POST", "/upload:s"));
        let upload = upload.unwrap();
        assert_eq!(upload.headers["file_offset"], "5");
        assert_eq!(upload.headers["authorization"], format!("OAuth {ACCESS}"));
        assert!(upload.body == film.bytes[5..]);
    }
    let request = json!({ "network": "facebook", "pageId": "2" });
    let refused = net.post(request, &film).await.unwrap_err();
    assert!(refused.contains("not available"));
}

#[tokio::test]
async fn a_cancel_applies_until_the_network_holds_the_post() {
    let net = network(|_, _| ok(json!({}))).await;
    let run = net.core.begin(Network::X).unwrap();
    assert!(net.core.begin(Network::X).is_err());
    run.commit().unwrap();
    net.core.cancel(Network::X);
    assert!(!run.cancel.is_cancelled());
    drop(run);
    let run = net.core.begin(Network::X).unwrap();
    net.core.cancel(Network::X);
    assert_eq!(run.commit().unwrap_err().to_string(), "Cancelled");
}

#[tokio::test]
async fn a_file_that_changed_is_not_sent() {
    let net = network(|_, _| ok(json!({}))).await;
    let film = film();
    let video = Video {
        path: film.path.clone(),
        size: film.bytes.len() as u64 - 1,
        modified: None,
        mime: "video/mp4".into(),
    };
    assert!(net.core.bytes(&video, 0, 1).await.is_err());
    assert!(net.server.starts_with("http://127.0.0.1:"));
}

#[test]
fn tiktok_chunks_cover_the_file_with_none_under_the_5_mb_minimum() {
    for size in [1, 5 * MIB, 19 * MIB, 20 * MIB, 50_000_123, 4096 * MIB] {
        let (chunk, count) = tiktok_chunks(size);
        let last = size - chunk * (count - 1);
        assert!(last >= chunk);
        assert!(last < if count == 1 { 64 * MIB } else { 2 * chunk });
    }
}

#[test]
fn text_is_encoded_as_the_browser_encodes_it() {
    assert_eq!(encode(&[("a b", "é&=~*")]), "a+b=%C3%A9%26%3D%7E*");
    assert_eq!(component("a b/é?~*"), "a%20b%2F%C3%A9%3F~*");
}
