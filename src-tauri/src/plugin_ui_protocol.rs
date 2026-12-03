//! GUI-only, filesystem-free serving for owner-scoped Plugin Core web sessions.
use crate::core::PluginServiceHandle;
use base64::Engine;
use flate2::{write::GzEncoder, Compression};
use se_plugin_protocol::{
    is_package_path, validate_web_close_request, PluginError, WebAssetReply, WebAssetRequest,
    WebCloseRequest, WebOpenReply, WEB_UI_CSP,
};
use std::{
    collections::VecDeque,
    io::Write as _,
    sync::Mutex,
};
use tauri::http::{Method, Request, Response, StatusCode, Uri};

/// Reserved within each session root; package bytes cannot replace the trusted bridge.
pub const SHIM_PATH: &str = "__se__/se-plugin-ui.js";
/// Web (browser) transport prefix for the same session tuples.
pub const WEB_UI_PREFIX: &str = "/plugin-ui/";
/// Extra CSP appended for browser delivery so a top-level navigation to
/// `/plugin-ui/...` is still an opaque origin and can never touch the app origin.
pub const WEB_SANDBOX_CSP: &str =
    "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads";
const WEB_REFERRER_POLICY: &str = "no-referrer";
const SHIM: &str = include_str!("../../src/renderer/features/plugins/web/shim/se-plugin-ui.js");
const MAX_TRACKED_SESSIONS: usize = 64;

#[derive(Clone)]
struct Session {
    plugin_id: String,
    generation: String,
    session_id: String,
    entry: String,
}

#[derive(Default)]
pub struct PluginUiSessions(Mutex<VecDeque<Session>>);

impl PluginUiSessions {
    pub fn insert(&self, reply: &WebOpenReply) -> Result<(), PluginError> {
        let mut sessions = self.0.lock().map_err(|_| unavailable())?;
        sessions.retain(|s| s.session_id != reply.session_id);
        // Core permits only 16 live sessions per owner. Bound stale reconnect metadata as well.
        while sessions.len() >= MAX_TRACKED_SESSIONS {
            sessions.pop_front();
        }
        sessions.push_back(Session {
            plugin_id: reply.plugin_id.clone(),
            generation: reply.generation.clone(),
            session_id: reply.session_id.clone(),
            entry: package_entry(&reply.entry),
        });
        Ok(())
    }

    pub fn remove(&self, session_id: &str) {
        if let Ok(mut sessions) = self.0.lock() {
            sessions.retain(|s| s.session_id != session_id);
        }
    }

    /// True only for a tuple issued by `POST /plugins/web/open`. The websocket
    /// proxy trusts this instead of any client-supplied host or port.
    pub fn contains(&self, plugin_id: &str, generation: &str, session_id: &str) -> bool {
        self.0.lock().is_ok_and(|sessions| {
            sessions.iter().any(|s| {
                s.plugin_id == plugin_id
                    && s.generation == generation
                    && s.session_id == session_id
            })
        })
    }

    fn find(&self, route: &Route) -> Option<Session> {
        self.0
            .lock()
            .ok()?
            .iter()
            .find(|s| {
                s.plugin_id == route.plugin_id
                    && s.generation == route.generation
                    && s.session_id == route.session_id
            })
            .cloned()
    }
}

fn unavailable() -> PluginError {
    PluginError::new(
        se_plugin_protocol::PLUGIN_CORE_UNAVAILABLE,
        "plugin UI unavailable",
    )
}

/// Manifest web entries are relative to the package `ui/` directory; scheme URLs and Core
/// asset requests use full package paths so `../__se__/se-plugin-ui.js` resolves to the shim.
fn package_entry(entry: &str) -> String {
    if entry.starts_with("ui/") {
        entry.to_owned()
    } else {
        format!("ui/{entry}")
    }
}

/// W4 consumes this URL rather than constructing a platform-specific scheme URL.
pub fn session_url(reply: &WebOpenReply) -> String {
    let origin = if cfg!(target_os = "windows") {
        "http://se-plugin.localhost"
    } else {
        "se-plugin://localhost"
    };
    let mut url = url::Url::parse(origin).expect("static plugin origin");
    url.path_segments_mut()
        .expect("static hierarchical origin")
        .extend([&reply.plugin_id, &reply.generation, &reply.session_id]);
    url.path_segments_mut()
        .expect("static hierarchical origin")
        .extend(package_entry(&reply.entry).split('/'));
    url.into()
}

/// Browser transport URL for the same session. Segments are percent-encoded by
/// the same path-segment mechanism as [`session_url`], so the desktop and web
/// adapters agree on escaping.
pub fn web_session_url(reply: &WebOpenReply) -> String {
    let mut url = url::Url::parse("http://plugin.local").expect("static plugin origin");
    url.path_segments_mut()
        .expect("static hierarchical origin")
        .extend([
            "plugin-ui",
            reply.plugin_id.as_str(),
            reply.generation.as_str(),
            reply.session_id.as_str(),
        ]);
    url.path_segments_mut()
        .expect("static hierarchical origin")
        .extend(package_entry(&reply.entry).split('/'));
    url.path().to_owned()
}

