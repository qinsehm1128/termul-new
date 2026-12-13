//! Non-blocking Environment Doctor (P1-9).
//!
//! Runs bounded health diagnostics covering:
//! 1. `git` availability & version
//! 2. Repo-inferred toolchains (`node`/`bun`/`pnpm`/`yarn`/`cargo`/`python3`/`go`)
//! 3. Agent CLI availability & local auth readiness (`claude`, `codex`, `pi`, `qin-code`)
//! 4. Disk free space (`<1 GiB` fail, `<5 GiB` warn)
//! 5. Agent hook adapter installation health (read-only query of `agent_hooks::install::statuses`)
//! 6. Remote / relay configuration check

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};

/// 1 GiB threshold below which disk space check fails.
pub const DISK_FAIL_THRESHOLD_BYTES: u64 = 1024 * 1024 * 1024;
/// 5 GiB threshold below which disk space check warns.
pub const DISK_WARN_THRESHOLD_BYTES: u64 = 5 * 1024 * 1024 * 1024;

/// Per-command execution ceiling so a stalled binary never blocks Doctor.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(3);

/// Health status for one diagnostic check.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DoctorStatus {
    Pass,
    Warn,
    Fail,
    Skip,
}

/// One diagnostic finding.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheck {
    pub id: String,
    pub category: String,
    pub label: String,
    pub status: DoctorStatus,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
}

/// Aggregate counters across all checks.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorSummary {
    pub total: usize,
    pub passed: usize,
    pub warnings: usize,
    pub failed: usize,
    pub skipped: usize,
    pub healthy: bool,
}

/// Full structured report returned by [`run_doctor`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub checks: Vec<DoctorCheck>,
    pub summary: DoctorSummary,
    pub generated_at: String,
}

/// Options controlling what [`run_doctor`] inspects.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorOptions {
    #[serde(default)]
    pub project_path: Option<String>,
    #[serde(default)]
    pub app_data_dir: Option<String>,
    /// Skip checking agent hook adapters (useful in isolated tests).
    #[serde(default)]
    pub skip_hooks: bool,
}

/// A toolchain inferred from files present in the target repository.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InferredToolchain {
    pub id: &'static str,
    pub binary: &'static str,
    pub version_arg: &'static str,
    pub label: &'static str,
    pub marker_file: &'static str,
}

/// Run the full Environment Doctor suite (designed to be executed inside
/// `tokio::task::spawn_blocking` by async callers; every subprocess is bounded
/// by [`COMMAND_TIMEOUT`]).
pub fn run_doctor(options: &DoctorOptions) -> DoctorReport {
    let mut checks = Vec::new();

    // 1. Git check
    checks.push(check_git());

    // 2. Repo-inferred toolchains
    if let Some(ref project_path) = options.project_path {
        let root = Path::new(project_path);
        for tc in infer_repo_toolchains(root) {
            checks.push(check_toolchain(&tc));
        }
    }

    // 3. Agent CLIs & auth readiness
    checks.extend(check_agent_clis());

    // 4. Disk free space
    let disk_target = options
        .project_path
        .as_deref()
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .unwrap_or_else(home_dir);
    checks.push(check_disk_space(&disk_target));

    // 5. Agent hook adapter installation health
    if !options.skip_hooks {
        checks.extend(check_agent_hooks());
    }

    // 6. Remote / relay configuration
    let data_dir = options
        .app_data_dir
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(default_app_data_dir);
    checks.push(check_remote_relay(&data_dir));

    let summary = summarize_checks(&checks);
    DoctorReport {
        checks,
        summary,
        generated_at: Utc::now().to_rfc3339(),
    }
}

