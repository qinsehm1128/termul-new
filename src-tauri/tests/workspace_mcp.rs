//! In-memory workspace catalog regression and authorization coverage.
use se_manager_lib::{
    mcp_core::{
        host_capabilities::HostCapabilityError,
        host_policy::{HostAccessPolicy, HostPolicyStore},
        host_service::{OpenTerminalOutcome, OpenTerminalRequest, WorkspaceHostActions},
        workspace::{validate_workspace_dir_path, WorkspaceCatalog, WorkspaceGrant},
    },
    web::project_registry::{ProjectGroupSummary, ProjectRegistry, ProjectSummary},
};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

fn grant(ids: Option<&[&str]>, paths: bool) -> WorkspaceGrant {
    WorkspaceGrant {
        enabled: true,
        project_ids: ids.map(|ids| ids.iter().map(|s| s.to_string()).collect::<BTreeSet<_>>()),
        include_paths: paths,
        allow_project_write: false,
        allow_terminal_open: false,
        allow_terminal_command: false,
        allowed_roots: Vec::new(),
    }
}
fn call(
    c: &WorkspaceCatalog,
    name: &str,
    args: Value,
    g: &WorkspaceGrant,
) -> Result<Value, HostCapabilityError> {
    c.call(name, args.as_object().unwrap().clone(), g)
}
fn fixture() -> (Arc<ProjectRegistry>, WorkspaceCatalog) {
    let r = Arc::new(ProjectRegistry::new());
    let projects = [
        ("a", "Alpha", false),
        ("b", "Beta secret", false),
        ("c", "Archive", true),
        ("u", "Ungrouped no memory", false),
    ]
    .into_iter()
    .map(|(id, name, archive)| ProjectSummary {
        id: id.into(),
        name: name.into(),
        path: Some(format!("/private/{id}")),
        terminal_screen_engine: Default::default(),
        live_terminal_count: 0,
        color: "blue".into(),
        is_archived: archive,
        is_default: false,
    })
    .collect();
    let groups = [
        ("g1", "Work", vec!["b", "a", "c"], Some("b")),
        ("g2", "Other", vec!["a"], Some("a")),
        ("empty", "Empty", vec![], None),
        ("hidden", "Hidden", vec!["b"], Some("b")),
    ]
    .into_iter()
    .map(|(id, name, ids, pref)| ProjectGroupSummary {
        id: id.into(),
        name: name.into(),
        project_ids: ids.into_iter().map(str::to_string).collect(),
        color: None,
        preferred_project_id: pref.map(str::to_string),
    })
    .collect();
    r.set_with_groups(projects, groups, Some("b".into()));
    let c = WorkspaceCatalog::new(r.clone());
    (r, c)
}
#[test]
fn ready_empty_is_distinct_and_snapshot_is_readonly() {
    let r = Arc::new(ProjectRegistry::new());
    let c = WorkspaceCatalog::new(r.clone());
    let g = grant(None, false);
    assert_eq!(
        call(&c, "project_list", json!({}), &g).unwrap_err().code,
        "REGISTRY_NOT_READY"
    );
    r.set(vec![], None);
    let before = r.snapshot_with_state();
    assert!(before.ready);
    assert!(before.observed_at.is_some());
    let v = call(&c, "project_list", json!({}), &g).unwrap();
    assert_eq!(v["total"], 0);
    assert_eq!(v["meta"]["ready"], true);
    chrono::DateTime::parse_from_rfc3339(v["meta"]["observedAt"].as_str().unwrap()).unwrap();
    assert!(v["meta"].get("revision").is_none());
    assert_eq!(before, r.snapshot_with_state());
    r.clear();
    assert!(!r.snapshot_with_state().ready);
    assert_eq!(
        call(&c, "group_list", json!({}), &g).unwrap_err().code,
        "REGISTRY_NOT_READY"
    );
}
#[test]
fn deny_default_paths_opt_in_and_no_memory_project() {
    let (_, c) = fixture();
    assert_eq!(
        call(&c, "project_list", json!({}), &WorkspaceGrant::default())
            .unwrap_err()
            .code,
        "FORBIDDEN"
    );
    let g: WorkspaceGrant = serde_json::from_value(json!({})).unwrap();
    assert!(!g.enabled);
    assert_eq!(g.project_ids, Some(BTreeSet::new()));
    let omitted: WorkspaceGrant = serde_json::from_value(json!({"enabled":true})).unwrap();
    assert_eq!(
        call(&c, "project_list", json!({}), &omitted).unwrap()["total"],
        0
    );
    let explicit_all: WorkspaceGrant =
        serde_json::from_value(json!({"enabled":true,"projectIds":null})).unwrap();
    assert_eq!(
        call(&c, "project_list", json!({}), &explicit_all).unwrap()["total"],
        3
    );
    let v = call(
        &c,
        "project_get",
        json!({"projectId":"u"}),
        &grant(None, false),
    )
    .unwrap();
    assert_eq!(v["project"]["name"], "Ungrouped no memory");
    assert!(v["project"].get("path").is_none());
    assert_eq!(v["project"]["groupIds"], json!([]));
    let v = call(
        &c,
        "project_get",
        json!({"projectId":"u"}),
        &grant(None, true),
    )
    .unwrap();
    assert_eq!(v["project"]["path"], "/private/u");
}
#[test]
fn permission_filter_precedes_all_counts_and_metadata() {
    let (_, c) = fixture();
    let g = grant(Some(&["a", "u"]), false);
    let v = call(&c, "group_list", json!({"includeEmpty":true}), &g).unwrap();
    assert_eq!(v["total"], 2);
    assert_eq!(v["ungroupedProjectCount"], 1);
    assert!(v["defaultProjectId"].is_null());
    assert_eq!(v["groups"][0]["projectIds"], json!(["a"]));
    assert_eq!(v["groups"][0]["projectCount"], 1);
    assert!(v["groups"][0]["preferredProjectId"].is_null());
    assert_eq!(v["groups"][1]["preferredProjectId"], "a");
    let raw = v.to_string();
    for secret in [
        "Beta secret",
        "hidden",
        "empty",
        "/private",
        "\"b\"",
        "\"c\"",
    ] {
        assert!(!raw.contains(secret), "{secret}");
    }
    let v = call(&c, "project_list", json!({"limit":1}), &g).unwrap();
    assert_eq!(v["total"], 2);
    assert_eq!(v["nextCursor"], "offset:1");
    assert_eq!(v["projects"][0]["groupIds"], json!(["g1", "g2"]));
    assert_eq!(v["projects"][0]["isDefault"], false);
    let a = call(&c, "project_get", json!({"projectId":"b"}), &g).unwrap_err();
    let b = call(&c, "project_get", json!({"projectId":"missing"}), &g).unwrap_err();
    assert_eq!(a, b);
    assert_eq!(a.code, "NOT_FOUND");
    assert_eq!(
        call(&c, "project_list", json!({"groupId":"hidden"}), &g)
            .unwrap_err()
            .code,
        "NOT_FOUND"
    );
    let v = call(&c, "group_list", json!({}), &grant(Some(&[]), false)).unwrap();
    assert_eq!(v["total"], 0);
    assert_eq!(v["ungroupedProjectCount"], 0);
}
#[test]
fn filters_order_archive_ungrouped_and_page_bounds() {
    let (_, c) = fixture();
    let g = grant(None, false);
    let v = call(&c, "project_list", json!({"groupId":"g1"}), &g).unwrap();
    assert_eq!(v["total"], 2);
    assert_eq!(v["projects"][0]["id"], "a");
    let v = call(
        &c,
        "project_list",
        json!({"groupId":"g1","includeArchived":true}),
        &g,
    )
    .unwrap();
    assert_eq!(v["total"], 3);
    let v = call(&c, "project_get", json!({"projectId":"c"}), &g).unwrap();
    assert_eq!(v["project"]["isArchived"], true);
    let v = call(&c, "project_list", json!({"ungrouped":true}), &g).unwrap();
    assert_eq!(v["total"], 1);
    assert_eq!(v["projects"][0]["id"], "u");
    let v = call(&c, "project_list", json!({"query":"ALP"}), &g).unwrap();
    assert_eq!(v["total"], 1);
    let v = call(&c, "group_list", json!({"query":"wORk"}), &g).unwrap();
    assert_eq!(v["total"], 1);
    assert_eq!(v["groups"][0]["projectCount"], 3);
    let v = call(&c, "group_list", json!({}), &g).unwrap();
    assert_eq!(v["total"], 4);
    let v = call(&c, "group_list", json!({"includeEmpty":false}), &g).unwrap();
    assert_eq!(v["total"], 3);
    let v = call(
        &c,
        "project_list",
        json!({"limit":1,"cursor":"offset:1"}),
        &g,
    )
    .unwrap();
    assert_eq!(v["projects"][0]["id"], "b");
    assert_eq!(v["nextCursor"], "offset:2");
    let v = call(&c, "project_list", json!({"cursor":"offset:3"}), &g).unwrap();
    assert_eq!(v["projects"], json!([]));
    assert!(v["nextCursor"].is_null());
    assert_eq!(
        call(
            &c,
            "project_list",
            json!({"cursor":"offset:3"}),
            &grant(Some(&["a"]), false)
        )
        .unwrap_err()
        .code,
        "INVALID_ARGUMENTS"
    );
}
#[test]
fn malformed_unknown_and_privilege_arguments_are_rejected() {
    let (_, c) = fixture();
    let g = grant(None, false);
    for args in [
        json!({"includePaths":true}),
        json!({"limit":0}),
        json!({"limit":201}),
        json!({"limit":1.5}),
        json!({"limit":"1"}),
        json!({"query":null}),
        json!({"query":""}),
        json!({"query":"x".repeat(4097)}),
        json!({"includeArchived":"true"}),
        json!({"ungrouped":null}),
        json!({"groupId":"g1","ungrouped":true}),
        json!({"cursor":"offset:01"}),
        json!({"cursor":"offset:-1"}),
        json!({"cursor":"secret-path"}),
        json!({"cursor":"offset:999"}),
    ] {
        assert_eq!(
            call(&c, "project_list", args.clone(), &g).unwrap_err().code,
            "INVALID_ARGUMENTS",
            "{args}"
        );
    }
    for args in [
        json!({}),
        json!({"projectId":null}),
        json!({"projectId":""}),
        json!({"projectId":"a","limit":1}),
    ] {
        assert_eq!(
            call(&c, "project_get", args, &g).unwrap_err().code,
            "INVALID_ARGUMENTS"
        );
    }
    assert_eq!(
        call(&c, "group_list", json!({"includeEmpty":null}), &g)
            .unwrap_err()
            .code,
        "INVALID_ARGUMENTS"
    );
    assert_eq!(
        call(&c, "unknown", json!({}), &g).unwrap_err().code,
        "NOT_FOUND"
    );
}