#[derive(Debug)]
struct Route {
    plugin_id: String,
    generation: String,
    session_id: String,
    path: String,
}

fn decode_segment(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut result = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let byte = if bytes[i] == b'%' {
            let hex = |b: u8| (b as char).to_digit(16).map(|v| v as u8);
            let hi = hex(*bytes.get(i + 1)?)?;
            let lo = hex(*bytes.get(i + 2)?)?;
            i += 3;
            (hi << 4) | lo
        } else {
            let b = bytes[i];
            i += 1;
            b
        };
        // Reject alternate separators, double encoding, NUL and control characters.
        if matches!(byte, b'/' | b'\\' | b'%') || byte < 0x20 || byte == 0x7f {
            return None;
        }
        result.push(byte);
    }
    let result = String::from_utf8(result).ok()?;
    if result.is_empty() || result == "." || result == ".." {
        return None;
    }
    Some(result)
}

fn parse_segments(raw: &str) -> Option<Route> {
    let mut segments = raw.split('/');
    let plugin_id = decode_segment(segments.next()?)?;
    let generation = decode_segment(segments.next()?)?;
    let session_id = decode_segment(segments.next()?)?;
    let path = segments
        .map(decode_segment)
        .collect::<Option<Vec<_>>>()?
        .join("/");
    validate_web_close_request(&WebCloseRequest {
        session_id: session_id.clone(),
    })
    .ok()?;
    if path != SHIM_PATH && !is_package_path(&path) {
        return None;
    }
    // Match against the trusted Core open reply before forwarding anything to Core.
    Some(Route {
        plugin_id,
        generation,
        session_id,
        path,
    })
}

fn parse_route(request: &Request<Vec<u8>>) -> Option<Route> {
    let uri = request.uri();
    // Windows webviews expose custom protocols via their synthetic HTTP origin.
    match (uri.scheme_str(), uri.authority()?.as_str()) {
        (Some("se-plugin"), "localhost") | (Some("http"), "se-plugin.localhost") => {}
        _ => return None,
    }
    // `uri.path()` already excludes the query: a plugin view may address the
    // same package asset with router state (`ui/index.html?view=pet`).
    parse_segments(uri.path().strip_prefix('/')?)
}

/// Browser transport route: `/plugin-ui/{plugin}/{generation}/{session}/{path}`.
/// Query strings are rejected; the exact session tuple must have been opened
/// through the web route's tracked session set.
fn parse_web_route(uri: &Uri) -> Option<Route> {
    if uri.query().is_some() {
        return None;
    }
    parse_segments(uri.path().strip_prefix(WEB_UI_PREFIX)?)
}

/// Transport origin decides the shim URL injected into the entry document and
/// which defense-in-depth headers the response carries.
#[derive(Clone, Copy, PartialEq, Eq)]
enum UiOrigin {
    CustomScheme,
    Web,
}

fn extra_headers(origin: UiOrigin) -> &'static [(&'static str, &'static str)] {
    match origin {
        UiOrigin::CustomScheme => &[],
        // The browser-visible page is an opaque origin even on top-level
        // navigation; it can never read the app origin's storage or DOM.
        UiOrigin::Web => &[
            ("Content-Security-Policy", WEB_SANDBOX_CSP),
            ("Referrer-Policy", WEB_REFERRER_POLICY),
        ],
    }
}

/// Cache policy for the HTML entry document and the trusted shim: neither may
/// be reused, so an upgraded shim/entry takes effect on the next load.
const NO_STORE: &str = "no-store";
/// Hash-addressed subresources (`assets/*.js`, fonts, images) are content-addressed
/// by the package generation, so a one-hour private cache is safe per session.
const STATIC_CACHE: &str = "private, max-age=3600";
/// Gzip only pays off past this size and avoids re-encoding tiny documents.
const GZIP_MIN_BYTES: usize = 1024;

/// Request-derived transport policies. The desktop custom-scheme path keeps the
/// old behaviour (default), while the browser/relay transport opts into HTTP
/// caching and gzip.
#[derive(Default, Clone, Copy)]
struct RequestPolicies<'a> {
    /// Whether the transport participates in HTTP caching (ETag / Cache-Control).
    static_caching: bool,
    /// `Accept-Encoding` contained `gzip`.
    accept_gzip: bool,
    /// Raw `If-None-Match` request header.
    if_none_match: Option<&'a str>,
}

#[derive(Clone, Copy)]
struct ResponseOptions<'a> {
    cache_control: &'a str,
    etag: Option<&'a str>,
    content_encoding: Option<&'a str>,
    vary_encoding: bool,
}

