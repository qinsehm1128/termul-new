//! Read-only workspace access for the board side panel: directory listing,
//! file preview, file-name search and git status/diff. Every path is resolved
//! inside the session working directory, and credential files are refused.
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

const MAX_TEXT_BYTES: u64 = 512 * 1024;
const MAX_IMAGE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_DIR_ENTRIES: usize = 2000;
const MAX_SEARCH_RESULTS: usize = 200;
const MAX_SEARCH_VISITS: usize = 60_000;
const MAX_GIT_FILES: usize = 1000;
const MAX_GIT_OUTPUT: usize = 1024 * 1024;
const HIDDEN_NAMES: &[&str] = &[".git", ".DS_Store"];
const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".cache",
    "__pycache__",
    ".venv",
    "venv",
    ".idea",
    ".gradle",
    "Pods",
    "DerivedData",
];
const SECRET_DIRS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".docker",
    ".password-store",
    "Keychains",
    "gcloud",
    "gh",
];
const BLOCKED_OPEN_EXTS: &[&str] = &[
    "app", "command", "tool", "sh", "bash", "zsh", "bat", "cmd", "exe", "msi", "pkg", "dmg",
];

/// Dispatches one side-panel or host-action request.
pub fn handle(method: &str, params: &Value) -> Result<Value, String> {
    match method {
        "open_url" => open_url(required(params, "url")?),
        "file_preview" => file_preview(params["root"].as_str(), required(params, "path")?),
        "reveal_file" => reveal_file(params["root"].as_str(), required(params, "path")?),
        "open_file" => open_file(params["root"].as_str(), required(params, "path")?),
        _ => {
            let root = workspace_root(params["root"].as_str())?;
            match method {
                "list_dir" => list_dir(&root, params["path"].as_str().unwrap_or("")),
                "read_file" => read_file(&root, required(params, "path")?),
                "search_files" => search_files(&root, required(params, "query")?),
                "git_status" => git_status(&root),
                "git_diff" => git_diff(&root, required(params, "path")?),
                other => Err(format!("unknown method: {other}")),
            }
        }
    }
}

fn required<'a>(params: &'a Value, key: &str) -> Result<&'a str, String> {
    params[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("缺少参数：{key}"))
}

fn workspace_root(raw: Option<&str>) -> Result<PathBuf, String> {
    let raw = raw
        .filter(|s| !s.trim().is_empty())
        .ok_or("会话没有工作目录")?;
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err("工作目录必须是绝对路径".into());
    }
    let root = fs::canonicalize(path).map_err(|e| format!("无法打开工作目录：{e}"))?;
    if !root.is_dir() {
        return Err("工作目录不存在".into());
    }
    if root.parent().is_none() {
        return Err("拒绝浏览根目录".into());
    }
    if let Some(home) = dirs::home_dir().and_then(|h| fs::canonicalize(h).ok()) {
        // `/`, `/Users` and the home directory itself would expose every project and dotfile.
        if home.starts_with(&root) {
            return Err("拒绝浏览整个主目录".into());
        }
    }
    if root.components().any(|c| is_secret_dir(&c)) {
        return Err("拒绝访问凭据目录".into());
    }
    Ok(root)
}

fn is_secret_dir(component: &Component) -> bool {
    matches!(component, Component::Normal(name) if SECRET_DIRS.iter().any(|d| name.eq_ignore_ascii_case(d)))
}

/// Credential-bearing files are never listed as readable, read or diffed.
pub fn is_secret_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == ".env" || lower.ends_with(".env") {
        return true;
    }
    if lower.starts_with(".env.") {
        return !(lower.ends_with(".example")
            || lower.ends_with(".sample")
            || lower.ends_with(".template"));
    }
    const EXACT: &[&str] = &[
        ".npmrc",
        ".pypirc",
        ".netrc",
        ".git-credentials",
        ".htpasswd",
        "credentials",
        "credentials.json",
        "secrets.json",
        "secrets.yaml",
        "secrets.yml",
        "auth.json",
    ];
    const EXT: &[&str] = &[".pem", ".key", ".p12", ".pfx", ".keystore", ".jks", ".p8"];
    const PREFIX: &[&str] = &["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
    EXACT.contains(&lower.as_str())
        || EXT.iter().any(|e| lower.ends_with(e))
        || PREFIX.iter().any(|p| lower.starts_with(p))
}

