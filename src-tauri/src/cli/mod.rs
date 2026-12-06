//! Thin structured `--json` CLI command parser and dispatcher for `termul`.
//!
//! Designed for both human terminal workflows and agent-driven automation:
//! every subcommand (`worktree`, `terminal`, `file`, `ports`, `doctor`,
//! `agent-context`) produces a stable `CliOutput` envelope with deterministic
//! exit codes and optional `--json` formatting.
//!
//! Wave 1.5 wiring note: register `pub mod cli;` in `src-tauri/src/lib.rs` and
//! expose a thin `[[bin]]` entry point (e.g. `src/termul_cli_main.rs`) in
//! `src-tauri/Cargo.toml` that forwards `std::env::args().skip(1)` to
//! [`parse_args`] + [`dispatch`].

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalOptions {
    pub json: bool,
    pub endpoint: Option<String>,
    pub token: Option<String>,
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "group", rename_all = "kebab-case")]
pub enum CliCommand {
    Help,
    Version,
    Worktree { action: WorktreeAction },
    Terminal { action: TerminalAction },
    File { action: FileAction },
    Ports { action: PortsAction },
    Doctor { verbose: bool },
    AgentContext { terminal_id: Option<String> },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum WorktreeAction {
    List,
    Create {
        branch: String,
        base_ref: Option<String>,
        path: Option<String>,
    },
    Remove {
        path: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum TerminalAction {
    List,
    Open {
        cwd: Option<String>,
        title: Option<String>,
        initial_command: Option<String>,
    },
    Read {
        terminal_id: String,
        max_lines: usize,
        include_scrollback: bool,
    },
    Send {
        terminal_id: String,
        data: String,
        append_newline: bool,
        request_id: Option<String>,
    },
    Wait {
        terminal_id: String,
        timeout_ms: u64,
        idle_ms: Option<u64>,
        wait_for_exit: bool,
    },
    Kill {
        terminal_id: String,
        expected_claim_generation: Option<u64>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum FileAction {
    Diff {
        file_path: String,
        base_ref: Option<String>,
        focus: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum PortsAction {
    List { terminal_id: Option<String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliInvocation {
    pub global: GlobalOptions,
    pub command: CliCommand,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliErrorBody {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliOutput {
    pub ok: bool,
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CliErrorBody>,
}

impl CliOutput {
    pub fn ok(command: impl Into<String>, data: Value) -> Self {
        Self {
            ok: true,
            command: command.into(),
            data: Some(data),
            error: None,
        }
    }

    pub fn err(
        command: impl Into<String>,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            ok: false,
            command: command.into(),
            data: None,
            error: Some(CliErrorBody {
                code: code.into(),
                message: message.into(),
            }),
        }
    }

    #[must_use]
    pub fn exit_code(&self) -> i32 {
        if self.ok {
            return 0;
        }
        match self.error.as_ref().map(|e| e.code.as_str()) {
            Some("INVALID_ARGUMENTS") => 2,
            Some("FORBIDDEN" | "UNAUTHORIZED") => 3,
            Some("NOT_FOUND") => 4,
            _ => 1,
        }
    }

    #[must_use]
    pub fn format(&self, json_mode: bool) -> String {
        if json_mode {
            serde_json::to_string_pretty(self).unwrap_or_else(|_| "{\"ok\":false}".to_string())
        } else if self.ok {
            match &self.data {
                Some(Value::String(s)) => s.clone(),
                Some(v) => serde_json::to_string_pretty(v).unwrap_or_default(),
                None => "ok".to_string(),
            }
        } else if let Some(err) = &self.error {
            format!("error [{}]: {}", err.code, err.message)
        } else {
            "error".to_string()
        }
    }
}

/// Backend boundary for executing parsed CLI invocations.
/// Wave 1.5 binary wires an HTTP/IPC backend implementing this trait.
pub trait CliBackend {
    fn call_workspace_tool(
        &self,
        global: &GlobalOptions,
        tool: &str,
        arguments: Value,
    ) -> Result<Value, CliErrorBody>;

    fn kill_terminal(
        &self,
        global: &GlobalOptions,
        terminal_id: &str,
        expected_claim_generation: Option<u64>,
    ) -> Result<Value, CliErrorBody>;
}

/// Local fallback backend that handles `doctor` and `agent-context` from the
/// current environment and surfaces a clear `BACKEND_UNCONFIGURED` error for
/// RPC-backed operations when no host endpoint is attached.
#[derive(Default)]
pub struct LocalCliBackend;

impl CliBackend for LocalCliBackend {
    fn call_workspace_tool(
        &self,
        global: &GlobalOptions,
        tool: &str,
        _arguments: Value,
    ) -> Result<Value, CliErrorBody> {
        let endpoint = global
            .endpoint
            .clone()
            .or_else(|| std::env::var("TERMUL_API_ENDPOINT").ok());
        Err(CliErrorBody {
            code: "BACKEND_UNCONFIGURED".to_string(),
            message: match endpoint {
                Some(url) => format!(
                    "RPC transport for '{tool}' to '{url}' requires the Wave 1.5 CLI binary host adapter"
                ),
                None => format!(
                    "No Termul host endpoint configured for '{tool}'; pass --endpoint or set TERMUL_API_ENDPOINT"
                ),
            },
        })
    }

    fn kill_terminal(
        &self,
        global: &GlobalOptions,
        terminal_id: &str,
        _expected_claim_generation: Option<u64>,
    ) -> Result<Value, CliErrorBody> {
        self.call_workspace_tool(
            global,
            "terminal_kill",
            json!({ "terminalId": terminal_id }),
        )
    }
}

pub fn usage_text() -> &'static str {
    "Usage: termul [--json] [--endpoint <url>] [--project <id>] <command> [args]\n\n\
Commands:\n  \
worktree list | create <branch> [--base <ref>] [--path <dir>] | remove <path>\n  \
terminal list | open [--cwd <dir>] [--title <t>] [--cmd <c>] | read <id> [--lines <n>] [--no-scrollback] | send <id> <text> [--newline] [--request-id <id>] | wait <id> [--timeout-ms <n>] [--idle-ms <n>] [--no-exit] | kill <id> [--generation <n>]\n  \
file diff <path> [--base <ref>] [--focus]\n  \
ports list [--terminal <id>]\n  \
doctor [--verbose]\n  \
agent-context [--terminal <id>]\n"
}

fn next_flag_value(args: &[String], index: &mut usize, flag: &str) -> Result<String, CliErrorBody> {
    *index += 1;
    args.get(*index).cloned().ok_or_else(|| CliErrorBody {
        code: "INVALID_ARGUMENTS".to_string(),
        message: format!("Missing value for {flag}"),
    })
}

/// Parse CLI arguments (excluding argv[0]) into a typed [`CliInvocation`].
pub fn parse_args(args: &[String]) -> Result<CliInvocation, CliErrorBody> {
    let mut global = GlobalOptions::default();
    let mut rest = Vec::new();
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--json" => global.json = true,
            "--endpoint" => global.endpoint = Some(next_flag_value(args, &mut i, "--endpoint")?),
            "--token" => global.token = Some(next_flag_value(args, &mut i, "--token")?),
            "--project" | "-p" => {
                global.project_id = Some(next_flag_value(args, &mut i, "--project")?)
            }
            "-h" | "--help" if rest.is_empty() => {
                return Ok(CliInvocation {
                    global,
                    command: CliCommand::Help,
                });
            }
            "-V" | "--version" if rest.is_empty() => {
                return Ok(CliInvocation {
                    global,
                    command: CliCommand::Version,
                });
            }
            other => rest.push(other.to_string()),
        }
        i += 1;
    }

    let Some((head, tail)) = rest.split_first() else {
        return Ok(CliInvocation {
            global,
            command: CliCommand::Help,
        });
    };

    let command = match head.as_str() {
        "help" => CliCommand::Help,
        "version" => CliCommand::Version,
        "worktree" => CliCommand::Worktree {
            action: parse_worktree(tail)?,
        },
        "terminal" => CliCommand::Terminal {
            action: parse_terminal(tail)?,
        },
        "file" => CliCommand::File {
            action: parse_file(tail)?,
        },
        "ports" => CliCommand::Ports {
            action: parse_ports(tail)?,
        },
        "doctor" => {
            let mut verbose = false;
            for arg in tail {
                match arg.as_str() {
                    "--verbose" | "-v" => verbose = true,
                    other => {
                        return Err(CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: format!("Unknown doctor flag: {other}"),
                        })
                    }
                }
            }
            CliCommand::Doctor { verbose }
        }
        "agent-context" => {
            let mut terminal_id = None;
            let mut idx = 0;
            while idx < tail.len() {
                match tail[idx].as_str() {
                    "--terminal" => {
                        terminal_id = Some(next_flag_value(tail, &mut idx, "--terminal")?)
                    }
                    other => {
                        return Err(CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: format!("Unknown agent-context argument: {other}"),
                        })
                    }
                }
                idx += 1;
            }
            CliCommand::AgentContext { terminal_id }
        }
        other => {
            return Err(CliErrorBody {
                code: "INVALID_ARGUMENTS".to_string(),
                message: format!("Unknown command: {other}"),
            })
        }
    };

    Ok(CliInvocation { global, command })
}

fn parse_worktree(args: &[String]) -> Result<WorktreeAction, CliErrorBody> {
    let Some((sub, tail)) = args.split_first() else {
        return Err(CliErrorBody {
            code: "INVALID_ARGUMENTS".to_string(),
            message: "worktree requires a subcommand: list | create | remove".to_string(),
        });
    };
    match sub.as_str() {
        "list" => Ok(WorktreeAction::List),
        "create" => {
            let mut branch: Option<String> = None;
            let mut base_ref: Option<String> = None;
            let mut path: Option<String> = None;
            let mut idx = 0;
            while idx < tail.len() {
                match tail[idx].as_str() {
                    "--base" => base_ref = Some(next_flag_value(tail, &mut idx, "--base")?),
                    "--path" => path = Some(next_flag_value(tail, &mut idx, "--path")?),
                    val if !val.starts_with('-') && branch.is_none() => {
                        branch = Some(val.to_string())
                    }
                    other => {
                        return Err(CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: format!("Unexpected worktree create argument: {other}"),
                        })
                    }
                }
                idx += 1;
            }
            let branch = branch.ok_or_else(|| CliErrorBody {
                code: "INVALID_ARGUMENTS".to_string(),
                message: "worktree create requires <branch>".to_string(),
            })?;
            Ok(WorktreeAction::Create {
                branch,
                base_ref,
                path,
            })
        }
        "remove" => {
            let path = tail.first().cloned().ok_or_else(|| CliErrorBody {
                code: "INVALID_ARGUMENTS".to_string(),
                message: "worktree remove requires <path>".to_string(),
            })?;
            Ok(WorktreeAction::Remove { path })
        }
        other => Err(CliErrorBody {
            code: "INVALID_ARGUMENTS".to_string(),
            message: format!("Unknown worktree subcommand: {other}"),
        }),
    }
}

fn parse_terminal(args: &[String]) -> Result<TerminalAction, CliErrorBody> {
    let Some((sub, tail)) = args.split_first() else {
        return Err(CliErrorBody {
            code: "INVALID_ARGUMENTS".to_string(),
            message: "terminal requires a subcommand: list | open | read | send | wait | kill"
                .to_string(),
        });
    };
    match sub.as_str() {
        "list" => Ok(TerminalAction::List),
        "open" => {
            let mut cwd = None;
            let mut title = None;
            let mut initial_command = None;
            let mut idx = 0;
            while idx < tail.len() {
                match tail[idx].as_str() {
                    "--cwd" => cwd = Some(next_flag_value(tail, &mut idx, "--cwd")?),
                    "--title" => title = Some(next_flag_value(tail, &mut idx, "--title")?),
                    "--cmd" => initial_command = Some(next_flag_value(tail, &mut idx, "--cmd")?),
                    other => {
                        return Err(CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: format!("Unknown terminal open flag: {other}"),
                        })
                    }
                }
                idx += 1;
            }
            Ok(TerminalAction::Open {
                cwd,
                title,
                initial_command,
            })
        }
        "read" => {
            let mut terminal_id = None;
            let mut max_lines = 200usize;
            let mut include_scrollback = true;
            let mut idx = 0;
            while idx < tail.len() {
                match tail[idx].as_str() {
                    "--lines" => {
                        let raw = next_flag_value(tail, &mut idx, "--lines")?;
                        max_lines = raw.parse::<usize>().map_err(|_| CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: "Invalid --lines integer".to_string(),
                        })?;
                    }
                    "--scrollback" => include_scrollback = true,
                    "--no-scrollback" => include_scrollback = false,
                    val if !val.starts_with('-') && terminal_id.is_none() => {
                        terminal_id = Some(val.to_string())
                    }
                    other => {
                        return Err(CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: format!("Unexpected terminal read argument: {other}"),
                        })
                    }
                }
                idx += 1;
            }
            let terminal_id = terminal_id.ok_or_else(|| CliErrorBody {
                code: "INVALID_ARGUMENTS".to_string(),
                message: "terminal read requires <terminal-id>".to_string(),
            })?;
            Ok(TerminalAction::Read {
                terminal_id,
                max_lines,
                include_scrollback,
            })
        }
        "send" => {
            let mut positional = Vec::new();
            let mut append_newline = false;
            let mut request_id = None;
            let mut idx = 0;
            while idx < tail.len() {
                match tail[idx].as_str() {
                    "--newline" | "-n" => append_newline = true,
                    "--request-id" => {
                        request_id = Some(next_flag_value(tail, &mut idx, "--request-id")?)
                    }
                    val if !val.starts_with('-') => positional.push(val.to_string()),
                    other => {
                        return Err(CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: format!("Unexpected terminal send flag: {other}"),
                        })
                    }
                }
                idx += 1;
            }
            if positional.len() != 2 {
                return Err(CliErrorBody {
                    code: "INVALID_ARGUMENTS".to_string(),
                    message: "terminal send requires <terminal-id> <text>".to_string(),
                });
            }
            Ok(TerminalAction::Send {
                terminal_id: positional.remove(0),
                data: positional.remove(0),
                append_newline,
                request_id,
            })
        }
        "wait" => {
            let mut terminal_id = None;
            let mut timeout_ms = 30_000u64;
            let mut idle_ms = None;
            let mut wait_for_exit = true;
            let mut idx = 0;
            while idx < tail.len() {
                match tail[idx].as_str() {
                    "--timeout-ms" => {
                        let raw = next_flag_value(tail, &mut idx, "--timeout-ms")?;
                        timeout_ms = raw.parse::<u64>().map_err(|_| CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: "Invalid --timeout-ms integer".to_string(),
                        })?;
                    }
                    "--idle-ms" => {
                        let raw = next_flag_value(tail, &mut idx, "--idle-ms")?;
                        idle_ms = Some(raw.parse::<u64>().map_err(|_| CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: "Invalid --idle-ms integer".to_string(),
                        })?);
                    }
                    "--no-exit" => wait_for_exit = false,
                    val if !val.starts_with('-') && terminal_id.is_none() => {
                        terminal_id = Some(val.to_string())
                    }
                    other => {
                        return Err(CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: format!("Unexpected terminal wait argument: {other}"),
                        })
                    }
                }
                idx += 1;
            }
            let terminal_id = terminal_id.ok_or_else(|| CliErrorBody {
                code: "INVALID_ARGUMENTS".to_string(),
                message: "terminal wait requires <terminal-id>".to_string(),
            })?;
            Ok(TerminalAction::Wait {
                terminal_id,
                timeout_ms,
                idle_ms,
                wait_for_exit,
            })
        }
        "kill" => {
            let mut terminal_id = None;
            let mut expected_claim_generation = None;
            let mut idx = 0;
            while idx < tail.len() {
                match tail[idx].as_str() {
                    "--generation" => {
                        let raw = next_flag_value(tail, &mut idx, "--generation")?;
                        expected_claim_generation =
                            Some(raw.parse::<u64>().map_err(|_| CliErrorBody {
                                code: "INVALID_ARGUMENTS".to_string(),
                                message: "Invalid --generation integer".to_string(),
                            })?);
                    }
                    val if !val.starts_with('-') && terminal_id.is_none() => {
                        terminal_id = Some(val.to_string())
                    }
                    other => {
                        return Err(CliErrorBody {
                            code: "INVALID_ARGUMENTS".to_string(),
                            message: format!("Unexpected terminal kill argument: {other}"),
                        })
                    }
                }
                idx += 1;
            }
            let terminal_id = terminal_id.ok_or_else(|| CliErrorBody {
                code: "INVALID_ARGUMENTS".to_string(),
                message: "terminal kill requires <terminal-id>".to_string(),
            })?;
            Ok(TerminalAction::Kill {
                terminal_id,
                expected_claim_generation,
            })
        }
        other => Err(CliErrorBody {
            code: "INVALID_ARGUMENTS".to_string(),
            message: format!("Unknown terminal subcommand: {other}"),
        }),
    }
}

