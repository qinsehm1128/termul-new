//! Loopback WebSocket + authenticated HTTP `/api/*` listener: verifies every
//! connection with the per-launch token before dispatching either a WebSocket
//! session or a local helper API (`/api/open-url`, `/api/file-preview`,
//! `/api/reveal-file`, `/api/open-file`).
use super::{bridge, files, session};
use qin_board_plugin::token;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::time::Duration;
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::StatusCode;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HTTP_BODY_BYTES: usize = 64 * 1024;
const MAX_HTTP_HEADERS: usize = 64;

fn parse_port() -> Result<u16, String> {
    let mut args = std::env::args().skip(1);
    let mut port = 0u16;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                port = args
                    .next()
                    .ok_or("--port needs a value")?
                    .parse()
                    .map_err(|_| "--port must be 0..65535")?;
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(port)
}

fn unauthorized() -> ErrorResponse {
    let mut response = ErrorResponse::new(Some("unauthorized".to_owned()));
    *response.status_mut() = StatusCode::UNAUTHORIZED;
    response
}

fn is_http_api_prefix(peeked: &[u8]) -> bool {
    let line = std::str::from_utf8(peeked)
        .unwrap_or("")
        .lines()
        .next()
        .unwrap_or("");
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    matches!(method, "POST" | "GET" | "OPTIONS") && target.starts_with("/api/")
}

fn write_http_response(stream: &mut TcpStream, status: &str, body: Option<&str>) {
    let payload = body.unwrap_or("");
    let header = format!(
        "HTTP/1.1 {status}\r\n\
         Content-Type: application/json; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: POST, GET, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type, Authorization\r\n\
         Connection: close\r\n\r\n",
        payload.len()
    );
    let _ = stream.write_all(header.as_bytes());
    if !payload.is_empty() {
        let _ = stream.write_all(payload.as_bytes());
    }
    let _ = stream.flush();
}

fn query_param(query: Option<&str>, target_key: &str) -> Option<String> {
    query?.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        (k == target_key).then(|| percent_decode(v))
    })
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Pure production HTTP `/api/*` request dispatcher (shared with unit tests).
pub fn dispatch_http_api(
    method: &str,
    target: &str,
    auth_header: Option<&str>,
    body_bytes: &[u8],
    expected_token: &str,
) -> (&'static str, Option<String>) {
    if method == "OPTIONS" {
        return ("204 No Content", None);
    }

    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (target, None),
    };

    let bearer_ok = auth_header
        .and_then(|v| {
            v.strip_prefix("Bearer ")
                .or_else(|| v.strip_prefix("bearer "))
        })
        .is_some_and(|cand| token::matches(expected_token, cand.trim()));
    if !bearer_ok && !token::query_authorized(expected_token, query) {
        return (
            "401 Unauthorized",
            Some(json!({"ok": false, "error": "unauthorized"}).to_string()),
        );
    }

    let (api_method, params): (&str, Value) = match (method, path) {
        ("GET", "/api/file-preview") => {
            let p = query_param(query, "path").unwrap_or_default();
            let root = query_param(query, "cwd").or_else(|| query_param(query, "root"));
            let mut obj = json!({ "path": p });
            if let Some(r) = root {
                obj["root"] = json!(r);
            }
            ("file_preview", obj)
        }
        ("POST", "/api/open-url")
        | ("POST", "/api/file-preview")
        | ("POST", "/api/reveal-file")
        | ("POST", "/api/open-file") => {
            let m = match path {
                "/api/open-url" => "open_url",
                "/api/file-preview" => "file_preview",
                "/api/reveal-file" => "reveal_file",
                _ => "open_file",
            };
            let v: Value = if body_bytes.is_empty() {
                json!({})
            } else {
                match serde_json::from_slice(body_bytes) {
                    Ok(v) => v,
                    Err(err) => {
                        return (
                            "400 Bad Request",
                            Some(
                                json!({"ok": false, "error": format!("JSON 解析失败：{err}")})
                                    .to_string(),
                            ),
                        );
                    }
                }
            };
            (m, v)
        }
        _ => {
            return (
                "404 Not Found",
                Some(json!({"ok": false, "error": "not found"}).to_string()),
            );
        }
    };

    match files::handle(api_method, &params) {
        Ok(result) => (
            "200 OK",
            Some(json!({"ok": true, "result": result}).to_string()),
        ),
        Err(error) => {
            eprintln!("qin-board-service: HTTP {path} failed: {error}");
            (
                "400 Bad Request",
                Some(json!({"ok": false, "error": error}).to_string()),
            )
        }
    }
}

fn handle_http_api(stream: TcpStream, expected_token: &str) {
    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let target = parts.next().unwrap_or("").to_owned();

    let mut content_length: usize = 0;
    let mut auth_header: Option<String> = None;
    for _ in 0..MAX_HTTP_HEADERS {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            } else if k.eq_ignore_ascii_case("authorization") {
                auth_header = Some(v.trim().to_owned());
            }
        }
    }

    if content_length > MAX_HTTP_BODY_BYTES {
        let mut stream = reader.into_inner();
        write_http_response(
            &mut stream,
            "413 Payload Too Large",
            Some(r#"{"ok":false,"error":"payload too large"}"#),
        );
        return;
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        return;
    }

    let (status, payload) = dispatch_http_api(
        &method,
        &target,
        auth_header.as_deref(),
        &body,
        expected_token,
    );
    let mut stream = reader.into_inner();
    write_http_response(&mut stream, status, payload.as_deref());
}