/// Inspect a repository root and infer the toolchains it expects.
pub fn infer_repo_toolchains(project_path: &Path) -> Vec<InferredToolchain> {
    let mut out = Vec::new();

    if project_path.join("package.json").is_file() {
        out.push(InferredToolchain {
            id: "toolchain.node",
            binary: "node",
            version_arg: "--version",
            label: "Node.js",
            marker_file: "package.json",
        });
    }
    if project_path.join("bun.lock").is_file() || project_path.join("bun.lockb").is_file() {
        out.push(InferredToolchain {
            id: "toolchain.bun",
            binary: "bun",
            version_arg: "--version",
            label: "Bun",
            marker_file: "bun.lock",
        });
    }
    if project_path.join("pnpm-lock.yaml").is_file() {
        out.push(InferredToolchain {
            id: "toolchain.pnpm",
            binary: "pnpm",
            version_arg: "--version",
            label: "pnpm",
            marker_file: "pnpm-lock.yaml",
        });
    }
    if project_path.join("Cargo.toml").is_file()
        || project_path.join("src-tauri/Cargo.toml").is_file()
    {
        out.push(InferredToolchain {
            id: "toolchain.cargo",
            binary: "cargo",
            version_arg: "--version",
            label: "Rust / Cargo",
            marker_file: "Cargo.toml",
        });
    }
    if project_path.join("pyproject.toml").is_file()
        || project_path.join("requirements.txt").is_file()
        || project_path.join("Pipfile").is_file()
    {
        out.push(InferredToolchain {
            id: "toolchain.python3",
            binary: "python3",
            version_arg: "--version",
            label: "Python 3",
            marker_file: "pyproject.toml / requirements.txt",
        });
    }
    if project_path.join("go.mod").is_file() {
        out.push(InferredToolchain {
            id: "toolchain.go",
            binary: "go",
            version_arg: "version",
            label: "Go",
            marker_file: "go.mod",
        });
    }

    out
}

/// Classify free disk bytes into Pass / Warn / Fail per P1-9 thresholds.
pub fn classify_disk_space(free_bytes: u64) -> DoctorStatus {
    if free_bytes < DISK_FAIL_THRESHOLD_BYTES {
        DoctorStatus::Fail
    } else if free_bytes < DISK_WARN_THRESHOLD_BYTES {
        DoctorStatus::Warn
    } else {
        DoctorStatus::Pass
    }
}

/// Compute summary counters from check items.
pub fn summarize_checks(checks: &[DoctorCheck]) -> DoctorSummary {
    let mut passed = 0;
    let mut warnings = 0;
    let mut failed = 0;
    let mut skipped = 0;
    for check in checks {
        match check.status {
            DoctorStatus::Pass => passed += 1,
            DoctorStatus::Warn => warnings += 1,
            DoctorStatus::Fail => failed += 1,
            DoctorStatus::Skip => skipped += 1,
        }
    }
    DoctorSummary {
        total: checks.len(),
        passed,
        warnings,
        failed,
        skipped,
        healthy: failed == 0,
    }
}

// ============================================================================
// Individual Checks
// ============================================================================

fn check_git() -> DoctorCheck {
    match run_bounded("git", &["--version"], COMMAND_TIMEOUT) {
        Ok((true, stdout)) => DoctorCheck {
            id: "git".to_string(),
            category: "git".to_string(),
            label: "Git".to_string(),
            status: DoctorStatus::Pass,
            detail: first_line(&stdout).unwrap_or("git available").to_string(),
            remediation: None,
        },
        _ => DoctorCheck {
            id: "git".to_string(),
            category: "git".to_string(),
            label: "Git".to_string(),
            status: DoctorStatus::Fail,
            detail: "git executable not found on PATH".to_string(),
            remediation: Some("Install git and ensure it is available on PATH.".to_string()),
        },
    }
}

fn check_toolchain(tc: &InferredToolchain) -> DoctorCheck {
    match run_bounded(tc.binary, &[tc.version_arg], COMMAND_TIMEOUT) {
        Ok((true, stdout)) => DoctorCheck {
            id: tc.id.to_string(),
            category: "toolchain".to_string(),
            label: tc.label.to_string(),
            status: DoctorStatus::Pass,
            detail: format!(
                "{} (inferred from {})",
                first_line(&stdout).unwrap_or("available"),
                tc.marker_file
            ),
            remediation: None,
        },
        _ => DoctorCheck {
            id: tc.id.to_string(),
            category: "toolchain".to_string(),
            label: tc.label.to_string(),
            status: DoctorStatus::Warn,
            detail: format!(
                "'{}' not found on PATH (inferred from {})",
                tc.binary, tc.marker_file
            ),
            remediation: Some(format!(
                "Install {} or add '{}' to PATH.",
                tc.label, tc.binary
            )),
        },
    }
}

