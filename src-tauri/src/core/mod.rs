//! Shared contracts and local IPC for the independent desktop cores.
//!
//! `terminal` and `acp` process entrypoints are added in later migration
//! steps. This module starts with the transport-neutral boundary so desktop,
//! standalone, and tests can share the same service contracts.

pub mod acp;
pub mod acp_handles;
#[cfg(target_os = "macos")]
pub(crate) mod app_host;
pub mod launcher;
pub mod plugin;
pub mod process;
pub use plugin::{run_plugin_core, PluginCoreClient, PluginServiceHandle};
pub mod web_host;
pub use se_terminal_core::{handles, ipc, terminal, transport};

pub use acp::{
    run_acp_core, run_acp_core_with_roots, AcpCoreClient, AcpCoreEvent,
    ACP_CONNECTION_CHANGED_EVENT,
};
pub use acp_handles::{
    AcpRuntimeHandle, AcpServiceHandle, CoreLauncher, CoreServices, InProcessAcpRuntime,
};
pub use handles::{
    DetachedTerminalRuntime, InProcessTerminalRuntime, SwitchableTerminalRuntime,
    TerminalConversationObservation, TerminalConversationTermination, TerminalRuntimeHandle,
    TerminalServiceHandle, TerminalTerminationOutcome,
};
pub use ipc::{
    component_build_id, component_capabilities, negotiate_protocol, prepare_runtime_dir,
    read_frame, read_json_frame, remove_stale_socket, validate_hello, validate_hello_with_runtime,
    write_frame, write_json_frame, CoreEndpoint, CoreError, CoreErrorPayload, CoreEvent, CoreHello,
    CoreHelloAck, CoreRequest, CoreResponse, CoreRole, CURRENT_PROTOCOL_VERSION, MAX_FRAME_BYTES,
};
pub use launcher::{
    classify_core_identity, core_replacement_is_safe, ensure_core, CoreIdentityState,
    CoreLaunchConfig, CoreProcess,
};
pub use process::{profile_root_from_env, run_core_process};
pub use terminal::{
    run_terminal_core, OutputFrame, OutputKind, TerminalAttachSession, TerminalCoreClient,
    TerminalStatus,
};
pub use web_host::{
    resolve_acp_web_host, resolve_acp_web_host_with_read_only, AcpWebHost, AcpWebHostHandle,
    CoreAcpWebHost, CoreRelayHost, HostStartedPrompt, InProcessAcpWebHost, PermissionRequestInfo,
    SHARED_LIVE_UNAVAILABLE,
};
