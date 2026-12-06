//! Lightweight `gh` CLI GitHub bridge + multi-tracker work-item URL parser (P2-4).
//!
//! - Parses GitHub, GitLab, Linear, and Jira URLs into clean branch & worktree names.
//! - Uses local `gh` CLI for issue/PR metadata, current-branch PR + CI check summary,
//!   and PR auto-merge toggling (`gh pr merge --auto --squash` with merge-queue fallback).
//! - Always degrades gracefully when `gh` is not installed or not authenticated.

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

const GH_TIMEOUT: Duration = Duration::from_secs(10);

/// Work-item tracker parsed from a pasted URL.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WorkItemProvider {
    Github,
    Gitlab,
    Linear,
    Jira,
}

/// Kind of work item parsed from a URL.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum WorkItemKind {
    Issue,
    PullRequest,
    MergeRequest,
}

/// Structured result of [`parse_work_item_url`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedWorkItem {
    pub provider: WorkItemProvider,
    pub kind: WorkItemKind,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title_slug: Option<String>,
    pub suggested_branch: String,
    pub suggested_worktree: String,
    pub url: String,
}

/// Availability & login status of the local `gh` CLI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GhAvailability {
    pub installed: bool,
    pub authenticated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Metadata fetched from GitHub via `gh issue view` / `gh pr view`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemMetadata {
    pub provider: WorkItemProvider,
    pub kind: WorkItemKind,
    pub id: String,
    pub title: String,
    pub state: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    pub suggested_branch: String,
    pub suggested_worktree: String,
    #[serde(default)]
    pub labels: Vec<String>,
    pub is_draft: bool,
}

/// Summarized CI check rollup for a PR.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CiCheckSummary {
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    pub pending: usize,
    /// `"success"`, `"failure"`, `"pending"`, or `"none"`.
    pub conclusion: String,
}

/// Status of the PR associated with a branch.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchPrStatus {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    pub is_draft: bool,
    pub head_branch: String,
    pub base_branch: String,
    pub mergeable: String,
    pub merge_state_status: String,
    pub auto_merge_enabled: bool,
    pub ci: CiCheckSummary,
}

/// Result of toggling PR auto-merge.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutoMergeResult {
    pub enabled: bool,
    pub used_merge_queue_fallback: bool,
    pub message: String,
}

/// Response envelope that cleanly represents `gh` unavailability vs errors.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GhBridgeResponse<T> {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

// ============================================================================
// Multi-Tracker Work-Item URL Parser
// ============================================================================

