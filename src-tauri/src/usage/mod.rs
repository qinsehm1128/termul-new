//! Incremental Claude Code & Codex JSONL usage scanner (P1-6).
//!
//! Walks `~/.claude/projects/**/*.jsonl` and `~/.codex/sessions/**/*.jsonl`,
//! persisting a per-file resume cursor `(path, inode, size, mtime_ms, byte_offset)`
//! alongside per-file token/cost aggregates so repeated scans are O(delta):
//! - Unchanged files (`inode`, `size`, `mtime_ms` match and `byte_offset == size`)
//!   are skipped with a single `stat()` without reopening.
//! - Appended files seek directly to `byte_offset` and parse only newly appended
//!   complete `\n`-terminated lines (partial trailing lines are left for the
//!   next scan).
//! - Rotated or truncated files (`inode` changed or `size < byte_offset`) reset
//!   cleanly to offset 0 and recompute their bucket.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{File, Metadata};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Resume cursor persisted per JSONL transcript file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileCursor {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inode: Option<u64>,
    pub size: u64,
    pub mtime_ms: u64,
    pub byte_offset: u64,
}

/// Aggregated token & estimated USD cost counts.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub total_tokens: u64,
    pub estimated_cost_usd: f64,
    pub message_count: u64,
}

impl TokenUsage {
    pub fn add_assign(&mut self, other: &TokenUsage) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cache_read_tokens = self.cache_read_tokens.saturating_add(other.cache_read_tokens);
        self.cache_write_tokens = self
            .cache_write_tokens
            .saturating_add(other.cache_write_tokens);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
        self.estimated_cost_usd = round_usd(self.estimated_cost_usd + other.estimated_cost_usd);
        self.message_count = self.message_count.saturating_add(other.message_count);
    }

    fn record_event(
        &mut self,
        input: u64,
        output: u64,
        cache_read: u64,
        cache_write: u64,
        cost: f64,
    ) {
        self.input_tokens = self.input_tokens.saturating_add(input);
        self.output_tokens = self.output_tokens.saturating_add(output);
        self.cache_read_tokens = self.cache_read_tokens.saturating_add(cache_read);
        self.cache_write_tokens = self.cache_write_tokens.saturating_add(cache_write);
        self.total_tokens = self.total_tokens.saturating_add(
            input
                .saturating_add(output)
                .saturating_add(cache_read)
                .saturating_add(cache_write),
        );
        self.estimated_cost_usd = round_usd(self.estimated_cost_usd + cost);
        self.message_count = self.message_count.saturating_add(1);
    }
}

/// Daily bucket for one provider (`YYYY-MM-DD`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DailyUsageBucket {
    pub date: String,
    pub provider: String,
    pub usage: TokenUsage,
}

/// Project bucket for one provider.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUsageBucket {
    pub project_path: String,
    pub provider: String,
    pub usage: TokenUsage,
}

/// Full usage report produced by [`UsageScanner::scan`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageScanReport {
    pub totals: TokenUsage,
    pub by_provider: BTreeMap<String, TokenUsage>,
    pub daily: Vec<DailyUsageBucket>,
    pub by_project: Vec<ProjectUsageBucket>,
    pub files_scanned: usize,
    pub files_skipped_unchanged: usize,
    pub bytes_read: u64,
    pub scanned_at: String,
}

/// Persisted per-file state (cursor + incremental buckets so file truncation/
/// deletion stays exact without rescanning untouched files).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedFileEntry {
    provider: String,
    cursor: FileCursor,
    #[serde(default)]
    project_hint: Option<String>,
    #[serde(default)]
    model_hint: Option<String>,
    #[serde(default)]
    totals: TokenUsage,
    /// Map of `YYYY-MM-DD` -> TokenUsage for this file.
    #[serde(default)]
    daily: BTreeMap<String, TokenUsage>,
    /// Map of `project_path` -> TokenUsage for this file.
    #[serde(default)]
    by_project: BTreeMap<String, TokenUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageCacheFile {
    #[serde(default = "default_schema_version")]
    schema_version: u32,
    #[serde(default)]
    files: HashMap<String, CachedFileEntry>,
}

