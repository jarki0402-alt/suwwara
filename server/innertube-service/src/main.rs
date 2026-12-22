//! innertube-service: resolves a YouTube video id to a playable m4a audio link with innertube-rs's VISIONOS
//! client, in front of ytdlp-service (which stays the fallback for everything this one refuses).
//!
//!   GET  /health  -> 200 "ok"
//!   POST /resolve {"video_id": "...", "quality": "high"|"low"}
//!        200 {"url", "httpHeaders", "formatId", "ext", "duration", "size", "sessions", "ms"}
//!        502 (422 for a bad request) {"reason": unplayable|no-m4a|bad-session|timeout|error, "message"}
//!
//! Why sessions are the unit here (E6): VISIONOS links fail per innertube session (visitor_data), never per link.
//! A session's links either all stream to the end or all answer 403 past ~1.1 MB, and roughly 1 session in 3 to 6
//! is bad. So one good session is kept and reused, and a 403 on the last KB of a link condemns the session, not
//! just the link.
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use innertube_rs::constants::clients::VISIONOS_USER_AGENT;
use innertube_rs::endpoints::player::fetch_player_response_with_options;
use innertube_rs::models::format::StreamingFormat;
use innertube_rs::models::video::{GetVideoInfoOptions, PlayerResponse};
use innertube_rs::{InnertubeError, Session, SessionOptions};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, Semaphore};

// innertube-rs builds its reqwest client without any timeout, so every call into it is wrapped instead (CLAUDE.md
// rule #8). 8 s is several times a normal session build (~0.5 s) or player call (~0.1 s) from the VM.
const STEP_TIMEOUT: Duration = Duration::from_secs(8);
const END_CHECK_TIMEOUT: Duration = Duration::from_secs(6);
// Well under the backend's own patience: past this the Python side still has time to try yt-dlp.
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(20);
// E6: bad sessions sometimes come in runs; 3 got 151/152 links. More only delays the yt-dlp fallback.
const MAX_SESSIONS: u32 = 3;
// A visitor_data YouTube has been seeing for hours from one IP is exactly what a bot looks like; rotate it even
// when its links still work.
const MAX_SESSION_AGE: Duration = Duration::from_secs(60 * 60);
// Two at a time: resolves are almost all waiting on the network (~3-7 ms CPU each in E6), and a third caller
// waiting a moment costs less than a burst of sessions built in parallel when the current one turns out bad.
const CONCURRENCY: usize = 2;
const LISTEN: &str = "0.0.0.0:8080";

struct Current {
    session: Arc<Session>,
    born: Instant,
    generation: u64,
}

struct App {
    // A tokio Mutex held while a session is built: two requests that both find the session bad build ONE new one,
    // the second waits and then reuses it.
    current: Mutex<Option<Current>>,
    generation: AtomicU64,
    permits: Semaphore,
    // Separate from the session's client: no cookie store, and its own timeout, which the session's lacks.
    checker: reqwest::Client,
}

#[derive(Deserialize)]
struct ResolveRequest {
    video_id: String,
    #[serde(default)]
    quality: Option<String>,
}

#[derive(Serialize)]
struct Resolved {
    url: String,
    #[serde(rename = "httpHeaders")]
    http_headers: BTreeMap<&'static str, &'static str>,
    #[serde(rename = "formatId")]
    format_id: String,
    ext: &'static str,
    duration: Option<u64>,
    size: u64,
    sessions: u32,
    ms: u64,
}

struct Fail {
    status: StatusCode,
    reason: &'static str,
    message: String,
}

impl Fail {
    fn new(reason: &'static str, message: impl Into<String>) -> Self {
        Self { status: StatusCode::BAD_GATEWAY, reason, message: message.into() }
    }

    fn bad_request(message: impl Into<String>) -> Self {
        Self { status: StatusCode::UNPROCESSABLE_ENTITY, reason: "error", message: message.into() }
    }
}

// Text that leaves this service can end up on screen (CLAUDE.md rule #11), and YouTube's own reason text or an
// HTTP body is not ours to trust; long bodies are cut so a log line stays a line.
fn clean(text: &str) -> String {
    let one_line: String = text.replace('\u{2014}', "-").split_whitespace().collect::<Vec<_>>().join(" ");
    one_line.chars().take(300).collect()
}

