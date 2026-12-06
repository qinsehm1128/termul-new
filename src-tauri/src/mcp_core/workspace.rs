//! Read-only workspace catalog. Authorization precedes all derived metadata.
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::host_capabilities::HostCapabilityError;
use super::host_service::{
    FileOpenDiffRequest, OpenTerminalRequest, PortsListRequest, TerminalReadRequest,
    TerminalSendOutcome, TerminalSendRequest, TerminalWaitRequest, WorkspaceHostActions,
    WorktreeCreateRequest,
};
use crate::web::project_registry::{ProjectListPayload, ProjectRegistry, ProjectSummary};

type Result<T> = std::result::Result<T, HostCapabilityError>;

/// Host-owned grant, never accepted from tool arguments. None selects the full
/// catalog only when explicitly enabled; Some(empty) grants no projects.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct WorkspaceGrant {
    pub enabled: bool,
    pub project_ids: Option<BTreeSet<String>>,
    pub include_paths: bool,
    /// Explicit opt-in for registry mutations (`project_import` / `project_remove`).
    #[serde(default)]
    pub allow_project_write: bool,
    /// Explicit opt-in for spawning an interactive shell (`terminal_open`).
    #[serde(default)]
    pub allow_terminal_open: bool,
    /// Explicit opt-in for dispatching a single-line startup command inside a
    /// newly opened terminal (`terminal_open` with `initialCommand`).
    #[serde(default)]
    pub allow_terminal_command: bool,
    /// Optional allowlist of directories. When non-empty, every imported or
    /// opened directory must be equal to or inside one of these canonical roots.
    #[serde(default)]
    pub allowed_roots: Vec<PathBuf>,
}

impl Default for WorkspaceGrant {
    fn default() -> Self {
        Self {
            enabled: false,
            project_ids: Some(BTreeSet::new()),
            include_paths: false,
            allow_project_write: false,
            allow_terminal_open: false,
            allow_terminal_command: false,
            allowed_roots: Vec::new(),
        }
    }
}

const TERMINAL_SEND_DEDUPE_LIMIT: usize = 512;
const TERMINAL_SEND_DEDUPE_TTL: Duration = Duration::from_secs(300);

/// Bounded, TTL-expiring idempotency cache for `terminal_send` `requestId` values.
#[derive(Default)]
pub struct TerminalSendDedupeCache {
    inner: Mutex<DedupeInner>,
}

#[derive(Default)]
struct DedupeInner {
    entries: HashMap<(String, String), (Instant, TerminalSendOutcome)>,
    order: VecDeque<(String, String)>,
}

impl TerminalSendDedupeCache {
    pub fn new() -> Self {
        Self::default()
    }

    fn trim(inner: &mut DedupeInner, now: Instant) {
        while let Some(front) = inner.order.front() {
            let expired = inner
                .entries
                .get(front)
                .is_none_or(|(at, _)| now.duration_since(*at) > TERMINAL_SEND_DEDUPE_TTL);
            if expired {
                if let Some(key) = inner.order.pop_front() {
                    inner.entries.remove(&key);
                }
            } else {
                break;
            }
        }
        while inner.entries.len() > TERMINAL_SEND_DEDUPE_LIMIT {
            if let Some(key) = inner.order.pop_front() {
                inner.entries.remove(&key);
            } else {
                break;
            }
        }
    }

    pub fn lookup(&self, terminal_id: &str, request_id: &str) -> Option<TerminalSendOutcome> {
        let now = Instant::now();
        let mut inner = self.inner.lock();
        Self::trim(&mut inner, now);
        inner
            .entries
            .get(&(terminal_id.to_string(), request_id.to_string()))
            .map(|(_, outcome)| {
                let mut dup = outcome.clone();
                dup.deduplicated = true;
                dup
            })
    }

    pub fn record(&self, terminal_id: &str, request_id: &str, outcome: TerminalSendOutcome) {
        let now = Instant::now();
        let mut inner = self.inner.lock();
        Self::trim(&mut inner, now);
        let key = (terminal_id.to_string(), request_id.to_string());
        if !inner.entries.contains_key(&key) {
            inner.order.push_back(key.clone());
        }
        inner.entries.insert(key, (now, outcome));
        Self::trim(&mut inner, now);
    }
}

pub struct WorkspaceCatalog {
    registry: Arc<ProjectRegistry>,
    send_dedupe: Arc<TerminalSendDedupeCache>,
}

impl WorkspaceCatalog {
    pub fn new(registry: Arc<ProjectRegistry>) -> Self {
        Self {
            registry,
            send_dedupe: Arc::new(TerminalSendDedupeCache::new()),
        }
    }

    pub fn with_dedupe_cache(
        registry: Arc<ProjectRegistry>,
        send_dedupe: Arc<TerminalSendDedupeCache>,
    ) -> Self {
        Self {
            registry,
            send_dedupe,
        }
    }