fn default_schema_version() -> u32 {
    1
}

/// Scan configuration (source roots + optional date filter).
#[derive(Debug, Clone)]
pub struct UsageScanner {
    cache_path: PathBuf,
    claude_projects_root: PathBuf,
    codex_sessions_root: PathBuf,
}

impl UsageScanner {
    /// Construct a scanner with explicit roots and cache file path (ideal for tests).
    pub fn new(
        cache_path: PathBuf,
        claude_projects_root: PathBuf,
        codex_sessions_root: PathBuf,
    ) -> Self {
        Self {
            cache_path,
            claude_projects_root,
            codex_sessions_root,
        }
    }

    /// Construct a scanner rooted at `$HOME/.claude/projects`,
    /// `$HOME/.codex/sessions`, and `<app_data_dir>/usage-scanner-cache.json`.
    pub fn with_data_dir(app_data_dir: &Path) -> Self {
        let home = home_dir();
        let claude_root = std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".claude"))
            .join("projects");
        let codex_root = std::env::var_os("CODEX_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".codex"))
            .join("sessions");
        Self::new(
            app_data_dir.join("usage-scanner-cache.json"),
            claude_root,
            codex_root,
        )
    }

    /// Default scanner backed by `$HOME/<workspace_dir>/usage-scanner-cache.json`.
    /// Call on the request thread if relying on `brand::canonical()`.
    pub fn default_scanner() -> Self {
        let workspace_dir = crate::brand::canonical().workspace_dir;
        let data_dir = home_dir().join(workspace_dir);
        Self::with_data_dir(&data_dir)
    }

    /// Run an incremental scan across Claude and Codex transcripts, persisting
    /// updated resume cursors and returning aggregated daily + per-project usage.
    ///
    /// If `since_date` (`YYYY-MM-DD`) is provided, daily buckets earlier than
    /// `since_date` are filtered from the returned `daily` slice (persisted
    /// cache retains full accuracy).
    pub fn scan(&self, since_date: Option<&str>) -> Result<UsageScanReport, String> {
        let mut cache = self.load_cache();
        let mut live_paths = HashSet::new();
        let mut files_scanned = 0usize;
        let mut files_skipped_unchanged = 0usize;
        let mut bytes_read = 0u64;

        let sources = [
            ("claude", self.claude_projects_root.as_path()),
            ("codex", self.codex_sessions_root.as_path()),
        ];

        for (provider, root) in sources {
            if !root.exists() {
                continue;
            }
            let jsonl_files = collect_jsonl_files(root);
            for path in jsonl_files {
                let path_str = path.to_string_lossy().to_string();
                live_paths.insert(path_str.clone());

                let Ok(meta) = std::fs::metadata(&path) else {
                    continue;
                };
                let size = meta.len();
                let mtime_ms = metadata_mtime_ms(&meta);
                let inode = metadata_inode(&meta);

                let existing = cache.files.get(&path_str);
                let unchanged = existing.is_some_and(|e| {
                    e.cursor.size == size
                        && e.cursor.mtime_ms == mtime_ms
                        && e.cursor.inode == inode
                        && e.cursor.byte_offset == size
                });

                if unchanged {
                    files_skipped_unchanged += 1;
                    continue;
                }

                // Determine whether we can resume from `byte_offset` or must rescan from 0.
                let can_resume = existing.is_some_and(|e| {
                    e.cursor.inode == inode && e.cursor.byte_offset <= size
                });

                let mut entry = if can_resume {
                    existing.unwrap().clone()
                } else {
                    CachedFileEntry {
                        provider: provider.to_string(),
                        cursor: FileCursor {
                            path: path_str.clone(),
                            inode,
                            size,
                            mtime_ms,
                            byte_offset: 0,
                        },
                        project_hint: infer_project_hint(provider, &path),
                        model_hint: None,
                        totals: TokenUsage::default(),
                        daily: BTreeMap::new(),
                        by_project: BTreeMap::new(),
                    }
                };

                let delta_bytes = scan_file_delta(&path, &mut entry)?;
                bytes_read = bytes_read.saturating_add(delta_bytes);
                entry.cursor.inode = inode;
                entry.cursor.size = size;
                entry.cursor.mtime_ms = mtime_ms;
                cache.files.insert(path_str, entry);
                files_scanned += 1;
            }
        }

        // Prune deleted files from cache so totals stay accurate.
        cache.files.retain(|path, _| live_paths.contains(path));

        self.save_cache(&cache)?;

        Ok(build_report(
            &cache,
            since_date,
            files_scanned,
            files_skipped_unchanged,
            bytes_read,
        ))
    }

    fn load_cache(&self) -> UsageCacheFile {
        match std::fs::read_to_string(&self.cache_path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
            Err(_) => UsageCacheFile::default(),
        }
    }

    fn save_cache(&self, cache: &UsageCacheFile) -> Result<(), String> {
        if let Some(parent) = self.cache_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create usage cache dir: {e}"))?;
        }
        let body = serde_json::to_string(cache)
            .map_err(|e| format!("Failed to serialize usage cache: {e}"))?;
        let tmp = self.cache_path.with_extension("json.tmp");
        std::fs::write(&tmp, body).map_err(|e| format!("Failed to write usage cache: {e}"))?;
        std::fs::rename(&tmp, &self.cache_path)
            .map_err(|e| format!("Failed to commit usage cache: {e}"))?;
        Ok(())
    }
}