fn json_response(status: StatusCode, body: &impl Serialize) -> Response {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    (status, [(header::CONTENT_TYPE, "application/json")], bytes).into_response()
}

fn url_param<'a>(url: &'a str, key: &str) -> Option<&'a str> {
    let query = url.split_once('?')?.1;
    query.split('&').find_map(|kv| kv.strip_prefix(key)?.strip_prefix('='))
}

// The headers the backend must send to googlevideo with this url. The end check sends exactly these, so a link
// that passed the check passed it the way the backend will fetch it. E6's range checks sent only this User-Agent
// (the one the VISIONOS client presents to /player) and got 151/152 full links.
fn stream_headers() -> BTreeMap<&'static str, &'static str> {
    BTreeMap::from([("User-Agent", VISIONOS_USER_AGENT)])
}

async fn bounded<T, E: std::fmt::Display>(what: &str, fut: impl Future<Output = Result<T, E>>) -> Result<T, Fail> {
    match tokio::time::timeout(STEP_TIMEOUT, fut).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(Fail::new("error", format!("{what}: {}", clean(&e.to_string())))),
        Err(_) => Err(Fail::new("timeout", format!("{what} took longer than {}s", STEP_TIMEOUT.as_secs()))),
    }
}

impl App {
    /// The session to resolve with. `bad` is the generation a 403 just condemned: if it is still the current one it
    /// is replaced, if another request already replaced it the newer one is reused.
    async fn session(&self, bad: Option<u64>) -> Result<(Arc<Session>, u64), Fail> {
        let mut current = self.current.lock().await;
        if let Some(c) = current.as_ref() {
            if Some(c.generation) != bad && c.born.elapsed() < MAX_SESSION_AGE {
                return Ok((c.session.clone(), c.generation));
            }
        }
        // Dropped before the new one exists, so two connection pools are never held at once.
        *current = None;
        // sw.js_data gives a real visitor_data (what E6 measured); a locally generated session is not what was tested.
        let opts = SessionOptions { generate_session_locally: Some(false), ..Default::default() };
        let session = Arc::new(bounded("session", Session::create(opts)).await?);
        let generation = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
        *current = Some(Current { session: session.clone(), born: Instant::now(), generation });
        Ok((session, generation))
    }

    /// Range request for the last KB. Byte 1,048,576 still answers 206 on a bad session's link; only the end tells.
    async fn end_check(&self, url: &str, size: u64) -> EndCheck {
        let mut req = self.checker.get(url).header("Range", format!("bytes={}-{}", size - 1024, size - 1));
        for (k, v) in stream_headers() {
            req = req.header(k, v);
        }
        match req.send().await {
            Ok(r) => {
                let status = r.status().as_u16();
                // Read the 1 KB so the connection goes back to the pool instead of being torn down.
                let _ = r.bytes().await;
                match status {
                    200 | 206 => EndCheck::Good,
                    403 => EndCheck::Refused,
                    s => EndCheck::Unknown(s.to_string()),
                }
            }
            Err(e) if e.is_timeout() => EndCheck::Unknown("timeout".into()),
            Err(_) => EndCheck::Unknown("net".into()),
        }
    }
}

enum EndCheck {
    Good,
    Refused,
    // A network blip or an odd status says nothing about the session (main.py's probe keeps the link too).
    Unknown(String),
}

/// m4a only: Safari plays it natively, and it is what ytdlp-service's selector prefers. Mirrors main.py's
/// `format_selector`: high = best m4a, low = worst m4a, both from the original track of a dubbed video.
fn pick(pr: &PlayerResponse, quality: Quality) -> Option<&StreamingFormat> {
    let sd = pr.streaming_data.as_ref()?;
    let m4a: Vec<&StreamingFormat> = sd
        .adaptive_formats
        .iter()
        .filter(|f| f.mime_type.starts_with("audio/mp4") && f.url.is_some() && f.drm_families.is_none())
        .collect();
    // DRC (loudness-compressed) copies sit next to the normal ones with the same itag; yt-dlp ranks them last.
    let plain: Vec<&StreamingFormat> = m4a.iter().copied().filter(|f| !f.is_drc()).collect();
    let pool = if plain.is_empty() { m4a } else { plain };
    // YouTube's auto-dubs give several tracks per itag. yt-dlp's "original" note comes from the track name or the
    // acont xtag; audioIsDefault is the next best guess. A single-track video carries no track info at all.
    let tracked = pool.iter().any(|f| f.audio_track.is_some());
    let pool: Vec<&StreamingFormat> = if tracked {
        let original: Vec<&StreamingFormat> = pool
            .iter()
            .copied()
            .filter(|f| {
                f.xtag_pairs().iter().any(|(k, v)| k == "acont" && v == "original")
                    || f.audio_track.as_ref().is_some_and(|t| t.display_name.to_lowercase().contains("original"))
            })
            .collect();
        let default: Vec<&StreamingFormat> =
            pool.iter().copied().filter(|f| f.audio_track.as_ref().is_some_and(|t| t.audio_is_default)).collect();
        if !original.is_empty() {
            original
        } else if !default.is_empty() {
            default
        } else {
            pool
        }
    } else {
        pool
    };
    let rate = |f: &&StreamingFormat| (f.average_bitrate.unwrap_or(f.bitrate), f.bitrate);
    match quality {
        Quality::High => pool.into_iter().max_by_key(rate),
        Quality::Low => pool.into_iter().min_by_key(rate),
    }
}