impl Default for ResponseOptions<'_> {
    fn default() -> Self {
        Self {
            cache_control: NO_STORE,
            etag: None,
            content_encoding: None,
            vary_encoding: false,
        }
    }
}

fn response_with(
    status: StatusCode,
    mime: &str,
    body: Vec<u8>,
    head: bool,
    origin: UiOrigin,
    options: ResponseOptions<'_>,
) -> Response<Vec<u8>> {
    let length = body.len();
    let mut builder = Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Content-Security-Policy", WEB_UI_CSP);
    for &(name, value) in extra_headers(origin) {
        builder = builder.header(name, value);
    }
    builder = builder
        .header("Cache-Control", options.cache_control)
        .header("X-Content-Type-Options", "nosniff")
        // The iframe has an opaque origin; never enable credentials or reflect arbitrary origins.
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, HEAD");
    if let Some(encoding) = options.content_encoding {
        builder = builder.header("Content-Encoding", encoding);
    }
    // The same bytes are served with and without gzip, so caches must key on the header.
    if options.vary_encoding {
        builder = builder.header("Vary", "Accept-Encoding");
    }
    if let Some(etag) = options.etag {
        builder = builder.header("ETag", etag);
    }
    // A 304 carries no body, so it must not advertise a body length.
    if status != StatusCode::NOT_MODIFIED {
        builder = builder.header("Content-Length", length.to_string());
    }
    if status == StatusCode::METHOD_NOT_ALLOWED {
        builder = builder.header("Allow", "GET, HEAD");
    }
    builder
        .body(if head { Vec::new() } else { body })
        .expect("static response headers")
}

/// Textual payloads compress well; already-compressed images and fonts must not
/// be re-encoded (it wastes CPU and can inflate).
fn is_compressible_mime(mime: &str) -> bool {
    let mime = mime.to_ascii_lowercase();
    mime.starts_with("text/")
        || mime.contains("javascript")
        || mime.contains("json")
        || mime.contains("xml")
        || mime.contains("css")
}

fn gzip_bytes(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(bytes).ok()?;
    encoder.finish().ok()
}

fn accepts_gzip(accept_encoding: Option<&str>) -> bool {
    accept_encoding.is_some_and(|value| {
        value.split(',').any(|entry| {
            let token = entry.split(';').next().unwrap_or("").trim();
            token.eq_ignore_ascii_case("gzip")
        })
    })
}

/// FNV-1a keeps the validator deterministic across processes (unlike `DefaultHasher`)
/// and cheap for multi-megabyte packages because it only hashes the descriptor.
fn etag_for(plugin_id: &str, generation: &str, path: &str, raw_len: usize) -> String {
    let descriptor = format!("{plugin_id}\u{1f}{generation}\u{1f}{path}\u{1f}{raw_len}");
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in descriptor.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("\"{hash:016x}-{raw_len:x}\"")
}

/// Accepts a comma-separated `If-None-Match` list, weak validators (`W/"x"`) and `*`.
fn etag_matches(header: &str, etag: &str) -> bool {
    header.split(',').any(|candidate| {
        let candidate = candidate.trim();
        if candidate == "*" {
            return true;
        }
        candidate.strip_prefix("W/").unwrap_or(candidate) == etag
    })
}

fn shim_url(origin: UiOrigin, session: &Session) -> String {
    match origin {
        UiOrigin::CustomScheme => format!(
            "/{}/{}/{}/{}",
            session.plugin_id, session.generation, session.session_id, SHIM_PATH
        ),
        UiOrigin::Web => format!(
            "{}{}/{}/{}/{}",
            WEB_UI_PREFIX, session.plugin_id, session.generation, session.session_id, SHIM_PATH
        ),
    }
}