fn check_agent_clis() -> Vec<DoctorCheck> {
    let home = home_dir();
    let specs: &[(&str, &str, &str)] = &[
        ("agent.claude", "claude", "Claude Code CLI"),
        ("agent.codex", "codex", "Codex CLI"),
        ("agent.pi", "pi", "Pi Agent CLI"),
        ("agent.qin", "qin-code", "Qin Code CLI"),
    ];

    specs
        .iter()
        .map(|(id, bin, label)| {
            let version = run_bounded(bin, &["--version"], COMMAND_TIMEOUT)
                .ok()
                .filter(|(ok, _)| *ok)
                .and_then(|(_, out)| first_line(&out).map(String::from));

            let Some(ver) = version else {
                return DoctorCheck {
                    id: (*id).to_string(),
                    category: "agent".to_string(),
                    label: (*label).to_string(),
                    status: DoctorStatus::Skip,
                    detail: format!("'{bin}' not installed on PATH"),
                    remediation: Some(format!("Install {label} if you plan to run {bin} agents.")),
                };
            };

            let auth_ready = check_agent_auth_present(bin, &home);
            if auth_ready {
                DoctorCheck {
                    id: (*id).to_string(),
                    category: "agent".to_string(),
                    label: (*label).to_string(),
                    status: DoctorStatus::Pass,
                    detail: format!("{ver} (auth detected)"),
                    remediation: None,
                }
            } else {
                DoctorCheck {
                    id: (*id).to_string(),
                    category: "agent".to_string(),
                    label: (*label).to_string(),
                    status: DoctorStatus::Warn,
                    detail: format!("{ver} (no local credentials detected)"),
                    remediation: Some(format!("Sign in via `{bin}` or set the provider API key.")),
                }
            }
        })
        .collect()
}

fn check_agent_auth_present(binary: &str, home: &Path) -> bool {
    match binary {
        "claude" => {
            env_non_empty("ANTHROPIC_API_KEY")
                || env_non_empty("ANTHROPIC_AUTH_TOKEN")
                || home.join(".claude/.credentials.json").is_file()
                || home.join(".claude.json").is_file()
                || std::env::var_os("CLAUDE_CONFIG_DIR")
                    .map(PathBuf::from)
                    .is_some_and(|d| d.join(".credentials.json").is_file())
        }
        "codex" => {
            env_non_empty("OPENAI_API_KEY")
                || home.join(".codex/auth.json").is_file()
                || std::env::var_os("CODEX_HOME")
                    .map(PathBuf::from)
                    .is_some_and(|d| d.join("auth.json").is_file())
        }
        "pi" => {
            home.join(".pi").is_dir()
                || env_non_empty("ANTHROPIC_API_KEY")
                || env_non_empty("OPENAI_API_KEY")
        }
        "qin-code" => home.join(".qin-code").is_dir(),
        _ => true,
    }
}

fn check_disk_space(target: &Path) -> DoctorCheck {
    match free_disk_bytes(target) {
        Some(free) => {
            let status = classify_disk_space(free);
            let gib = free as f64 / (1024.0 * 1024.0 * 1024.0);
            let remediation = match status {
                DoctorStatus::Fail => Some(
                    "Less than 1 GiB free disk space — clean up merged worktrees or build caches before creating new worktrees."
                        .to_string(),
                ),
                DoctorStatus::Warn => Some(
                    "Less than 5 GiB free disk space — consider pruning stale worktrees or caches."
                        .to_string(),
                ),
                _ => None,
            };
            DoctorCheck {
                id: "disk.space".to_string(),
                category: "disk".to_string(),
                label: "Disk Free Space".to_string(),
                status,
                detail: format!("{gib:.2} GiB available at {}", target.display()),
                remediation,
            }
        }
        None => DoctorCheck {
            id: "disk.space".to_string(),
            category: "disk".to_string(),
            label: "Disk Free Space".to_string(),
            status: DoctorStatus::Skip,
            detail: format!("Unable to query disk free space for {}", target.display()),
            remediation: None,
        },
    }
}