// ---------------------------------------------------------------------------
// Fine-grained workspace write permissions and mutation tools.
// ---------------------------------------------------------------------------

#[derive(Default)]
struct MockActions {
    imported: Mutex<Vec<(String, Option<String>, bool)>>,
    removed: Mutex<Vec<String>>,
    terminals: Mutex<Vec<OpenTerminalRequest>>,
}

#[async_trait::async_trait]
impl WorkspaceHostActions for MockActions {
    async fn on_project_imported(
        &self,
        project: &ProjectSummary,
        group_id: Option<&str>,
        activate: bool,
    ) -> Result<(), HostCapabilityError> {
        self.imported
            .lock()
            .unwrap()
            .push((project.id.clone(), group_id.map(str::to_string), activate));
        Ok(())
    }

    async fn on_project_removed(&self, project_id: &str) -> Result<(), HostCapabilityError> {
        self.removed.lock().unwrap().push(project_id.to_string());
        Ok(())
    }

    async fn open_terminal(
        &self,
        request: OpenTerminalRequest,
    ) -> Result<OpenTerminalOutcome, HostCapabilityError> {
        self.terminals.lock().unwrap().push(request.clone());
        Ok(OpenTerminalOutcome {
            terminal_id: "t-1".to_string(),
            project_id: request.project_id,
            quick_terminal_id: None,
            cwd: request.cwd,
            title: request.title,
            target_route: "/".to_string(),
            focused_window: request.focus_window,
            command_dispatched: request.initial_command.is_some(),
            host_mode: "test".to_string(),
        })
    }
}