/// Estimate USD cost for a single usage record based on model family pricing
/// (per 1M tokens).
pub fn estimate_usd_cost(
    provider: &str,
    model: Option<&str>,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
) -> f64 {
    let m = model.unwrap_or("").to_ascii_lowercase();
    // (input, output, cache_read, cache_write) in USD per 1M tokens.
    let (in_rate, out_rate, cr_rate, cw_rate) = if m.contains("opus") {
        (15.0, 75.0, 1.5, 18.75)
    } else if m.contains("haiku") {
        (0.8, 4.0, 0.08, 1.0)
    } else if m.contains("sonnet") || provider == "claude" {
        (3.0, 15.0, 0.3, 3.75)
    } else if m.contains("o3") && !m.contains("mini") {
        (2.0, 8.0, 0.5, 2.0)
    } else if m.contains("mini") {
        (0.4, 1.6, 0.1, 0.4)
    } else if m.contains("gpt-5") || m.contains("codex") || provider == "codex" {
        (1.5, 6.0, 0.15, 1.5)
    } else {
        (2.0, 8.0, 0.2, 2.0)
    };

    let cost = (input_tokens as f64 * in_rate
        + output_tokens as f64 * out_rate
        + cache_read_tokens as f64 * cr_rate
        + cache_write_tokens as f64 * cw_rate)
        / 1_000_000.0;
    round_usd(cost)
}

// ============================================================================
// Delta Parsing
// ============================================================================

struct ParsedUsageLine {
    date: String,
    project: Option<String>,
    model: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
}