    pub fn call(
        &self,
        tool: &str,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
    ) -> Result<Value> {
        if !grant.enabled {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "workspace access is disabled",
            ));
        }
        let allowed: &[&str] = match tool {
            "group_list" => &["query", "cursor", "limit", "includeEmpty"],
            "project_list" => &[
                "groupId",
                "ungrouped",
                "query",
                "includeArchived",
                "cursor",
                "limit",
            ],
            "project_get" => &["projectId"],
            _ => {
                return Err(HostCapabilityError::new(
                    "NOT_FOUND",
                    "workspace tool not found",
                ))
            }
        };
        if args.keys().any(|key| !allowed.contains(&key.as_str())) {
            return Err(invalid());
        }
        // Parse all arguments before touching the registry, including optional
        // fields: JSON null and wrong types are not silently defaulted.
        let query = string(&args, "query")?.map(str::to_lowercase);
        let group_id = string(&args, "groupId")?;
        let project_id = string(&args, "projectId")?;
        let ungrouped = boolean(&args, "ungrouped", false)?;
        let archived = boolean(&args, "includeArchived", false)?;
        let include_empty = boolean(&args, "includeEmpty", true)?;
        if group_id.is_some() && ungrouped {
            return Err(invalid());
        }
        let limit = match args.get("limit") {
            None => 100,
            Some(v) => v
                .as_u64()
                .filter(|n| (1..=200).contains(n))
                .ok_or_else(invalid)? as usize,
        };
        let offset = match string(&args, "cursor")? {
            None => 0,
            Some(cursor) => {
                let raw = cursor.strip_prefix("offset:").ok_or_else(invalid)?;
                if raw.is_empty()
                    || !raw.bytes().all(|b| b.is_ascii_digit())
                    || (raw.len() > 1 && raw.starts_with('0'))
                {
                    return Err(invalid());
                }
                raw.parse::<usize>().map_err(|_| invalid())?
            }
        };
        if tool == "project_get" && project_id.is_none() {
            return Err(invalid());
        }
        let state = self.registry.snapshot_with_state();
        if !state.ready {
            return Err(HostCapabilityError::new(
                "REGISTRY_NOT_READY",
                "workspace registry is not synchronized",
            ));
        }
        let mut payload = state.payload;
        payload.projects.retain(|p| {
            grant
                .project_ids
                .as_ref()
                .is_none_or(|ids| ids.contains(&p.id))
        });
        let visible: HashSet<_> = payload.projects.iter().map(|p| p.id.as_str()).collect();
        payload.default_project_id = payload
            .default_project_id
            .filter(|id| visible.contains(id.as_str()));
        for group in &mut payload.groups {
            group.project_ids.retain(|id| visible.contains(id.as_str()));
            group.preferred_project_id = group
                .preferred_project_id
                .take()
                .filter(|id| group.project_ids.contains(id));
        }
        payload
            .groups
            .retain(|g| grant.project_ids.is_none() || !g.project_ids.is_empty());
        let grouped: HashSet<_> = payload
            .groups
            .iter()
            .flat_map(|g| g.project_ids.iter().map(String::as_str))
            .collect();
        let meta =
            json!({"source":"project_registry", "observedAt":state.observed_at, "ready":true});
        let project_value = |p: &ProjectSummary| {
            let group_ids: Vec<_> = payload
                .groups
                .iter()
                .filter(|g| g.project_ids.contains(&p.id))
                .map(|g| &g.id)
                .collect();
            let mut value = json!({"id":p.id,"name":p.name,"color":p.color,"isArchived":p.is_archived,
                "isDefault":payload.default_project_id.as_deref()==Some(p.id.as_str()),"groupIds":group_ids});
            if grant.include_paths {
                value["path"] = json!(p.path);
            }
            value
        };
        match tool {
            "project_get" => {
                let p = payload
                    .projects
                    .iter()
                    .find(|p| Some(p.id.as_str()) == project_id)
                    .ok_or_else(not_found)?;
                Ok(json!({"project":project_value(p),"meta":meta}))
            }
            "project_list" => {
                let selected_group = group_id
                    .map(|id| {
                        payload
                            .groups
                            .iter()
                            .find(|g| g.id == id)
                            .ok_or_else(not_found)
                    })
                    .transpose()?;
                let projects: Vec<_> = payload
                    .projects
                    .iter()
                    .filter(|p| archived || !p.is_archived)
                    .filter(|p| {
                        query
                            .as_ref()
                            .is_none_or(|q| p.name.to_lowercase().contains(q))
                    })
                    .filter(|p| selected_group.is_none_or(|g| g.project_ids.contains(&p.id)))
                    .filter(|p| !ungrouped || !grouped.contains(p.id.as_str()))
                    .collect();
                let (end, next) = page(projects.len(), offset, limit)?;
                let values: Vec<_> = projects[offset..end]
                    .iter()
                    .map(|p| project_value(p))
                    .collect();
                // Default metadata follows the same archive/query/group filters.
                let default = payload
                    .default_project_id
                    .as_ref()
                    .filter(|id| projects.iter().any(|p| &p.id == *id));
                Ok(
                    json!({"projects":values,"total":projects.len(),"nextCursor":next,"defaultProjectId":default,"meta":meta}),
                )
            }
            "group_list" => {
                let groups: Vec<_> = payload
                    .groups
                    .iter()
                    .filter(|g| include_empty || !g.project_ids.is_empty())
                    .filter(|g| {
                        query
                            .as_ref()
                            .is_none_or(|q| g.name.to_lowercase().contains(q))
                    })
                    .collect();
                let (end, next) = page(groups.len(), offset, limit)?;
                let values: Vec<_> = groups[offset..end].iter().map(|g| json!({"id":g.id,"name":g.name,"color":g.color,
                    "projectIds":g.project_ids,"projectCount":g.project_ids.len(),"preferredProjectId":g.preferred_project_id})).collect();
                let ungrouped_count = payload
                    .projects
                    .iter()
                    .filter(|p| !grouped.contains(p.id.as_str()))
                    .count();
                Ok(
                    json!({"groups":values,"total":groups.len(),"nextCursor":next,"ungroupedProjectCount":ungrouped_count,
                    "defaultProjectId":payload.default_project_id,"meta":meta}),
                )
            }
            _ => unreachable!(),
        }
    }

    /// Host-authoritative mutations. Authorization is re-checked here because
    /// these tools change host state instead of only deriving catalog data.
    pub async fn call_mutation(
        &self,
        tool: &str,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        if !grant.enabled {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "workspace access is disabled",
            ));
        }
        match tool {
            "project_import" => self.project_import(args, grant, actions).await,
            "project_remove" => self.project_remove(args, grant, actions).await,
            "terminal_open" => self.terminal_open(args, grant, actions).await,
            "terminal_read" => self.terminal_read(args, grant, actions).await,
            "terminal_send" => self.terminal_send(args, grant, actions).await,
            "terminal_wait" => self.terminal_wait(args, grant, actions).await,
            "worktree_create" => self.worktree_create(args, grant, actions).await,
            "file_open_diff" => self.file_open_diff(args, grant, actions).await,
            "ports_list" => self.ports_list(args, grant, actions).await,
            _ => Err(HostCapabilityError::new(
                "NOT_FOUND",
                "workspace tool not found",
            )),
        }
    }

    async fn project_import(
        &self,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        if !grant.allow_project_write {
            return Err(project_write_forbidden());
        }
        reject_unknown(&args, &["path", "name", "groupId", "activate"])?;
        let raw_path = string(&args, "path")?.ok_or_else(invalid)?;
        let requested_name = string(&args, "name")?;
        let group_id = string(&args, "groupId")?;
        let activate = boolean(&args, "activate", false)?;
        let canonical = validate_workspace_dir_path(Path::new(raw_path), grant)?;
        let path = canonical.to_str().ok_or_else(invalid)?.to_string();
        let name = requested_name.map(str::to_string).unwrap_or_else(|| {
            canonical
                .file_name()
                .map(|part| part.to_string_lossy().into_owned())
                .filter(|part| !part.trim().is_empty())
                .unwrap_or_else(|| "Project".to_string())
        });
        let project = ProjectSummary {
            id: format!("mcp-{}", uuid::Uuid::new_v4().simple()),
            name,
            color: "blue".to_string(),
            path: Some(path),
            is_archived: false,
            terminal_screen_engine: Default::default(),
            is_default: false,
            live_terminal_count: 0,
        };
        let (project, created, applied_group) = self
            .registry
            .upsert_imported_project(project, group_id, activate);
        if let Err(error) = actions
            .on_project_imported(&project, applied_group.as_deref(), activate)
            .await
        {
            return Err(error);
        }
        let state = self.registry.snapshot_with_state();
        Ok(json!({
            "project": project_value(&state.payload, &project, grant.include_paths),
            "created": created,
            "groupId": applied_group,
            "meta": meta_value(&state),
        }))
    }

    async fn project_remove(
        &self,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        if !grant.allow_project_write {
            return Err(project_write_forbidden());
        }
        reject_unknown(&args, &["projectId"])?;
        let project_id = string(&args, "projectId")?.ok_or_else(invalid)?;
        if grant
            .project_ids
            .as_ref()
            .is_some_and(|ids| !ids.contains(project_id))
        {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "project is outside the workspace grant",
            ));
        }
        if !self.registry.remove_project_by_id(project_id) {
            return Err(not_found());
        }
        // Registry mutation only: the directory on disk is never touched.
        actions.on_project_removed(project_id).await?;
        Ok(json!({"removed": true, "projectId": project_id}))
    }

    async fn terminal_open(
        &self,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        if !grant.allow_terminal_open {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "workspace terminal open is not granted",
            ));
        }
        reject_unknown(
            &args,
            &["projectId", "cwd", "title", "focusWindow", "initialCommand"],
        )?;
        let project_id = string(&args, "projectId")?;
        let requested_cwd = string(&args, "cwd")?;
        let title = string(&args, "title")?;
        let focus_window = boolean(&args, "focusWindow", false)?;
        let initial_command = initial_command_arg(&args)?;
        if initial_command.is_some() && !grant.allow_terminal_command {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "workspace terminal initial command is not granted",
            ));
        }
        if project_id.is_none() && requested_cwd.is_none() {
            return Err(invalid());
        }
        let (project_id, cwd) = match (project_id, requested_cwd) {
            (Some(project_id), requested_cwd) => {
                if grant
                    .project_ids
                    .as_ref()
                    .is_some_and(|ids| !ids.contains(project_id))
                {
                    return Err(HostCapabilityError::new(
                        "FORBIDDEN",
                        "project is outside the workspace grant",
                    ));
                }
                let registered = self.registry.find_path(project_id).ok_or_else(not_found)?;
                let project_root = canonical_directory(Path::new(&registered))?;
                let cwd = match requested_cwd {
                    Some(raw) => {
                        let canonical = validate_workspace_dir_path(Path::new(raw), grant)?;
                        if !canonical.starts_with(&project_root) {
                            return Err(HostCapabilityError::new(
                                "FORBIDDEN",
                                "workspace path is not permitted",
                            ));
                        }
                        canonical
                    }
                    None => project_root,
                };
                (
                    Some(project_id.to_string()),
                    cwd.to_str().ok_or_else(invalid)?.to_string(),
                )
            }
            (None, Some(raw)) => {
                let canonical = validate_workspace_dir_path(Path::new(raw), grant)?;
                // A project-scoped grant must not escape into arbitrary host
                // directories when no explicit allowedRoots allowlist is set.
                if grant.project_ids.is_some() && grant.allowed_roots.is_empty() {
                    let authorized: BTreeSet<_> = grant.project_ids.clone().unwrap_or_default();
                    let snapshot = self.registry.snapshot();
                    let inside = snapshot
                        .projects
                        .iter()
                        .filter(|project| authorized.contains(&project.id))
                        .filter_map(|project| project.path.as_deref())
                        .filter_map(|path| std::fs::canonicalize(path).ok())
                        .any(|root| canonical.starts_with(&root));
                    if !inside {
                        return Err(HostCapabilityError::new(
                            "FORBIDDEN",
                            "workspace path is not permitted",
                        ));
                    }
                }
                (None, canonical.to_str().ok_or_else(invalid)?.to_string())
            }
            (None, None) => unreachable!(),
        };
        let outcome = actions
            .open_terminal(OpenTerminalRequest {
                project_id,
                cwd,
                title: title.map(str::to_string),
                focus_window,
                initial_command: initial_command.map(str::to_string),
            })
            .await?;
        serde_json::to_value(outcome)
            .map_err(|_| HostCapabilityError::new("INTERNAL", "workspace response failed"))
    }

    fn check_project_grant(&self, project_id: &str, grant: &WorkspaceGrant) -> Result<()> {
        if grant
            .project_ids
            .as_ref()
            .is_some_and(|ids| !ids.contains(project_id))
        {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "project is outside the workspace grant",
            ));
        }
        Ok(())
    }

    fn resolve_authorized_project_root(
        &self,
        project_id: &str,
        grant: &WorkspaceGrant,
    ) -> Result<PathBuf> {
        self.check_project_grant(project_id, grant)?;
        let registered = self.registry.find_path(project_id).ok_or_else(not_found)?;
        validate_workspace_dir_path(Path::new(&registered), grant)
    }

    async fn terminal_read(
        &self,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        if !grant.allow_terminal_open {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "workspace terminal access is not granted",
            ));
        }
        reject_unknown(
            &args,
            &[
                "terminalId",
                "projectId",
                "maxLines",
                "maxBytes",
                "includeScrollback",
            ],
        )?;
        let terminal_id = terminal_id_arg(&args, "terminalId")?.ok_or_else(invalid)?;
        let project_id = string(&args, "projectId")?;
        if let Some(pid) = project_id {
            self.check_project_grant(pid, grant)?;
        }
        let max_lines = bounded_usize(&args, "maxLines", 200, 1, 2000)?;
        let max_bytes = bounded_usize(&args, "maxBytes", 65_536, 1, 262_144)?;
        let include_scrollback = boolean(&args, "includeScrollback", true)?;
        let outcome = actions
            .read_terminal(TerminalReadRequest {
                terminal_id: terminal_id.to_string(),
                project_id: project_id.map(str::to_string),
                max_lines,
                max_bytes,
                include_scrollback,
            })
            .await?;
        serde_json::to_value(outcome)
            .map_err(|_| HostCapabilityError::new("INTERNAL", "workspace response failed"))
    }

    async fn terminal_send(
        &self,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        if !grant.allow_terminal_command {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "workspace terminal command send is not granted",
            ));
        }
        reject_unknown(
            &args,
            &[
                "terminalId",
                "data",
                "projectId",
                "appendNewline",
                "requestId",
            ],
        )?;
        let terminal_id = terminal_id_arg(&args, "terminalId")?.ok_or_else(invalid)?;
        let data = terminal_send_data_arg(&args)?;
        let project_id = string(&args, "projectId")?;
        if let Some(pid) = project_id {
            self.check_project_grant(pid, grant)?;
        }
        let append_newline = boolean(&args, "appendNewline", false)?;
        let request_id = match args.get("requestId") {
            None => None,
            Some(v) => {
                let raw = v
                    .as_str()
                    .filter(|s| {
                        !s.trim().is_empty() && s.len() <= 128 && !s.chars().any(char::is_control)
                    })
                    .ok_or_else(invalid)?;
                Some(raw)
            }
        };

        if let Some(req_id) = request_id {
            if let Some(cached) = self.send_dedupe.lookup(terminal_id, req_id) {
                return serde_json::to_value(cached).map_err(|_| {
                    HostCapabilityError::new("INTERNAL", "workspace response failed")
                });
            }
        }

        let mut outcome = actions
            .send_terminal(TerminalSendRequest {
                terminal_id: terminal_id.to_string(),
                project_id: project_id.map(str::to_string),
                data: data.to_string(),
                append_newline,
                request_id: request_id.map(str::to_string),
            })
            .await?;
        outcome.deduplicated = false;
        if let Some(req_id) = request_id {
            outcome.request_id = Some(req_id.to_string());
            self.send_dedupe
                .record(terminal_id, req_id, outcome.clone());
        }
        serde_json::to_value(outcome)
            .map_err(|_| HostCapabilityError::new("INTERNAL", "workspace response failed"))
    }

    async fn terminal_wait(
        &self,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        if !grant.allow_terminal_open {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "workspace terminal access is not granted",
            ));
        }
        reject_unknown(
            &args,
            &[
                "terminalId",
                "projectId",
                "timeoutMs",
                "idleMs",
                "waitForExit",
            ],
        )?;
        let terminal_id = terminal_id_arg(&args, "terminalId")?.ok_or_else(invalid)?;
        let project_id = string(&args, "projectId")?;
        if let Some(pid) = project_id {
            self.check_project_grant(pid, grant)?;
        }
        let timeout_ms = bounded_u64(&args, "timeoutMs", 30_000, 100, 300_000)?;
        let idle_ms = match args.get("idleMs") {
            None => None,
            Some(v) => Some(
                v.as_u64()
                    .filter(|n| (100..=60_000).contains(n))
                    .ok_or_else(invalid)?,
            ),
        };
        let wait_for_exit = boolean(&args, "waitForExit", true)?;
        let outcome = actions
            .wait_terminal(TerminalWaitRequest {
                terminal_id: terminal_id.to_string(),
                project_id: project_id.map(str::to_string),
                timeout_ms,
                idle_ms,
                wait_for_exit,
            })
            .await?;
        serde_json::to_value(outcome)
            .map_err(|_| HostCapabilityError::new("INTERNAL", "workspace response failed"))
    }

    async fn worktree_create(
        &self,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        if !grant.allow_project_write {
            return Err(project_write_forbidden());
        }
        reject_unknown(&args, &["projectId", "branch", "baseRef", "path"])?;
        let project_id = string(&args, "projectId")?.ok_or_else(invalid)?;
        let branch = string(&args, "branch")?.ok_or_else(invalid)?;
        if !is_valid_git_ref(branch) {
            return Err(invalid());
        }
        let base_ref = string(&args, "baseRef")?;
        if let Some(r) = base_ref {
            if !is_valid_git_ref(r) {
                return Err(invalid());
            }
        }
        let project_root = self.resolve_authorized_project_root(project_id, grant)?;
        let target_path = match string(&args, "path")? {
            None => None,
            Some(raw) => {
                let candidate = Path::new(raw);
                if !candidate.is_absolute()
                    || raw.contains('\0')
                    || candidate
                        .components()
                        .any(|c| matches!(c, Component::ParentDir))
                {
                    return Err(invalid());
                }
                let parent = candidate.parent().ok_or_else(invalid)?;
                let canonical_parent = validate_workspace_dir_path(parent, grant)?;
                let leaf = candidate.file_name().ok_or_else(invalid)?;
                let resolved = canonical_parent.join(leaf);
                Some(resolved.to_str().ok_or_else(invalid)?.to_string())
            }
        };
        let outcome = actions
            .create_worktree(WorktreeCreateRequest {
                project_id: project_id.to_string(),
                project_root: project_root.to_str().ok_or_else(invalid)?.to_string(),
                branch: branch.to_string(),
                base_ref: base_ref.map(str::to_string),
                target_path,
            })
            .await?;
        serde_json::to_value(outcome)
            .map_err(|_| HostCapabilityError::new("INTERNAL", "workspace response failed"))
    }

    async fn file_open_diff(
        &self,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        reject_unknown(&args, &["projectId", "filePath", "baseRef", "focusWindow"])?;
        let project_id = string(&args, "projectId")?.ok_or_else(invalid)?;
        let raw_file_path = string(&args, "filePath")?.ok_or_else(invalid)?;
        let base_ref = string(&args, "baseRef")?;
        if let Some(r) = base_ref {
            if !is_valid_git_ref(r) {
                return Err(invalid());
            }
        }
        let focus_window = boolean(&args, "focusWindow", false)?;
        let project_root = self.resolve_authorized_project_root(project_id, grant)?;
        let file_path = validate_project_file_path(&project_root, Path::new(raw_file_path))?;
        let outcome = actions
            .open_file_diff(FileOpenDiffRequest {
                project_id: project_id.to_string(),
                project_root: project_root.to_str().ok_or_else(invalid)?.to_string(),
                file_path: file_path.to_str().ok_or_else(invalid)?.to_string(),
                base_ref: base_ref.map(str::to_string),
                focus_window,
            })
            .await?;
        serde_json::to_value(outcome)
            .map_err(|_| HostCapabilityError::new("INTERNAL", "workspace response failed"))
    }

    async fn ports_list(
        &self,
        args: Map<String, Value>,
        grant: &WorkspaceGrant,
        actions: &dyn WorkspaceHostActions,
    ) -> Result<Value> {
        reject_unknown(&args, &["projectId", "terminalId"])?;
        let project_id = string(&args, "projectId")?;
        if let Some(pid) = project_id {
            self.check_project_grant(pid, grant)?;
            if self.registry.find_path(pid).is_none() {
                return Err(not_found());
            }
        }
        let terminal_id = terminal_id_arg(&args, "terminalId")?;
        let outcome = actions
            .list_ports(PortsListRequest {
                project_id: project_id.map(str::to_string),
                terminal_id: terminal_id.map(str::to_string),
            })
            .await?;
        serde_json::to_value(outcome)
            .map_err(|_| HostCapabilityError::new("INTERNAL", "workspace response failed"))
    }
}