fn summary(id: &str, path: Option<&str>) -> ProjectSummary {
    ProjectSummary {
        id: id.to_string(),
        name: format!("Proj {id}"),
        color: "blue".to_string(),
        path: path.map(str::to_string),
        is_archived: false,
        terminal_screen_engine: Default::default(),
        is_default: false,
        live_terminal_count: 0,
    }
}

fn write_grant(ids: Option<&[&str]>) -> WorkspaceGrant {
    WorkspaceGrant {
        allow_project_write: true,
        ..grant(ids, false)
    }
}

fn terminal_grant(ids: Option<&[&str]>, roots: Vec<PathBuf>) -> WorkspaceGrant {
    WorkspaceGrant {
        allow_terminal_open: true,
        allowed_roots: roots,
        ..grant(ids, false)
    }
}

async fn call_mut(
    c: &WorkspaceCatalog,
    name: &str,
    args: Value,
    g: &WorkspaceGrant,
    a: &MockActions,
) -> Result<Value, HostCapabilityError> {
    c.call_mutation(name, args.as_object().unwrap().clone(), g, a)
        .await
}

#[test]
fn legacy_grants_and_policy_files_default_new_fields_closed() {
    let g: WorkspaceGrant = serde_json::from_value(json!({
        "enabled": true, "projectIds": null, "includePaths": true
    }))
    .unwrap();
    assert!(!g.allow_project_write);
    assert!(!g.allow_terminal_open);
    assert!(!g.allow_terminal_command);
    assert!(g.allowed_roots.is_empty());

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mcp-host-policy.json");
    std::fs::write(
        &path,
        serde_json::to_vec(&json!({
            "schemaVersion": 2,
            "revision": 0,
            "enabled": true,
            "workspace": {"enabled": true, "projectIds": null, "includePaths": false},
            "ssh": {"profiles": {}}
        }))
        .unwrap(),
    )
    .unwrap();
    let snapshot = HostPolicyStore::open(path).unwrap().snapshot();
    assert!(snapshot.workspace.enabled);
    assert!(!snapshot.workspace.allow_project_write);
    assert!(!snapshot.workspace.allow_terminal_open);
    assert!(!snapshot.workspace.allow_terminal_command);
    assert!(snapshot.workspace.allowed_roots.is_empty());
}