/// Parse a GitHub, GitLab, Linear, or Jira work-item URL into smart branch and
/// worktree names.
pub fn parse_work_item_url(raw: &str) -> Option<ParsedWorkItem> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    let segments: Vec<&str> = parsed
        .path_segments()
        .map(|s| s.filter(|seg| !seg.is_empty()).collect())
        .unwrap_or_default();

    // 1. GitHub: /<owner>/<repo>/issues/<num> or /<owner>/<repo>/pull/<num>
    if (host == "github.com" || host.ends_with(".github.com")) && segments.len() >= 4 {
        let repo = format!("{}/{}", segments[0], segments[1]);
        let num = segments[3];
        if num.chars().all(|c| c.is_ascii_digit()) {
            match segments[2] {
                "issues" => {
                    let branch = suggest_branch_name("gh", num, None);
                    return Some(ParsedWorkItem {
                        provider: WorkItemProvider::Github,
                        kind: WorkItemKind::Issue,
                        id: num.to_string(),
                        repo: Some(repo),
                        title_slug: None,
                        suggested_worktree: branch.clone(),
                        suggested_branch: branch,
                        url: trimmed.to_string(),
                    });
                }
                "pull" => {
                    let branch = suggest_branch_name("pr", num, None);
                    return Some(ParsedWorkItem {
                        provider: WorkItemProvider::Github,
                        kind: WorkItemKind::PullRequest,
                        id: num.to_string(),
                        repo: Some(repo),
                        title_slug: None,
                        suggested_worktree: branch.clone(),
                        suggested_branch: branch,
                        url: trimmed.to_string(),
                    });
                }
                _ => {}
            }
        }
    }

    // 2. GitLab: /<group...>/<project>/-/issues/<num> or /-/merge_requests/<num>
    if host.contains("gitlab") || segments.contains(&"-") {
        if let Some(dash_idx) = segments.iter().position(|&s| s == "-") {
            if dash_idx >= 2 && segments.len() >= dash_idx + 3 {
                let repo = segments[..dash_idx].join("/");
                let kind_seg = segments[dash_idx + 1];
                let num = segments[dash_idx + 2];
                if num.chars().all(|c| c.is_ascii_digit()) {
                    let (kind, prefix) = match kind_seg {
                        "issues" => (WorkItemKind::Issue, "gl"),
                        "merge_requests" => (WorkItemKind::MergeRequest, "mr"),
                        _ => return None,
                    };
                    let branch = suggest_branch_name(prefix, num, None);
                    return Some(ParsedWorkItem {
                        provider: WorkItemProvider::Gitlab,
                        kind,
                        id: num.to_string(),
                        repo: Some(repo),
                        title_slug: None,
                        suggested_worktree: branch.clone(),
                        suggested_branch: branch,
                        url: trimmed.to_string(),
                    });
                }
            }
        }
    }

    // 3. Linear: https://linear.app/<workspace>/issue/<TEAM-123>[/<slug>]
    if host == "linear.app" || host.ends_with(".linear.app") {
        if let Some(issue_idx) = segments.iter().position(|&s| s == "issue") {
            if let Some(id_seg) = segments.get(issue_idx + 1) {
                if looks_like_ticket_key(id_seg) {
                    let title_slug = segments
                        .get(issue_idx + 2)
                        .map(|s| slugify(s, 40))
                        .filter(|s| !s.is_empty());
                    let branch = suggest_branch_name("", id_seg, title_slug.as_deref());
                    return Some(ParsedWorkItem {
                        provider: WorkItemProvider::Linear,
                        kind: WorkItemKind::Issue,
                        id: (*id_seg).to_string(),
                        repo: segments.first().map(|s| (*s).to_string()),
                        title_slug,
                        suggested_worktree: branch.clone(),
                        suggested_branch: branch,
                        url: trimmed.to_string(),
                    });
                }
            }
        }
    }

    // 4. Jira: https://<org>.atlassian.net/browse/<PROJ-123> (or self-hosted /browse/<KEY>)
    if let Some(browse_idx) = segments.iter().position(|&s| s == "browse") {
        if let Some(key) = segments.get(browse_idx + 1) {
            if looks_like_ticket_key(key) {
                let branch = suggest_branch_name("", key, None);
                return Some(ParsedWorkItem {
                    provider: WorkItemProvider::Jira,
                    kind: WorkItemKind::Issue,
                    id: (*key).to_string(),
                    repo: None,
                    title_slug: None,
                    suggested_worktree: branch.clone(),
                    suggested_branch: branch,
                    url: trimmed.to_string(),
                });
            }
        }
    }

    None
}

/// Build a safe, lowercase kebab-case git branch / worktree name from an
/// optional prefix, item ID, and optional title.
pub fn suggest_branch_name(prefix: &str, id: &str, title: Option<&str>) -> String {
    let clean_id = slugify(id, 24);
    let base = if prefix.trim().is_empty() {
        clean_id
    } else {
        format!("{}-{clean_id}", slugify(prefix, 12))
    };

    match title.map(|t| slugify(t, 40)).filter(|s| !s.is_empty()) {
        Some(slug) => {
            let combined = format!("{base}-{slug}");
            if combined.len() <= 64 {
                combined
            } else {
                combined[..64].trim_end_matches('-').to_string()
            }
        }
        None => base,
    }
}