fn is_secret_rel(rel: &Path) -> bool {
    rel.components().any(|c| is_secret_dir(&c))
        || rel
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(is_secret_name)
}

fn rel_string(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Resolves an existing path (relative to `root` or absolute) and requires it to stay inside `root`.
fn resolve(root: &Path, raw: &str) -> Result<PathBuf, String> {
    let raw = raw.trim();
    let candidate = if raw.is_empty() {
        root.to_path_buf()
    } else {
        let p = Path::new(raw);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        }
    };
    let real = fs::canonicalize(&candidate).map_err(|_| format!("文件不存在：{raw}"))?;
    if !real.starts_with(root) {
        return Err("路径不在会话工作目录内".into());
    }
    let rel = real.strip_prefix(root).unwrap_or(Path::new(""));
    if is_secret_rel(rel) {
        return Err("该文件可能包含凭据，已拒绝读取".into());
    }
    Ok(real)
}

/// Validates a git-reported path lexically: the file may already be deleted.
fn lexical_rel(raw: &str) -> Result<PathBuf, String> {
    let p = Path::new(raw.trim());
    if p.as_os_str().is_empty() || !p.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err("非法路径".into());
    }
    if is_secret_rel(p) {
        return Err("该文件可能包含凭据，已拒绝读取".into());
    }
    Ok(p.to_path_buf())
}

fn list_dir(root: &Path, rel: &str) -> Result<Value, String> {
    let dir = resolve(root, rel)?;
    if !dir.is_dir() {
        return Err("不是目录".into());
    }
    let mut entries = Vec::new();
    let mut truncated = false;
    for entry in fs::read_dir(&dir).map_err(|e| format!("无法读取目录：{e}"))? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if HIDDEN_NAMES.contains(&name.as_str()) {
            continue;
        }
        if entries.len() >= MAX_DIR_ENTRIES {
            truncated = true;
            break;
        }
        let meta = fs::metadata(entry.path()).ok();
        let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
        let locked = if is_dir {
            SECRET_DIRS.iter().any(|d| name.eq_ignore_ascii_case(d))
        } else {
            is_secret_name(&name)
        };
        entries.push(json!({
            "name": name,
            "path": rel_string(root, &entry.path()),
            "dir": is_dir,
            "size": meta.as_ref().filter(|m| m.is_file()).map(|m| m.len()),
            "locked": locked,
        }));
    }
    entries.sort_by(|a, b| {
        let ad = a["dir"].as_bool().unwrap_or(false);
        let bd = b["dir"].as_bool().unwrap_or(false);
        bd.cmp(&ad).then_with(|| {
            let an = a["name"].as_str().unwrap_or("").to_lowercase();
            let bn = b["name"].as_str().unwrap_or("").to_lowercase();
            an.cmp(&bn)
        })
    });
    Ok(json!({
        "path": rel_string(root, &dir),
        "entries": entries,
        "truncated": truncated,
    }))
}

fn image_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        _ => return None,
    })
}

pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let url = raw.trim();
    if url.is_empty() || url.len() > 4096 {
        return Err("链接无效或过长".into());
    }
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("链接包含非法字符".into());
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
    {
        Ok(url.to_owned())
    } else {
        Err("仅支持打开 http/https/mailto 链接".into())
    }
}

fn spawn_os_open(arg: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg(arg).status();
    #[cfg(target_os = "linux")]
    let status = Command::new("xdg-open").arg(arg).status();
    #[cfg(target_os = "windows")]
    let status = Command::new("cmd").args(["/C", "start", "", arg]).status();
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("系统打开失败（退出码 {:?}）", s.code())),
        Err(e) => Err(format!("无法调用系统打开：{e}")),
    }
}