fn parse_file(args: &[String]) -> Result<FileAction, CliErrorBody> {
    let Some((sub, tail)) = args.split_first() else {
        return Err(CliErrorBody {
            code: "INVALID_ARGUMENTS".to_string(),
            message: "file requires a subcommand: diff".to_string(),
        });
    };
    if sub != "diff" {
        return Err(CliErrorBody {
            code: "INVALID_ARGUMENTS".to_string(),
            message: format!("Unknown file subcommand: {sub}"),
        });
    }
    let mut file_path = None;
    let mut base_ref = None;
    let mut focus = false;
    let mut idx = 0;
    while idx < tail.len() {
        match tail[idx].as_str() {
            "--base" => base_ref = Some(next_flag_value(tail, &mut idx, "--base")?),
            "--focus" => focus = true,
            val if !val.starts_with('-') && file_path.is_none() => {
                file_path = Some(val.to_string())
            }
            other => {
                return Err(CliErrorBody {
                    code: "INVALID_ARGUMENTS".to_string(),
                    message: format!("Unexpected file diff argument: {other}"),
                })
            }
        }
        idx += 1;
    }
    let file_path = file_path.ok_or_else(|| CliErrorBody {
        code: "INVALID_ARGUMENTS".to_string(),
        message: "file diff requires <file-path>".to_string(),
    })?;
    Ok(FileAction::Diff {
        file_path,
        base_ref,
        focus,
    })
}