#[derive(Clone, Copy)]
enum Quality {
    High,
    Low,
}

async fn resolve(app: &App, id: &str, quality: Quality, used: &AtomicU32, checks: &Mutex<Vec<String>>) -> Result<Resolved, Fail> {
    let _permit = app.permits.acquire().await.map_err(|_| Fail::new("error", "shutting down"))?;
    let mut bad = None;
    for _ in 0..MAX_SESSIONS {
        let (session, generation) = app.session(bad).await?;
        used.fetch_add(1, Ordering::Relaxed);
        // Explicit client: innertube-rs then skips its WEB-first fallback chain (one wasted request in E6).
        let opts = GetVideoInfoOptions { client: Some("VISIONOS".into()), ..Default::default() };
        let player = fetch_player_response_with_options(&session, id, None, Some(&opts));
        let pr = match tokio::time::timeout(STEP_TIMEOUT, player).await {
            Ok(Ok(pr)) => pr,
            // innertube-rs turns a playability status other than OK into this error, with YouTube's status and
            // reason inside: "Video is not playable: LOGIN_REQUIRED (Sign in to confirm your age)". Passed on as is
            // (minus the prefix) so the Python side can tell "age" from "not a bot" from "unavailable".
            Ok(Err(InnertubeError::Restricted(why))) => {
                let why = why.strip_prefix("Video is not playable: ").unwrap_or(&why);
                return Err(Fail::new("unplayable", clean(why)));
            }
            Ok(Err(e)) => return Err(Fail::new("error", format!("player: {}", clean(&e.to_string())))),
            Err(_) => return Err(Fail::new("timeout", format!("player took longer than {}s", STEP_TIMEOUT.as_secs()))),
        };
        let ps = &pr.playability_status;
        if ps.status != "OK" {
            // Not reached with 0.14.1 (see above), kept in case a later version hands the response back instead.
            let why = ps.reason.as_deref().unwrap_or("no reason given");
            return Err(Fail::new("unplayable", clean(&format!("{} ({why})", ps.status))));
        }
        let Some(f) = pick(&pr, quality) else {
            let n = pr.streaming_data.as_ref().map(|s| s.adaptive_formats.len()).unwrap_or(0);
            return Err(Fail::new("no-m4a", format!("no audio/mp4 format with a plain url among {n} adaptive formats")));
        };
        let url = f.url.clone().unwrap_or_default();
        let size = f
            .content_length
            .as_deref()
            .or_else(|| url_param(&url, "clen"))
            .and_then(|v| v.parse::<u64>().ok());
        let duration = pr
            .video_details
            .as_ref()
            .and_then(|d| d.length_seconds.parse::<u64>().ok())
            .or_else(|| f.approx_duration_ms.as_deref().and_then(|v| v.parse::<u64>().ok()).map(|ms| ms / 1000));
        let verdict = match size {
            Some(s) if s >= 2048 => {
                match tokio::time::timeout(END_CHECK_TIMEOUT, app.end_check(&url, s)).await {
                    Ok(v) => v,
                    Err(_) => EndCheck::Unknown("timeout".into()),
                }
            }
            // No size, nowhere to aim the check: hand the link out unchecked rather than refuse a playable video.
            _ => EndCheck::Unknown("no-size".into()),
        };
        checks.lock().await.push(match &verdict {
            EndCheck::Good => "206".into(),
            EndCheck::Refused => "403".into(),
            EndCheck::Unknown(s) => s.clone(),
        });
        if let EndCheck::Refused = verdict {
            bad = Some(generation);
            continue;
        }
        return Ok(Resolved {
            url,
            http_headers: stream_headers(),
            format_id: f.itag.to_string(),
            ext: "m4a",
            duration,
            size: size.unwrap_or(0),
            sessions: used.load(Ordering::Relaxed),
            // Set by the handler, which also counts the wait for a permit.
            ms: 0,
        });
    }
    // The last session failed its check too: drop it now, or the next request would spend a player call and a
    // check on it before building a new one.
    if let Some(g) = bad {
        let mut current = app.current.lock().await;
        if current.as_ref().is_some_and(|c| c.generation == g) {
            *current = None;
        }
    }
    Err(Fail::new("bad-session", format!("{MAX_SESSIONS} sessions in a row gave links refused at the end")))
}

