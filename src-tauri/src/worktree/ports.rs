//! Worktree-scoped local TCP port scanner (P1-1).
//!
//! Discovers localhost listening TCP ports, attributes each process to the
//! matching project or worktree path (via direct `cwd` and bounded parent-PID
//! ancestry walk), supports safe user-owned port termination (`kill_port`),
//! and probes port reachability/HTTP protocol (`probe_port_url`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::quiet_command;

/// Maximum parent-PID hops to walk when attributing a listening child process
/// whose own `cwd` does not directly sit inside a known worktree path.
const MAX_ANCESTRY_DEPTH: usize = 6;

/// Default connect/read timeout for `probe_port_url`.
const PROBE_TIMEOUT: Duration = Duration::from_millis(800);

/// A local listening TCP port attributed (when possible) to a worktree.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPort {
    pub port: u16,
    pub pid: u32,
    pub process_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    pub url: String,
    /// `"http"`, `"https"`, or `"tcp"`.
    pub protocol: String,
}

/// Result of a safe `kill_port(pid, port)` operation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KillPortResult {
    pub pid: u32,
    pub port: u16,
    pub killed: bool,
    pub signal: String,
}

/// Result of probing a localhost TCP port (`probe_port_url`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortProbeResult {
    pub port: u16,
    pub reachable: bool,
    pub protocol: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    pub latency_ms: u64,
}

/// Raw parsed listener record before cwd/worktree attribution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawListener {
    pub pid: u32,
    pub process_name: String,
    pub port: u16,
    pub host: String,
}

/// Scan localhost listening TCP ports and attribute each one to the longest
/// matching path in `worktree_paths`.
///
/// Never fails hard if `lsof` (or OS tooling) is unavailable — returns an
/// empty list gracefully.
pub fn scan_listening_ports(worktree_paths: &[String]) -> Vec<ListeningPort> {
    let raw = collect_raw_listeners();
    if raw.is_empty() {
        return Vec::new();
    }

    let pids: Vec<u32> = raw
        .iter()
        .map(|r| r.pid)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    let mut cwd_map = resolve_process_cwds(&pids);
    let ppid_map = resolve_process_parents();

    // Collect ancestor PIDs that might need CWD lookup if a child's own CWD
    // doesn't match any known worktree path.
    let normalized_worktrees = normalize_worktree_paths(worktree_paths);
    let mut ancestor_pids = BTreeSet::new();
    for &pid in &pids {
        let own_matched = cwd_map
            .get(&pid)
            .and_then(|cwd| attribute_path_to_worktree(cwd, &normalized_worktrees))
            .is_some();
        if !own_matched {
            let mut cur = pid;
            for _ in 0..MAX_ANCESTRY_DEPTH {
                match ppid_map.get(&cur).copied() {
                    Some(ppid) if ppid > 1 && ppid != cur => {
                        if !cwd_map.contains_key(&ppid) {
                            ancestor_pids.insert(ppid);
                        }
                        cur = ppid;
                    }
                    _ => break,
                }
            }
        }
    }

    if !ancestor_pids.is_empty() {
        let extra: Vec<u32> = ancestor_pids.into_iter().collect();
        for (pid, cwd) in resolve_process_cwds(&extra) {
            cwd_map.entry(pid).or_insert(cwd);
        }
    }

    assemble_listening_ports(&raw, &cwd_map, &ppid_map, &normalized_worktrees)
}

/// Convenience wrapper: return only listening ports attributed to
/// `target_worktree_path`.
pub fn scan_worktree_ports(
    target_worktree_path: &str,
    all_worktree_paths: &[String],
) -> Vec<ListeningPort> {
    let mut paths = all_worktree_paths.to_vec();
    if !paths.iter().any(|p| p == target_worktree_path) {
        paths.push(target_worktree_path.to_string());
    }
    let normalized_target = normalize_path_key(target_worktree_path);
    scan_listening_ports(&paths)
        .into_iter()
        .filter(|entry| {
            entry
                .worktree_path
                .as_deref()
                .map(|wt| normalize_path_key(wt) == normalized_target)
                .unwrap_or(false)
        })
        .collect()
}