fn scan_file_delta(path: &Path, entry: &mut CachedFileEntry) -> Result<u64, String> {
    let mut file =
        File::open(path).map_err(|e| format!("Failed to open {}: {e}", path.display()))?;
    let start_offset = entry.cursor.byte_offset;
    file.seek(SeekFrom::Start(start_offset))
        .map_err(|e| format!("Failed to seek {}: {e}", path.display()))?;

    let mut reader = BufReader::new(file);
    let mut current_offset = start_offset;
    let mut line_buf = String::new();

    loop {
        line_buf.clear();
        let n = reader
            .read_line(&mut line_buf)
            .map_err(|e| format!("Failed reading {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        // Only consume complete newline-terminated lines so an in-progress
        // write by a running agent is not dropped or misparsed.
        if !line_buf.ends_with('\n') {
            break;
        }
        current_offset = current_offset.saturating_add(n as u64);

        let trimmed = line_buf.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        // Track session-level cwd/model hints from context records.
        if let Some(cwd) = extract_cwd_hint(&val) {
            entry.project_hint = Some(cwd);
        }
        if let Some(model) = extract_model_hint(&val) {
            entry.model_hint = Some(model);
        }

        if let Some(parsed) = parse_usage_record(&entry.provider, &val) {
            let model = parsed.model.as_deref().or(entry.model_hint.as_deref());
            let project = parsed
                .project
                .or_else(|| entry.project_hint.clone())
                .unwrap_or_else(|| "unknown".to_string());
            let cost = estimate_usd_cost(
                &entry.provider,
                model,
                parsed.input_tokens,
                parsed.output_tokens,
                parsed.cache_read_tokens,
                parsed.cache_write_tokens,
            );

            entry.totals.record_event(
                parsed.input_tokens,
                parsed.output_tokens,
                parsed.cache_read_tokens,
                parsed.cache_write_tokens,
                cost,
            );
            entry.daily.entry(parsed.date).or_default().record_event(
                parsed.input_tokens,
                parsed.output_tokens,
                parsed.cache_read_tokens,
                parsed.cache_write_tokens,
                cost,
            );
            entry.by_project.entry(project).or_default().record_event(
                parsed.input_tokens,
                parsed.output_tokens,
                parsed.cache_read_tokens,
                parsed.cache_write_tokens,
                cost,
            );
        }
    }

    let delta = current_offset.saturating_sub(start_offset);
    entry.cursor.byte_offset = current_offset;
    Ok(delta)
}

fn parse_usage_record(provider: &str, val: &Value) -> Option<ParsedUsageLine> {
    if provider == "claude" {
        parse_claude_line(val)
    } else {
        parse_codex_line(val)
    }
}

fn parse_claude_line(val: &Value) -> Option<ParsedUsageLine> {
    let usage = val
        .pointer("/message/usage")
        .or_else(|| val.get("usage"))?;
    let input = json_u64(usage, "input_tokens");
    let output = json_u64(usage, "output_tokens");
    let cache_read = json_u64(usage, "cache_read_input_tokens");
    let cache_write = json_u64(usage, "cache_creation_input_tokens");
    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }

    let date = extract_date_string(val);
    let project = extract_cwd_hint(val);
    let model = val
        .pointer("/message/model")
        .and_then(Value::as_str)
        .or_else(|| val.get("model").and_then(Value::as_str))
        .map(String::from);

    Some(ParsedUsageLine {
        date,
        project,
        model,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
    })
}

fn parse_codex_line(val: &Value) -> Option<ParsedUsageLine> {
    // Format 1: event_msg with payload.type == "token_count"
    let usage_obj = if val.pointer("/payload/type").and_then(Value::as_str) == Some("token_count") {
        val.pointer("/payload/info/last_token_usage")
            .or_else(|| val.pointer("/payload/info/total_token_usage"))
    } else {
        // Format 2: direct usage object on response/turn record
        val.get("usage").or_else(|| val.pointer("/payload/usage"))
    }?;

    let raw_input = json_u64(usage_obj, "input_tokens");
    let cached = json_u64(usage_obj, "cached_input_tokens")
        .max(json_u64(usage_obj, "cache_read_input_tokens"));
    let input = raw_input.saturating_sub(cached);
    let output = json_u64(usage_obj, "output_tokens")
        .saturating_add(json_u64(usage_obj, "reasoning_output_tokens"));
    let cache_write = json_u64(usage_obj, "cache_creation_input_tokens");

    if input == 0 && output == 0 && cached == 0 && cache_write == 0 {
        return None;
    }

    let date = extract_date_string(val);
    let project = extract_cwd_hint(val);
    let model = extract_model_hint(val);

    Some(ParsedUsageLine {
        date,
        project,
        model,
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cached,
        cache_write_tokens: cache_write,
    })
}

fn extract_cwd_hint(val: &Value) -> Option<String> {
    val.get("cwd")
        .or_else(|| val.pointer("/payload/cwd"))
        .or_else(|| val.pointer("/project"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
}

fn extract_model_hint(val: &Value) -> Option<String> {
    val.pointer("/message/model")
        .or_else(|| val.pointer("/payload/model"))
        .or_else(|| val.get("model"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
}

fn extract_date_string(val: &Value) -> String {
    let ts = val
        .get("timestamp")
        .or_else(|| val.pointer("/payload/timestamp"))
        .and_then(Value::as_str);

    if let Some(raw) = ts {
        if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
            return dt.with_timezone(&Utc).format("%Y-%m-%d").to_string();
        }
        if raw.len() >= 10 && raw.as_bytes()[4] == b'-' && raw.as_bytes()[7] == b'-' {
            return raw[..10].to_string();
        }
    }
    Utc::now().format("%Y-%m-%d").to_string()
}

fn json_u64(obj: &Value, key: &str) -> u64 {
    obj.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn infer_project_hint(provider: &str, path: &Path) -> Option<String> {
    if provider == "claude" {
        // ~/.claude/projects/<encoded-dir>/<session>.jsonl
        path.parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .map(|s| s.to_string())
    } else {
        None
    }
}

fn build_report(
    cache: &UsageCacheFile,
    since_date: Option<&str>,
    files_scanned: usize,
    files_skipped_unchanged: usize,
    bytes_read: u64,
) -> UsageScanReport {
    let mut totals = TokenUsage::default();
    let mut by_provider: BTreeMap<String, TokenUsage> = BTreeMap::new();
    let mut daily_map: BTreeMap<(String, String), TokenUsage> = BTreeMap::new();
    let mut project_map: BTreeMap<(String, String), TokenUsage> = BTreeMap::new();

    for entry in cache.files.values() {
        totals.add_assign(&entry.totals);
        by_provider
            .entry(entry.provider.clone())
            .or_default()
            .add_assign(&entry.totals);

        for (date, u) in &entry.daily {
            if let Some(since) = since_date {
                if date.as_str() < since {
                    continue;
                }
            }
            daily_map
                .entry((date.clone(), entry.provider.clone()))
                .or_default()
                .add_assign(u);
        }

        for (proj, u) in &entry.by_project {
            project_map
                .entry((proj.clone(), entry.provider.clone()))
                .or_default()
                .add_assign(u);
        }
    }

    let daily = daily_map
        .into_iter()
        .map(|((date, provider), usage)| DailyUsageBucket {
            date,
            provider,
            usage,
        })
        .collect();

    let mut by_project: Vec<ProjectUsageBucket> = project_map
        .into_iter()
        .map(|((project_path, provider), usage)| ProjectUsageBucket {
            project_path,
            provider,
            usage,
        })
        .collect();
    by_project.sort_by_key(|a| std::cmp::Reverse(a.usage.total_tokens));

    UsageScanReport {
        totals,
        by_provider,
        daily,
        by_project,
        files_scanned,
        files_skipped_unchanged,
        bytes_read,
        scanned_at: Utc::now().to_rfc3339(),
    }
}

fn collect_jsonl_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                stack.push(path);
            } else if ft.is_file()
                && path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"))
            {
                out.push(path);
            }
        }
    }
    out.sort();
    out
}

fn metadata_mtime_ms(meta: &Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn metadata_inode(meta: &Metadata) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(meta.ino())
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

fn round_usd(v: f64) -> f64 {
    (v * 1_000_000.0).round() / 1_000_000.0
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn incremental_scan_is_o_delta_and_handles_append_and_partial_lines() {
        let dir = tempfile::tempdir().unwrap();
        let claude_root = dir.path().join("claude/projects/my-proj");
        let codex_root = dir.path().join("codex/sessions/2026/12");
        std::fs::create_dir_all(&claude_root).unwrap();
        std::fs::create_dir_all(&codex_root).unwrap();

        let claude_file = claude_root.join("sess-1.jsonl");
        let line1 = r#"{"type":"assistant","timestamp":"2026-12-06T10:00:00Z","cwd":"/repo/app","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":1000,"output_tokens":500,"cache_read_input_tokens":200,"cache_creation_input_tokens":100}}}"#;
        std::fs::write(&claude_file, format!("{line1}\n")).unwrap();

        let codex_file = codex_root.join("rollout-1.jsonl");
        let codex_ctx = r#"{"timestamp":"2026-12-06T11:00:00Z","type":"turn_context","payload":{"cwd":"/repo/api","model":"gpt-5-codex"}}"#;
        let codex_tok = r#"{"timestamp":"2026-12-06T11:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":2000,"cached_input_tokens":400,"output_tokens":300,"reasoning_output_tokens":100}}}}"#;
        std::fs::write(&codex_file, format!("{codex_ctx}\n{codex_tok}\n")).unwrap();

        let scanner = UsageScanner::new(
            dir.path().join("cache.json"),
            dir.path().join("claude/projects"),
            dir.path().join("codex/sessions"),
        );

        // First scan reads both files completely.
        let r1 = scanner.scan(None).expect("first scan");
        assert_eq!(r1.files_scanned, 2);
        assert_eq!(r1.files_skipped_unchanged, 0);
        assert!(r1.bytes_read > 0);
        assert_eq!(r1.totals.input_tokens, 1000 + 1600);
        assert_eq!(r1.totals.output_tokens, 500 + 400);
        assert_eq!(r1.totals.cache_read_tokens, 200 + 400);
        assert_eq!(r1.totals.cache_write_tokens, 100);
        assert_eq!(r1.by_project.len(), 2);
        assert!(r1.totals.estimated_cost_usd > 0.0);

        // Second scan with no changes skips both files (0 bytes read!).
        let r2 = scanner.scan(None).expect("second scan");
        assert_eq!(r2.files_scanned, 0);
        assert_eq!(r2.files_skipped_unchanged, 2);
        assert_eq!(r2.bytes_read, 0);
        assert_eq!(r2.totals, r1.totals);

        // Append one complete line + one partial line (no trailing newline) to claude file.
        let line2 = r#"{"type":"assistant","timestamp":"2026-12-06T12:00:00Z","cwd":"/repo/app","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":500,"output_tokens":250,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let partial = r#"{"type":"assistant","timestamp":"2026-12-06T12:05:00Z","cwd":"/repo/app","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":999"#;
        {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&claude_file)
                .unwrap();
            write!(f, "{line2}\n{partial}").unwrap();
        }

        let r3 = scanner.scan(None).expect("delta scan");
        assert_eq!(r3.files_scanned, 1);
        assert_eq!(r3.files_skipped_unchanged, 1);
        assert_eq!(r3.bytes_read, (line2.len() + 1) as u64);
        assert_eq!(r3.totals.input_tokens, 1000 + 1600 + 500);
        assert_eq!(r3.totals.output_tokens, 500 + 400 + 250);

        // Finish writing the partial line and verify it is picked up cleanly!
        {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&claude_file)
                .unwrap();
            f.write_all(b",\"output_tokens\":1}}}\n").unwrap();
        }
        let r4 = scanner.scan(None).expect("partial completion scan");
        assert_eq!(r4.totals.input_tokens, 1000 + 1600 + 500 + 999);
        assert_eq!(r4.totals.output_tokens, 500 + 400 + 250 + 1);
    }

    #[test]
    fn handles_file_truncation_and_deletion_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let claude_root = dir.path().join("claude/projects/p1");
        std::fs::create_dir_all(&claude_root).unwrap();

        let file = claude_root.join("s.jsonl");
        let line = r#"{"timestamp":"2026-12-05T10:00:00Z","cwd":"/p1","message":{"model":"claude-haiku-4-5","usage":{"input_tokens":5000,"output_tokens":1000}}}"#;
        std::fs::write(&file, format!("{line}\n{line}\n")).unwrap();

        let scanner = UsageScanner::new(
            dir.path().join("cache.json"),
            dir.path().join("claude/projects"),
            dir.path().join("codex/sessions"),
        );

        let r1 = scanner.scan(None).unwrap();
        assert_eq!(r1.totals.input_tokens, 10_000);

        // Truncate file to 1 line
        std::fs::write(&file, format!("{line}\n")).unwrap();
        let r2 = scanner.scan(None).unwrap();
        assert_eq!(r2.totals.input_tokens, 5_000);

        // Delete file -> totals return to 0
        std::fs::remove_file(&file).unwrap();
        let r3 = scanner.scan(None).unwrap();
        assert_eq!(r3.totals.input_tokens, 0);
        assert!(r3.by_project.is_empty());
    }
}
