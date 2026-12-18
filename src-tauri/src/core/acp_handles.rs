//! ACP service handles for desktop composition.
//!
//! Split from `handles.rs` so the Terminal Core's build identity (which hashes
//! `handles.rs`) does not change when only ACP wiring changes.

use super::acp::AcpCoreClient;
use super::handles::TerminalServiceHandle;
use super::ipc::{CoreError, CoreErrorPayload, CoreRequest, CoreResponse};
use crate::acp::AcpManager;
use crate::pty::PtyManager;
use async_trait::async_trait;
use std::sync::Arc;

#[async_trait]
pub trait AcpRuntimeHandle: Send + Sync {
    async fn request(&self, request: CoreRequest) -> Result<CoreResponse, CoreError>;
}

#[derive(Clone)]
pub struct InProcessAcpRuntime {
    acp: Arc<AcpManager>,
}

impl InProcessAcpRuntime {
    pub fn new(acp: Arc<AcpManager>) -> Self {
        Self { acp }
    }

    pub fn manager(&self) -> Arc<AcpManager> {
        Arc::clone(&self.acp)
    }
}

#[async_trait]
impl AcpRuntimeHandle for InProcessAcpRuntime {
    async fn request(&self, request: CoreRequest) -> Result<CoreResponse, CoreError> {
        // In-process adapter: ACP method dispatch stays on `AcpManager`.
        // Unknown core-IPC methods return a stable error instead of panicking
        // or inventing remote behavior. Core IPC dispatch lives in `core/acp.rs`.
        let _ = &self.acp;
        Ok(CoreResponse {
            id: request.id,
            result: None,
            error: Some(CoreErrorPayload {
                code: CoreError::InvalidRequest(String::new()).code().to_string(),
                message: format!(
                    "acp method '{}' is not exported over core IPC",
                    request.method
                ),
            }),
        })
    }
}

#[async_trait]
impl AcpRuntimeHandle for AcpCoreClient {
    async fn request(&self, request: CoreRequest) -> Result<CoreResponse, CoreError> {
        AcpCoreClient::raw_request(self, request).await
    }
}

/// Starts the ACP Core process on demand (first user action that needs it).
pub type CoreLauncher = Arc<
    dyn Fn() -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<Arc<AcpCoreClient>, CoreError>> + Send>,
        > + Send
        + Sync,
>;

/// Shared slot so a lazily started core client is visible to every handle clone.
struct CoreSlot {
    client: std::sync::RwLock<Option<Arc<AcpCoreClient>>>,
    launcher: std::sync::Mutex<Option<CoreLauncher>>,
    starting: tokio::sync::Mutex<()>,
}

