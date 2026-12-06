//! Merged & stale worktree cleanup scanner (P1-9).
//!
//! Scans managed worktrees for a repository to identify merged branches
//! (`git branch --merged`) and stale/inactive worktrees, checks dirty state,
//! and returns actionable candidates without performing any destructive action
//! unless [`execute_cleanup`] is explicitly invoked.

use std::collections::HashSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::{run_git, WorktreeError, WorktreeManager};

/// Default inactivity threshold (days) for flagging a worktree as stale.
pub const DEFAULT_STALE_DAYS: u64 = 14;

/// Why a worktree is surfaced as a cleanup candidate.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum CleanupReason {
    Merged,
    Stale,
    MergedAndStale,
}

/// Options controlling [`scan_cleanup_candidates`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupScanOptions {
    /// Override the base branch to compare `git branch --merged` against.
    /// Defaults to [`WorktreeManager::resolve_default_base_branch`].
    #[serde(default)]
    pub base_branch: Option<String>,
    /// Minimum inactivity age (days) to classify a worktree as stale.
    #[serde(default = "default_stale_days")]
    pub stale_days: u64,
    /// When true, include all non-main worktrees (even unmerged & active) so
    /// callers can display full status alongside candidate flags.
    #[serde(default)]
    pub include_active: bool,
}

fn default_stale_days() -> u64 {
    DEFAULT_STALE_DAYS
}

impl Default for CleanupScanOptions {
    fn default() -> Self {
        Self {
            base_branch: None,
            stale_days: DEFAULT_STALE_DAYS,
            include_active: false,
        }
    }
}

/// Actionable cleanup candidate for a single managed worktree.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupCandidate {
    pub name: String,
    pub path: String,
    pub branch: String,
    pub head_commit: String,
    pub is_merged: bool,
    pub is_clean: bool,
    pub dirty_changes: usize,
    pub idle_days: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<CleanupReason>,
    /// `true` when the worktree has no uncommitted changes and is either merged
    /// or past the stale threshold.
    pub safe_to_remove: bool,
}

/// Summary report returned by [`scan_cleanup_candidates`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupScanReport {
    pub base_branch: String,
    pub stale_days: u64,
    pub total_worktrees: usize,
    pub candidates: Vec<CleanupCandidate>,
}

/// Per-worktree outcome from explicit [`execute_cleanup`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupExecutionResult {
    pub worktree_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub removed: bool,
    pub branch_deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Scan non-main worktrees of `project_path` and return cleanup candidates.
/// Read-only: never modifies or removes worktrees or branches.
pub fn scan_cleanup_candidates(
    project_path: &str,
    options: &CleanupScanOptions,
) -> Result<CleanupScanReport, WorktreeError> {
    let entries = WorktreeManager::list(project_path)?;
    let base_branch = match options.base_branch.as_deref() {
        Some(b) if !b.trim().is_empty() => b.trim().to_string(),
        _ => WorktreeManager::resolve_default_base_branch(project_path)?.default_base,
    };

    let merged_branches = list_merged_branches(project_path, &base_branch);
    let canonical_project = std::fs::canonicalize(project_path)
        .unwrap_or_else(|_| Path::new(project_path).to_path_buf());
    let now_epoch = now_epoch_secs();

    let mut total_non_main = 0usize;
    let mut candidates = Vec::new();

    for entry in entries {
        // Never propose removing the main repository checkout itself.
        let entry_canon = std::fs::canonicalize(&entry.path)
            .unwrap_or_else(|_| Path::new(&entry.path).to_path_buf());
        if entry_canon == canonical_project {
            continue;
        }
        total_non_main += 1;

        let is_merged = entry.branch != base_branch && merged_branches.contains(&entry.branch);
        let dirty = WorktreeManager::check_dirty(&entry.path).unwrap_or(super::DirtyStatus {
            modified: 0,
            staged: 0,
            untracked: 0,
            has_changes: true,
        });
        let is_clean = !dirty.has_changes;
        let dirty_changes = dirty.modified + dirty.staged + dirty.untracked;

        let last_activity = last_activity_epoch(&entry.path).unwrap_or(now_epoch);
        let idle_secs = now_epoch.saturating_sub(last_activity);
        let idle_days = idle_secs / 86_400;
        let is_stale = idle_days >= options.stale_days;

        let reason = classify_reason(is_merged, is_stale);
        let safe_to_remove = is_clean && reason.is_some();

        if reason.is_some() || options.include_active {
            candidates.push(CleanupCandidate {
                name: entry.name,
                path: entry.path,
                branch: entry.branch,
                head_commit: entry.head_commit,
                is_merged,
                is_clean,
                dirty_changes,
                idle_days,
                reason,
                safe_to_remove,
            });
        }
    }

    // Sort safest & most actionable candidates first (safe+merged, then idle_days desc).
    candidates.sort_by(|a, b| {
        b.safe_to_remove
            .cmp(&a.safe_to_remove)
            .then_with(|| b.is_merged.cmp(&a.is_merged))
            .then_with(|| b.idle_days.cmp(&a.idle_days))
            .then_with(|| a.name.cmp(&b.name))
    });

    Ok(CleanupScanReport {
        base_branch,
        stale_days: options.stale_days,
        total_worktrees: total_non_main,
        candidates,
    })
}