fn parse_ports(args: &[String]) -> Result<PortsAction, CliErrorBody> {
    let tail = match args.first().map(String::as_str) {
        None | Some("list") => args.get(1..).unwrap_or(&[]),
        Some(other) if other.starts_with('-') => args,
        Some(other) => {
            return Err(CliErrorBody {
                code: "INVALID_ARGUMENTS".to_string(),
                message: format!("Unknown ports subcommand: {other}"),
            })
        }
    };
    let mut terminal_id = None;
    let mut idx = 0;
    while idx < tail.len() {
        match tail[idx].as_str() {
            "--terminal" => terminal_id = Some(next_flag_value(tail, &mut idx, "--terminal")?),
            other => {
                return Err(CliErrorBody {
                    code: "INVALID_ARGUMENTS".to_string(),
                    message: format!("Unexpected ports argument: {other}"),
                })
            }
        }
        idx += 1;
    }
    Ok(PortsAction::List { terminal_id })
}

fn collect_agent_context_from_env(
    global: &GlobalOptions,
    terminal_override: Option<&str>,
) -> Value {
    let terminal_id = terminal_override
        .map(str::to_string)
        .or_else(|| std::env::var("SE_TERMINAL_ID").ok())
        .or_else(|| std::env::var("SE_AGENT_HOOK_PTY_ID").ok());
    let project_id = global
        .project_id
        .clone()
        .or_else(|| std::env::var("SE_PROJECT_ID").ok());
    let hook_instance = std::env::var("SE_AGENT_HOOK_INSTANCE").ok();
    let hook_generation = std::env::var("SE_AGENT_HOOK_GENERATION")
        .ok()
        .and_then(|v| v.parse::<u64>().ok());
    let cwd = std::env::current_dir()
        .ok()
        .map(|p| p.to_string_lossy().into_owned());

    json!({
        "terminalId": terminal_id,
        "projectId": project_id,
        "hookInstance": hook_instance,
        "hookGeneration": hook_generation,
        "cwd": cwd,
        "osc7501Supported": true,
        "commands": ["worktree", "terminal", "file", "ports", "doctor", "agent-context"],
    })
}