fn looks_like_ticket_key(s: &str) -> bool {
    let Some((prefix, num)) = s.split_once('-') else {
        return false;
    };
    !prefix.is_empty()
        && prefix.chars().all(|c| c.is_ascii_alphanumeric())
        && !num.is_empty()
        && num.chars().all(|c| c.is_ascii_digit())
}

fn slugify(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= max_len {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

// ============================================================================
// `gh` CLI Operations
// ============================================================================

/// Probe whether `gh` is installed and authenticated.
pub fn check_gh_availability() -> GhAvailability {
    let version = match run_gh(&["--version"], None) {
        Ok((true, stdout, _)) => stdout
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(String::from),
        _ => {
            return GhAvailability {
                installed: false,
                authenticated: false,
                version: None,
                reason: Some("gh CLI not found on PATH".to_string()),
            };
        }
    };

    match run_gh(&["auth", "status"], None) {
        Ok((true, _, _)) => GhAvailability {
            installed: true,
            authenticated: true,
            version,
            reason: None,
        },
        Ok((false, stdout, stderr)) => {
            let detail = first_non_empty(&stderr, &stdout)
                .unwrap_or("gh CLI is not authenticated; run `gh auth login`");
            GhAvailability {
                installed: true,
                authenticated: false,
                version,
                reason: Some(detail.to_string()),
            }
        }
        Err(err) => GhAvailability {
            installed: true,
            authenticated: false,
            version,
            reason: Some(err),
        },
    }
}

/// Fetch issue or PR metadata from GitHub via `gh`.
///
/// For non-GitHub URLs (GitLab / Linear / Jira), returns the locally parsed
/// branch/worktree suggestion gracefully without requiring `gh`.
pub fn fetch_work_item_metadata(
    url_or_ref: &str,
    cwd: Option<&str>,
) -> GhBridgeResponse<WorkItemMetadata> {
    let Some(parsed) = parse_work_item_url(url_or_ref) else {
        return GhBridgeResponse {
            available: true,
            data: None,
            reason: Some("Unrecognized work-item URL".to_string()),
        };
    };

    if parsed.provider != WorkItemProvider::Github {
        return GhBridgeResponse {
            available: true,
            data: Some(WorkItemMetadata {
                provider: parsed.provider,
                kind: parsed.kind,
                id: parsed.id.clone(),
                title: parsed
                    .title_slug
                    .clone()
                    .unwrap_or_else(|| parsed.id.clone()),
                state: "unknown".to_string(),
                url: parsed.url,
                branch: None,
                base_branch: None,
                suggested_branch: parsed.suggested_branch,
                suggested_worktree: parsed.suggested_worktree,
                labels: Vec::new(),
                is_draft: false,
            }),
            reason: None,
        };
    }

    let avail = check_gh_availability();
    if !avail.installed || !avail.authenticated {
        return GhBridgeResponse {
            available: false,
            data: None,
            reason: avail.reason,
        };
    }

    let mut args: Vec<String> = match parsed.kind {
        WorkItemKind::Issue => vec![
            "issue".into(),
            "view".into(),
            parsed.id.clone(),
            "--json".into(),
            "number,title,state,url,labels".into(),
        ],
        WorkItemKind::PullRequest | WorkItemKind::MergeRequest => vec![
            "pr".into(),
            "view".into(),
            parsed.id.clone(),
            "--json".into(),
            "number,title,state,url,headRefName,baseRefName,isDraft,labels".into(),
        ],
    };

    if let Some(ref repo) = parsed.repo {
        args.push("--repo".into());
        args.push(repo.clone());
    }

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match run_gh(&arg_refs, cwd) {
        Ok((true, stdout, _)) => match parse_gh_work_item_json(&stdout, &parsed) {
            Ok(meta) => GhBridgeResponse {
                available: true,
                data: Some(meta),
                reason: None,
            },
            Err(err) => GhBridgeResponse {
                available: true,
                data: None,
                reason: Some(err),
            },
        },
        Ok((false, stdout, stderr)) => GhBridgeResponse {
            available: true,
            data: None,
            reason: Some(
                first_non_empty(&stderr, &stdout)
                    .unwrap_or("gh command failed")
                    .to_string(),
            ),
        },
        Err(err) => GhBridgeResponse {
            available: false,
            data: None,
            reason: Some(err),
        },
    }
}

/// Fetch PR status and CI check rollup for the current (or specified) branch.
pub fn get_branch_pr_status(
    project_path: &str,
    branch: Option<&str>,
) -> GhBridgeResponse<Option<BranchPrStatus>> {
    let avail = check_gh_availability();
    if !avail.installed || !avail.authenticated {
        return GhBridgeResponse {
            available: false,
            data: None,
            reason: avail.reason,
        };
    }

    let mut args = vec!["pr", "view"];
    if let Some(b) = branch.filter(|s| !s.trim().is_empty()) {
        args.push(b);
    }
    args.extend([
        "--json",
        "number,title,url,state,isDraft,mergeable,mergeStateStatus,autoMergeRequest,headRefName,baseRefName,statusCheckRollup",
    ]);

    match run_gh(&args, Some(project_path)) {
        Ok((true, stdout, _)) => match parse_branch_pr_status_json(&stdout) {
            Ok(status) => GhBridgeResponse {
                available: true,
                data: Some(Some(status)),
                reason: None,
            },
            Err(err) => GhBridgeResponse {
                available: true,
                data: None,
                reason: Some(err),
            },
        },
        Ok((false, stdout, stderr)) => {
            let msg = format!("{stderr}\n{stdout}").to_ascii_lowercase();
            if msg.contains("no pull requests found") || msg.contains("could not find pull request")
            {
                GhBridgeResponse {
                    available: true,
                    data: Some(None),
                    reason: None,
                }
            } else {
                GhBridgeResponse {
                    available: true,
                    data: None,
                    reason: Some(
                        first_non_empty(&stderr, &stdout)
                            .unwrap_or("Failed to query PR status")
                            .to_string(),
                    ),
                }
            }
        }
        Err(err) => GhBridgeResponse {
            available: false,
            data: None,
            reason: Some(err),
        },
    }
}

/// Enable or disable PR auto-merge (`gh pr merge --auto --squash`), falling
/// back to plain `gh pr merge --auto` when the repository enforces a merge queue.
pub fn toggle_pr_auto_merge(
    project_path: &str,
    pr_number: Option<u64>,
    enable: bool,
    method: Option<&str>,
) -> GhBridgeResponse<AutoMergeResult> {
    let avail = check_gh_availability();
    if !avail.installed || !avail.authenticated {
        return GhBridgeResponse {
            available: false,
            data: None,
            reason: avail.reason,
        };
    }

    let num_str = pr_number.map(|n| n.to_string());
    if !enable {
        let mut args = vec!["pr", "merge"];
        if let Some(ref num) = num_str {
            args.push(num);
        }
        args.push("--disable-auto");

        return match run_gh(&args, Some(project_path)) {
            Ok((true, stdout, stderr)) => GhBridgeResponse {
                available: true,
                data: Some(AutoMergeResult {
                    enabled: false,
                    used_merge_queue_fallback: false,
                    message: first_non_empty(&stdout, &stderr)
                        .unwrap_or("Auto-merge disabled")
                        .to_string(),
                }),
                reason: None,
            },
            Ok((false, stdout, stderr)) => GhBridgeResponse {
                available: true,
                data: None,
                reason: Some(
                    first_non_empty(&stderr, &stdout)
                        .unwrap_or("Failed to disable auto-merge")
                        .to_string(),
                ),
            },
            Err(err) => GhBridgeResponse {
                available: false,
                data: None,
                reason: Some(err),
            },
        };
    }

    let method_flag = match method.unwrap_or("squash") {
        "merge" => "--merge",
        "rebase" => "--rebase",
        _ => "--squash",
    };

    let mut primary = vec!["pr", "merge"];
    if let Some(ref num) = num_str {
        primary.push(num);
    }
    primary.push("--auto");
    primary.push(method_flag);

    match run_gh(&primary, Some(project_path)) {
        Ok((true, stdout, stderr)) => GhBridgeResponse {
            available: true,
            data: Some(AutoMergeResult {
                enabled: true,
                used_merge_queue_fallback: false,
                message: first_non_empty(&stdout, &stderr)
                    .unwrap_or("Auto-merge enabled")
                    .to_string(),
            }),
            reason: None,
        },
        Ok((false, stdout, stderr)) if should_retry_merge_queue_fallback(&stderr, &stdout) => {
            // Retry without method flag for repositories with merge queues.
            let mut fallback = vec!["pr", "merge"];
            if let Some(ref num) = num_str {
                fallback.push(num);
            }
            fallback.push("--auto");
            match run_gh(&fallback, Some(project_path)) {
                Ok((true, out2, err2)) => GhBridgeResponse {
                    available: true,
                    data: Some(AutoMergeResult {
                        enabled: true,
                        used_merge_queue_fallback: true,
                        message: first_non_empty(&out2, &err2)
                            .unwrap_or("Auto-merge enabled via merge queue")
                            .to_string(),
                    }),
                    reason: None,
                },
                Ok((false, out2, err2)) => GhBridgeResponse {
                    available: true,
                    data: None,
                    reason: Some(
                        first_non_empty(&err2, &out2)
                            .unwrap_or("Auto-merge fallback failed")
                            .to_string(),
                    ),
                },
                Err(err) => GhBridgeResponse {
                    available: false,
                    data: None,
                    reason: Some(err),
                },
            }
        }
        Ok((false, stdout, stderr)) => GhBridgeResponse {
            available: true,
            data: None,
            reason: Some(
                first_non_empty(&stderr, &stdout)
                    .unwrap_or("Failed to enable auto-merge")
                    .to_string(),
            ),
        },
        Err(err) => GhBridgeResponse {
            available: false,
            data: None,
            reason: Some(err),
        },
    }
}

// ============================================================================
// Pure JSON Parsers & Helpers
// ============================================================================

pub(crate) fn should_retry_merge_queue_fallback(stderr: &str, stdout: &str) -> bool {
    let combined = format!("{stderr}\n{stdout}").to_ascii_lowercase();
    combined.contains("merge queue")
        || combined.contains("merge_queue")
        || combined.contains("squash merges are not allowed")
        || combined.contains("merge method is not allowed")
        || combined.contains("cannot specify merge method")
}

pub(crate) fn parse_gh_work_item_json(
    raw: &str,
    parsed: &ParsedWorkItem,
) -> Result<WorkItemMetadata, String> {
    let val: Value =
        serde_json::from_str(raw).map_err(|e| format!("Invalid gh JSON output: {e}"))?;
    let title = val
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let state = val
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("OPEN")
        .to_string();
    let url = val
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or(&parsed.url)
        .to_string();
    let head = val
        .get("headRefName")
        .and_then(Value::as_str)
        .map(String::from);
    let base = val
        .get("baseRefName")
        .and_then(Value::as_str)
        .map(String::from);
    let is_draft = val.get("isDraft").and_then(Value::as_bool).unwrap_or(false);
    let labels = val
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|l| l.get("name").and_then(Value::as_str).map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let suggested_branch = match (&parsed.kind, &head) {
        (WorkItemKind::PullRequest, Some(h)) if !h.is_empty() => h.clone(),
        (WorkItemKind::PullRequest, _) => suggest_branch_name("pr", &parsed.id, Some(&title)),
        _ => suggest_branch_name("gh", &parsed.id, Some(&title)),
    };
    let suggested_worktree = suggest_branch_name(
        if parsed.kind == WorkItemKind::PullRequest {
            "pr"
        } else {
            "gh"
        },
        &parsed.id,
        Some(&title),
    );

    Ok(WorkItemMetadata {
        provider: parsed.provider,
        kind: parsed.kind,
        id: parsed.id.clone(),
        title,
        state,
        url,
        branch: head,
        base_branch: base,
        suggested_branch,
        suggested_worktree,
        labels,
        is_draft,
    })
}

pub(crate) fn parse_branch_pr_status_json(raw: &str) -> Result<BranchPrStatus, String> {
    let val: Value =
        serde_json::from_str(raw).map_err(|e| format!("Invalid gh pr JSON output: {e}"))?;
    let number = val
        .get("number")
        .and_then(Value::as_u64)
        .ok_or_else(|| "Missing PR number in gh output".to_string())?;
    let ci = summarize_ci_checks(val.get("statusCheckRollup"));
    let auto_merge_enabled = val
        .get("autoMergeRequest")
        .is_some_and(|v| !v.is_null());

    Ok(BranchPrStatus {
        number,
        title: val
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        url: val
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        state: val
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("UNKNOWN")
            .to_string(),
        is_draft: val.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
        head_branch: val
            .get("headRefName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        base_branch: val
            .get("baseRefName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        mergeable: val
            .get("mergeable")
            .and_then(Value::as_str)
            .unwrap_or("UNKNOWN")
            .to_string(),
        merge_state_status: val
            .get("mergeStateStatus")
            .and_then(Value::as_str)
            .unwrap_or("UNKNOWN")
            .to_string(),
        auto_merge_enabled,
        ci,
    })
}

/// Summarize GitHub's `statusCheckRollup` array (both `CheckRun` and `StatusContext` entries).
pub fn summarize_ci_checks(rollup: Option<&Value>) -> CiCheckSummary {
    let Some(items) = rollup.and_then(Value::as_array) else {
        return CiCheckSummary {
            total: 0,
            passed: 0,
            failed: 0,
            pending: 0,
            conclusion: "none".to_string(),
        };
    };

    let mut passed = 0usize;
    let mut failed = 0usize;
    let mut pending = 0usize;

    for item in items {
        let state = item
            .get("conclusion")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| item.get("state").and_then(Value::as_str))
            .or_else(|| item.get("status").and_then(Value::as_str))
            .unwrap_or("PENDING")
            .to_ascii_uppercase();

        match state.as_str() {
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => passed += 1,
            "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED"
            | "STARTUP_FAILURE" | "STALE" => failed += 1,
            _ => pending += 1,
        }
    }

    let total = passed + failed + pending;
    let conclusion = if total == 0 {
        "none"
    } else if failed > 0 {
        "failure"
    } else if pending > 0 {
        "pending"
    } else {
        "success"
    };

    CiCheckSummary {
        total,
        passed,
        failed,
        pending,
        conclusion: conclusion.to_string(),
    }
}

fn first_non_empty<'a>(a: &'a str, b: &'a str) -> Option<&'a str> {
    a.lines()
        .chain(b.lines())
        .map(str::trim)
        .find(|l| !l.is_empty())
}

fn run_gh(args: &[&str], cwd: Option<&str>) -> Result<(bool, String, String), String> {
    let mut cmd = Command::new("gh");
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "gh CLI not found on PATH".to_string()
        } else {
            format!("Failed to execute gh: {e}")
        }
    })?;

    let deadline = Instant::now() + GH_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output().map_err(|e| e.to_string())?;
                return Ok((
                    status.success(),
                    String::from_utf8_lossy(&output.stdout).to_string(),
                    String::from_utf8_lossy(&output.stderr).to_string(),
                ));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("gh CLI command timed out".to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_github_gitlab_linear_and_jira_urls() {
        let gh_issue = parse_work_item_url("https://github.com/acme/termul/issues/42").unwrap();
        assert_eq!(gh_issue.provider, WorkItemProvider::Github);
        assert_eq!(gh_issue.kind, WorkItemKind::Issue);
        assert_eq!(gh_issue.id, "42");
        assert_eq!(gh_issue.repo.as_deref(), Some("acme/termul"));
        assert_eq!(gh_issue.suggested_branch, "gh-42");

        let gh_pr = parse_work_item_url("https://github.com/acme/termul/pull/99").unwrap();
        assert_eq!(gh_pr.kind, WorkItemKind::PullRequest);
        assert_eq!(gh_pr.suggested_branch, "pr-99");

        let gl_mr =
            parse_work_item_url("https://gitlab.com/org/sub/repo/-/merge_requests/17").unwrap();
        assert_eq!(gl_mr.provider, WorkItemProvider::Gitlab);
        assert_eq!(gl_mr.kind, WorkItemKind::MergeRequest);
        assert_eq!(gl_mr.repo.as_deref(), Some("org/sub/repo"));
        assert_eq!(gl_mr.suggested_branch, "mr-17");

        let linear =
            parse_work_item_url("https://linear.app/acme/issue/ENG-123/add-port-scanner").unwrap();
        assert_eq!(linear.provider, WorkItemProvider::Linear);
        assert_eq!(linear.id, "ENG-123");
        assert_eq!(linear.suggested_branch, "eng-123-add-port-scanner");

        let jira = parse_work_item_url("https://acme.atlassian.net/browse/PROJ-77").unwrap();
        assert_eq!(jira.provider, WorkItemProvider::Jira);
        assert_eq!(jira.id, "PROJ-77");
        assert_eq!(jira.suggested_branch, "proj-77");

        assert!(parse_work_item_url("not a url").is_none());
    }

    #[test]
    fn parses_branch_pr_status_and_ci_rollup() {
        let json = r#"{
            "number": 128,
            "title": "Add Wave 1B ops",
            "url": "https://github.com/acme/termul/pull/128",
            "state": "OPEN",
            "isDraft": false,
            "mergeable": "MERGEABLE",
            "mergeStateStatus": "CLEAN",
            "autoMergeRequest": { "enabledAt": "2026-12-06T00:00:00Z" },
            "headRefName": "feat/wave-1b",
            "baseRefName": "main",
            "statusCheckRollup": [
                { "conclusion": "SUCCESS" },
                { "conclusion": "SKIPPED" },
                { "status": "IN_PROGRESS" }
            ]
        }"#;

        let pr = parse_branch_pr_status_json(json).expect("parse pr status");
        assert_eq!(pr.number, 128);
        assert!(pr.auto_merge_enabled);
        assert_eq!(pr.ci.total, 3);
        assert_eq!(pr.ci.passed, 2);
        assert_eq!(pr.ci.pending, 1);
        assert_eq!(pr.ci.failed, 0);
        assert_eq!(pr.ci.conclusion, "pending");
    }

    #[test]
    fn detects_merge_queue_fallback_errors() {
        assert!(should_retry_merge_queue_fallback(
            "GraphQL: Pull request must be added to a merge queue",
            ""
        ));
        assert!(should_retry_merge_queue_fallback(
            "Squash merges are not allowed on this repository",
            ""
        ));
        assert!(!should_retry_merge_queue_fallback("not found", ""));
    }

    #[test]
    fn parses_gh_issue_json_and_builds_slugified_branch() {
        let parsed = parse_work_item_url("https://github.com/acme/termul/issues/55").unwrap();
        let raw = r#"{
            "number": 55,
            "title": "Fix: Worktree Port Scanner (macOS)!",
            "state": "OPEN",
            "url": "https://github.com/acme/termul/issues/55",
            "labels": [{"name": "bug"}]
        }"#;
        let meta = parse_gh_work_item_json(raw, &parsed).unwrap();
        assert_eq!(
            meta.suggested_branch,
            "gh-55-fix-worktree-port-scanner-macos"
        );
        assert_eq!(meta.labels, vec!["bug"]);
    }
}