async fn serve<F, Fut>(
    method: &Method,
    route: Option<Route>,
    sessions: &PluginUiSessions,
    fetch: F,
    origin: UiOrigin,
    policies: RequestPolicies<'_>,
) -> Response<Vec<u8>>
where
    F: FnOnce(WebAssetRequest) -> Fut,
    Fut: std::future::Future<Output = Result<WebAssetReply, PluginError>>,
{
    let head = *method == Method::HEAD;
    if *method != Method::GET && !head {
        return response_with(
            StatusCode::METHOD_NOT_ALLOWED,
            "text/plain",
            Vec::new(),
            head,
            origin,
            ResponseOptions::default(),
        );
    }
    let Some(route) = route else {
        return response_with(
            StatusCode::NOT_FOUND,
            "text/plain",
            Vec::new(),
            head,
            origin,
            ResponseOptions::default(),
        );
    };
    let Some(session) = sessions.find(&route) else {
        return response_with(
            StatusCode::NOT_FOUND,
            "text/plain",
            Vec::new(),
            head,
            origin,
            ResponseOptions::default(),
        );
    };
    let shim = route.path == SHIM_PATH;
    let fetched = fetch(WebAssetRequest {
        session_id: route.session_id.clone(),
        path: if shim {
            session.entry.clone()
        } else {
            route.path.clone()
        },
    })
    .await;
    let Ok(asset) = fetched else {
        return response_with(
            StatusCode::NOT_FOUND,
            "text/plain",
            Vec::new(),
            head,
            origin,
            ResponseOptions::default(),
        );
    };
    if shim {
        let shim_bytes = SHIM.as_bytes();
        let compressed = policies
            .accept_gzip
            .then(|| gzip_bytes(shim_bytes))
            .flatten();
        let (body, encoding) = match compressed {
            Some(compressed) => (compressed, Some("gzip")),
            None => (shim_bytes.to_vec(), None),
        };
        return response_with(
            StatusCode::OK,
            "text/javascript",
            body,
            head,
            origin,
            ResponseOptions {
                cache_control: NO_STORE,
                content_encoding: encoding,
                vary_encoding: encoding.is_some(),
                ..ResponseOptions::default()
            },
        );
    }
    let Ok(mut bytes) = base64::engine::general_purpose::STANDARD.decode(&asset.data_base64) else {
        return response_with(
            StatusCode::NOT_FOUND,
            "text/plain",
            Vec::new(),
            head,
            origin,
            ResponseOptions::default(),
        );
    };
    // The package entry is hash-verified by Core first. Append the application-owned bridge;
    // the nonce is read by the standalone shim from W4's URL fragment, never from HTML.
    let is_entry = route.path == session.entry && asset.mime == "text/html";
    if is_entry {
        let script = format!(
            "\n<script src=\"{}\"></script>\n",
            shim_url(origin, &session)
        );
        // Preserve the doctype and put the shim before package application scripts.
        let position = bytes
            .windows(7)
            .position(|s| s.eq_ignore_ascii_case(b"<script"))
            .unwrap_or(bytes.len());
        bytes.splice(position..position, script.bytes());
    }
    let raw_len = bytes.len();
    // Any HTML document stays uncached: only hash-addressed subresources may be reused.
    let html = asset.mime.eq_ignore_ascii_case("text/html");
    let cacheable = policies.static_caching && !html;
    let etag = cacheable.then(|| {
        etag_for(
            &session.plugin_id,
            &session.generation,
            &route.path,
            raw_len,
        )
    });
    // `private` keeps every relay hop from sharing the plugin package; a matching
    // validator short-circuits a same-session refresh to a body-less 304.
    if let (Some(etag), Some(if_none_match)) = (etag.as_deref(), policies.if_none_match) {
        if etag_matches(if_none_match, etag) {
            return response_with(
                StatusCode::NOT_MODIFIED,
                &asset.mime,
                Vec::new(),
                head,
                origin,
                ResponseOptions {
                    cache_control: STATIC_CACHE,
                    etag: Some(etag),
                    ..ResponseOptions::default()
                },
            );
        }
    }
    // A multi-megabyte plugin bundle gzips ~4x, which dominates a 5G first load.
    let compressible = is_compressible_mime(&asset.mime);
    let gzip_capable = policies.accept_gzip && compressible && raw_len >= GZIP_MIN_BYTES;
    let (body, encoding) = if gzip_capable {
        match gzip_bytes(&bytes) {
            Some(compressed) => (compressed, Some("gzip")),
            None => (bytes, None),
        }
    } else {
        (bytes, None)
    };
    response_with(
        StatusCode::OK,
        &asset.mime,
        body,
        head,
        origin,
        ResponseOptions {
            cache_control: if cacheable { STATIC_CACHE } else { NO_STORE },
            etag: etag.as_deref(),
            content_encoding: encoding,
            // Compressible payloads must be revalidated by encoding even when
            // this particular request stayed uncompressed.
            vary_encoding: policies.accept_gzip && compressible && raw_len >= GZIP_MIN_BYTES,
        },
    )
}

/// Testable HTTP policy, independent of a real webview. Every asset, including the shim,
/// is authorized by Plugin Core on the *current authenticated connection*.
async fn respond_with<F, Fut>(
    request: Request<Vec<u8>>,
    sessions: &PluginUiSessions,
    fetch: F,
) -> Response<Vec<u8>>
where
    F: FnOnce(WebAssetRequest) -> Fut,
    Fut: std::future::Future<Output = Result<WebAssetReply, PluginError>>,
{
    let method = request.method().clone();
    let route = parse_route(&request);
    // The desktop custom-scheme handler keeps its original no-store policy; the
    // browser/relay transport opts into caching and compression explicitly.
    serve(
        &method,
        route,
        sessions,
        fetch,
        UiOrigin::CustomScheme,
        RequestPolicies::default(),
    )
    .await
}