/// Safely terminate the user-owned process listening on `(pid, port)`.
///
/// Safety invariants:
/// 1. Refuses `pid <= 1` and the current process's own PID.
/// 2. Verifies `(pid, port)` is actively present in the live listening table
///    before sending any signal (protects against PID reuse / arbitrary kills).
/// 3. On Unix, verifies the target process UID matches the current effective UID.
pub fn kill_port(pid: u32, port: u16) -> Result<KillPortResult, String> {
    if pid <= 1 {
        return Err(format!("Refusing to terminate protected PID {pid}"));
    }
    if pid == std::process::id() {
        return Err("Refusing to terminate the current se-manager process".to_string());
    }
    if port == 0 {
        return Err("Invalid port 0".to_string());
    }

    // Verify (pid, port) pair against live listening sockets.
    let live = collect_raw_listeners();
    let verified = live
        .iter()
        .any(|entry| entry.pid == pid && entry.port == port);
    if !verified {
        return Err(format!(
            "No verified listening socket found for PID {pid} on port {port}"
        ));
    }

    #[cfg(unix)]
    {
        verify_unix_process_owner(pid)?;
        // SAFETY: `pid` has been checked (> 1, != self, verified listener, owned by euid).
        let rc = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("Failed to send SIGTERM to PID {pid}: {err}"));
        }

        // Wait briefly (up to 400ms) for the process to exit cleanly.
        let deadline = Instant::now() + Duration::from_millis(400);
        while Instant::now() < deadline {
            // SAFETY: signal 0 only checks process existence without sending a signal.
            let alive = unsafe { libc::kill(pid as libc::pid_t, 0) } == 0;
            if !alive {
                break;
            }
            std::thread::sleep(Duration::from_millis(40));
        }

        Ok(KillPortResult {
            pid,
            port,
            killed: true,
            signal: "SIGTERM".to_string(),
        })
    }

    #[cfg(windows)]
    {
        let output = quiet_command("taskkill")
            .args(["/PID", &pid.to_string(), "/T"])
            .output()
            .map_err(|e| format!("Failed to invoke taskkill: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("taskkill failed for PID {pid}: {}", stderr.trim()));
        }
        Ok(KillPortResult {
            pid,
            port,
            killed: true,
            signal: "TASKKILL".to_string(),
        })
    }
}

/// Probe a local TCP port to determine reachability, protocol (`http`/`https`/`tcp`),
/// canonical URL, and optional HTTP status code.
pub fn probe_port_url(port: u16) -> PortProbeResult {
    let start = Instant::now();
    let default_proto = guess_protocol(port);
    let default_url = format_port_url(&default_proto, port);

    if port == 0 {
        return PortProbeResult {
            port,
            reachable: false,
            protocol: default_proto,
            url: default_url,
            http_status: None,
            latency_ms: 0,
        };
    }

    let addrs = [
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
        SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port),
    ];

    let mut stream_opt = None;
    for addr in addrs {
        if let Ok(stream) = TcpStream::connect_timeout(&addr, PROBE_TIMEOUT) {
            stream_opt = Some(stream);
            break;
        }
    }

    let Some(mut stream) = stream_opt else {
        return PortProbeResult {
            port,
            reachable: false,
            protocol: default_proto,
            url: default_url,
            http_status: None,
            latency_ms: start.elapsed().as_millis() as u64,
        };
    };

    let _ = stream.set_read_timeout(Some(PROBE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(PROBE_TIMEOUT));

    let mut protocol = default_proto;
    let mut http_status = None;

    // Issue a lightweight HTTP/1.1 HEAD probe to detect HTTP responses cleanly.
    let req = format!("HEAD / HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_ok() {
        let mut buf = [0u8; 256];
        if let Ok(n) = stream.read(&mut buf) {
            let head = &buf[..n];
            if let Some(status) = parse_http_status_line(head) {
                http_status = Some(status);
                protocol = if port == 443 || port == 8443 {
                    "https".to_string()
                } else {
                    "http".to_string()
                };
            } else if n >= 2 && head[0] == 0x15 && head[1] == 0x03 {
                // TLS alert record in response to plaintext HTTP -> HTTPS endpoint
                protocol = "https".to_string();
            } else if protocol == "http" && n > 0 {
                // Non-HTTP binary banner (e.g. Redis/Postgres/SSH)
                protocol = "tcp".to_string();
            }
        }
    }

    let url = format_port_url(&protocol, port);
    PortProbeResult {
        port,
        reachable: true,
        protocol,
        url,
        http_status,
        latency_ms: start.elapsed().as_millis() as u64,
    }
}