impl CoreSlot {
    fn current(&self) -> Option<Arc<AcpCoreClient>> {
        self.client
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

struct LazyCoreRuntime {
    slot: Arc<CoreSlot>,
}

#[async_trait]
impl AcpRuntimeHandle for LazyCoreRuntime {
    async fn request(&self, request: CoreRequest) -> Result<CoreResponse, CoreError> {
        let client = self.slot.current().ok_or_else(|| {
            CoreError::InvalidRequest("ACP core is not running".into())
        })?;
        AcpCoreClient::raw_request(&client, request).await
    }
}

/// Cloneable composition handle for ACP operations.
///
/// Desktop and shared-live inject this instead of holding only a concrete
/// `Arc<AcpManager>`. In core mode the process starts lazily on the first user
/// action (`ensure_core_client`), never at app setup.
#[derive(Clone)]
pub struct AcpServiceHandle {
    runtime: Arc<dyn AcpRuntimeHandle>,
    in_process: Option<Arc<AcpManager>>,
    core: Option<Arc<CoreSlot>>,
}

impl AcpServiceHandle {
    pub fn in_process(acp: Arc<AcpManager>) -> Self {
        Self {
            runtime: Arc::new(InProcessAcpRuntime::new(Arc::clone(&acp))),
            in_process: Some(acp),
            core: None,
        }
    }

    pub fn from_runtime(runtime: Arc<dyn AcpRuntimeHandle>) -> Self {
        Self {
            runtime,
            in_process: None,
            core: None,
        }
    }

    /// Core-backed handle: the runtime forwards raw core-IPC requests to the
    /// ACP Core process. There is no in-process manager in this mode.
    pub fn from_core_client(client: AcpCoreClient) -> Self {
        Self::from_core_client_arc(Arc::new(client))
    }

    pub fn from_core_client_arc(client: Arc<AcpCoreClient>) -> Self {
        let slot = Arc::new(CoreSlot {
            client: std::sync::RwLock::new(Some(client)),
            launcher: std::sync::Mutex::new(None),
            starting: tokio::sync::Mutex::new(()),
        });
        Self {
            runtime: Arc::new(LazyCoreRuntime { slot: Arc::clone(&slot) }),
            in_process: None,
            core: Some(slot),
        }
    }

    /// Core-backed handle whose process is started on first user action.
    pub fn lazy_core() -> Self {
        let slot = Arc::new(CoreSlot {
            client: std::sync::RwLock::new(None),
            launcher: std::sync::Mutex::new(None),
            starting: tokio::sync::Mutex::new(()),
        });
        Self {
            runtime: Arc::new(LazyCoreRuntime { slot: Arc::clone(&slot) }),
            in_process: None,
            core: Some(slot),
        }
    }

    pub fn set_core_launcher(&self, launcher: CoreLauncher) {
        if let Some(slot) = &self.core {
            *slot
                .launcher
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(launcher);
        }
    }

    pub fn core_client(&self) -> Option<Arc<AcpCoreClient>> {
        self.core.as_ref().and_then(|slot| slot.current())
    }

    /// Core-backed handle whose process has not been started yet.
    pub fn is_lazy_core(&self) -> bool {
        self.core.is_some() && self.in_process.is_none() && self.core_client().is_none()
    }

    /// Start the ACP Core process if it is not running yet. Only user actions
    /// (sending a prompt, explicit install/start) may call this.
    pub async fn ensure_core_client(&self) -> Result<Arc<AcpCoreClient>, CoreError> {
        let Some(slot) = &self.core else {
            return Err(CoreError::InvalidRequest("ACP core is unavailable".into()));
        };
        if let Some(client) = slot.current() {
            return Ok(client);
        }
        let _guard = slot.starting.lock().await;
        if let Some(client) = slot.current() {
            return Ok(client);
        }
        let launcher = slot
            .launcher
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .ok_or_else(|| CoreError::InvalidRequest("ACP core launcher is unavailable".into()))?;
        let client = launcher().await?;
        *slot
            .client
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::clone(&client));
        Ok(client)
    }

    pub fn owns_core_process(&self) -> bool {
        self.core.is_some() && self.in_process.is_none()
    }

    /// True when this handle targets a separate ACP Core process (running or
    /// still lazy/not started), as opposed to the in-process manager fallback.
    pub fn uses_separate_core(&self) -> bool {
        self.owns_core_process()
    }

    pub fn runtime(&self) -> Arc<dyn AcpRuntimeHandle> {
        Arc::clone(&self.runtime)
    }

    pub fn in_process_manager(&self) -> Option<Arc<AcpManager>> {
        self.in_process.clone()
    }

    pub fn require_in_process(&self) -> Result<Arc<AcpManager>, CoreError> {
        self.in_process_manager().ok_or_else(|| {
            CoreError::InvalidRequest("in-process ACP manager is unavailable".into())
        })
    }
}

impl From<Arc<AcpManager>> for AcpServiceHandle {
    fn from(acp: Arc<AcpManager>) -> Self {
        Self::in_process(acp)
    }
}

/// Desktop/standalone composition bundle. Wires ACP onto a narrow terminal
/// runtime without exposing the full PTY manager as ACP's stored dependency.
#[derive(Clone)]
pub struct CoreServices {
    pub terminal: TerminalServiceHandle,
    pub acp: AcpServiceHandle,
}

impl CoreServices {
    pub fn in_process(pty: Arc<PtyManager>, acp: Arc<AcpManager>) -> Self {
        let terminal = TerminalServiceHandle::in_process(pty);
        acp.set_terminal_service(terminal.clone());
        Self {
            terminal,
            acp: AcpServiceHandle::in_process(acp),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use se_pty::test_pty_manager as test_pty;

    #[tokio::test]
    async fn in_process_acp_runtime_returns_stable_unknown_method() {
        let acp = Arc::new(AcpManager::new(vec![]));
        let runtime = InProcessAcpRuntime::new(acp);
        let response = runtime
            .request(CoreRequest {
                id: 7,
                method: "listAgents".into(),
                params: serde_json::Value::Null,
            })
            .await
            .unwrap();
        assert_eq!(response.id, 7);
        assert!(response.result.is_none());
        let error = response.error.expect("unknown method is a core error");
        assert_eq!(error.code, "CORE_IPC_INVALID_REQUEST");
        assert!(error.message.contains("listAgents"));
    }

    #[test]
    fn core_services_installs_narrow_terminal_runtime_on_acp() {
        let pty = test_pty();
        let acp = Arc::new(AcpManager::new(vec![]));
        let services = CoreServices::in_process(Arc::clone(&pty), Arc::clone(&acp));
        assert!(acp.terminal_runtime().is_some());
        assert!(
            Arc::ptr_eq(&acp.pty_manager().expect("compat pty"), &pty),
            "compatibility accessor still upgrades the in-process manager"
        );
        assert!(services.acp.in_process_manager().is_some());
        assert!(services.terminal.in_process_pty().is_some());
        drop(services);
        drop(pty);
        assert!(
            acp.pty_manager().is_none(),
            "ACP must not retain PTY ownership"
        );
        assert!(!acp
            .terminal_runtime()
            .expect("runtime remains installed")
            .is_live("missing"));
    }
}

#[cfg(test)]
mod lazy_core_tests {
    use super::*;

    #[test]
    fn lazy_core_handle_reports_not_started() {
        let handle = AcpServiceHandle::lazy_core();
        assert!(handle.is_lazy_core());
        assert!(handle.core_client().is_none());
        assert!(handle.owns_core_process());
    }

    #[tokio::test]
    async fn lazy_core_without_launcher_does_not_spawn() {
        let handle = AcpServiceHandle::lazy_core();
        assert!(handle.ensure_core_client().await.is_err());
        assert!(handle.core_client().is_none());
    }
    #[test]
    fn lazy_core_uses_separate_core_until_started() {
        let lazy = AcpServiceHandle::lazy_core();
        assert!(lazy.uses_separate_core());
        assert!(lazy.is_lazy_core());
        let acp = Arc::new(AcpManager::new(vec![]));
        let in_process = AcpServiceHandle::in_process(acp);
        assert!(!in_process.uses_separate_core());
        assert!(!in_process.is_lazy_core());
    }

}