fn open_url(raw: &str) -> Result<Value, String> {
    let url = validate_external_url(raw)?;
    spawn_os_open(&url)?;
    Ok(json!({ "opened": true, "url": url }))
}

fn expand_tilde(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return dirs::home_dir().ok_or_else(|| String::from("无法解析主目录"));
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        let home = dirs::home_dir().ok_or_else(|| String::from("无法解析主目录"))?;
        return Ok(home.join(rest));
    }
    Ok(PathBuf::from(trimmed))
}

/// Resolves an absolute, `~/`-prefixed, or `root`-relative local path for preview / Finder actions.
pub fn resolve_local_path(
    root: Option<&str>,
    raw: &str,
    block_secrets: bool,
) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("缺少路径".into());
    }
    let expanded = expand_tilde(trimmed)?;
    let candidate = if expanded.is_absolute() {
        expanded
    } else if let Some(r) = root.filter(|s| !s.trim().is_empty()) {
        Path::new(r).join(expanded)
    } else {
        return Err("相对路径需要会话工作目录".into());
    };
    let real = fs::canonicalize(&candidate).map_err(|_| format!("文件不存在：{trimmed}"))?;
    if block_secrets && is_secret_rel(&real) {
        return Err("该文件可能包含凭据，已拒绝读取".into());
    }
    Ok(real)
}

fn preview_payload(path: &Path, display_path: String) -> Result<Value, String> {
    let meta = fs::metadata(path).map_err(|e| format!("无法读取文件：{e}"))?;
    if meta.is_dir() {
        return Err("这是一个目录".into());
    }
    let size = meta.len();
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);
    let abs_path = path.to_string_lossy().into_owned();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| display_path.clone());
    if let Some(mime) = image_mime(path) {
        if size > MAX_IMAGE_BYTES {
            return Ok(json!({
                "kind": "binary",
                "path": display_path,
                "abs_path": abs_path,
                "name": name,
                "size": size,
                "modified_ms": modified_ms,
                "reason": "图片过大"
            }));
        }
        let bytes = fs::read(path).map_err(|e| format!("无法读取文件：{e}"))?;
        return Ok(json!({
            "kind": "image",
            "path": display_path,
            "abs_path": abs_path,
            "name": name,
            "size": size,
            "modified_ms": modified_ms,
            "mime": mime,
            "data_url": format!("data:{mime};base64,{}", base64(&bytes)),
        }));
    }
    let mut buf = Vec::new();
    fs::File::open(path)
        .and_then(|f| f.take(MAX_TEXT_BYTES).read_to_end(&mut buf))
        .map_err(|e| format!("无法读取文件：{e}"))?;
    if buf.iter().take(8000).any(|b| *b == 0) {
        return Ok(json!({
            "kind": "binary",
            "path": display_path,
            "abs_path": abs_path,
            "name": name,
            "size": size,
            "modified_ms": modified_ms
        }));
    }
    Ok(json!({
        "kind": "text",
        "path": display_path,
        "abs_path": abs_path,
        "name": name,
        "size": size,
        "modified_ms": modified_ms,
        "truncated": size > MAX_TEXT_BYTES,
        "content": String::from_utf8_lossy(&buf),
    }))
}

fn file_preview(root: Option<&str>, raw: &str) -> Result<Value, String> {
    let real = resolve_local_path(root, raw, true)?;
    let display_path = root
        .and_then(|r| fs::canonicalize(r).ok())
        .filter(|base| real.starts_with(base))
        .map(|base| rel_string(&base, &real))
        .unwrap_or_else(|| real.to_string_lossy().into_owned());
    preview_payload(&real, display_path)
}