fn check_agent_hooks() -> Vec<DoctorCheck> {
    let statuses = crate::agent_hooks::install::statuses();
    if statuses.is_empty() {
        return vec![DoctorCheck {
            id: "hooks.summary".to_string(),
            category: "hooks".to_string(),
            label: "Agent Hooks".to_string(),
            status: DoctorStatus::Skip,
            detail: "No agent hook adapters registered".to_string(),
            remediation: None,
        }];
    }

    statuses
        .into_iter()
        .map(|st| {
            let agent = st.agent.as_str();
            let (status, remediation) = match st.state.as_str() {
                "installed" => (DoctorStatus::Pass, None),
                "not_installed" | "outdated" | "needs_update" => (
                    DoctorStatus::Warn,
                    Some(format!(
                        "Install or refresh the {agent} hook adapter from Settings → Agent Hooks."
                    )),
                ),
                "cli_not_found" | "unavailable" => (DoctorStatus::Skip, None),
                _ => (
                    DoctorStatus::Fail,
                    Some(format!(
                        "Inspect hook config at {} and re-run installation.",
                        st.config_path
                    )),
                ),
            };
            let detail = match st.detail {
                Some(d) if !d.is_empty() => format!("{} ({d})", st.state),
                _ => st.state.clone(),
            };
            DoctorCheck {
                id: format!("hooks.{agent}"),
                category: "hooks".to_string(),
                label: format!("Agent Hook ({agent})"),
                status,
                detail,
                remediation,
            }
        })
        .collect()
}

fn check_remote_relay(data_dir: &Path) -> DoctorCheck {
    let tunnel_cfg = data_dir.join("tunnel-config.json");
    let intent_cfg = data_dir.join("remote-access-intent.json");
    let has_config = tunnel_cfg.is_file() || intent_cfg.is_file();

    let has_cloudflared =
        run_bounded("cloudflared", &["--version"], COMMAND_TIMEOUT).is_ok_and(|(ok, _)| ok);
    let has_tailscale =
        run_bounded("tailscale", &["version"], COMMAND_TIMEOUT).is_ok_and(|(ok, _)| ok);

    let mut providers = Vec::new();
    if has_cloudflared {
        providers.push("cloudflared");
    }
    if has_tailscale {
        providers.push("tailscale");
    }

    if has_config {
        DoctorCheck {
            id: "remote.relay".to_string(),
            category: "remote".to_string(),
            label: "Remote / Relay Config".to_string(),
            status: DoctorStatus::Pass,
            detail: format!(
                "Remote config present (available tunnel binaries: {})",
                if providers.is_empty() {
                    "none".to_string()
                } else {
                    providers.join(", ")
                }
            ),
            remediation: None,
        }
    } else if !providers.is_empty() {
        DoctorCheck {
            id: "remote.relay".to_string(),
            category: "remote".to_string(),
            label: "Remote / Relay Config".to_string(),
            status: DoctorStatus::Pass,
            detail: format!(
                "Ready ({} available; remote access not yet enabled)",
                providers.join(", ")
            ),
            remediation: None,
        }
    } else {
        DoctorCheck {
            id: "remote.relay".to_string(),
            category: "remote".to_string(),
            label: "Remote / Relay Config".to_string(),
            status: DoctorStatus::Skip,
            detail: "Remote/relay not configured (LAN-only or desktop mode)".to_string(),
            remediation: Some(
                "Configure se-relay, cloudflared, or Tailscale in Remote Access settings if you need off-LAN access."
                    .to_string(),
            ),
        }
    }
}

// ============================================================================
// Low-level Helpers
// ============================================================================

fn run_bounded(program: &str, args: &[&str], timeout: Duration) -> Result<(bool, String), String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let deadline = Instant::now() + timeout;

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output().map_err(|e| e.to_string())?;
                let mut combined = String::from_utf8_lossy(&output.stdout).to_string();
                if combined.trim().is_empty() {
                    combined = String::from_utf8_lossy(&output.stderr).to_string();
                }
                return Ok((status.success(), combined));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "{program} timed out after {}ms",
                        timeout.as_millis()
                    ));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