#[tokio::test]
async fn workspace_mutations_are_default_closed() {
    let (_, c) = fixture();
    let actions = MockActions::default();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap();
    let path = path.to_str().unwrap();

    let err = call_mut(
        &c,
        "project_import",
        json!({"path": path}),
        &grant(None, false),
        &actions,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, "FORBIDDEN");

    let err = call_mut(
        &c,
        "project_remove",
        json!({"projectId": "a"}),
        &grant(None, false),
        &actions,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, "FORBIDDEN");

    let err = call_mut(
        &c,
        "terminal_open",
        json!({"cwd": path}),
        &grant(None, false),
        &actions,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, "FORBIDDEN");

    // The legacy grant-only catalog still rejects the new tool names.
    assert_eq!(
        call(&c, "terminal_open", json!({"cwd": path}), &grant(None, false))
            .unwrap_err()
            .code,
        "NOT_FOUND"
    );
    assert!(actions.imported.lock().unwrap().is_empty());
    assert!(actions.terminals.lock().unwrap().is_empty());
}

#[test]
fn sensitive_and_invalid_directories_are_rejected() {
    let g = grant(None, false);
    assert_eq!(
        validate_workspace_dir_path(Path::new("/"), &g)
            .unwrap_err()
            .code,
        "FORBIDDEN"
    );
    assert_eq!(
        validate_workspace_dir_path(Path::new("/tmp/../tmp"), &g)
            .unwrap_err()
            .code,
        "INVALID_ARGUMENTS"
    );
    assert_eq!(
        validate_workspace_dir_path(Path::new("relative/path"), &g)
            .unwrap_err()
            .code,
        "INVALID_ARGUMENTS"
    );
    let missing = std::env::temp_dir().join(format!(
        "se-missing-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    assert_eq!(
        validate_workspace_dir_path(&missing, &g).unwrap_err().code,
        "INVALID_ARGUMENTS"
    );
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("not-a-dir");
    std::fs::write(&file, b"x").unwrap();
    assert_eq!(
        validate_workspace_dir_path(&file, &g).unwrap_err().code,
        "INVALID_ARGUMENTS"
    );
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        if home.is_dir() {
            assert_eq!(
                validate_workspace_dir_path(&home, &g).unwrap_err().code,
                "FORBIDDEN"
            );
            let ssh = home.join(".ssh");
            if ssh.is_dir() {
                assert_eq!(
                    validate_workspace_dir_path(&ssh, &g).unwrap_err().code,
                    "FORBIDDEN"
                );
            }
        }
    }
    #[cfg(unix)]
    assert_eq!(
        validate_workspace_dir_path(Path::new("/usr"), &g)
            .unwrap_err()
            .code,
        "FORBIDDEN"
    );
}

