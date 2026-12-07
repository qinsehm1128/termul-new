//! Read-only custom URI scheme (`se-preview://`) for interactive HTML & sibling
//! asset preview on desktop, plus a cross-platform `open_file_in_browser` command.
//!
//! Why a dedicated scheme instead of Tauri's `asset://`?
//! - `convertFileSrc` percent-encodes every `/` as `%2F`, which breaks browser
//!   relative URL resolution (`<img src="./pic.png">`, `<link href="a.css">`,
//!   `<script src="app.js">`). `se-preview://localhost/<real-path-segments>`
//!   preserves real `/` separators so relative assets resolve natively.
//! - Because `se-preview://localhost` is a separate origin from the main app
//!   (`tauri://localhost`), the preview iframe does not inherit the main app's
//!   restrictive CSP and cannot access `window.parent` or Tauri IPC.

use std::path::{Component, Path, PathBuf};
use tauri::http::{Method, Request, Response, StatusCode};

use crate::commands::IpcResult;

/// Maximum bytes served for a single preview asset (32 MiB).
const MAX_PREVIEW_ASSET_BYTES: u64 = 32 * 1024 * 1024;

/// Percent-decode a single URI path segment (UTF-8).
fn percent_decode_segment(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hi = (bytes[i + 1] as char).to_digit(16).ok_or(())?;
            let lo = (bytes[i + 2] as char).to_digit(16).ok_or(())?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

/// Convert a `se-preview://localhost/...` URI path into a native filesystem path.
pub(crate) fn decode_preview_uri_path(raw_uri_path: &str) -> Option<PathBuf> {
    let trimmed = raw_uri_path.trim_start_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let mut decoded_segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() {
            continue;
        }
        let decoded = percent_decode_segment(seg).ok()?;
        if decoded.contains('\0') {
            return None;
        }
        decoded_segments.push(decoded);
    }
    if decoded_segments.is_empty() {
        return None;
    }

    // Windows drive prefix: `/C:/Users/...` -> `C:/Users/...`
    let first = &decoded_segments[0];
    let is_windows_drive = first.len() == 2
        && first.as_bytes()[0].is_ascii_alphabetic()
        && first.as_bytes()[1] == b':';

    let mut path = if is_windows_drive {
        PathBuf::from(format!("{first}/"))
    } else {
        PathBuf::from("/")
    };
    let start_idx = usize::from(is_windows_drive);
    for seg in &decoded_segments[start_idx..] {
        path.push(seg);
    }
    Some(path)
}