const MAX_INITIAL_COMMAND_BYTES: usize = 4096;

/// Parse and validate an optional single-line `initialCommand` argument.
/// Rejects non-strings, empty/whitespace-only commands, oversized payloads,
/// NUL bytes, and embedded CR/LF newlines to prevent multi-line paste injection.
/// Error messages never echo the command string.
fn initial_command_arg(args: &Map<String, Value>) -> Result<Option<&str>> {
    match args.get("initialCommand") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            if raw.len() > MAX_INITIAL_COMMAND_BYTES
                || raw.contains('\0')
                || raw.contains('\r')
                || raw.contains('\n')
                || raw.trim().is_empty()
            {
                return Err(invalid());
            }
            Ok(Some(raw.as_str()))
        }
        Some(_) => Err(invalid()),
    }
}

/// Validate a host directory for workspace mutation. Rejects relative paths,
/// traversal, non-directories, sensitive host locations and (when configured)
/// anything outside `grant.allowed_roots`. Error messages never echo the path.
pub fn validate_workspace_dir_path(raw: &Path, grant: &WorkspaceGrant) -> Result<PathBuf> {
    if !raw.is_absolute()
        || raw.to_string_lossy().contains('\0')
        || raw
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(invalid());
    }
    let canonical = canonical_directory(raw)?;
    if is_sensitive_directory(&canonical) {
        return Err(HostCapabilityError::new(
            "FORBIDDEN",
            "workspace path is not permitted",
        ));
    }
    if !grant.allowed_roots.is_empty() {
        let inside = grant.allowed_roots.iter().any(|allowed| {
            let allowed = std::fs::canonicalize(allowed).unwrap_or_else(|_| allowed.clone());
            canonical.starts_with(&allowed)
        });
        if !inside {
            return Err(HostCapabilityError::new(
                "FORBIDDEN",
                "workspace path is not permitted",
            ));
        }
    }
    Ok(canonical)
}