/// Explicitly remove selected worktrees (never called automatically during scan).
///
/// Safety:
/// - Refuses to remove the main project checkout.
/// - Refuses dirty worktrees unless `force == true`.
/// - Optionally deletes the local branch after successful worktree removal
///   (`git branch -d`, or `-D` when `force == true`).
pub fn execute_cleanup(
    project_path: &str,
    worktree_paths: &[String],
    force: bool,
    delete_branches: bool,
) -> Vec<CleanupExecutionResult> {
    let canonical_project = std::fs::canonicalize(project_path)
        .unwrap_or_else(|_| Path::new(project_path).to_path_buf());
    let worktrees = WorktreeManager::list(project_path).unwrap_or_default();

    let mut results = Vec::new();
    for target in worktree_paths {
        let target_canon =
            std::fs::canonicalize(target).unwrap_or_else(|_| Path::new(target).to_path_buf());
        if target_canon == canonical_project {
            results.push(CleanupExecutionResult {
                worktree_path: target.clone(),
                branch: None,
                removed: false,
                branch_deleted: false,
                error: Some("Refusing to remove the main repository checkout".to_string()),
            });
            continue;
        }

        let branch = worktrees
            .iter()
            .find(|w| {
                std::fs::canonicalize(&w.path)
                    .map(|p| p == target_canon)
                    .unwrap_or(w.path == *target)
            })
            .map(|w| w.branch.clone());

        if !force {
            if let Ok(dirty) = WorktreeManager::check_dirty(target) {
                if dirty.has_changes {
                    results.push(CleanupExecutionResult {
                        worktree_path: target.clone(),
                        branch,
                        removed: false,
                        branch_deleted: false,
                        error: Some(
                            "Worktree has uncommitted changes; pass force=true to override"
                                .to_string(),
                        ),
                    });
                    continue;
                }
            }
        }

        match WorktreeManager::remove(project_path, target, force) {
            Ok(()) => {
                let mut branch_deleted = false;
                if delete_branches {
                    if let Some(ref br) = branch {
                        let flag = if force { "-D" } else { "-d" };
                        if run_git(&["branch", flag, br], Some(project_path)).is_ok() {
                            branch_deleted = true;
                        }
                    }
                }
                results.push(CleanupExecutionResult {
                    worktree_path: target.clone(),
                    branch,
                    removed: true,
                    branch_deleted,
                    error: None,
                });
            }
            Err(e) => {
                results.push(CleanupExecutionResult {
                    worktree_path: target.clone(),
                    branch,
                    removed: false,
                    branch_deleted: false,
                    error: Some(e.to_string()),
                });
            }
        }
    }

    results
}

// ============================================================================
// Helpers
// ============================================================================

pub(crate) fn classify_reason(is_merged: bool, is_stale: bool) -> Option<CleanupReason> {
    match (is_merged, is_stale) {
        (true, true) => Some(CleanupReason::MergedAndStale),
        (true, false) => Some(CleanupReason::Merged),
        (false, true) => Some(CleanupReason::Stale),
        (false, false) => None,
    }
}

pub(crate) fn parse_merged_branches(stdout: &str) -> HashSet<String> {
    stdout
        .lines()
        .map(|line| {
            line.trim()
                .trim_start_matches('*')
                .trim_start_matches('+')
                .trim()
                .to_string()
        })
        .filter(|name| !name.is_empty() && !name.starts_with('('))
        .collect()
}