/// Mirror the sensitive-path denylist in `tauri.conf.json` (`assetProtocol.deny`)
/// on the canonicalized path so symlinks or `..` segments can never bypass it.
pub(crate) fn is_denied_sensitive_path(canonical: &Path) -> bool {
    let components: Vec<String> = canonical
        .components()
        .filter_map(|c| match c {
            Component::Normal(os) => Some(os.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect();

    const DENIED_SINGLE: &[&str] = &[
        ".ssh",
        ".gnupg",
        ".aws",
        ".azure",
        ".kube",
        ".docker",
        ".netrc",
        ".git-credentials",
        ".npmrc",
    ];
    if components
        .iter()
        .any(|c| DENIED_SINGLE.contains(&c.as_str()))
    {
        return true;
    }

    // Two-segment denied pairs: `.config/gcloud`, `.config/gh`, `library/keychains`
    for pair in components.windows(2) {
        let a = pair[0].as_str();
        let b = pair[1].as_str();
        if (a == ".config" && (b == "gcloud" || b == "gh"))
            || (a == "library" && b == "keychains")
        {
            return true;
        }
    }
    false
}

/// Extension-inferred MIME type for local HTML previews and sibling assets.
pub(crate) fn preview_content_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html" | "htm" | "xhtml") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "application/javascript; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("xml") => "application/xml; charset=utf-8",
        Some("txt" | "md" | "markdown" | "csv" | "log") => "text/plain; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png" | "apng") => "image/png",
        Some("jpg" | "jpeg" | "jfif") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("tif" | "tiff") => "image/tiff",
        Some("heic") => "image/heic",
        Some("heif") => "image/heif",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg" | "oga") => "audio/ogg",
        Some("m4a") => "audio/mp4",
        Some("flac") => "audio/flac",
        Some("mp4" | "m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("ogv") => "video/ogg",
        Some("pdf") => "application/pdf",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn plain_response(status: StatusCode, body: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(body.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Serve a read-only local preview asset for `se-preview://localhost/<path>`.
pub fn respond(request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return plain_response(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
    }

    let Some(raw_path) = decode_preview_uri_path(request.uri().path()) else {
        return plain_response(StatusCode::BAD_REQUEST, "invalid preview path");
    };

    let canonical = match std::fs::canonicalize(&raw_path) {
        Ok(p) => p,
        Err(err) => {
            log::debug!(
                "[preview-protocol] missing path={} err={}",
                raw_path.display(),
                err
            );
            return plain_response(StatusCode::NOT_FOUND, "not found");
        }
    };

    if is_denied_sensitive_path(&canonical) {
        log::warn!(
            "[preview-protocol] blocked sensitive preview path={}",
            canonical.display()
        );
        return plain_response(StatusCode::FORBIDDEN, "forbidden");
    }

    let meta = match std::fs::metadata(&canonical) {
        Ok(m) => m,
        Err(_) => return plain_response(StatusCode::NOT_FOUND, "not found"),
    };
    if !meta.is_file() {
        return plain_response(StatusCode::BAD_REQUEST, "not a regular file");
    }
    if meta.len() > MAX_PREVIEW_ASSET_BYTES {
        return plain_response(StatusCode::PAYLOAD_TOO_LARGE, "preview asset too large");
    }

    let content_type = preview_content_type(&canonical);
    let body = if request.method() == Method::HEAD {
        Vec::new()
    } else {
        match std::fs::read(&canonical) {
            Ok(bytes) => bytes,
            Err(err) => {
                log::warn!(
                    "[preview-protocol] read failed path={} err={}",
                    canonical.display(),
                    err
                );
                return plain_response(StatusCode::INTERNAL_SERVER_ERROR, "read failed");
            }
        }
    };

    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", content_type)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(target_os = "macos")]
fn resolve_macos_default_browser_bundle_id() -> Option<String> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let plist =
        home.join("Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist");
    if !plist.exists() {
        return None;
    }
    let output = std::process::Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(&plist)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let handlers = json.get("LSHandlers")?.as_array()?;
    for scheme in ["https", "http"] {
        for entry in handlers {
            if entry
                .get("LSHandlerURLScheme")
                .and_then(|v| v.as_str())
                .is_some_and(|s| s.eq_ignore_ascii_case(scheme))
            {
                if let Some(bundle) = entry
                    .get("LSHandlerRoleAll")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                {
                    return Some(bundle.to_string());
                }
            }
        }
    }
    None
}

#[cfg(not(target_os = "macos"))]
fn path_to_file_url(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 16);
    if raw.starts_with('/') {
        encoded.push_str("file://");
    } else {
        encoded.push_str("file:///");
    }
    for seg in raw.split('/') {
        if seg.is_empty() {
            continue;
        }
        encoded.push('/');
        // Preserve Windows drive colon `C:`
        if seg.len() == 2 && seg.as_bytes()[0].is_ascii_alphabetic() && seg.as_bytes()[1] == b':' {
            encoded.push_str(seg);
        } else {
            for b in seg.as_bytes() {
                if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
                    encoded.push(*b as char);
                } else {
                    encoded.push_str(&format!("%{:02X}", b));
                }
            }
        }
    }
    encoded
}

/// Open a local file (typically HTML/SVG/image) directly in the user's system
/// default web browser instead of bouncing into an editor or back into Se Manager.
#[tauri::command]
pub fn open_file_in_browser(path: String) -> IpcResult<()> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return IpcResult::error("Path is empty", "INVALID_PATH");
    }
    let canonical = match std::fs::canonicalize(trimmed) {
        Ok(p) => p,
        Err(err) => {
            log::warn!(
                "[preview-protocol] open_file_in_browser canonicalize failed path={} err={}",
                trimmed,
                err
            );
            return IpcResult::error(format!("File not found: {err}"), "FILE_NOT_FOUND");
        }
    };
    if is_denied_sensitive_path(&canonical) {
        log::warn!(
            "[preview-protocol] open_file_in_browser blocked sensitive path={}",
            canonical.display()
        );
        return IpcResult::error("Access to this path is restricted", "FORBIDDEN_PATH");
    }
    if !canonical.is_file() {
        return IpcResult::error("Target is not a regular file", "NOT_A_FILE");
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(bundle_id) = resolve_macos_default_browser_bundle_id() {
            let status = std::process::Command::new("/usr/bin/open")
                .args(["-b", &bundle_id])
                .arg(&canonical)
                .status();
            if let Ok(s) = status {
                if s.success() {
                    log::info!(
                        "[preview-protocol] opened in default browser bundle={} path={}",
                        bundle_id,
                        canonical.display()
                    );
                    return IpcResult::success(());
                }
            }
        }
        // Fallback: try Safari explicitly, then OS default `open`.
        for args in [
            vec!["-a".to_string(), "Safari".to_string()],
            Vec::<String>::new(),
        ] {
            let mut cmd = std::process::Command::new("/usr/bin/open");
            cmd.args(&args).arg(&canonical);
            if let Ok(status) = cmd.status() {
                if status.success() {
                    log::info!(
                        "[preview-protocol] opened in browser fallback args={:?} path={}",
                        args,
                        canonical.display()
                    );
                    return IpcResult::success(());
                }
            }
        }
        return IpcResult::error("Unable to launch system browser", "OPEN_BROWSER_FAILED");
    }

    #[cfg(target_os = "windows")]
    {
        let file_url = path_to_file_url(&canonical);
        match std::process::Command::new("cmd")
            .args(["/C", "start", "", &file_url])
            .spawn()
        {
            Ok(_) => {
                log::info!(
                    "[preview-protocol] opened in Windows browser path={}",
                    canonical.display()
                );
                return IpcResult::success(());
            }
            Err(err) => {
                return IpcResult::error(
                    format!("Unable to launch browser: {err}"),
                    "OPEN_BROWSER_FAILED",
                );
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        let file_url = path_to_file_url(&canonical);
        for (bin, arg) in [("xdg-open", file_url.as_str()), ("gio", "open")] {
            let mut cmd = std::process::Command::new(bin);
            if bin == "gio" {
                cmd.args([arg, &file_url]);
            } else {
                cmd.arg(arg);
            }
            if cmd.spawn().is_ok() {
                log::info!(
                    "[preview-protocol] opened in Linux browser bin={} path={}",
                    bin,
                    canonical.display()
                );
                return IpcResult::success(());
            }
        }
        return IpcResult::error("Unable to launch system browser", "OPEN_BROWSER_FAILED");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_unix_unicode_and_windows_paths() {
        assert_eq!(
            decode_preview_uri_path("/Users/qs/demo/%E6%88%AA%E5%9B%BE%20%231.png"),
            Some(PathBuf::from("/Users/qs/demo/截图 #1.png"))
        );
        assert_eq!(
            decode_preview_uri_path("/C:/Users/demo/index.html"),
            Some(PathBuf::from("C:/Users/demo/index.html"))
        );
        assert_eq!(decode_preview_uri_path("/"), None);
    }

    #[test]
    fn blocks_sensitive_paths() {
        assert!(is_denied_sensitive_path(Path::new("/Users/qs/.ssh/id_rsa")));
        assert!(is_denied_sensitive_path(Path::new(
            "/Users/qs/.config/gh/hosts.yml"
        )));
        assert!(is_denied_sensitive_path(Path::new(
            "/Users/qs/Library/Keychains/login.keychain"
        )));
        assert!(!is_denied_sensitive_path(Path::new(
            "/Users/qs/project/demo/report.html"
        )));
    }

    #[test]
    fn responds_with_html_and_sibling_image_mime_types() {
        let dir = tempfile::tempdir().expect("tempdir");
        let html = dir.path().join("index.html");
        let png = dir.path().join("chart.png");
        std::fs::write(&html, "<html><img src='chart.png'></html>").expect("write html");
        std::fs::write(&png, b"\x89PNG\r\n\x1a\n").expect("write png");

        let html_uri = format!(
            "se-preview://localhost{}",
            html.to_string_lossy().replace('\\', "/")
        );
        let req = Request::builder()
            .method(Method::GET)
            .uri(html_uri)
            .body(Vec::new())
            .expect("req");
        let res = respond(req);
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get("Content-Type")
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );

        let png_uri = format!(
            "se-preview://localhost{}",
            png.to_string_lossy().replace('\\', "/")
        );
        let req2 = Request::builder()
            .method(Method::GET)
            .uri(png_uri)
            .body(Vec::new())
            .expect("req2");
        let res2 = respond(req2);
        assert_eq!(res2.status(), StatusCode::OK);
        assert_eq!(
            res2.headers()
                .get("Content-Type")
                .and_then(|v| v.to_str().ok()),
            Some("image/png")
        );
    }
}