fn run_doctor(global: &GlobalOptions, verbose: bool) -> Value {
    let mut checks: BTreeMap<&str, Value> = BTreeMap::new();
    let has_terminal_env = std::env::var("SE_TERMINAL_ID").is_ok();
    let has_hook_env = std::env::var("SE_AGENT_HOOK_INSTANCE").is_ok();
    let endpoint = global
        .endpoint
        .clone()
        .or_else(|| std::env::var("TERMUL_API_ENDPOINT").ok());
    checks.insert(
        "terminalEnv",
        json!({ "ok": has_terminal_env, "detail": if has_terminal_env { "SE_TERMINAL_ID present" } else { "running outside managed PTY" } }),
    );
    checks.insert(
        "agentHooksEnv",
        json!({ "ok": has_hook_env, "detail": if has_hook_env { "SE_AGENT_HOOK_INSTANCE present" } else { "hook instance env not set" } }),
    );
    checks.insert(
        "hostEndpoint",
        json!({ "ok": endpoint.is_some(), "endpoint": endpoint }),
    );
    json!({
        "healthy": has_terminal_env || endpoint.is_some(),
        "verbose": verbose,
        "checks": checks,
    })
}

/// Dispatch a parsed CLI invocation against `backend` and return a structured [`CliOutput`].
pub fn dispatch(invocation: &CliInvocation, backend: &dyn CliBackend) -> CliOutput {
    let g = &invocation.global;
    match &invocation.command {
        CliCommand::Help => CliOutput::ok("help", json!({ "usage": usage_text() })),
        CliCommand::Version => CliOutput::ok(
            "version",
            json!({
                "name": "termul",
                "version": option_env!("CARGO_PKG_VERSION").unwrap_or("0.0.0"),
            }),
        ),
        CliCommand::Doctor { verbose } => CliOutput::ok("doctor", run_doctor(g, *verbose)),
        CliCommand::AgentContext { terminal_id } => CliOutput::ok(
            "agent-context",
            collect_agent_context_from_env(g, terminal_id.as_deref()),
        ),
        CliCommand::Worktree { action } => match action {
            WorktreeAction::List => wrap(
                "worktree.list",
                backend.call_workspace_tool(g, "project_list", json!({})),
            ),
            WorktreeAction::Create {
                branch,
                base_ref,
                path,
            } => {
                let mut map = serde_json::Map::new();
                if let Some(pid) = &g.project_id {
                    map.insert("projectId".into(), json!(pid));
                }
                map.insert("branch".into(), json!(branch));
                if let Some(r) = base_ref {
                    map.insert("baseRef".into(), json!(r));
                }
                if let Some(p) = path {
                    map.insert("path".into(), json!(p));
                }
                wrap(
                    "worktree.create",
                    backend.call_workspace_tool(g, "worktree_create", Value::Object(map)),
                )
            }
            WorktreeAction::Remove { path } => wrap(
                "worktree.remove",
                backend.call_workspace_tool(g, "worktree_remove", json!({ "path": path })),
            ),
        },
        CliCommand::Terminal { action } => match action {
            TerminalAction::List => wrap(
                "terminal.list",
                backend.call_workspace_tool(g, "terminal_list", json!({})),
            ),
            TerminalAction::Open {
                cwd,
                title,
                initial_command,
            } => {
                let mut map = serde_json::Map::new();
                if let Some(pid) = &g.project_id {
                    map.insert("projectId".into(), json!(pid));
                }
                if let Some(c) = cwd {
                    map.insert("cwd".into(), json!(c));
                }
                if let Some(t) = title {
                    map.insert("title".into(), json!(t));
                }
                if let Some(cmd) = initial_command {
                    map.insert("initialCommand".into(), json!(cmd));
                }
                wrap(
                    "terminal.open",
                    backend.call_workspace_tool(g, "terminal_open", Value::Object(map)),
                )
            }
            TerminalAction::Read {
                terminal_id,
                max_lines,
                include_scrollback,
            } => {
                let mut map = serde_json::Map::new();
                map.insert("terminalId".into(), json!(terminal_id));
                map.insert("maxLines".into(), json!(max_lines));
                map.insert("includeScrollback".into(), json!(include_scrollback));
                if let Some(pid) = &g.project_id {
                    map.insert("projectId".into(), json!(pid));
                }
                wrap(
                    "terminal.read",
                    backend.call_workspace_tool(g, "terminal_read", Value::Object(map)),
                )
            }
            TerminalAction::Send {
                terminal_id,
                data,
                append_newline,
                request_id,
            } => {
                let mut map = serde_json::Map::new();
                map.insert("terminalId".into(), json!(terminal_id));
                map.insert("data".into(), json!(data));
                map.insert("appendNewline".into(), json!(append_newline));
                if let Some(req) = request_id {
                    map.insert("requestId".into(), json!(req));
                }
                if let Some(pid) = &g.project_id {
                    map.insert("projectId".into(), json!(pid));
                }
                wrap(
                    "terminal.send",
                    backend.call_workspace_tool(g, "terminal_send", Value::Object(map)),
                )
            }
            TerminalAction::Wait {
                terminal_id,
                timeout_ms,
                idle_ms,
                wait_for_exit,
            } => {
                let mut map = serde_json::Map::new();
                map.insert("terminalId".into(), json!(terminal_id));
                map.insert("timeoutMs".into(), json!(timeout_ms));
                map.insert("waitForExit".into(), json!(wait_for_exit));
                if let Some(idle) = idle_ms {
                    map.insert("idleMs".into(), json!(idle));
                }
                if let Some(pid) = &g.project_id {
                    map.insert("projectId".into(), json!(pid));
                }
                wrap(
                    "terminal.wait",
                    backend.call_workspace_tool(g, "terminal_wait", Value::Object(map)),
                )
            }
            TerminalAction::Kill {
                terminal_id,
                expected_claim_generation,
            } => wrap(
                "terminal.kill",
                backend.kill_terminal(g, terminal_id, *expected_claim_generation),
            ),
        },
        CliCommand::File { action } => match action {
            FileAction::Diff {
                file_path,
                base_ref,
                focus,
            } => {
                let mut map = serde_json::Map::new();
                if let Some(pid) = &g.project_id {
                    map.insert("projectId".into(), json!(pid));
                }
                map.insert("filePath".into(), json!(file_path));
                map.insert("focusWindow".into(), json!(focus));
                if let Some(r) = base_ref {
                    map.insert("baseRef".into(), json!(r));
                }
                wrap(
                    "file.diff",
                    backend.call_workspace_tool(g, "file_open_diff", Value::Object(map)),
                )
            }
        },
        CliCommand::Ports { action } => match action {
            PortsAction::List { terminal_id } => {
                let mut map = serde_json::Map::new();
                if let Some(pid) = &g.project_id {
                    map.insert("projectId".into(), json!(pid));
                }
                if let Some(tid) = terminal_id {
                    map.insert("terminalId".into(), json!(tid));
                }
                wrap(
                    "ports.list",
                    backend.call_workspace_tool(g, "ports_list", Value::Object(map)),
                )
            }
        },
    }
}