pub async fn respond(
    request: Request<Vec<u8>>,
    sessions: &PluginUiSessions,
    service: &PluginServiceHandle,
) -> Response<Vec<u8>> {
    respond_with(request, sessions, |payload| service.web_asset(payload)).await
}

/// Browser transport entry point. Only sessions inserted through the web
/// `/plugins/web/open` route are known to this web-owned session set, so a
/// desktop-only session tuple 404s here.
// Kept as the public no-header entry point; `plugins_api` uses the header-aware
// variant so remote clients can negotiate gzip and conditional requests.
#[allow(dead_code)]
pub async fn respond_web(
    method: &Method,
    uri: &Uri,
    sessions: &PluginUiSessions,
    service: &PluginServiceHandle,
) -> Response<Vec<u8>> {
    respond_web_with_headers(method, uri, None, None, sessions, service).await
}

/// Browser transport with the HTTP cache headers of the actual request. The
/// remote client sends `Accept-Encoding: gzip` and replays a previous `ETag`
/// through `If-None-Match`; forwarding both makes subresource reloads cheap.
pub async fn respond_web_with_headers(
    method: &Method,
    uri: &Uri,
    accept_encoding: Option<&str>,
    if_none_match: Option<&str>,
    sessions: &PluginUiSessions,
    service: &PluginServiceHandle,
) -> Response<Vec<u8>> {
    let route = parse_web_route(uri);
    serve(
        method,
        route,
        sessions,
        |payload| service.web_asset(payload),
        UiOrigin::Web,
        RequestPolicies {
            static_caching: true,
            accept_gzip: accepts_gzip(accept_encoding),
            if_none_match,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    const PLUGIN: &str = "org.example.plugin";
    const GENERATION: &str = "01234567-89ab-4def-8123-456789abcdef";
    const SESSION: &str = "abcdef01-2345-4678-89ab-cdef01234567";

    fn reply() -> WebOpenReply {
        // Decode a wire fixture to keep the test aligned with the frozen W1 DTO.
        serde_json::from_value(serde_json::json!({
            "pluginId": PLUGIN, "generation": GENERATION, "sessionId": SESSION,
            "viewId": "main", "entry": "ui/dist/index.html", "nonce": "a".repeat(64),
            "bootId": GENERATION, "packageDigest": "a".repeat(64), "allow": [], "shimVersion": 1
        }))
        .unwrap()
    }
    fn sessions() -> PluginUiSessions {
        let sessions = PluginUiSessions::default();
        sessions.insert(&reply()).unwrap();
        sessions
    }
    fn request(method: &str, path: &str) -> Request<Vec<u8>> {
        Request::builder()
            .method(method)
            .uri(format!(
                "se-plugin://localhost/{PLUGIN}/{GENERATION}/{SESSION}/{path}"
            ))
            .body(Vec::new())
            .unwrap()
    }
    async fn asset(_: WebAssetRequest) -> Result<WebAssetReply, PluginError> {
        Ok(WebAssetReply {
            mime: "text/html".into(),
            size: 13,
            data_base64: base64::engine::general_purpose::STANDARD.encode("<html></html>"),
            sha256: "a".repeat(64),
        })
    }

    #[tokio::test]
    async fn plugin_protocol_get_head_headers_and_shim() {
        let sessions = sessions();
        let get = respond_with(request("GET", "ui/dist/index.html"), &sessions, asset).await;
        assert_eq!(get.status(), StatusCode::OK);
        assert_eq!(get.headers()["Content-Type"], "text/html");
        assert_eq!(get.headers()["Content-Security-Policy"], WEB_UI_CSP);
        assert_eq!(get.headers()["Cache-Control"], "no-store");
        assert_eq!(get.headers()["X-Content-Type-Options"], "nosniff");
        assert_eq!(get.headers()["Access-Control-Allow-Origin"], "*");
        assert!(!get
            .headers()
            .contains_key("Access-Control-Allow-Credentials"));
        assert!(String::from_utf8_lossy(get.body()).contains(SHIM_PATH));
        let head = respond_with(request("HEAD", "ui/dist/index.html"), &sessions, asset).await;
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.body().is_empty());
        assert_eq!(
            head.headers()["Content-Length"],
            get.headers()["Content-Length"]
        );
        let shim = respond_with(request("GET", SHIM_PATH), &sessions, asset).await;
        assert_eq!(shim.headers()["Content-Type"], "text/javascript");
        assert_eq!(shim.body(), SHIM.as_bytes());
    }

    #[tokio::test]
    async fn plugin_protocol_rejects_methods_paths_and_unknown_sessions() {
        let sessions = sessions();
        let rejected = |_: WebAssetRequest| async { panic!("must not reach Core") };
        let post = respond_with(request("POST", "ui/dist/index.html"), &sessions, rejected).await;
        assert_eq!(post.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(post.headers()["Allow"], "GET, HEAD");
        for path in [
            "../secret",
            "%2e%2e/secret",
            "dist/%2fsecret",
            "dist/%5csecret",
            "dist/%252e%252e/secret",
            "dist/%00",
            "dist//x",
            "dist/%zz",
        ] {
            assert_eq!(
                respond_with(request("GET", path), &sessions, rejected)
                    .await
                    .status(),
                StatusCode::NOT_FOUND,
                "{path}"
            );
        }
        let mut wrong = request("GET", "ui/dist/index.html");
        *wrong.uri_mut() = wrong
            .uri()
            .to_string()
            .replace(GENERATION, "invalid")
            .parse()
            .unwrap();
        assert_eq!(
            respond_with(wrong, &sessions, rejected).await.status(),
            StatusCode::NOT_FOUND
        );
        sessions.remove(SESSION);
        assert_eq!(
            respond_with(request("GET", "ui/dist/index.html"), &sessions, rejected)
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn plugin_protocol_core_revocation_also_revokes_shim() {
        for path in ["ui/dist/index.html", SHIM_PATH] {
            let response = respond_with(request("GET", path), &sessions(), |_| async {
                Err(unavailable())
            })
            .await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        }
    }

    #[test]
    fn plugin_protocol_accepts_only_scheme_origins_and_exact_session_tuple() {
        let original = request("GET", "ui/dist/index.html");
        let windows_uri = original
            .uri()
            .to_string()
            .replace("se-plugin://localhost", "http://se-plugin.localhost");
        let windows = Request::builder()
            .uri(windows_uri)
            .body(Vec::new())
            .unwrap();
        assert!(parse_route(&windows).is_some());
        for origin in [
            "https://se-plugin.localhost",
            "se-plugin://evil",
            "http://localhost",
            "se-plugin://localhost:80",
            "se-plugin://user@localhost",
        ] {
            let uri = original
                .uri()
                .to_string()
                .replace("se-plugin://localhost", origin);
            let request = Request::builder().uri(uri).body(Vec::new()).unwrap();
            assert!(parse_route(&request).is_none(), "{origin}");
        }
        let sessions = sessions();
        let mut route = parse_route(&original).unwrap();
        assert!(sessions.find(&route).is_some());
        route.plugin_id = "org.different.plugin".into();
        assert!(sessions.find(&route).is_none());
    }

    #[test]
    fn plugin_protocol_platform_url() {
        let url = session_url(&reply());
        let origin = if cfg!(target_os = "windows") {
            "http://se-plugin.localhost"
        } else {
            "se-plugin://localhost"
        };
        assert_eq!(
            url,
            format!("{origin}/{PLUGIN}/{GENERATION}/{SESSION}/ui/dist/index.html")
        );
    }

    /// Manifests declare `entry` relative to `ui/` (e.g. `index.html`). The session URL and
    /// the served entry must use the package path, and the page's `../__se__/` shim must resolve.
    #[tokio::test]
    async fn plugin_protocol_manifest_relative_entry() {
        let mut relative = reply();
        relative.entry = "index.html".into();
        let sessions = PluginUiSessions::default();
        sessions.insert(&relative).unwrap();
        let url = session_url(&relative);
        assert!(url.ends_with(&format!("/{SESSION}/ui/index.html")), "{url}");
        let shim_url = url::Url::parse(&url)
            .unwrap()
            .join("../__se__/se-plugin-ui.js")
            .unwrap();
        assert!(shim_url
            .as_str()
            .ends_with(&format!("/{SESSION}/{SHIM_PATH}")));
        let get = respond_with(request("GET", "ui/index.html"), &sessions, asset).await;
        assert_eq!(get.status(), StatusCode::OK);
        assert!(String::from_utf8_lossy(get.body()).contains(SHIM_PATH));
        let shim = respond_with(request("GET", SHIM_PATH), &sessions, |req| async move {
            assert_eq!(req.path, "ui/index.html");
            asset(req).await
        })
        .await;
        assert_eq!(shim.status(), StatusCode::OK);
        assert_eq!(shim.body(), SHIM.as_bytes());
    }

    /// A plugin view may select its route with a query suffix; the query is
    /// stripped when matching the package path so the entry still serves.
    #[tokio::test]
    async fn plugin_protocol_entry_query_is_stripped_for_matching() {
        let mut relative = reply();
        relative.entry = "index.html".into();
        let sessions = PluginUiSessions::default();
        sessions.insert(&relative).unwrap();
        let get = respond_with(
            request("GET", "ui/index.html?view=pet"),
            &sessions,
            |req| async move {
                assert_eq!(req.path, "ui/index.html");
                asset(req).await
            },
        )
        .await;
        assert_eq!(get.status(), StatusCode::OK);
        assert!(String::from_utf8_lossy(get.body()).contains(SHIM_PATH));
    }

    #[test]
    fn plugin_protocol_web_session_url_uses_transport_prefix() {
        let url = web_session_url(&reply());
        assert_eq!(
            url,
            format!("{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}/ui/dist/index.html")
        );
        let mut relative = reply();
        relative.entry = "index.html".into();
        assert!(web_session_url(&relative).ends_with(&format!("/{SESSION}/ui/index.html")));
        // Percent-encoding matches the desktop scheme URL mechanism.
        let encoded = web_session_url(&reply());
        assert!(!encoded.contains(char::is_whitespace));
    }

    async fn web_response<F, Fut>(
        method: &str,
        uri: &str,
        sessions: &PluginUiSessions,
        fetch: F,
    ) -> Response<Vec<u8>>
    where
        F: FnOnce(WebAssetRequest) -> Fut,
        Fut: std::future::Future<Output = Result<WebAssetReply, PluginError>>,
    {
        web_response_with(method, uri, None, None, sessions, fetch).await
    }

    async fn web_response_with<F, Fut>(
        method: &str,
        uri: &str,
        accept_encoding: Option<&str>,
        if_none_match: Option<&str>,
        sessions: &PluginUiSessions,
        fetch: F,
    ) -> Response<Vec<u8>>
    where
        F: FnOnce(WebAssetRequest) -> Fut,
        Fut: std::future::Future<Output = Result<WebAssetReply, PluginError>>,
    {
        let method: Method = method.parse().unwrap();
        let uri: Uri = uri.parse().unwrap();
        let route = parse_web_route(&uri);
        serve(
            &method,
            route,
            sessions,
            fetch,
            UiOrigin::Web,
            RequestPolicies {
                static_caching: true,
                accept_gzip: accepts_gzip(accept_encoding),
                if_none_match,
            },
        )
        .await
    }

    #[tokio::test]
    async fn plugin_protocol_web_serves_only_web_sessions_with_sandbox_and_referrer() {
        let sessions = sessions();
        let entry = format!("{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}/ui/dist/index.html");
        let get = web_response("GET", &entry, &sessions, asset).await;
        assert_eq!(get.status(), StatusCode::OK);
        assert_eq!(get.headers()["Referrer-Policy"], WEB_REFERRER_POLICY);
        assert_eq!(get.headers()["Content-Security-Policy"], WEB_UI_CSP);
        assert!(
            get.headers()
                .get_all("Content-Security-Policy")
                .iter()
                .any(|value| value
                    .to_str()
                    .unwrap()
                    .contains("sandbox allow-scripts allow-forms")),
            "web responses must append the sandbox CSP"
        );
        let body = String::from_utf8_lossy(get.body());
        assert!(
            body.contains(&format!(
                "{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}/{SHIM_PATH}"
            )),
            "web entry must inject the /plugin-ui shim path: {body}"
        );
        let shim = web_response(
            "GET",
            &format!("{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}/{SHIM_PATH}"),
            &sessions,
            asset,
        )
        .await;
        assert_eq!(shim.headers()["Content-Type"], "text/javascript");
        assert_eq!(shim.body(), SHIM.as_bytes());
        let head = web_response("HEAD", &entry, &sessions, asset).await;
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.body().is_empty());
        let rejected = |_: WebAssetRequest| async { panic!("must not reach Core") };
        assert_eq!(
            web_response("POST", &entry, &sessions, rejected)
                .await
                .status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
    }

    #[tokio::test]
    async fn plugin_protocol_web_rejects_query_unknown_and_traversal() {
        let sessions = sessions();
        let base = format!("{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}");
        let rejected = |_: WebAssetRequest| async { panic!("must not reach Core") };
        for path in [
            format!("{base}/ui/dist/index.html?q=x"),
            format!("{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/unknown/ui/dist/index.html"),
            format!("{base}/../secret"),
            format!("{base}/dist/%2fsecret"),
            format!("{base}/dist/%5csecret"),
            format!("{base}/dist/%252e%252e/secret"),
            format!("{base}/dist/%00"),
            format!("{base}/dist//x"),
            format!("{WEB_UI_PREFIX}../secret"),
        ] {
            assert_eq!(
                web_response("GET", &path, &sessions, rejected)
                    .await
                    .status(),
                StatusCode::NOT_FOUND,
                "{path}"
            );
        }
        // A session only present in the desktop registry (never inserted here) is unknown.
        let desktop_only = PluginUiSessions::default();
        assert_eq!(
            web_response(
                "GET",
                &format!("{base}/ui/dist/index.html"),
                &desktop_only,
                rejected
            )
            .await
            .status(),
            StatusCode::NOT_FOUND
        );
    }

    /// Repetitive bundle text is both over the gzip threshold and highly compressible.
    fn large_js() -> Vec<u8> {
        let mut body = String::from("// plugin bundle\n");
        for n in 0..200 {
            body.push_str(&format!(
                "export const value{n} = {{ id: {n}, name: \"row-{n}\" }};\n"
            ));
        }
        body.into_bytes()
    }

    async fn js_asset(_: WebAssetRequest) -> Result<WebAssetReply, PluginError> {
        let bytes = large_js();
        Ok(WebAssetReply {
            mime: "application/javascript".into(),
            size: bytes.len() as u64,
            data_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            sha256: "b".repeat(64),
        })
    }

    /// A 2.7 MB bundle compressed over 5G dominates first load, so verify the
    /// browser transport actually round-trips the original bytes through gzip.
    #[tokio::test]
    async fn plugin_protocol_web_gzips_large_scripts_and_marks_vary() {
        use std::io::Read as _;

        let sessions = sessions();
        let path =
            format!("{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}/ui/dist/assets/app.js");
        let plain = web_response_with("GET", &path, None, None, &sessions, js_asset).await;
        assert_eq!(plain.status(), StatusCode::OK);
        assert!(!plain.headers().contains_key("Content-Encoding"));
        assert_eq!(plain.headers()["Cache-Control"], STATIC_CACHE);
        assert_eq!(plain.body(), &large_js());

        let gzip = web_response_with("GET", &path, Some("br, gzip"), None, &sessions, js_asset)
            .await;
        assert_eq!(gzip.status(), StatusCode::OK);
        assert_eq!(gzip.headers()["Content-Encoding"], "gzip");
        assert_eq!(gzip.headers()["Vary"], "Accept-Encoding");
        assert_eq!(gzip.headers()["Cache-Control"], STATIC_CACHE);
        assert!(gzip.body().len() < plain.body().len());

        let mut decoder = flate2::read::GzDecoder::new(gzip.body().as_slice());
        let mut decoded = Vec::new();
        decoder.read_to_end(&mut decoded).unwrap();
        assert_eq!(decoded, large_js());
    }

    #[tokio::test]
    async fn plugin_protocol_web_static_assets_support_conditional_304() {
        let sessions = sessions();
        let path =
            format!("{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}/ui/dist/assets/app.js");
        let first = web_response_with("GET", &path, None, None, &sessions, js_asset).await;
        let etag = first.headers()["ETag"].to_str().unwrap().to_owned();
        assert!(etag.starts_with('"') && etag.ends_with('"'), "{etag}");
        assert_eq!(first.headers()["Cache-Control"], STATIC_CACHE);

        let cached = web_response_with("GET", &path, None, Some(&etag), &sessions, js_asset).await;
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
        assert!(cached.body().is_empty());
        assert_eq!(cached.headers()["ETag"], etag.as_str());
        assert_eq!(cached.headers()["Cache-Control"], STATIC_CACHE);

        // Weak validators and comma-separated lists are accepted.
        let weak_list = format!("W/{etag}, \"other\"");
        let matched = web_response_with(
            "GET",
            &path,
            None,
            Some(&weak_list),
            &sessions,
            js_asset,
        )
        .await;
        assert_eq!(matched.status(), StatusCode::NOT_MODIFIED);

        // A different subresource path (or generation) is a different validator.
        let other = format!(
            "{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}/ui/dist/assets/other.js"
        );
        let mismatch = web_response_with("GET", &other, None, Some(&etag), &sessions, js_asset)
            .await;
        assert_eq!(mismatch.status(), StatusCode::OK);
        assert_ne!(mismatch.headers()["ETag"], etag.as_str());
    }

    /// The entry document and the trusted shim must never be reused, and the
    /// small entry body stays uncompressed while the large shim still gzips.
    #[tokio::test]
    async fn plugin_protocol_web_keeps_entry_and_shim_uncacheable() {
        let sessions = sessions();
        let entry =
            format!("{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}/ui/dist/index.html");
        let html = web_response_with("GET", &entry, Some("gzip"), None, &sessions, asset).await;
        assert_eq!(html.status(), StatusCode::OK);
        assert_eq!(html.headers()["Cache-Control"], NO_STORE);
        assert!(!html.headers().contains_key("ETag"));
        assert!(!html.headers().contains_key("Content-Encoding"));

        let shim = web_response_with(
            "GET",
            &format!("{WEB_UI_PREFIX}{PLUGIN}/{GENERATION}/{SESSION}/{SHIM_PATH}"),
            Some("gzip"),
            None,
            &sessions,
            asset,
        )
        .await;
        assert_eq!(shim.headers()["Cache-Control"], NO_STORE);
        assert!(!shim.headers().contains_key("ETag"));
        assert_eq!(shim.headers()["Content-Encoding"], "gzip");
        assert_eq!(shim.headers()["Vary"], "Accept-Encoding");
    }
}