fn free_disk_bytes(path: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        // SAFETY: `c_path` is a valid NUL-terminated path and `stat` is writable.
        let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
        if rc != 0 {
            return None;
        }
        // `f_frsize` is the fundamental filesystem block size; fall back to `f_bsize` if 0.
        let block_size = if stat.f_frsize > 0 {
            stat.f_frsize as u64
        } else {
            stat.f_bsize as u64
        };
        Some((stat.f_bavail as u64).saturating_mul(block_size))
    }

    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

fn first_line(s: &str) -> Option<&str> {
    s.lines().map(str::trim).find(|l| !l.is_empty())
}

fn env_non_empty(key: &str) -> bool {
    std::env::var_os(key).is_some_and(|v| !v.is_empty())
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn default_app_data_dir() -> PathBuf {
    home_dir().join(crate::brand::canonical().workspace_dir)
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infers_toolchains_from_repo_marker_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("package.json"), "{}").unwrap();
        std::fs::write(dir.path().join("bun.lock"), "").unwrap();
        std::fs::write(dir.path().join("Cargo.toml"), "[package]\nname=\"x\"\n").unwrap();
        std::fs::write(dir.path().join("pyproject.toml"), "").unwrap();
        std::fs::write(dir.path().join("go.mod"), "module x\n").unwrap();

        let inferred = infer_repo_toolchains(dir.path());
        let binaries: Vec<&str> = inferred.iter().map(|t| t.binary).collect();
        assert!(binaries.contains(&"node"));
        assert!(binaries.contains(&"bun"));
        assert!(binaries.contains(&"cargo"));
        assert!(binaries.contains(&"python3"));
        assert!(binaries.contains(&"go"));
    }

    #[test]
    fn classifies_disk_space_thresholds_accurately() {
        assert_eq!(classify_disk_space(0), DoctorStatus::Fail);
        assert_eq!(
            classify_disk_space(DISK_FAIL_THRESHOLD_BYTES - 1),
            DoctorStatus::Fail
        );
        assert_eq!(
            classify_disk_space(DISK_FAIL_THRESHOLD_BYTES),
            DoctorStatus::Warn
        );
        assert_eq!(
            classify_disk_space(DISK_WARN_THRESHOLD_BYTES - 1),
            DoctorStatus::Warn
        );
        assert_eq!(
            classify_disk_space(DISK_WARN_THRESHOLD_BYTES),
            DoctorStatus::Pass
        );
    }

    #[test]
    fn summarizes_checks_and_sets_healthy_flag() {
        let checks = vec![
            DoctorCheck {
                id: "git".into(),
                category: "git".into(),
                label: "Git".into(),
                status: DoctorStatus::Pass,
                detail: "git 2.45".into(),
                remediation: None,
            },
            DoctorCheck {
                id: "disk".into(),
                category: "disk".into(),
                label: "Disk".into(),
                status: DoctorStatus::Warn,
                detail: "3 GiB".into(),
                remediation: None,
            },
        ];
        let summary = summarize_checks(&checks);
        assert_eq!(summary.total, 2);
        assert_eq!(summary.passed, 1);
        assert_eq!(summary.warnings, 1);
        assert_eq!(summary.failed, 0);
        assert!(summary.healthy);

        let mut with_fail = checks;
        with_fail.push(DoctorCheck {
            id: "x".into(),
            category: "disk".into(),
            label: "X".into(),
            status: DoctorStatus::Fail,
            detail: "low".into(),
            remediation: None,
        });
        assert!(!summarize_checks(&with_fail).healthy);
    }

    #[test]
    fn run_doctor_produces_structured_report_without_blocking() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("Cargo.toml"), "[package]\n").unwrap();
        let report = run_doctor(&DoctorOptions {
            project_path: Some(dir.path().to_string_lossy().to_string()),
            app_data_dir: Some(dir.path().to_string_lossy().to_string()),
            skip_hooks: true,
        });
        assert!(report.checks.iter().any(|c| c.id == "git"));
        assert!(report.checks.iter().any(|c| c.id == "disk.space"));
        assert!(report.checks.iter().any(|c| c.id == "toolchain.cargo"));
        assert_eq!(report.summary.total, report.checks.len());
    }
}