fn canonical_directory(raw: &Path) -> Result<PathBuf> {
    let canonical = std::fs::canonicalize(raw).map_err(|_| invalid())?;
    if !canonical.is_dir() {
        return Err(invalid());
    }
    Ok(canonical)
}

fn is_sensitive_directory(canonical: &Path) -> bool {
    // A filesystem root (`/`, `C:\`) has no parent.
    if canonical.parent().is_none() {
        return true;
    }
    if let Some(home) = home_directory() {
        let home = std::fs::canonicalize(&home).unwrap_or(home);
        if canonical == home {
            return true;
        }
        for relative in [
            ".ssh",
            ".gnupg",
            ".aws",
            ".kube",
            ".config/gcloud",
            ".docker",
        ] {
            let sensitive = home.join(relative);
            let sensitive = std::fs::canonicalize(&sensitive).unwrap_or(sensitive);
            if canonical == sensitive || canonical.starts_with(&sensitive) {
                return true;
            }
        }
    }
    #[cfg(unix)]
    for root in [
        "/etc",
        "/private/etc",
        "/System",
        "/usr",
        "/bin",
        "/sbin",
        "/var/root",
        "/root",
        "/proc",
        "/sys",
        "/dev",
    ] {
        let root_path = Path::new(root);
        let root_path =
            std::fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());
        if canonical == root_path || canonical.starts_with(&root_path) {
            return true;
        }
    }
    false
}