// ============================================================================
// Pure Parsing & Attribution Helpers
// ============================================================================

/// Guess initial protocol for a listening port.
pub(crate) fn guess_protocol(port: u16) -> String {
    match port {
        443 | 8443 | 9443 => "https".to_string(),
        5432 | 5433 | 3306 | 6379 | 27017 | 22 | 5672 | 9092 => "tcp".to_string(),
        _ => "http".to_string(),
    }
}

/// Build the user-facing localhost URL for a protocol + port.
pub(crate) fn format_port_url(protocol: &str, port: u16) -> String {
    match protocol {
        "https" => {
            if port == 443 {
                "https://localhost".to_string()
            } else {
                format!("https://localhost:{port}")
            }
        }
        "http" => {
            if port == 80 {
                "http://localhost".to_string()
            } else {
                format!("http://localhost:{port}")
            }
        }
        _ => format!("tcp://127.0.0.1:{port}"),
    }
}

/// Parse an HTTP/1.x status code from the start of a response buffer.
pub(crate) fn parse_http_status_line(bytes: &[u8]) -> Option<u16> {
    let text = std::str::from_utf8(bytes).ok()?;
    let first_line = text.lines().next()?;
    let mut parts = first_line.split_whitespace();
    let version = parts.next()?;
    if !version.starts_with("HTTP/") {
        return None;
    }
    let code_str = parts.next()?;
    code_str.parse::<u16>().ok()
}

/// Parse `lsof -nP -iTCP -sTCP:LISTEN -F pcn` machine-readable output.
///
/// `lsof -F pcn` emits one tagged line per field:
/// - `p<pid>`
/// - `c<command>`
/// - `n<host>:<port>` (may appear multiple times per process)
pub(crate) fn parse_lsof_field_output(stdout: &str) -> Vec<RawListener> {
    let mut results = Vec::new();
    let mut seen: HashSet<(u32, u16)> = HashSet::new();
    let mut current_pid: Option<u32> = None;
    let mut current_cmd: String = String::new();

    for line in stdout.lines() {
        if line.is_empty() {
            continue;
        }
        let (tag, value) = line.split_at(1);
        match tag {
            "p" => {
                current_pid = value.trim().parse::<u32>().ok();
                current_cmd.clear();
            }
            "c" => {
                current_cmd = value.trim().to_string();
            }
            "n" => {
                if let Some(pid) = current_pid {
                    if let Some((host, port)) = parse_lsof_endpoint(value.trim()) {
                        if is_local_bind_host(&host) && seen.insert((pid, port)) {
                            results.push(RawListener {
                                pid,
                                process_name: if current_cmd.is_empty() {
                                    "unknown".to_string()
                                } else {
                                    current_cmd.clone()
                                },
                                port,
                                host,
                            });
                        }
                    }
                }
            }
            _ => {}
        }
    }

    results
}

/// Parse standard tabular `lsof -nP -iTCP -sTCP:LISTEN` output (fallback / tests).
#[allow(dead_code)]
pub(crate) fn parse_lsof_table_output(stdout: &str) -> Vec<RawListener> {
    let mut results = Vec::new();
    let mut seen: HashSet<(u32, u16)> = HashSet::new();

    for (idx, line) in stdout.lines().enumerate() {
        if idx == 0 && line.starts_with("COMMAND") {
            continue;
        }
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 9 {
            continue;
        }
        let process_name = cols[0].to_string();
        let Ok(pid) = cols[1].parse::<u32>() else {
            continue;
        };
        // Find the TCP endpoint token (e.g. `127.0.0.1:3000` or `*:5173` before `(LISTEN)`).
        let endpoint_token = cols
            .iter()
            .rev()
            .find(|tok| tok.contains(':') && !tok.starts_with('('))
            .copied();
        let Some(token) = endpoint_token else {
            continue;
        };
        if let Some((host, port)) = parse_lsof_endpoint(token) {
            if is_local_bind_host(&host) && seen.insert((pid, port)) {
                results.push(RawListener {
                    pid,
                    process_name,
                    port,
                    host,
                });
            }
        }
    }

    results
}

