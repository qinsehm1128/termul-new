//! Read-only workspace catalog. Authorization precedes all derived metadata.
use std::collections::{BTreeSet, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::host_capabilities::HostCapabilityError;
use super::host_service::{OpenTerminalRequest, WorkspaceHostActions};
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


pub struct WorkspaceCatalog {
    registry: Arc<ProjectRegistry>,
}

impl WorkspaceCatalog {
    pub fn new(registry: Arc<ProjectRegistry>) -> Self {
        Self { registry }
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
        let (project, created, applied_group) =
            self.registry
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
                    let authorized: BTreeSet<_> =
                        grant.project_ids.clone().unwrap_or_default();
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
        for relative in [".ssh", ".gnupg", ".aws", ".kube", ".config/gcloud", ".docker"] {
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
        let root_path = std::fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());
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
