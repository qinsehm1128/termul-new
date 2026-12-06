//! First-party desktop facade. Hook mutations remain manage-only; no plugin grant flow.
use super::{contract::*, install};
use std::path::PathBuf;
use tauri::{Manager, State};
use tauri_plugin_opener::OpenerExt;

pub(crate) fn home() -> Result<PathBuf, HookErrorDto> {
    std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| HookErrorDto {
            code: HookErrorCode::InternalError,
            message: "Home directory unavailable".into(),
        })
}
pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, HookErrorDto> + Send + 'static,
) -> Result<T, HookErrorDto> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| HookErrorDto {
            code: HookErrorCode::InternalError,
            message: "Hook operation failed".into(),
        })?
}
#[tauri::command]
pub async fn agent_hooks_status_cmd() -> Result<Vec<AdapterStatusDto>, HookErrorDto> {
    let home = home()?;
    blocking(move || install::adapters_status(&home)).await
}
#[tauri::command]
pub async fn agent_hooks_reload_cmd() -> Result<Vec<AdapterStatusDto>, HookErrorDto> {
    let home = home()?;
    blocking(move || install::adapters_reload(&home)).await
}
#[tauri::command]
pub async fn agent_hooks_probe_cmd(
    adapter_id: AdapterId,
) -> Result<AdapterStatusDto, HookErrorDto> {
    let home = home()?;
    blocking(move || install::adapter_probe(&home, adapter_id.as_str())).await
}
#[tauri::command]
pub async fn agent_hooks_preview_cmd(
    request: HookPreviewRequest,
) -> Result<HookPreviewDto, HookErrorDto> {
    let home = home()?;
    blocking(move || install::preview_v3(&home, request)).await
}
#[tauri::command]
pub async fn agent_hooks_confirm_cmd(
    request: HookConfirmRequest,
) -> Result<HookMutationResult, HookErrorDto> {
    let home = home()?;
    blocking(move || install::confirm_v3(&home, request, None)).await
}
#[tauri::command]
pub async fn agent_hooks_install_cmd(
    request: HookConfirmRequest,
) -> Result<HookMutationResult, HookErrorDto> {
    let home = home()?;
    blocking(move || install::confirm_v3(&home, request, Some(HookAction::Install))).await
}
#[tauri::command]
pub async fn agent_hooks_uninstall_cmd(
    request: HookConfirmRequest,
) -> Result<HookMutationResult, HookErrorDto> {
    let home = home()?;
    blocking(move || install::confirm_v3(&home, request, Some(HookAction::Uninstall))).await
}
#[tauri::command]
pub async fn agent_hooks_open_folder_cmd(app: tauri::AppHandle) -> Result<(), HookErrorDto> {
    let root = home()?.join(".se-manager/agent-hooks/adapters");
    std::fs::create_dir_all(&root).map_err(|_| HookErrorDto {
        code: HookErrorCode::InternalError,
        message: "Cannot open adapter directory".into(),
    })?;
    app.opener()
        .open_path(root.to_string_lossy(), None::<&str>)
        .map_err(|_| HookErrorDto {
            code: HookErrorCode::InternalError,
            message: "Cannot open adapter directory".into(),
        })
}
#[tauri::command]
pub fn agent_hooks_state_cmd(
    request: HookStateSyncRequest,
    projects: State<'_, std::sync::Arc<crate::web::ProjectRegistry>>,
) -> HookStateSyncResponse {
    super::state::sync(&request, &|project| projects.find_path(project).is_some())
}
#[tauri::command]
pub async fn agent_hooks_resume_plan_cmd(
    app: tauri::AppHandle,
    request: ResumePlanRequest,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
    projects: State<'_, std::sync::Arc<crate::web::ProjectRegistry>>,
) -> Result<ResumePlanDto, HookErrorDto> {
    let home = home()?;
    let (project, owner) = restore_ownership(
        &home,
        &request.descriptor_id,
        Some(&request.project_id),
        &projects,
    )?;
    let auto_resume_enabled = auto_resume_enabled_for_app(&app);
    let context = restore_context(&home, &project, &owner, &terminal, auto_resume_enabled);
    crate::cli_session::restore_service::resume_plan(&context, request).await
}
#[tauri::command]
pub async fn agent_hooks_resume_spawn_cmd(
    app: tauri::AppHandle,
    request: ResumeSpawnRequest,
    terminal: State<'_, crate::core::TerminalServiceHandle>,
    projects: State<'_, std::sync::Arc<crate::web::ProjectRegistry>>,
) -> Result<ResumeSpawnResult, HookErrorDto> {
    let home = home()?;
    let (project, owner) = restore_ownership(&home, &request.descriptor_id, None, &projects)?;
    let auto_resume_enabled = auto_resume_enabled_for_app(&app);
    let context = restore_context(&home, &project, &owner, &terminal, auto_resume_enabled);
    crate::cli_session::restore_service::resume_spawn(&context, request).await
}
/// This is a binding check, not an authentication check. HTTP callers must have
/// terminal-create authority before entering it; desktop uses the trusted host UI.
pub(crate) fn restore_ownership(
    home: &std::path::Path,
    descriptor: &str,
    expected_project: Option<&str>,
    projects: &crate::web::ProjectRegistry,
) -> Result<(String, String), HookErrorDto> {
    let (project, owner) =
        crate::cli_session::identity_store::descriptor_ownership(home, descriptor)?;
    if projects.find_path(&project).is_none()
        || expected_project.is_some_and(|expected| expected != project)
    {
        return Err(HookErrorDto {
            code: HookErrorCode::Forbidden,
            message: "Project is unavailable".into(),
        });
    }
    Ok((project, owner))
}