/// Parse an lsof network name such as `127.0.0.1:3000`, `[::1]:5173`, `*:8080`,
/// or `localhost:4000 (LISTEN)`.
pub(crate) fn parse_lsof_endpoint(raw: &str) -> Option<(String, u16)> {
    let cleaned = raw.split_whitespace().next()?.trim_end_matches("(LISTEN)");
    // Ignore established connections (`a->b`).
    if cleaned.contains("->") {
        return None;
    }
    let colon = cleaned.rfind(':')?;
    let host = &cleaned[..colon];
    let port_str = &cleaned[colon + 1..];
    let port = port_str.parse::<u16>().ok()?;
    if port == 0 {
        return None;
    }
    Some((host.to_string(), port))
}

/// Whether the listening bind host is reachable via localhost.
pub(crate) fn is_local_bind_host(host: &str) -> bool {
    matches!(
        host,
        "127.0.0.1" | "[::1]" | "::1" | "localhost" | "*" | "0.0.0.0" | "[::]" | "::"
    ) || host.starts_with("127.")
}

/// Parse `lsof -a -p <pids> -d cwd -Fn` output into a `pid -> cwd` map.
pub(crate) fn parse_lsof_cwd_output(stdout: &str) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    let mut current_pid: Option<u32> = None;

    for line in stdout.lines() {
        if line.is_empty() {
            continue;
        }
        let (tag, value) = line.split_at(1);
        match tag {
            "p" => {
                current_pid = value.trim().parse::<u32>().ok();
            }
            "n" => {
                if let Some(pid) = current_pid {
                    let path = value.trim();
                    if !path.is_empty() {
                        map.entry(pid).or_insert_with(|| path.to_string());
                    }
                }
            }
            _ => {}
        }
    }

    map
}

/// Parse `ps -ax -o pid=,ppid=` output into a `pid -> ppid` map.
pub(crate) fn parse_ps_parents(stdout: &str) -> HashMap<u32, u32> {
    let mut map = HashMap::new();
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        if let (Some(pid_s), Some(ppid_s)) = (parts.next(), parts.next()) {
            if let (Ok(pid), Ok(ppid)) = (pid_s.parse::<u32>(), ppid_s.parse::<u32>()) {
                map.insert(pid, ppid);
            }
        }
    }
    map
}

/// Normalize `(original, normalized_pathbuf)` pairs sorted longest-path first so
/// nested worktrees always take precedence over their parent project root.
pub(crate) fn normalize_worktree_paths(paths: &[String]) -> Vec<(String, PathBuf)> {
    let mut pairs: Vec<(String, PathBuf)> = paths
        .iter()
        .filter(|p| !p.trim().is_empty())
        .map(|p| (p.clone(), normalize_path_key(p)))
        .collect();
    // Sort by component count descending, then string length descending.
    pairs.sort_by(|a, b| {
        b.1.components()
            .count()
            .cmp(&a.1.components().count())
            .then_with(|| b.1.as_os_str().len().cmp(&a.1.as_os_str().len()))
    });
    pairs
}

fn normalize_path_key(raw: &str) -> PathBuf {
    let p = Path::new(raw);
    std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(raw.trim_end_matches(['/', '\\'])))
}

/// Match `cwd` against normalized worktree roots (longest prefix wins).
pub(crate) fn attribute_path_to_worktree(
    cwd: &str,
    normalized_worktrees: &[(String, PathBuf)],
) -> Option<String> {
    if normalized_worktrees.is_empty() || cwd.trim().is_empty() {
        return None;
    }
    let cwd_norm = normalize_path_key(cwd);
    for (orig, wt_norm) in normalized_worktrees {
        if cwd_norm == *wt_norm || cwd_norm.starts_with(wt_norm) {
            return Some(orig.clone());
        }
    }
    None
}