fn reveal_file(root: Option<&str>, raw: &str) -> Result<Value, String> {
    let real = resolve_local_path(root, raw, false)?;
    let abs_str = real.to_string_lossy().into_owned();
    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg("-R").arg(&real).status();
    #[cfg(target_os = "linux")]
    let status = {
        let dir = if real.is_dir() {
            real.as_path()
        } else {
            real.parent().unwrap_or(real.as_path())
        };
        Command::new("xdg-open").arg(dir).status()
    };
    #[cfg(target_os = "windows")]
    let status = Command::new("explorer")
        .arg(format!("/select,{}", abs_str))
        .status();
    match status {
        Ok(s) if s.success() => Ok(json!({ "revealed": true, "path": abs_str })),
        Ok(s) => Err(format!("无法在文件管理器中显示（退出码 {:?}）", s.code())),
        Err(e) => Err(format!("无法调用文件管理器：{e}")),
    }
}

pub fn is_blocked_open_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            BLOCKED_OPEN_EXTS
                .iter()
                .any(|b| ext.eq_ignore_ascii_case(b))
        })
}

fn open_file(root: Option<&str>, raw: &str) -> Result<Value, String> {
    let real = resolve_local_path(root, raw, true)?;
    if is_blocked_open_ext(&real) {
        return Err("为安全起见，拒绝直接执行脚本或安装包，请使用“在 Finder 中显示”".into());
    }
    let abs_str = real.to_string_lossy().into_owned();
    spawn_os_open(&abs_str)?;
    Ok(json!({ "opened": true, "path": abs_str }))
}

fn read_file(root: &Path, rel: &str) -> Result<Value, String> {
    let path = resolve(root, rel)?;
    let rel_path = rel_string(root, &path);
    preview_payload(&path, rel_path)
}

fn search_files(root: &Path, query: &str) -> Result<Value, String> {
    let needle = query.trim().to_lowercase();
    let mut hits: Vec<(u8, String, bool)> = Vec::new();
    let mut queue = std::collections::VecDeque::from([root.to_path_buf()]);
    let mut visits = 0usize;
    let mut exhausted = true;
    'walk: while let Some(dir) = queue.pop_front() {
        let Ok(read) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            visits += 1;
            if visits > MAX_SEARCH_VISITS {
                exhausted = false;
                break 'walk;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let is_dir = kind.is_dir();
            if is_dir
                && (SKIP_DIRS.contains(&name.as_str())
                    || SECRET_DIRS.iter().any(|d| name.eq_ignore_ascii_case(d)))
            {
                continue;
            }
            if HIDDEN_NAMES.contains(&name.as_str()) || (!is_dir && is_secret_name(&name)) {
                continue;
            }
            let rel = rel_string(root, &entry.path());
            let lname = name.to_lowercase();
            let score = if lname.starts_with(&needle) {
                Some(0)
            } else if lname.contains(&needle) {
                Some(1)
            } else if rel.to_lowercase().contains(&needle) {
                Some(2)
            } else {
                None
            };
            if let Some(score) = score {
                hits.push((score, rel, is_dir));
            }
            if is_dir {
                queue.push_back(entry.path());
            }
        }
    }
    hits.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.len().cmp(&b.1.len())));
    let truncated = !exhausted || hits.len() > MAX_SEARCH_RESULTS;
    hits.truncate(MAX_SEARCH_RESULTS);
    let results: Vec<Value> = hits
        .into_iter()
        .map(|(_, path, dir)| json!({"path": path, "dir": dir}))
        .collect();
    Ok(json!({"results": results, "truncated": truncated}))
}

fn git(root: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("无法运行 git：{e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(err
            .trim()
            .lines()
            .next()
            .unwrap_or("git 执行失败")
            .to_string());
    }
    let mut bytes = out.stdout;
    bytes.truncate(MAX_GIT_OUTPUT);
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn status_label(x: char, y: char) -> &'static str {
    match (x, y) {
        ('?', '?') => "untracked",
        ('A', _) | (_, 'A') => "added",
        ('D', _) | (_, 'D') => "deleted",
        ('R', _) | (_, 'R') => "renamed",
        ('U', _) | (_, 'U') => "conflict",
        _ => "modified",
    }
}