fn auto_resume_enabled_for_app(app: &tauri::AppHandle) -> bool {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("termul-data.json"))
        .map(|path| read_auto_resume_enabled_from_file(&path))
        .unwrap_or(true)
}

/// Parses the persisted `settings/app` value (`{ "_version": 1, "data": { ... } }` or flat object).
/// Defaults to `true` when absent, matching `DEFAULT_APP_SETTINGS.resumeAgentSessionsOnRestore`.
pub(crate) fn read_auto_resume_enabled_from_value(value: Option<&serde_json::Value>) -> bool {
    let Some(value) = value else {
        return true;
    };
    value
        .get("data")
        .and_then(|data| data.get("resumeAgentSessionsOnRestore"))
        .or_else(|| value.get("resumeAgentSessionsOnRestore"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true)
}

pub(crate) fn read_auto_resume_enabled_from_file(path: &std::path::Path) -> bool {
    let Ok(bytes) = std::fs::read(path) else {
        return true;
    };
    let Ok(root) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return true;
    };
    read_auto_resume_enabled_from_value(root.get("settings/app"))
}

pub(crate) fn restore_context<'a>(
    home: &'a std::path::Path,
    project_id: &'a str,
    owner_session_id: &'a str,
    terminal: &'a crate::core::TerminalServiceHandle,
    auto_resume_enabled: bool,
) -> crate::cli_session::restore_service::RestoreContext<'a> {
    crate::cli_session::restore_service::RestoreContext {
        home,
        host_instance_id: super::state::instance_id(),
        project_id,
        owner_session_id,
        automatic: true,
        auto_resume_enabled,
        terminal_service: terminal,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_auto_resume_enabled_defaults_true_and_honors_persisted_preference() {
        assert!(read_auto_resume_enabled_from_value(None));
        assert!(read_auto_resume_enabled_from_value(Some(&serde_json::json!({}))));
        assert!(!read_auto_resume_enabled_from_value(Some(
            &serde_json::json!({ "resumeAgentSessionsOnRestore": false })
        )));
        assert!(!read_auto_resume_enabled_from_value(Some(
            &serde_json::json!({ "_version": 1, "data": { "resumeAgentSessionsOnRestore": false } })
        )));
        assert!(read_auto_resume_enabled_from_value(Some(
            &serde_json::json!({ "_version": 1, "data": { "resumeAgentSessionsOnRestore": true } })
        )));

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("termul-data.json");
        assert!(read_auto_resume_enabled_from_file(&file));

        std::fs::write(
            &file,
            serde_json::to_vec(&serde_json::json!({
                "settings/app": { "_version": 1, "data": { "resumeAgentSessionsOnRestore": false } }
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(!read_auto_resume_enabled_from_file(&file));

        std::fs::write(
            &file,
            serde_json::to_vec(&serde_json::json!({
                "settings/app": { "_version": 1, "data": { "resumeAgentSessionsOnRestore": true } }
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(read_auto_resume_enabled_from_file(&file));
    }

    #[test]
    fn restore_context_enables_automatic_enforcement_with_resolved_preference() {
        let dir = tempfile::tempdir().unwrap();
        let terminal = crate::core::TerminalServiceHandle::in_process(se_pty::test_pty_manager());
        let enabled = restore_context(dir.path(), "proj-1", "owner-1", &terminal, true);
        assert!(enabled.automatic);
        assert!(enabled.auto_resume_enabled);

        let disabled = restore_context(dir.path(), "proj-1", "owner-1", &terminal, false);
        assert!(disabled.automatic);
        assert!(!disabled.auto_resume_enabled);
    }
}