// The handshake callback's error type is fixed by tungstenite's Callback trait.
#[allow(clippy::result_large_err)]
fn handle(stream: TcpStream, token: Arc<String>) {
    if stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT)).is_err() {
        return;
    }
    let mut peek_buf = [0u8; 64];
    if let Ok(n) = stream.peek(&mut peek_buf) {
        if is_http_api_prefix(&peek_buf[..n]) {
            handle_http_api(stream, &token);
            return;
        }
    }
    // Origin is intentionally not checked: the plugin web view is an opaque
    // origin (`Origin: null`). The per-launch token is the only credential.
    let callback = |request: &Request, response: Response| {
        if token::query_authorized(&token, request.uri().query()) {
            Ok(response)
        } else {
            Err(unauthorized())
        }
    };
    match tungstenite::accept_hdr(stream, callback) {
        Ok(ws) => session::run(ws),
        Err(error) => eprintln!("qin-board-service: handshake rejected: {error}"),
    }
}

/// Bind the loopback listener, announce the endpoint on stdout, and serve
/// clients until the process is stopped.
pub fn run() {
    let port = match parse_port() {
        Ok(port) => port,
        Err(error) => {
            eprintln!("qin-board-service: {error}");
            std::process::exit(2);
        }
    };
    let token = match token::generate() {
        Ok(token) => Arc::new(token),
        Err(error) => {
            eprintln!("qin-board-service: random token unavailable: {error}");
            std::process::exit(1);
        }
    };
    let listener = match TcpListener::bind(("127.0.0.1", port)) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("qin-board-service: bind 127.0.0.1:{port} failed: {error}");
            std::process::exit(1);
        }
    };
    let bound = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    let announcement = serde_json::json!({"port":bound,"token":token.as_str()});
    {
        let mut stdout = std::io::stdout().lock();
        let _ = writeln!(stdout, "QIN_BOARD_ENDPOINT {announcement}");
        let _ = stdout.flush();
    }
    eprintln!(
        "qin-board-service: listening on 127.0.0.1:{bound}, api socket {}",
        bridge::socket_path().display()
    );
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let token = Arc::clone(&token);
        let spawned = std::thread::Builder::new()
            .name("qin-board-ws".into())
            .spawn(move || handle(stream, token));
        if let Err(error) = spawned {
            eprintln!("qin-board-service: could not spawn connection thread: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_api_enforces_auth_cors_and_validation() {
        let tok = "deadbeef01234567";
        // Preflight succeeds without auth
        let (st, body) = dispatch_http_api("OPTIONS", "/api/open-url", None, b"", tok);
        assert_eq!(st, "204 No Content");
        assert!(body.is_none());

        // Missing/bad token rejected
        let (st, _) = dispatch_http_api("POST", "/api/open-url", None, b"{}", tok);
        assert_eq!(st, "401 Unauthorized");
        let (st, _) = dispatch_http_api(
            "POST",
            "/api/open-url?token=wrong",
            Some("Bearer wrong"),
            b"{}",
            tok,
        );
        assert_eq!(st, "401 Unauthorized");

        // Authorized request with invalid URL rejected cleanly
        let (st, body) = dispatch_http_api(
            "POST",
            "/api/open-url",
            Some("Bearer deadbeef01234567"),
            br#"{"url":"javascript:alert(1)"}"#,
            tok,
        );
        assert_eq!(st, "400 Bad Request");
        assert!(body.unwrap().contains("仅支持打开"));

        // Authorized file-preview reads a real temp file via query token
        let dir = std::env::temp_dir().join(format!("qin-board-http-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("hello.md");
        std::fs::write(&file, "# hi\n").unwrap();
        let req_body = json!({"path": file.to_string_lossy()}).to_string();
        let (st, body) = dispatch_http_api(
            "POST",
            "/api/file-preview?token=deadbeef01234567",
            None,
            req_body.as_bytes(),
            tok,
        );
        assert_eq!(st, "200 OK");
        let parsed: Value = serde_json::from_str(&body.unwrap()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["result"]["content"], "# hi\n");
        assert!(parsed["result"]["modified_ms"].is_u64());

        // GET /api/file-preview?path=...&cwd=... also works
        let (st, get_body) = dispatch_http_api(
            "GET",
            &format!(
                "/api/file-preview?token=deadbeef01234567&path=hello.md&cwd={}",
                dir.to_string_lossy()
            ),
            None,
            b"",
            tok,
        );
        assert_eq!(st, "200 OK");
        let get_parsed: Value = serde_json::from_str(&get_body.unwrap()).unwrap();
        assert_eq!(get_parsed["result"]["content"], "# hi\n");

        // Unknown route -> 404
        let (st, _) =
            dispatch_http_api("POST", "/api/nope?token=deadbeef01234567", None, b"{}", tok);
        assert_eq!(st, "404 Not Found");

        let _ = std::fs::remove_dir_all(dir);
    }
}