#[test]
fn allowed_roots_enforce_containment() {
    let root = tempfile::tempdir().unwrap();
    let inside = root.path().join("nested");
    std::fs::create_dir(&inside).unwrap();
    let outside = tempfile::tempdir().unwrap();
    let grant = WorkspaceGrant {
        allowed_roots: vec![root.path().canonicalize().unwrap()],
        ..grant(None, false)
    };
    assert!(validate_workspace_dir_path(&inside, &grant).is_ok());
    assert_eq!(
        validate_workspace_dir_path(outside.path(), &grant)
            .unwrap_err()
            .code,
        "FORBIDDEN"
    );
    // A nominated root is itself allowed.
    assert!(validate_workspace_dir_path(root.path(), &grant).is_ok());
}

#[test]
fn host_policy_rejects_unsafe_allowed_roots() {
    let dir = tempfile::tempdir().unwrap();
    let store = HostPolicyStore::open(dir.path().join("policy.json")).unwrap();

    let mut policy = HostAccessPolicy::default();
    policy.workspace.allowed_roots = vec![PathBuf::from("relative")];
    assert_eq!(store.put(0, policy, &[]).unwrap_err().code, "POLICY_INVALID");

    let mut policy = HostAccessPolicy::default();
    policy.workspace.allowed_roots = vec![PathBuf::from("/tmp/../etc")];
    assert_eq!(store.put(0, policy, &[]).unwrap_err().code, "POLICY_INVALID");

    let mut policy = HostAccessPolicy::default();
    policy.workspace.allowed_roots = (0..33).map(|i| PathBuf::from(format!("/tmp/{i}"))).collect();
    assert_eq!(store.put(0, policy, &[]).unwrap_err().code, "POLICY_INVALID");

    let mut policy = HostAccessPolicy::default();
    policy.workspace.allowed_roots = vec![PathBuf::from("/tmp/ok")];
    assert!(store.put(0, policy, &[]).is_ok());
}

#[tokio::test]
async fn project_import_is_idempotent_grouped_and_redacts_paths() {
    let (registry, catalog) = fixture();
    let actions = MockActions::default();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap();
    let raw = path.to_str().unwrap();

    let v = call_mut(
        &catalog,
        "project_import",
        json!({"path": raw, "name": "Imported", "groupId": "g1"}),
        &write_grant(None),
        &actions,
    )
    .await
    .unwrap();
    assert_eq!(v["created"], true);
    assert_eq!(v["project"]["name"], "Imported");
    assert!(v["project"].get("path").is_none());
    assert_eq!(v["project"]["groupIds"], json!(["g1"]));
    let id = v["project"]["id"].as_str().unwrap().to_string();

    let v2 = call_mut(
        &catalog,
        "project_import",
        json!({"path": raw, "name": "Different name"}),
        &write_grant(None),
        &actions,
    )
    .await
    .unwrap();
    assert_eq!(v2["created"], false);
    assert_eq!(v2["project"]["id"], id);
    assert_eq!(
        registry
            .snapshot()
            .projects
            .iter()
            .filter(|p| p.path.as_deref() == Some(raw))
            .count(),
        1
    );

    // includePaths is host-controlled and re-emits the canonical path.
    let v3 = call_mut(
        &catalog,
        "project_import",
        json!({"path": raw}),
        &WorkspaceGrant {
            allow_project_write: true,
            include_paths: true,
            ..grant(None, false)
        },
        &actions,
    )
    .await
    .unwrap();
    assert_eq!(v3["project"]["path"], raw);

    let imported = actions.imported.lock().unwrap();
    assert_eq!(imported.len(), 3);
    assert_eq!(imported[0].0, id);
    assert_eq!(imported[0].1.as_deref(), Some("g1"));
}

