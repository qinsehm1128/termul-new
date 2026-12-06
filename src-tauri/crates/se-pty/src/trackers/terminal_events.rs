use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::broadcast;

use super::git_tracker::GitStatus;
use super::osc_program_status::ProgramStatusUpdate;

const EVENT_CAPACITY: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalDisplayMode {
    Phone,
    Desktop,
}

impl TerminalDisplayMode {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "phone" => Ok(Self::Phone),
            "desktop" => Ok(Self::Desktop),
            other => Err(format!("invalid display mode: {other}")),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalEvent {
    Exit {
        terminal_id: String,
        exit_code: Option<i32>,
        signal: Option<i32>,
    },
    CwdChanged {
        terminal_id: String,
        cwd: String,
    },
    GitBranchChanged {
        terminal_id: String,
        branch: Option<String>,
    },
    GitStatusChanged {
        terminal_id: String,
        status: Option<GitStatus>,
    },
    ExitCodeChanged {
        terminal_id: String,
        exit_code: i32,
    },
    /// The child set the window title via OSC 0/2. Distinct from the
    /// cwd-derived display title in the terminal catalog: this is what the
    /// program running in the terminal calls itself, which is how an agent
    /// reports whether it is working or waiting. `None` means it cleared it.
    OscTitleChanged {
        terminal_id: String,
        title: Option<String>,
    },
    /// The child reported structured program status via OSC 7501.
    /// `None` means the program explicitly cleared its reported status.
    ProgramStatusChanged {
        terminal_id: String,
        update: Option<ProgramStatusUpdate>,
    },
    Spawned {
        terminal_id: String,
        project_id: Option<String>,
        conversation_id: Option<String>,
        cwd: String,
        cols: u16,
        rows: u16,
        shell: String,
    },
    DisplayModeChanged {
        terminal_id: String,
        mode: TerminalDisplayMode,
        cols: u16,
        rows: u16,
    },
}

impl TerminalEvent {
    pub fn terminal_id(&self) -> &str {
        match self {
            Self::Exit { terminal_id, .. }
            | Self::CwdChanged { terminal_id, .. }
            | Self::GitBranchChanged { terminal_id, .. }
            | Self::GitStatusChanged { terminal_id, .. }
            | Self::ExitCodeChanged { terminal_id, .. }
            | Self::OscTitleChanged { terminal_id, .. }
            | Self::ProgramStatusChanged { terminal_id, .. }
            | Self::Spawned { terminal_id, .. }
            | Self::DisplayModeChanged { terminal_id, .. } => terminal_id,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalStateSnapshot {
    pub cwd: Option<String>,
    pub git_branch: Option<String>,
    pub git_status: Option<GitStatus>,
    pub exit_code: Option<i32>,
    pub exited: bool,
    /// Latest OSC 0/2 title reported by the child, retained so a client that
    /// attaches mid-session sees it without waiting for the next change.
    pub osc_title: Option<String>,
    /// Latest OSC 7501 structured program status reported by the child.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program_status: Option<ProgramStatusUpdate>,
}

/// Where the desktop renderer's terminal events go. The GUI implements it
/// with Tauri's emitter; this crate only names the events and their payloads.
pub trait DesktopEventSink: Send + Sync {
    fn emit(&self, event: &str, payload: serde_json::Value) -> Result<(), String>;
}

#[derive(Clone)]
pub struct TerminalEventHub {
    tx: Arc<broadcast::Sender<TerminalEvent>>,
    desktop: Option<Arc<dyn DesktopEventSink>>,
    snapshots: Arc<RwLock<HashMap<String, TerminalStateSnapshot>>>,
}

impl TerminalEventHub {
    pub fn desktop(sink: Arc<dyn DesktopEventSink>) -> Self {
        Self {
            tx: Arc::new(broadcast::channel(EVENT_CAPACITY).0),
            desktop: Some(sink),
            snapshots: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn standalone() -> Self {
        Self {
            tx: Arc::new(broadcast::channel(EVENT_CAPACITY).0),
            desktop: None,
            snapshots: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<TerminalEvent> {
        self.tx.subscribe()
    }

    pub fn snapshot(&self, terminal_id: &str) -> TerminalStateSnapshot {
        self.snapshots
            .read()
            .get(terminal_id)
            .cloned()
            .unwrap_or_default()
    }

    pub fn program_status(&self, terminal_id: &str) -> Option<ProgramStatusUpdate> {
        self.snapshots
            .read()
            .get(terminal_id)
            .and_then(|snapshot| snapshot.program_status.clone())
    }

    pub fn remove(&self, terminal_id: &str) {
        self.snapshots.write().remove(terminal_id);
    }

    pub fn emit(&self, event: TerminalEvent) {
        {
            let mut snapshots = self.snapshots.write();
            let terminal_id = match &event {
                TerminalEvent::Exit { terminal_id, .. }
                | TerminalEvent::CwdChanged { terminal_id, .. }
                | TerminalEvent::GitBranchChanged { terminal_id, .. }
                | TerminalEvent::GitStatusChanged { terminal_id, .. }
                | TerminalEvent::ExitCodeChanged { terminal_id, .. }
                | TerminalEvent::OscTitleChanged { terminal_id, .. }
                | TerminalEvent::ProgramStatusChanged { terminal_id, .. }
                | TerminalEvent::Spawned { terminal_id, .. }
                | TerminalEvent::DisplayModeChanged { terminal_id, .. } => terminal_id.clone(),
            };
            let snapshot = snapshots.entry(terminal_id).or_default();
            match &event {
                TerminalEvent::Exit { exit_code, .. } => {
                    snapshot.exited = true;
                    snapshot.exit_code = *exit_code;
                }
                TerminalEvent::CwdChanged { cwd, .. } => snapshot.cwd = Some(cwd.clone()),
                TerminalEvent::GitBranchChanged { branch, .. } => {
                    snapshot.git_branch = branch.clone()
                }
                TerminalEvent::GitStatusChanged { status, .. } => {
                    snapshot.git_status = status.clone()
                }
                TerminalEvent::ExitCodeChanged { exit_code, .. } => {
                    snapshot.exit_code = Some(*exit_code)
                }
                TerminalEvent::OscTitleChanged { title, .. } => snapshot.osc_title = title.clone(),
                TerminalEvent::ProgramStatusChanged { update, .. } => {
                    snapshot.program_status = update.clone()
                }
                TerminalEvent::Spawned { cwd, .. } => snapshot.cwd = Some(cwd.clone()),
                TerminalEvent::DisplayModeChanged { .. } => {}
            }
        }
        let _ = self.tx.send(event.clone());
        let Some(sink) = &self.desktop else {
            return;
        };
        let (name, payload) = match event {
            TerminalEvent::Exit {
                terminal_id,
                exit_code,
                signal,
            } => (
                "terminal-exit",
                serde_json::json!({ "id": terminal_id, "exitCode": exit_code, "signal": signal }),
            ),
            TerminalEvent::CwdChanged { terminal_id, cwd } => (
                "terminal-cwd-changed",
                serde_json::json!({ "terminalId": terminal_id, "cwd": cwd }),
            ),
            TerminalEvent::GitBranchChanged {
                terminal_id,
                branch,
            } => (
                "terminal-git-branch-changed",
                serde_json::json!({ "terminalId": terminal_id, "branch": branch }),
            ),
            TerminalEvent::GitStatusChanged {
                terminal_id,
                status,
            } => (
                "terminal-git-status-changed",
                serde_json::json!({ "terminalId": terminal_id, "status": status }),
            ),
            TerminalEvent::ExitCodeChanged {
                terminal_id,
                exit_code,
            } => (
                "terminal-exit-code-changed",
                serde_json::json!({ "terminalId": terminal_id, "exitCode": exit_code }),
            ),
            TerminalEvent::OscTitleChanged { terminal_id, title } => (
                "terminal-osc-title-changed",
                serde_json::json!({ "terminalId": terminal_id, "oscTitle": title }),
            ),
            TerminalEvent::ProgramStatusChanged {
                terminal_id,
                update,
            } => (
                "terminal-program-status-changed",
                serde_json::json!({ "terminalId": terminal_id, "programStatus": update }),
            ),
            TerminalEvent::Spawned {
                terminal_id,
                project_id,
                conversation_id,
                cwd,
                cols,
                rows,
                shell,
            } => (
                "terminal-spawned",
                serde_json::json!({
                    "terminalId": terminal_id,
                    "projectId": project_id,
                    "conversationId": conversation_id,
                    "cwd": cwd,
                    "cols": cols,
                    "rows": rows,
                    "shell": shell
                }),
            ),
            TerminalEvent::DisplayModeChanged {
                terminal_id,
                mode,
                cols,
                rows,
            } => (
                "terminal-display-mode-changed",
                serde_json::json!({
                    "terminalId": terminal_id,
                    "mode": mode,
                    "cols": cols,
                    "rows": rows
                }),
            ),
        };
        if let Err(error) = sink.emit(name, payload) {
            log::error!("failed to emit terminal event to desktop renderer: {error}");
        }
    }
}

impl Default for TerminalEventHub {
    fn default() -> Self {
        Self::standalone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    #[derive(Default)]
    struct RecordingSink(Mutex<Vec<(String, serde_json::Value)>>);

    impl DesktopEventSink for RecordingSink {
        fn emit(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
            self.0.lock().push((event.to_string(), payload));
            Ok(())
        }
    }

    #[test]
    fn desktop_sink_receives_the_renderer_event_names_and_payloads() {
        let sink = Arc::new(RecordingSink::default());
        let hub = TerminalEventHub::desktop(sink.clone());
        hub.emit(TerminalEvent::Exit {
            terminal_id: "t1".into(),
            exit_code: Some(2),
            signal: None,
        });
        hub.emit(TerminalEvent::CwdChanged {
            terminal_id: "t1".into(),
            cwd: "/tmp".into(),
        });
        hub.emit(TerminalEvent::OscTitleChanged {
            terminal_id: "t1".into(),
            title: Some("claude".into()),
        });
        assert_eq!(
            *sink.0.lock(),
            vec![
                (
                    "terminal-exit".to_string(),
                    serde_json::json!({ "id": "t1", "exitCode": 2, "signal": null })
                ),
                (
                    "terminal-cwd-changed".to_string(),
                    serde_json::json!({ "terminalId": "t1", "cwd": "/tmp" })
                ),
                (
                    "terminal-osc-title-changed".to_string(),
                    serde_json::json!({ "terminalId": "t1", "oscTitle": "claude" })
                ),
            ]
        );
    }

    #[test]
    fn standalone_hub_still_broadcasts_and_snapshots() {
        let hub = TerminalEventHub::standalone();
        let mut rx = hub.subscribe();
        hub.emit(TerminalEvent::CwdChanged {
            terminal_id: "t1".into(),
            cwd: "/tmp".into(),
        });
        assert_eq!(rx.try_recv().unwrap().terminal_id(), "t1");
        assert_eq!(hub.snapshot("t1").cwd.as_deref(), Some("/tmp"));
    }
}