/// Assemble final sorted `ListeningPort` records from raw listeners, cwd map,
/// parent-PID map, and normalized worktree roots.
pub(crate) fn assemble_listening_ports(
    raw: &[RawListener],
    cwd_map: &HashMap<u32, String>,
    ppid_map: &HashMap<u32, u32>,
    normalized_worktrees: &[(String, PathBuf)],
) -> Vec<ListeningPort> {
    let mut by_key: BTreeMap<(u16, u32), ListeningPort> = BTreeMap::new();

    for item in raw {
        let own_cwd = cwd_map.get(&item.pid).cloned();
        let mut matched_worktree = own_cwd
            .as_deref()
            .and_then(|c| attribute_path_to_worktree(c, normalized_worktrees));

        // Walk parent PID chain if the process's own CWD didn't match.
        if matched_worktree.is_none() && !normalized_worktrees.is_empty() {
            let mut cur = item.pid;
            for _ in 0..MAX_ANCESTRY_DEPTH {
                match ppid_map.get(&cur).copied() {
                    Some(ppid) if ppid > 1 && ppid != cur => {
                        if let Some(parent_cwd) = cwd_map.get(&ppid) {
                            if let Some(wt) =
                                attribute_path_to_worktree(parent_cwd, normalized_worktrees)
                            {
                                matched_worktree = Some(wt);
                                break;
                            }
                        }
                        cur = ppid;
                    }
                    _ => break,
                }
            }
        }

        let protocol = guess_protocol(item.port);
        let url = format_port_url(&protocol, item.port);

        by_key
            .entry((item.port, item.pid))
            .or_insert(ListeningPort {
                port: item.port,
                pid: item.pid,
                process_name: item.process_name.clone(),
                cwd: own_cwd,
                worktree_path: matched_worktree,
                url,
                protocol,
            });
    }

    by_key.into_values().collect()
}

// ============================================================================
// OS-Specific Collectors
// ============================================================================

fn collect_raw_listeners() -> Vec<RawListener> {
    #[cfg(unix)]
    {
        let output = quiet_command("lsof")
            .args(["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"])
            .output();
        match output {
            Ok(out) if out.status.success() || !out.stdout.is_empty() => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                parse_lsof_field_output(&stdout)
            }
            _ => Vec::new(),
        }
    }

    #[cfg(not(unix))]
    {
        Vec::new()
    }
}

fn resolve_process_cwds(pids: &[u32]) -> HashMap<u32, String> {
    if pids.is_empty() {
        return HashMap::new();
    }

    #[cfg(target_os = "linux")]
    {
        let mut map = HashMap::new();
        for &pid in pids {
            if let Ok(path) = std::fs::read_link(format!("/proc/{pid}/cwd")) {
                map.insert(pid, path.to_string_lossy().to_string());
            }
        }
        return map;
    }

    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let pid_arg = pids
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let output = quiet_command("lsof")
            .args(["-a", "-p", &pid_arg, "-d", "cwd", "-Fn"])
            .output();
        match output {
            Ok(out) if !out.stdout.is_empty() => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                parse_lsof_cwd_output(&stdout)
            }
            _ => HashMap::new(),
        }
    }

    #[cfg(not(unix))]
    {
        HashMap::new()
    }
}

fn resolve_process_parents() -> HashMap<u32, u32> {
    #[cfg(unix)]
    {
        let output = quiet_command("ps")
            .args(["-ax", "-o", "pid=,ppid="])
            .output();
        match output {
            Ok(out) if out.status.success() => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                parse_ps_parents(&stdout)
            }
            _ => HashMap::new(),
        }
    }

    #[cfg(not(unix))]
    {
        HashMap::new()
    }
}