#[tokio::test]
async fn project_remove_respects_scope_and_never_touches_disk() {
    let (registry, catalog) = fixture();
    let actions = MockActions::default();

    let forbidden = call_mut(
        &catalog,
        "project_remove",
        json!({"projectId": "b"}),
        &write_grant(Some(&["a"])),
        &actions,
    )
    .await
    .unwrap_err();
    assert_eq!(forbidden.code, "FORBIDDEN");
    assert!(actions.removed.lock().unwrap().is_empty());

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap();
    let raw = path.to_str().unwrap();
    let imported = call_mut(
        &catalog,
        "project_import",
        json!({"path": raw}),
        &write_grant(None),
        &actions,
    )
    .await
    .unwrap();
    let id = imported["project"]["id"].as_str().unwrap().to_string();

    let removed = call_mut(
        &catalog,
        "project_remove",
        json!({"projectId": id}),
        &write_grant(Some(&[id.as_str()])),
        &actions,
    )
    .await
    .unwrap();
    assert_eq!(removed["removed"], true);
    assert!(registry.snapshot().projects.iter().all(|p| p.id != id));
    assert!(registry
        .snapshot()
        .groups
        .iter()
        .all(|group| !group.project_ids.contains(&id)));
    assert!(path.exists(), "removal must never touch the directory");
    assert_eq!(actions.removed.lock().unwrap().as_slice(), &[id]);
}

#[tokio::test]
async fn terminal_open_enforces_grants_validates_initial_command_and_forwards_focus() {
    let (_, catalog) = fixture();
    let actions = MockActions::default();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap();
    let raw = path.to_str().unwrap();

    let open_grant = terminal_grant(None, Vec::new());
    // Unknown field (`command`) still fails schema/unknown-key validation.
    assert_eq!(
        call_mut(
            &catalog,
            "terminal_open",
            json!({"cwd": raw, "command": "echo hi"}),
            &open_grant,
            &actions
        )
        .await
        .unwrap_err()
        .code,
        "INVALID_ARGUMENTS"
    );
    // `initialCommand` requires the independent `allow_terminal_command` grant.
    let denied = call_mut(
        &catalog,
        "terminal_open",
        json!({"cwd": raw, "initialCommand": "qin-code --resume secret-session-id"}),
        &open_grant,
        &actions,
    )
    .await
    .unwrap_err();
    assert_eq!(denied.code, "FORBIDDEN");
    assert!(!denied.message.contains("secret-session-id"));

    let cmd_grant = WorkspaceGrant {
        allow_terminal_command: true,
        ..open_grant.clone()
    };
    // Invalid initialCommand values (empty, whitespace, multiline, NUL, >4096B, non-string) fail closed.
    let oversized = "a".repeat(4097);
    for bad in [
        json!({"cwd": raw, "initialCommand": ""}),
        json!({"cwd": raw, "initialCommand": "   \t  "}),
        json!({"cwd": raw, "initialCommand": "echo ok\nrm -rf /"}),
        json!({"cwd": raw, "initialCommand": "echo ok\rwhoami"}),
        json!({"cwd": raw, "initialCommand": "echo\0ok"}),
        json!({"cwd": raw, "initialCommand": oversized}),
        json!({"cwd": raw, "initialCommand": 123}),
    ] {
        let err = call_mut(&catalog, "terminal_open", bad, &cmd_grant, &actions)
            .await
            .unwrap_err();
        assert_eq!(err.code, "INVALID_ARGUMENTS");
        assert!(!err.message.contains("rm -rf"));
    }

    // Even with allow_terminal_command=true, allow_terminal_open=false still blocks.
    assert_eq!(
        call_mut(
            &catalog,
            "terminal_open",
            json!({"cwd": raw, "initialCommand": "qin-code --resume s1"}),
            &WorkspaceGrant {
                allow_terminal_open: false,
                allow_terminal_command: true,
                ..grant(None, false)
            },
            &actions
        )
        .await
        .unwrap_err()
        .code,
        "FORBIDDEN"
    );

    assert_eq!(
        call_mut(&catalog, "terminal_open", json!({}), &open_grant, &actions)
            .await
            .unwrap_err()
            .code,
        "INVALID_ARGUMENTS"
    );
    assert_eq!(
        call_mut(
            &catalog,
            "terminal_open",
            json!({"cwd": raw}),
            &WorkspaceGrant {
                allow_terminal_open: false,
                ..grant(None, false)
            },
            &actions
        )
        .await
        .unwrap_err()
        .code,
        "FORBIDDEN"
    );

    // Backward-compatible empty shell open (no initialCommand) succeeds with open_grant only.
    let value = call_mut(
        &catalog,
        "terminal_open",
        json!({"cwd": raw, "title": "Shell", "focusWindow": true}),
        &open_grant,
        &actions,
    )
    .await
    .unwrap();
    assert_eq!(value["terminalId"], "t-1");
    assert_eq!(value["focusedWindow"], true);
    assert_eq!(value["commandDispatched"], false);
    assert_eq!(value["hostMode"], "test");

    // Authorized initialCommand dispatches and returns commandDispatched=true.
    let with_cmd = call_mut(
        &catalog,
        "terminal_open",
        json!({
            "cwd": raw,
            "title": "Resume",
            "focusWindow": true,
            "initialCommand": "qin-code --resume ses_abc"
        }),
        &cmd_grant,
        &actions,
    )
    .await
    .unwrap();
    assert_eq!(with_cmd["terminalId"], "t-1");
    assert_eq!(with_cmd["focusedWindow"], true);
    assert_eq!(with_cmd["commandDispatched"], true);
    assert_eq!(with_cmd["hostMode"], "test");

    let calls = actions.terminals.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].cwd, raw);
    assert_eq!(calls[0].title.as_deref(), Some("Shell"));
    assert!(calls[0].focus_window);
    assert_eq!(calls[0].initial_command, None);
    assert_eq!(calls[1].cwd, raw);
    assert_eq!(calls[1].title.as_deref(), Some("Resume"));
    assert!(calls[1].focus_window);
    assert_eq!(
        calls[1].initial_command.as_deref(),
        Some("qin-code --resume ses_abc")
    );
}