/// Parses `git status --porcelain=v1 -z -b`; paths are stripped of the repo `prefix`.
pub fn parse_porcelain(raw: &str, prefix: &str) -> (Option<String>, Vec<Value>) {
    let mut branch = None;
    let mut files = Vec::new();
    let mut tokens = raw.split('\0').filter(|t| !t.is_empty());
    while let Some(record) = tokens.next() {
        if let Some(head) = record.strip_prefix("## ") {
            branch = Some(head.to_string());
            continue;
        }
        if record.len() < 4 {
            continue;
        }
        let mut chars = record.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        let full = &record[3..];
        if x == 'R' || x == 'C' {
            // The original path follows as its own NUL-terminated token.
            tokens.next();
        }
        let path = full.strip_prefix(prefix).unwrap_or(full);
        let name = path.rsplit('/').next().unwrap_or(path);
        if files.len() < MAX_GIT_FILES {
            files.push(json!({
                "path": path,
                "code": format!("{x}{y}").trim().to_string(),
                "status": status_label(x, y),
                "staged": x != ' ' && x != '?',
                "locked": is_secret_name(name),
            }));
        }
    }
    (branch, files)
}

fn git_status(root: &Path) -> Result<Value, String> {
    let prefix = match git(root, &["rev-parse", "--show-prefix"]) {
        Ok(p) => p.trim().to_string(),
        Err(e) if e.contains("not a git repository") => return Ok(json!({"repo": false})),
        Err(e) => return Err(e),
    };
    let raw = git(
        root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "-b",
            "--untracked-files=all",
            "--",
            ".",
        ],
    )?;
    let (branch, files) = parse_porcelain(&raw, &prefix);
    Ok(json!({"repo": true, "branch": branch, "files": files}))
}