#[cfg(unix)]
fn verify_unix_process_owner(pid: u32) -> Result<(), String> {
    let output = quiet_command("ps")
        .args(["-o", "uid=", "-p", &pid.to_string()])
        .output()
        .map_err(|e| format!("Failed to inspect process owner for PID {pid}: {e}"))?;
    if !output.status.success() {
        return Err(format!("Process {pid} no longer exists"));
    }
    let uid_str = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let proc_uid = uid_str
        .parse::<u32>()
        .map_err(|_| format!("Unable to parse UID '{uid_str}' for PID {pid}"))?;
    // SAFETY: `geteuid` has no preconditions and always succeeds.
    let my_uid = unsafe { libc::geteuid() };
    if proc_uid != my_uid {
        return Err(format!(
            "Refusing to kill PID {pid}: owned by UID {proc_uid}, current user is UID {my_uid}"
        ));
    }
    Ok(())
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn parses_lsof_field_output_and_deduplicates() {
        let sample = "\
p1234
cnode
n127.0.0.1:3000
n[::1]:3000
n*:5173
p5678
cpostgres
n192.168.1.10:5432
n127.0.0.1:5432
n127.0.0.1:5432->127.0.0.1:55555
";
        let listeners = parse_lsof_field_output(sample);
        assert_eq!(listeners.len(), 3);
        assert_eq!(listeners[0].pid, 1234);
        assert_eq!(listeners[0].process_name, "node");
        assert_eq!(listeners[0].port, 3000);
        assert_eq!(listeners[1].port, 5173);
        assert_eq!(listeners[2].pid, 5678);
        assert_eq!(listeners[2].port, 5432);
    }

    #[test]
    fn parses_lsof_table_output() {
        let sample = "\
COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME
vite     4321   qs   21u  IPv4 0x1234      0t0  TCP 127.0.0.1:5173 (LISTEN)
cargo    9999   qs   10u  IPv6 0x5678      0t0  TCP [::1]:8080 (LISTEN)
";
        let listeners = parse_lsof_table_output(sample);
        assert_eq!(listeners.len(), 2);
        assert_eq!(listeners[0].pid, 4321);
        assert_eq!(listeners[0].port, 5173);
        assert_eq!(listeners[1].pid, 9999);
        assert_eq!(listeners[1].port, 8080);
    }

    #[test]
    fn attributes_longest_worktree_prefix_and_walks_parent_ancestry() {
        let root = "/tmp/repo";
        let wt = "/tmp/repo/.se-manager/worktrees/feat-auth";
        let normalized = normalize_worktree_paths(&[root.to_string(), wt.to_string()]);

        let raw = vec![
            RawListener {
                pid: 100,
                process_name: "vite".to_string(),
                port: 5173,
                host: "127.0.0.1".to_string(),
            },
            RawListener {
                pid: 200,
                process_name: "node".to_string(),
                port: 3000,
                host: "127.0.0.1".to_string(),
            },
        ];

        let mut cwd_map = HashMap::new();
        cwd_map.insert(100, format!("{wt}/apps/web"));
        cwd_map.insert(200, "/".to_string()); // child detached cwd
        cwd_map.insert(150, wt.to_string()); // parent sits in worktree

        let mut ppid_map = HashMap::new();
        ppid_map.insert(200, 150);
        ppid_map.insert(150, 1);

        let ports = assemble_listening_ports(&raw, &cwd_map, &ppid_map, &normalized);
        assert_eq!(ports.len(), 2);
        assert_eq!(ports[0].port, 3000);
        assert_eq!(ports[0].worktree_path.as_deref(), Some(wt));
        assert_eq!(ports[1].port, 5173);
        assert_eq!(ports[1].worktree_path.as_deref(), Some(wt));
        assert_eq!(ports[1].url, "http://localhost:5173");
    }

    #[test]
    fn parses_lsof_cwd_and_ps_parents() {
        let cwd_out = "p100\nn/Users/dev/project\np200\nn/Users/dev/other\n";
        let cwds = parse_lsof_cwd_output(cwd_out);
        assert_eq!(
            cwds.get(&100).map(String::as_str),
            Some("/Users/dev/project")
        );
        assert_eq!(cwds.get(&200).map(String::as_str), Some("/Users/dev/other"));

        let ps_out = "  100    50\n  200   100\n";
        let parents = parse_ps_parents(ps_out);
        assert_eq!(parents.get(&100), Some(&50));
        assert_eq!(parents.get(&200), Some(&100));
    }

    #[test]
    fn kill_port_rejects_protected_or_unverified_pids() {
        assert!(kill_port(0, 3000).is_err());
        assert!(kill_port(1, 3000).is_err());
        assert!(kill_port(std::process::id(), 3000).is_err());
        assert!(kill_port(999_999, 65000).is_err());
    }

    #[test]
    fn probe_port_url_detects_local_http_server() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();

        let handle = std::thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 256];
                let _ = sock.read(&mut buf);
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
            }
        });

        let probe = probe_port_url(port);
        handle.join().unwrap();

        assert!(probe.reachable);
        assert_eq!(probe.protocol, "http");
        assert_eq!(probe.http_status, Some(200));
        assert_eq!(probe.url, format!("http://localhost:{port}"));
    }

    #[test]
    fn parse_http_status_line_handles_valid_and_invalid_inputs() {
        assert_eq!(parse_http_status_line(b"HTTP/1.1 200 OK\r\n"), Some(200));
        assert_eq!(
            parse_http_status_line(b"HTTP/1.0 404 Not Found\r\n"),
            Some(404)
        );
        assert_eq!(parse_http_status_line(b"SSH-2.0-OpenSSH\r\n"), None);
    }
}
