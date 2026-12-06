//! Composition shared by desktop, standalone, MCP bridge and web adapters.
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use tokio_util::sync::CancellationToken;

use super::{
    host_capabilities::{HostCapabilityBackend, HostCapabilityError},
    host_policy::{profile_fingerprint, HostAccessPolicy, HostGrants, HostPolicyStore},
    workspace::{TerminalSendDedupeCache, WorkspaceCatalog},
};
use crate::{
    ssh::automation::{CallContext, ProfileSource, SshAutomationService},
    web::project_registry::{ProjectRegistry, ProjectSummary},
};

pub use crate::ssh::command_policy::CommandPolicyPreview;

/// Host-side effects for workspace mutations. The catalog authorizes the call;
/// the host implementation owns persistence, UI events and PTY spawning.
#[async_trait]
pub trait WorkspaceHostActions: Send + Sync {
    async fn on_project_imported(
        &self,
        project: &ProjectSummary,
        group_id: Option<&str>,
        activate: bool,
    ) -> Result<(), HostCapabilityError>;
    async fn on_project_removed(&self, project_id: &str) -> Result<(), HostCapabilityError>;
    async fn open_terminal(
        &self,
        request: OpenTerminalRequest,
    ) -> Result<OpenTerminalOutcome, HostCapabilityError>;
    async fn read_terminal(
        &self,
        _request: TerminalReadRequest,
    ) -> Result<TerminalReadOutcome, HostCapabilityError> {
        Err(HostCapabilityError::new(
            "HOST_UNAVAILABLE",
            "Terminal read host action is unavailable",
        ))
    }
    async fn send_terminal(
        &self,
        _request: TerminalSendRequest,
    ) -> Result<TerminalSendOutcome, HostCapabilityError> {
        Err(HostCapabilityError::new(
            "HOST_UNAVAILABLE",
            "Terminal send host action is unavailable",
        ))
    }
    async fn wait_terminal(
        &self,
        _request: TerminalWaitRequest,
    ) -> Result<TerminalWaitOutcome, HostCapabilityError> {
        Err(HostCapabilityError::new(
            "HOST_UNAVAILABLE",
            "Terminal wait host action is unavailable",
        ))
    }
    async fn create_worktree(
        &self,
        _request: WorktreeCreateRequest,
    ) -> Result<WorktreeCreateOutcome, HostCapabilityError> {
        Err(HostCapabilityError::new(
            "HOST_UNAVAILABLE",
            "Worktree creation host action is unavailable",
        ))
    }
    async fn open_file_diff(
        &self,
        _request: FileOpenDiffRequest,
    ) -> Result<FileOpenDiffOutcome, HostCapabilityError> {
        Err(HostCapabilityError::new(
            "HOST_UNAVAILABLE",
            "File diff host action is unavailable",
        ))
    }
    async fn list_ports(
        &self,
        _request: PortsListRequest,
    ) -> Result<PortsListOutcome, HostCapabilityError> {
        Err(HostCapabilityError::new(
            "HOST_UNAVAILABLE",
            "Ports listing host action is unavailable",
        ))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalReadRequest {
    pub terminal_id: String,
    pub project_id: Option<String>,
    pub max_lines: usize,
    pub max_bytes: usize,
    pub include_scrollback: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalReadOutcome {
    pub terminal_id: String,
    pub content: String,
    pub line_count: usize,
    pub truncated: bool,
    pub latest_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalSendRequest {
    pub terminal_id: String,
    pub project_id: Option<String>,
    pub data: String,
    pub append_newline: bool,
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSendOutcome {
    pub terminal_id: String,
    pub bytes_written: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default)]
    pub deduplicated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalWaitRequest {
    pub terminal_id: String,
    pub project_id: Option<String>,
    pub timeout_ms: u64,
    pub idle_ms: Option<u64>,
    pub wait_for_exit: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWaitOutcome {
    pub terminal_id: String,
    /// One of: "exited", "idle", "timed_out".
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeCreateRequest {
    pub project_id: String,
    pub project_root: String,
    pub branch: String,
    pub base_ref: Option<String>,
    pub target_path: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreateOutcome {
    pub project_id: String,
    pub branch: String,
    pub path: String,
    pub created: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileOpenDiffRequest {
    pub project_id: String,
    pub project_root: String,
    pub file_path: String,
    pub base_ref: Option<String>,
    pub focus_window: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileOpenDiffOutcome {
    pub project_id: String,
    pub file_path: String,
    pub opened: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortsListRequest {
    pub project_id: Option<String>,
    pub terminal_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortEntry {
    pub port: u16,
    pub protocol: String,
    pub address: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortsListOutcome {
    pub ports: Vec<PortEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenTerminalRequest {
    pub project_id: Option<String>,
    pub cwd: String,
    pub title: Option<String>,
    pub focus_window: bool,
    pub initial_command: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenTerminalOutcome {
    pub terminal_id: String,
    pub project_id: Option<String>,
    pub quick_terminal_id: Option<String>,
    pub cwd: String,
    pub title: Option<String>,
    pub target_route: String,
    pub focused_window: bool,
    pub command_dispatched: bool,
    pub host_mode: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandPolicyPreviewRequest {
    pub profile_id: String,
    pub operation: String,
    pub command: String,
    pub policy: Option<HostAccessPolicy>,
}

pub struct HostCapabilityService {
    pub policy: Arc<HostPolicyStore>,
    pub profiles: Arc<dyn ProfileSource>,
    pub registry: Arc<ProjectRegistry>,
    ssh: Arc<SshAutomationService>,
    grants: Arc<HostGrants>,
    host_mode: &'static str,
    workspace_actions: Option<Arc<dyn WorkspaceHostActions>>,
    send_dedupe: Arc<TerminalSendDedupeCache>,
}

impl HostCapabilityService {
    pub fn new(
        policy: Arc<HostPolicyStore>,
        profiles: Arc<dyn ProfileSource>,
        registry: Arc<ProjectRegistry>,
        ssh: Arc<SshAutomationService>,
        host_mode: &'static str,
    ) -> Self {
        let grants = Arc::new(HostGrants {
            store: policy.clone(),
            profiles: profiles.clone(),
            caller_id: "mcp-global".into(),
        });
        Self {
            policy,
            profiles,
            registry,
            ssh,
            grants,
            host_mode,
            workspace_actions: None,
            send_dedupe: Arc::new(TerminalSendDedupeCache::new()),
        }
    }

    /// Optional host effects for workspace mutations. Existing unit tests that
    /// call [`Self::new`] keep compiling without actions; mutation tools then
    /// fail closed with `HOST_UNAVAILABLE`.
    pub fn with_workspace_actions(mut self, actions: Arc<dyn WorkspaceHostActions>) -> Self {
        self.workspace_actions = Some(actions);
        self
    }

    /// Management adapters must authorize the operator before calling this.
    pub fn access_view(&self) -> Result<Value, HostCapabilityError> {
        let profiles = self.profiles.list_profiles().map_err(|_| {
            HostCapabilityError::new("PROFILES_UNAVAILABLE", "SSH profiles cannot be read")
        })?;
        let profiles: Vec<_> = profiles
            .iter()
            .map(|p| {
                json!({
                    "profileId":p.id,"name":p.name,"host":p.host,"port":p.port,
                    "username":p.username,"authMethod":p.auth_method,"tags":p.tags,
                    "fingerprint":profile_fingerprint(p)
                })
            })
            .collect();
        let projects: Vec<_> = self
            .registry
            .snapshot()
            .projects
            .iter()
            .map(|p| json!({"id":p.id,"name":p.name}))
            .collect();
        Ok(
            json!({"policy":self.policy.snapshot(),"profiles":profiles,"projects":projects,"hostMode":self.host_mode}),
        )
    }

    /// Local management diagnostic only: a non-match is never an execution grant.
    pub fn preview(
        &self,
        request: CommandPolicyPreviewRequest,
    ) -> Result<CommandPolicyPreview, HostCapabilityError> {
        if !["execute", "job_start"].contains(&request.operation.as_str())
            || request.profile_id.is_empty()
            || request.profile_id.len() > 256
        {
            return Err(HostCapabilityError::new(
                "INVALID_ARGUMENTS",
                "Invalid preview request",
            ));
        }
        crate::ssh::command_policy::validate_command(&request.command).map_err(|_| {
            HostCapabilityError::new("INVALID_ARGUMENTS", "Invalid preview command")
        })?;
        let snapshot = self.policy.compiled_snapshot();
        let revision = snapshot.policy.revision;
        let draft = request.policy.is_some();
        let (policy, commands) = match request.policy {
            Some(policy) => {
                let commands = Arc::new(super::host_policy::compile(&policy)?);
                (policy, commands)
            }
            None => (snapshot.policy, snapshot.commands),
        };
        let profiles = self.profiles.list_profiles().map_err(|_| {
            HostCapabilityError::new("PROFILES_UNAVAILABLE", "SSH profiles cannot be read")
        })?;
        let profile = profiles.iter().find(|p| p.id == request.profile_id);
        let grant = policy.ssh.profiles.get(&request.profile_id);
        let blocked_by = if !policy.enabled
            || !grant.is_some_and(|g| g.operations.contains(&request.operation))
        {
            Some("permission_denied")
        } else if profile.is_none() {
            Some("profile_not_found")
        } else if !draft
            && policy.profile_fingerprints.get(&request.profile_id)
                != profile.map(profile_fingerprint).as_ref()
        {
            Some("profile_identity_changed")
        } else {
            None
        };
        let matches = commands
            .evaluate(&request.profile_id, &request.command)
            .map_err(|_| {
                HostCapabilityError::new("INVALID_ARGUMENTS", "Invalid preview command")
            })?;
        Ok(CommandPolicyPreview {
            outcome: if matches.is_empty() {
                "not_matched"
            } else {
                "matched"
            }
            .into(),
            matches,
            policy_revision: revision,
            draft,
            blocked_by: blocked_by.map(str::to_string),
        })
    }

    pub fn put_access(
        &self,
        expected_revision: u64,
        policy: HostAccessPolicy,
    ) -> Result<HostAccessPolicy, HostCapabilityError> {
        let profiles = self.profiles.list_profiles().map_err(|_| {
            HostCapabilityError::new("PROFILES_UNAVAILABLE", "SSH profiles cannot be read")
        })?;
        self.policy.put(expected_revision, policy, &profiles)
    }
}

#[async_trait]
impl HostCapabilityBackend for HostCapabilityService {
    async fn call(
        &self,
        provider: &str,
        tool: &str,
        arguments: Map<String, Value>,
        cancellation: CancellationToken,
    ) -> Result<Value, HostCapabilityError> {
        let policy = self.policy.snapshot();
        if !policy.enabled {
            return Err(HostCapabilityError::new(
                "PERMISSION_DENIED",
                "Host capabilities are not enabled",
            ));
        }
        if arguments
            .keys()
            .any(|key| matches!(key.as_str(), "callerId" | "grant" | "confirmed"))
        {
            return Err(HostCapabilityError::new(
                "INVALID_ARGUMENTS",
                "Caller authority cannot be supplied as arguments",
            ));
        }
        if cancellation.is_cancelled() {
            return Err(HostCapabilityError::new("CANCELLED", "Request cancelled"));
        }
        if provider == "ssh" && tool.starts_with("job_") && !cfg!(unix) {
            return Err(HostCapabilityError::new(
                "UNSUPPORTED_PLATFORM",
                "Durable SSH jobs require a Unix Se host",
            ));
        }
        match provider {
            "workspace" => {
                let catalog = WorkspaceCatalog::with_dedupe_cache(
                    self.registry.clone(),
                    Arc::clone(&self.send_dedupe),
                );
                if matches!(
                    tool,
                    "project_import"
                        | "project_remove"
                        | "terminal_open"
                        | "terminal_read"
                        | "terminal_send"
                        | "terminal_wait"
                        | "worktree_create"
                        | "file_open_diff"
                        | "ports_list"
                ) {
                    let Some(actions) = self.workspace_actions.as_ref() else {
                        return Err(HostCapabilityError::new(
                            "HOST_UNAVAILABLE",
                            "Workspace host actions are unavailable",
                        ));
                    };
                    catalog
                        .call_mutation(tool, arguments, &policy.workspace, actions.as_ref())
                        .await
                } else {
                    catalog.call(tool, arguments, &policy.workspace)
                }
            }
            "ssh" => self
                .ssh
                .call_cancellable(
                    tool,
                    Value::Object(arguments),
                    CallContext {
                        caller_id: self.grants.caller_id.clone(),
                        grants: self.grants.clone(),
                    },
                    cancellation,
                )
                .await
                .map_err(|error| HostCapabilityError::new(&error.code, &error.message)),
            _ => Err(HostCapabilityError::new(
                "TOOL_NOT_FOUND",
                "Unknown host capability",
            )),
        }
    }
}