fn home_directory() -> Option<PathBuf> {
    let variable = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(variable)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn project_write_forbidden() -> HostCapabilityError {
    HostCapabilityError::new("FORBIDDEN", "workspace project write is not granted")
}

fn reject_unknown(args: &Map<String, Value>, allowed: &[&str]) -> Result<()> {
    if args.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(invalid());
    }
    Ok(())
}

fn project_value(payload: &ProjectListPayload, project: &ProjectSummary, paths: bool) -> Value {
    let group_ids: Vec<_> = payload
        .groups
        .iter()
        .filter(|group| group.project_ids.contains(&project.id))
        .map(|group| &group.id)
        .collect();
    let mut value = json!({
        "id": project.id,
        "name": project.name,
        "color": project.color,
        "isArchived": project.is_archived,
        "isDefault": payload.default_project_id.as_deref() == Some(project.id.as_str()),
        "groupIds": group_ids,
    });
    if paths {
        value["path"] = json!(project.path);
    }
    value
}

fn meta_value(state: &crate::web::project_registry::RegistrySnapshot) -> Value {
    json!({"source":"project_registry", "observedAt":state.observed_at, "ready":state.ready})
}

fn invalid() -> HostCapabilityError {
    HostCapabilityError::new("INVALID_ARGUMENTS", "invalid workspace arguments")
}
fn not_found() -> HostCapabilityError {
    HostCapabilityError::new("NOT_FOUND", "workspace item not found")
}
fn string<'a>(args: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>> {
    match args.get(key) {
        None => Ok(None),
        Some(v) => v
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control))
            .map(Some)
            .ok_or_else(invalid),
    }
}
fn boolean(args: &Map<String, Value>, key: &str, default: bool) -> Result<bool> {
    args.get(key)
        .map_or(Ok(default), |v| v.as_bool().ok_or_else(invalid))
}
fn page(total: usize, offset: usize, limit: usize) -> Result<(usize, Option<String>)> {
    if offset > total {
        return Err(invalid());
    }
    let end = offset.saturating_add(limit).min(total);
    Ok((end, (end < total).then(|| format!("offset:{end}"))))
}