fn parse_request(body: &[u8]) -> Result<(String, Quality), Fail> {
    let req: ResolveRequest =
        serde_json::from_slice(body).map_err(|e| Fail::bad_request(clean(&format!("bad json: {e}"))))?;
    let valid_id = req.video_id.len() == 11
        && req.video_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !valid_id {
        return Err(Fail::bad_request("video_id must be 11 characters of A-Z a-z 0-9 - _"));
    }
    let quality = match req.quality.as_deref() {
        None | Some("high") => Quality::High,
        Some("low") => Quality::Low,
        Some(_) => return Err(Fail::bad_request("quality must be high or low")),
    };
    Ok((req.video_id, quality))
}

async fn resolve_handler(State(app): State<Arc<App>>, body: Bytes) -> Response {
    let (id, quality) = match parse_request(&body) {
        Ok(v) => v,
        Err(f) => return json_response(f.status, &serde_json::json!({"reason": f.reason, "message": f.message})),
    };
    let t0 = Instant::now();
    let used = AtomicU32::new(0);
    let checks = Mutex::new(Vec::new());
    let result = match tokio::time::timeout(RESOLVE_TIMEOUT, resolve(&app, &id, quality, &used, &checks)).await {
        Ok(r) => r,
        Err(_) => Err(Fail::new("timeout", format!("resolve took longer than {}s", RESOLVE_TIMEOUT.as_secs()))),
    };
    let ms = t0.elapsed().as_millis() as u64;
    let q = match quality {
        Quality::High => "high",
        Quality::Low => "low",
    };
    let checks = checks.lock().await.join(",");
    let sessions = used.load(Ordering::Relaxed);
    match result {
        Ok(mut r) => {
            r.ms = ms;
            println!("resolve id={id} q={q} ms={ms} sessions={sessions} checks={checks} outcome=ok itag={}", r.format_id);
            json_response(StatusCode::OK, &r)
        }
        Err(f) => {
            println!("resolve id={id} q={q} ms={ms} sessions={sessions} checks={checks} outcome={} msg={:?}", f.reason, f.message);
            json_response(f.status, &serde_json::json!({"reason": f.reason, "message": f.message}))
        }
    }
}

async fn shutdown() {
    // Docker stops a container with SIGTERM; PID 1 has no default handler for it, so without this every
    // `compose up` waits the full 10 s grace period before the kill.
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}

// One thread: the work is waiting on YouTube, and every extra worker thread is another stack and allocator arena
// on a 1 GB VM.
#[tokio::main(flavor = "current_thread")]
async fn main() {
    let checker = reqwest::Client::builder()
        .timeout(END_CHECK_TIMEOUT)
        .connect_timeout(Duration::from_secs(4))
        .pool_max_idle_per_host(2)
        .build()
        .expect("http client");
    let app = Arc::new(App {
        current: Mutex::new(None),
        generation: AtomicU64::new(0),
        permits: Semaphore::new(CONCURRENCY),
        checker,
    });
    let router = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/resolve", post(resolve_handler))
        .with_state(app);
    let addr: SocketAddr = LISTEN.parse().expect("listen address");
    let listener = tokio::net::TcpListener::bind(addr).await.expect("bind");
    println!("innertube-service listening on {addr}");
    axum::serve(listener, router).with_graceful_shutdown(shutdown()).await.expect("serve");
}
