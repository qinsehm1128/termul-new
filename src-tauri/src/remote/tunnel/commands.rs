//! Tauri commands for reading and updating the desktop tunnel provider config.

use std::sync::Arc;

use tauri::State;

use super::config::{TunnelConfigStore, TunnelConfigUpdate, TunnelConfigView};
use super::se_relay::{self, SeRelayDeployResult};
use crate::commands::IpcResult;
use crate::ssh::config_parser::{self, ParsedSSHProfile};
use crate::ssh::SSHManager;
use tauri::Manager;

#[tauri::command]
pub async fn tunnel_config_get(
    store: State<'_, Arc<TunnelConfigStore>>,
) -> Result<IpcResult<TunnelConfigView>, String> {
    match store.view() {
        Ok(view) => Ok(IpcResult::success(view)),
        Err(error) => Ok(IpcResult::error(error, "TUNNEL_CONFIG_READ_FAILED")),
    }
}

#[tauri::command]
pub async fn tunnel_config_set(
    update: TunnelConfigUpdate,
    store: State<'_, Arc<TunnelConfigStore>>,
) -> Result<IpcResult<TunnelConfigView>, String> {
    match store.apply_update(update) {
        Ok(_) => match store.view() {
            Ok(view) => Ok(IpcResult::success(view)),
            Err(error) => Ok(IpcResult::error(error, "TUNNEL_CONFIG_READ_FAILED")),
        },
        Err(error) => Ok(IpcResult::error(error, "TUNNEL_CONFIG_WRITE_FAILED")),
    }
}

#[tauri::command]
pub async fn tunnel_ssh_config_hosts() -> Result<IpcResult<Vec<ParsedSSHProfile>>, String> {
    Ok(IpcResult::success(config_parser::parse_ssh_config()))
}

/// Deploy (or upgrade) `se-relay` on the selected VPS over SSH and probe it.
#[tauri::command]
pub async fn se_relay_deploy(
    app: tauri::AppHandle,
    store: State<'_, Arc<TunnelConfigStore>>,
    ssh_manager: State<'_, Arc<SSHManager>>,
) -> Result<IpcResult<SeRelayDeployResult>, String> {
    let config = match store.inner().load() {
        Ok(config) => config,
        Err(error) => return Ok(IpcResult::error(error, "TUNNEL_CONFIG_READ_FAILED")),
    };
    let resource_dir = app.path().resource_dir().ok();
    match se_relay::deploy_se_relay(
        &config,
        store.inner().as_ref(),
        Some(ssh_manager.inner().as_ref()),
        resource_dir,
    )
    .await
    {
        Ok(result) => Ok(IpcResult::success(result)),
        Err(error) => Ok(IpcResult::error(error, "SE_RELAY_DEPLOY_FAILED")),
    }
}

/// Probe an already-deployed `se-relay` (UDP/QUIC + TCP) using saved config.
#[tauri::command]
pub async fn se_relay_probe(
    store: State<'_, Arc<TunnelConfigStore>>,
) -> Result<IpcResult<SeRelayDeployResult>, String> {
    let config = match store.inner().load() {
        Ok(config) => config,
        Err(error) => return Ok(IpcResult::error(error, "TUNNEL_CONFIG_READ_FAILED")),
    };
    match se_relay::probe_configured(&config, store.inner().as_ref()).await {
        Ok(result) => Ok(IpcResult::success(result)),
        Err(error) => Ok(IpcResult::error(error, "SE_RELAY_PROBE_FAILED")),
    }
}