fn terminal_id_arg<'a>(args: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>> {
    match args.get(key) {
        None => Ok(None),
        Some(v) => v
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 128
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
            .map(Some)
            .ok_or_else(invalid),
    }
}

fn terminal_send_data_arg(args: &Map<String, Value>) -> Result<&str> {
    match args.get("data") {
        Some(Value::String(raw))
            if !raw.is_empty() && raw.len() <= MAX_INITIAL_COMMAND_BYTES && !raw.contains('\0') =>
        {
            Ok(raw.as_str())
        }
        _ => Err(invalid()),
    }
}

fn bounded_usize(
    args: &Map<String, Value>,
    key: &str,
    default: usize,
    min: u64,
    max: u64,
) -> Result<usize> {
    match args.get(key) {
        None => Ok(default),
        Some(v) => v
            .as_u64()
            .filter(|n| (min..=max).contains(n))
            .map(|n| n as usize)
            .ok_or_else(invalid),
    }
}

fn bounded_u64(
    args: &Map<String, Value>,
    key: &str,
    default: u64,
    min: u64,
    max: u64,
) -> Result<u64> {
    match args.get(key) {
        None => Ok(default),
        Some(v) => v
            .as_u64()
            .filter(|n| (min..=max).contains(n))
            .ok_or_else(invalid),
    }
}