fn wrap(command: &str, result: Result<Value, CliErrorBody>) -> CliOutput {
    match result {
        Ok(data) => CliOutput::ok(command, data),
        Err(err) => CliOutput::err(command, err.code, err.message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct RecordingBackend {
        calls: RefCell<Vec<(String, Value)>>,
    }

    impl RecordingBackend {
        fn new() -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
            }
        }
    }

    impl CliBackend for RecordingBackend {
        fn call_workspace_tool(
            &self,
            _global: &GlobalOptions,
            tool: &str,
            arguments: Value,
        ) -> Result<Value, CliErrorBody> {
            self.calls
                .borrow_mut()
                .push((tool.to_string(), arguments.clone()));
            Ok(json!({ "tool": tool, "args": arguments }))
        }

        fn kill_terminal(
            &self,
            _global: &GlobalOptions,
            terminal_id: &str,
            expected_claim_generation: Option<u64>,
        ) -> Result<Value, CliErrorBody> {
            let payload = json!({
                "terminalId": terminal_id,
                "expectedClaimGeneration": expected_claim_generation,
            });
            self.calls
                .borrow_mut()
                .push(("terminal_kill".to_string(), payload.clone()));
            Ok(payload)
        }
    }

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parses_and_dispatches_all_six_command_groups_with_json_output() {
        let backend = RecordingBackend::new();

        // 1. worktree create
        let inv = parse_args(&argv(&[
            "--json",
            "--project",
            "proj-1",
            "worktree",
            "create",
            "feat/cli",
            "--base",
            "main",
        ]))
        .unwrap();
        assert!(inv.global.json);
        let out = dispatch(&inv, &backend);
        assert!(out.ok);
        assert_eq!(out.exit_code(), 0);
        let parsed: Value = serde_json::from_str(&out.format(true)).unwrap();
        assert_eq!(parsed["command"], "worktree.create");
        assert_eq!(parsed["data"]["args"]["branch"], "feat/cli");

        // 2. terminal send + kill with generation fence
        let inv = parse_args(&argv(&[
            "--json",
            "terminal",
            "send",
            "term-9",
            "cargo test",
            "--newline",
            "--request-id",
            "req-42",
        ]))
        .unwrap();
        let out = dispatch(&inv, &backend);
        assert!(out.ok);
        assert_eq!(out.data.as_ref().unwrap()["args"]["requestId"], "req-42");

        let inv = parse_args(&argv(&["terminal", "kill", "term-9", "--generation", "7"])).unwrap();
        let out = dispatch(&inv, &backend);
        assert!(out.ok);
        assert_eq!(
            out.data.as_ref().unwrap()["expectedClaimGeneration"],
            json!(7)
        );

        // 3. file diff
        let inv = parse_args(&argv(&[
            "--project",
            "proj-1",
            "file",
            "diff",
            "src/lib.rs",
            "--focus",
        ]))
        .unwrap();
        let out = dispatch(&inv, &backend);
        assert!(out.ok);
        assert_eq!(out.data.as_ref().unwrap()["tool"], "file_open_diff");

        // 4. ports list
        let inv = parse_args(&argv(&["ports", "list", "--terminal", "term-9"])).unwrap();
        let out = dispatch(&inv, &backend);
        assert!(out.ok);
        assert_eq!(out.data.as_ref().unwrap()["tool"], "ports_list");

        // 5. doctor
        let inv = parse_args(&argv(&["--json", "doctor", "--verbose"])).unwrap();
        let out = dispatch(&inv, &backend);
        assert!(out.ok);
        assert_eq!(out.data.as_ref().unwrap()["verbose"], true);

        // 6. agent-context
        let inv = parse_args(&argv(&[
            "--json",
            "agent-context",
            "--terminal",
            "term-ctx",
        ]))
        .unwrap();
        let out = dispatch(&inv, &backend);
        assert!(out.ok);
        assert_eq!(out.data.as_ref().unwrap()["terminalId"], "term-ctx");
        assert_eq!(out.data.as_ref().unwrap()["osc7501Supported"], true);
    }

    #[test]
    fn rejects_invalid_arguments_with_exit_code_2() {
        let err = parse_args(&argv(&["unknown-cmd"])).unwrap_err();
        assert_eq!(err.code, "INVALID_ARGUMENTS");
        let out = CliOutput::err("parse", err.code, err.message);
        assert_eq!(out.exit_code(), 2);

        assert!(parse_args(&argv(&["terminal", "read"])).is_err());
        assert!(parse_args(&argv(&["terminal", "kill", "t", "--generation", "nan"])).is_err());
        assert!(parse_args(&argv(&["file", "diff"])).is_err());
        assert!(parse_args(&argv(&["worktree", "create"])).is_err());
    }
}