fn git_diff(root: &Path, rel: &str) -> Result<Value, String> {
    let rel = lexical_rel(rel)?;
    let spec = rel.to_string_lossy().into_owned();
    let base = ["diff", "--no-color", "--no-ext-diff"];
    let run = |extra: &[&str]| {
        let mut args: Vec<&str> = base.to_vec();
        args.extend_from_slice(extra);
        args.extend_from_slice(&["--", spec.as_str()]);
        git(root, &args)
    };
    let diff = match run(&["HEAD"]) {
        Ok(d) => d,
        // A repository without commits has no HEAD: show staged plus unstaged changes.
        Err(_) => format!("{}{}", run(&["--cached"])?, run(&[])?),
    };
    if diff.trim().is_empty() {
        let tracked = git(root, &["ls-files", "--error-unmatch", "--", spec.as_str()]).is_ok();
        if !tracked && root.join(&rel).is_file() {
            return Ok(json!({"kind": "untracked", "path": spec}));
        }
    }
    Ok(json!({
        "kind": "diff",
        "path": spec,
        "diff": diff,
        "truncated": diff.len() >= MAX_GIT_OUTPUT,
    }))
}

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qin-board-files-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src/main.rs"), "fn main() {}\n").unwrap();
        fs::write(dir.join(".env"), "TOKEN=1\n").unwrap();
        fs::write(dir.join("bin.dat"), [0u8, 1, 2]).unwrap();
        fs::canonicalize(dir).unwrap()
    }

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn secret_names_are_refused() {
        for name in [
            ".env",
            ".env.local",
            "prod.env",
            "id_rsa",
            "id_ed25519.pub",
            "server.pem",
            "auth.json",
            ".npmrc",
        ] {
            assert!(is_secret_name(name), "{name}");
        }
        for name in [
            ".env.example",
            "main.rs",
            "README.md",
            "keys.ts",
            "environment.ts",
        ] {
            assert!(!is_secret_name(name), "{name}");
        }
    }

    #[test]
    fn reads_stay_inside_root_and_skip_secrets() {
        let root = scratch("read");
        let text = read_file(&root, "src/main.rs").unwrap();
        assert_eq!(text["kind"], "text");
        assert_eq!(text["content"], "fn main() {}\n");
        let abs = root.join("src/main.rs");
        assert_eq!(
            read_file(&root, abs.to_str().unwrap()).unwrap()["path"],
            "src/main.rs"
        );
        assert_eq!(read_file(&root, "bin.dat").unwrap()["kind"], "binary");
        assert!(read_file(&root, ".env").is_err());
        assert!(read_file(&root, "../../etc/passwd").is_err());
        assert!(read_file(&root, "/etc/hosts").is_err());
        assert!(lexical_rel("../x").is_err());
        assert!(lexical_rel("/etc/hosts").is_err());

        let listing = list_dir(&root, "").unwrap();
        let entries = listing["entries"].as_array().unwrap();
        assert_eq!(entries[0]["name"], "src");
        assert!(entries
            .iter()
            .any(|e| e["name"] == ".env" && e["locked"] == true));

        let found = search_files(&root, "main").unwrap();
        assert_eq!(found["results"][0]["path"], "src/main.rs");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn root_must_not_be_home_or_ancestor() {
        assert!(workspace_root(Some("/")).is_err());
        assert!(workspace_root(Some("relative/dir")).is_err());
        if let Some(home) = dirs::home_dir() {
            assert!(workspace_root(home.to_str()).is_err());
        }
    }

    #[test]
    fn porcelain_parses_branch_renames_and_prefix() {
        let raw = "## main...origin/main [ahead 1]\0 M app/src/a.ts\0R  app/new.ts\0app/old.ts\0?? app/.env\0";
        let (branch, files) = parse_porcelain(raw, "app/");
        assert_eq!(branch.as_deref(), Some("main...origin/main [ahead 1]"));
        assert_eq!(files.len(), 3);
        assert_eq!(files[0]["path"], "src/a.ts");
        assert_eq!(files[0]["status"], "modified");
        assert_eq!(files[1]["path"], "new.ts");
        assert_eq!(files[1]["status"], "renamed");
        assert_eq!(files[2]["status"], "untracked");
        assert_eq!(files[2]["locked"], true);
    }

    #[test]
    fn validates_external_urls_strictly() {
        assert_eq!(
            validate_external_url("  https://example.com/a?b=1#c  ").unwrap(),
            "https://example.com/a?b=1#c"
        );
        assert!(validate_external_url("http://127.0.0.1:8080/test").is_ok());
        assert!(validate_external_url("mailto:a@example.com").is_ok());
        for bad in [
            "",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>",
            "https://example.com/a\nb",
            "https://example.com/with space",
        ] {
            assert!(validate_external_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn file_preview_supports_external_paths_and_blocks_secrets_and_scripts() {
        let root = scratch("preview");
        let outside = scratch("outside");
        let outside_file = outside.join("src/main.rs");

        // Relative inside root
        let rel_res = file_preview(root.to_str(), "src/main.rs").unwrap();
        assert_eq!(rel_res["kind"], "text");
        assert_eq!(rel_res["path"], "src/main.rs");
        assert_eq!(rel_res["name"], "main.rs");

        // Absolute outside root works for preview, while secrets stay blocked
        let abs_res = file_preview(root.to_str(), outside_file.to_str().unwrap()).unwrap();
        assert_eq!(abs_res["kind"], "text");
        assert_eq!(abs_res["content"], "fn main() {}\n");
        assert!(file_preview(root.to_str(), outside.join(".env").to_str().unwrap()).is_err());

        // Executable scripts blocked for direct open_file
        assert!(is_blocked_open_ext(Path::new("/tmp/run.sh")));
        assert!(is_blocked_open_ext(Path::new("/Applications/Foo.app")));
        assert!(!is_blocked_open_ext(Path::new("/tmp/report.pdf")));
        assert!(!is_blocked_open_ext(Path::new("/tmp/main.rs")));

        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(outside);
    }
}