#[tokio::test]
async fn terminal_open_project_scope_blocks_outside_paths_and_scope_escape() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path().canonicalize().unwrap();
    let nested = root.join("sub");
    std::fs::create_dir(&nested).unwrap();
    let outside = tempfile::tempdir().unwrap();
    let outside = outside.path().canonicalize().unwrap();

    let registry = Arc::new(ProjectRegistry::new());
    registry.set(vec![summary("p", Some(root.to_str().unwrap()))], None);
    let catalog = WorkspaceCatalog::new(registry.clone());

    let project_grant = terminal_grant(Some(&["p"]), Vec::new());
    let value = call_mut(
        &catalog,
        "terminal_open",
        json!({"projectId": "p"}),
        &project_grant,
        &MockActions::default(),
    )
    .await
    .unwrap();
    assert_eq!(value["projectId"], "p");

    // A different project id is outside the grant.
    assert_eq!(
        call_mut(
            &catalog,
            "terminal_open",
            json!({"projectId": "other"}),
            &project_grant,
            &MockActions::default()
        )
        .await
        .unwrap_err()
        .code,
        "FORBIDDEN"
    );

    // A cwd must stay inside the selected project.
    assert_eq!(
        call_mut(
            &catalog,
            "terminal_open",
            json!({"projectId": "p", "cwd": outside.to_str().unwrap()}),
            &project_grant,
            &MockActions::default()
        )
        .await
        .unwrap_err()
        .code,
        "FORBIDDEN"
    );
    assert!(call_mut(
        &catalog,
        "terminal_open",
        json!({"projectId": "p", "cwd": nested.to_str().unwrap()}),
        &project_grant,
        &MockActions::default()
    )
    .await
    .is_ok());

    // cwd-only calls cannot escape a project-scoped grant.
    assert!(call_mut(
        &catalog,
        "terminal_open",
        json!({"cwd": nested.to_str().unwrap()}),
        &project_grant,
        &MockActions::default()
    )
    .await
    .is_ok());
    assert_eq!(
        call_mut(
            &catalog,
            "terminal_open",
            json!({"cwd": outside.to_str().unwrap()}),
            &project_grant,
            &MockActions::default()
        )
        .await
        .unwrap_err()
        .code,
        "FORBIDDEN"
    );

    // allowedRoots narrows cwd-only calls even when projectIds is None.
    let roots_grant = terminal_grant(None, vec![root.clone()]);
    assert!(call_mut(
        &catalog,
        "terminal_open",
        json!({"cwd": nested.to_str().unwrap()}),
        &roots_grant,
        &MockActions::default()
    )
    .await
    .is_ok());
    assert_eq!(
        call_mut(
            &catalog,
            "terminal_open",
            json!({"cwd": outside.to_str().unwrap()}),
            &roots_grant,
            &MockActions::default()
        )
        .await
        .unwrap_err()
        .code,
        "FORBIDDEN"
    );
}