fn is_valid_git_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && !value.starts_with('-')
        && !value.starts_with('/')
        && !value.ends_with('/')
        && !value.ends_with('.')
        && !value.ends_with(".lock")
        && !value.contains("..")
        && !value.contains("//")
        && !value.contains("@{")
        && !value.chars().any(|c| {
            c.is_control()
                || c.is_whitespace()
                || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        })
}

fn validate_project_file_path(project_root: &Path, raw: &Path) -> Result<PathBuf> {
    if raw.to_string_lossy().contains('\0')
        || raw
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(invalid());
    }
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        project_root.join(raw)
    };
    // Canonicalize the target itself if it exists, otherwise its existing parent
    // directory, so symlink escapes outside `project_root` are always rejected.
    let resolved = if joined.exists() {
        std::fs::canonicalize(&joined).map_err(|_| invalid())?
    } else {
        let parent = joined.parent().ok_or_else(invalid)?;
        let leaf = joined.file_name().ok_or_else(invalid)?;
        std::fs::canonicalize(parent)
            .map_err(|_| invalid())?
            .join(leaf)
    };
    if !resolved.starts_with(project_root) {
        return Err(HostCapabilityError::new(
            "FORBIDDEN",
            "workspace path is not permitted",
        ));
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_core::host_service::{
        FileOpenDiffOutcome, OpenTerminalOutcome, PortEntry, PortsListOutcome, TerminalReadOutcome,
        TerminalWaitOutcome, WorktreeCreateOutcome,
    };
    use async_trait::async_trait;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct MockWorkspaceActions {
        send_calls: AtomicUsize,
    }

    impl MockWorkspaceActions {
        fn new() -> Self {
            Self {
                send_calls: AtomicUsize::new(0),
            }
        }
    }

    #[async_trait]
    impl WorkspaceHostActions for MockWorkspaceActions {
        async fn on_project_imported(
            &self,
            _project: &ProjectSummary,
            _group_id: Option<&str>,
            _activate: bool,
        ) -> Result<()> {
            Ok(())
        }
        async fn on_project_removed(&self, _project_id: &str) -> Result<()> {
            Ok(())
        }
        async fn open_terminal(&self, request: OpenTerminalRequest) -> Result<OpenTerminalOutcome> {
            Ok(OpenTerminalOutcome {
                terminal_id: "term-1".into(),
                project_id: request.project_id,
                quick_terminal_id: None,
                cwd: request.cwd,
                title: request.title,
                target_route: "/terminal/term-1".into(),
                focused_window: request.focus_window,
                command_dispatched: request.initial_command.is_some(),
                host_mode: "test".into(),
            })
        }
        async fn read_terminal(&self, request: TerminalReadRequest) -> Result<TerminalReadOutcome> {
            Ok(TerminalReadOutcome {
                terminal_id: request.terminal_id,
                content: "hello\nworld\n".into(),
                line_count: 2,
                truncated: false,
                latest_seq: 42,
            })
        }
        async fn send_terminal(&self, request: TerminalSendRequest) -> Result<TerminalSendOutcome> {
            self.send_calls.fetch_add(1, Ordering::SeqCst);
            Ok(TerminalSendOutcome {
                terminal_id: request.terminal_id,
                bytes_written: request.data.len() + usize::from(request.append_newline),
                request_id: request.request_id,
                deduplicated: false,
            })
        }
        async fn wait_terminal(&self, request: TerminalWaitRequest) -> Result<TerminalWaitOutcome> {
            Ok(TerminalWaitOutcome {
                terminal_id: request.terminal_id,
                reason: if request.wait_for_exit {
                    "exited".into()
                } else {
                    "idle".into()
                },
                exit_code: Some(0),
                elapsed_ms: 15,
            })
        }
        async fn create_worktree(
            &self,
            request: WorktreeCreateRequest,
        ) -> Result<WorktreeCreateOutcome> {
            Ok(WorktreeCreateOutcome {
                project_id: request.project_id,
                branch: request.branch.clone(),
                path: request.target_path.unwrap_or_else(|| {
                    format!("{}/.worktrees/{}", request.project_root, request.branch)
                }),
                created: true,
            })
        }
        async fn open_file_diff(
            &self,
            request: FileOpenDiffRequest,
        ) -> Result<FileOpenDiffOutcome> {
            Ok(FileOpenDiffOutcome {
                project_id: request.project_id,
                file_path: request.file_path,
                opened: true,
                diff: Some("--- a/x\n+++ b/x\n".into()),
            })
        }
        async fn list_ports(&self, request: PortsListRequest) -> Result<PortsListOutcome> {
            Ok(PortsListOutcome {
                ports: vec![PortEntry {
                    port: 3000,
                    protocol: "tcp".into(),
                    address: "127.0.0.1".into(),
                    pid: Some(1234),
                    process_name: Some("vite".into()),
                    terminal_id: request.terminal_id,
                    project_id: request.project_id,
                }],
            })
        }
    }

    fn setup_catalog_with_project() -> (tempfile::TempDir, WorkspaceCatalog, WorkspaceGrant) {
        let dir = tempfile::tempdir().unwrap();
        let project_dir = dir.path().join("demo");
        std::fs::create_dir_all(&project_dir).unwrap();
        std::fs::write(project_dir.join("README.md"), "# demo\n").unwrap();
        let canonical = std::fs::canonicalize(&project_dir).unwrap();

        let registry = Arc::new(ProjectRegistry::new());
        registry.set(
            vec![ProjectSummary {
                id: "proj-1".into(),
                name: "Demo".into(),
                color: "blue".into(),
                path: Some(canonical.to_string_lossy().into_owned()),
                is_archived: false,
                terminal_screen_engine: Default::default(),
                is_default: true,
                live_terminal_count: 1,
            }],
            Some("proj-1".into()),
        );
        let grant = WorkspaceGrant {
            enabled: true,
            project_ids: Some(BTreeSet::from(["proj-1".to_string()])),
            include_paths: true,
            allow_project_write: true,
            allow_terminal_open: true,
            allow_terminal_command: true,
            allowed_roots: vec![std::fs::canonicalize(dir.path()).unwrap()],
        };
        (dir, WorkspaceCatalog::new(registry), grant)
    }

    #[tokio::test]
    async fn terminal_send_deduplicates_by_request_id_and_enforces_grant() {
        let (_dir, catalog, mut grant) = setup_catalog_with_project();
        let actions = MockWorkspaceActions::new();

        // Denied without allow_terminal_command
        grant.allow_terminal_command = false;
        let err = catalog
            .call_mutation(
                "terminal_send",
                json!({"terminalId": "term-1", "data": "echo hi", "requestId": "req-1"})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, "FORBIDDEN");
        assert_eq!(actions.send_calls.load(Ordering::SeqCst), 0);

        grant.allow_terminal_command = true;
        let first = catalog
            .call_mutation(
                "terminal_send",
                json!({"terminalId": "term-1", "data": "echo hi", "appendNewline": true, "requestId": "req-1"})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap();
        assert_eq!(first["deduplicated"], false);
        assert_eq!(first["bytesWritten"], 8);
        assert_eq!(actions.send_calls.load(Ordering::SeqCst), 1);

        // Second call with same (terminalId, requestId) returns cached response without sending again.
        let second = catalog
            .call_mutation(
                "terminal_send",
                json!({"terminalId": "term-1", "data": "echo hi", "appendNewline": true, "requestId": "req-1"})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap();
        assert_eq!(second["deduplicated"], true);
        assert_eq!(second["bytesWritten"], 8);
        assert_eq!(actions.send_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn expanded_workspace_primitives_validate_grants_paths_and_refs() {
        let (_dir, catalog, grant) = setup_catalog_with_project();
        let actions = MockWorkspaceActions::new();

        // terminal_read
        let read = catalog
            .call_mutation(
                "terminal_read",
                json!({"terminalId": "term-1", "maxLines": 50})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap();
        assert_eq!(read["latestSeq"], 42);

        // terminal_wait
        let wait = catalog
            .call_mutation(
                "terminal_wait",
                json!({"terminalId": "term-1", "timeoutMs": 5000, "idleMs": 500})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap();
        assert_eq!(wait["reason"], "exited");

        // worktree_create: valid branch succeeds, malicious branch fails
        let wt = catalog
            .call_mutation(
                "worktree_create",
                json!({"projectId": "proj-1", "branch": "feat/wave-1a"})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap();
        assert_eq!(wt["created"], true);
        let bad_branch = catalog
            .call_mutation(
                "worktree_create",
                json!({"projectId": "proj-1", "branch": "--evil"})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap_err();
        assert_eq!(bad_branch.code, "INVALID_ARGUMENTS");

        // file_open_diff: inside project succeeds, traversal rejected
        let diff = catalog
            .call_mutation(
                "file_open_diff",
                json!({"projectId": "proj-1", "filePath": "README.md"})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap();
        assert_eq!(diff["opened"], true);
        let escape = catalog
            .call_mutation(
                "file_open_diff",
                json!({"projectId": "proj-1", "filePath": "../outside.txt"})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap_err();
        assert_eq!(escape.code, "INVALID_ARGUMENTS");

        // ports_list
        let ports = catalog
            .call_mutation(
                "ports_list",
                json!({"projectId": "proj-1", "terminalId": "term-1"})
                    .as_object()
                    .unwrap()
                    .clone(),
                &grant,
                &actions,
            )
            .await
            .unwrap();
        assert_eq!(ports["ports"][0]["port"], 3000);
    }
}