fn list_merged_branches(project_path: &str, base_branch: &str) -> HashSet<String> {
    match run_git(&["branch", "--merged", base_branch], Some(project_path)) {
        Ok((stdout, _)) => parse_merged_branches(&stdout),
        Err(_) => HashSet::new(),
    }
}

fn last_activity_epoch(worktree_path: &str) -> Option<u64> {
    let commit_epoch = run_git(&["log", "-1", "--format=%ct"], Some(worktree_path))
        .ok()
        .and_then(|(out, _)| out.trim().parse::<u64>().ok());

    let fs_epoch = std::fs::metadata(worktree_path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs());

    match (commit_epoch, fs_epoch) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::quiet_command;

    #[test]
    fn classifies_merged_and_stale_combinations() {
        assert_eq!(classify_reason(false, false), None);
        assert_eq!(classify_reason(true, false), Some(CleanupReason::Merged));
        assert_eq!(classify_reason(false, true), Some(CleanupReason::Stale));
        assert_eq!(
            classify_reason(true, true),
            Some(CleanupReason::MergedAndStale)
        );
    }

    #[test]
    fn parses_git_branch_merged_output() {
        let out = "  main\n* feat/merged\n+ worktree-branch\n  (HEAD detached at abc1234)\n";
        let set = parse_merged_branches(out);
        assert!(set.contains("main"));
        assert!(set.contains("feat/merged"));
        assert!(set.contains("worktree-branch"));
        assert_eq!(set.len(), 3);
    }

    #[test]
    fn scan_and_execute_cleanup_on_real_git_repo() {
        let git_ok = quiet_command("git")
            .arg("--version")
            .output()
            .is_ok_and(|o| o.status.success());
        if !git_ok {
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let run = |args: &[&str], cwd: &Path| {
            let out = quiet_command("git")
                .args(args)
                .current_dir(cwd)
                .output()
                .expect("run git");
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };

        run(&["init", "--quiet"], &repo);
        run(&["config", "user.email", "test@example.com"], &repo);
        run(&["config", "user.name", "Test"], &repo);
        run(&["checkout", "-b", "main"], &repo);
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        run(&["add", "README.md"], &repo);
        run(&["commit", "-m", "initial", "--quiet"], &repo);

        // Create a merged worktree (at same commit as main)
        let wt_merged = dir.path().join("wt-merged");
        run(
            &[
                "worktree",
                "add",
                "-b",
                "feat/already-merged",
                wt_merged.to_str().unwrap(),
            ],
            &repo,
        );

        // Create an unmerged dirty worktree
        let wt_active = dir.path().join("wt-active");
        run(
            &[
                "worktree",
                "add",
                "-b",
                "feat/wip",
                wt_active.to_str().unwrap(),
            ],
            &repo,
        );
        std::fs::write(wt_active.join("wip.txt"), "changes\n").unwrap();
        run(&["add", "wip.txt"], &wt_active);
        run(&["commit", "-m", "wip commit", "--quiet"], &wt_active);
        std::fs::write(wt_active.join("dirty.txt"), "uncommitted\n").unwrap();

        let report =
            scan_cleanup_candidates(repo.to_str().unwrap(), &CleanupScanOptions::default())
                .expect("scan cleanup");
        assert_eq!(report.base_branch, "main");
        assert_eq!(report.total_worktrees, 2);
        assert_eq!(report.candidates.len(), 1);
        assert_eq!(report.candidates[0].branch, "feat/already-merged");
        assert!(report.candidates[0].is_merged);
        assert!(report.candidates[0].is_clean);
        assert!(report.candidates[0].safe_to_remove);

        // Refuses dirty worktree without force
        let dirty_res = execute_cleanup(
            repo.to_str().unwrap(),
            &[wt_active.to_string_lossy().to_string()],
            false,
            false,
        );
        assert_eq!(dirty_res.len(), 1);
        assert!(!dirty_res[0].removed);
        assert!(dirty_res[0].error.is_some());

        // Removes merged clean worktree and deletes its branch
        let ok_res = execute_cleanup(
            repo.to_str().unwrap(),
            &[wt_merged.to_string_lossy().to_string()],
            false,
            true,
        );
        assert_eq!(ok_res.len(), 1);
        assert!(ok_res[0].removed);
        assert!(ok_res[0].branch_deleted);
        assert!(!wt_merged.exists());
    }
}
