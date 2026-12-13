//! Unified Full Non-Secret Plugin Capability & Event Bus Gateway.
//!
//! Security architecture:
//! - Consults `crate::plugin_capability_registry` as the single authoritative catalog.
//! - Fails closed on `SECRET-EXCLUDED` (`CAPABILITY_SECRET_EXCLUDED`), `INTERNAL`
//!   (`CAPABILITY_FORBIDDEN`), and unknown ops (`CAPABILITY_UNKNOWN`).
//! - Enforces single-use, main-window-minted, 60-second TTL confirmation tokens
//!   for every `ConfirmLevel::PerCall` op before ANY side effect occurs.
//! - Applies centralized recursive secret redaction (`redact_capability_value`)
//!   on EVERY `OPEN-REDACTED` response and EVERY published event payload.
//! - Emits metadata-only audit logs under `target: "se_manager::plugin_gateway"`
//!   and NEVER logs request parameters or response bodies.

use std::collections::{HashMap, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::agent_accounts::{AccountManager, AddAccountInput, AgentProvider};
use crate::agent_hooks::commands::{
    infer_permission_answered_for_projects, InferPermissionAnsweredRequest,
};
use crate::agent_hooks::contract::HookStateSyncRequest;
use crate::commands::IpcResult;
use crate::doctor::{run_doctor, DoctorOptions};
use crate::github::{
    check_gh_availability, fetch_work_item_metadata, get_branch_pr_status, parse_work_item_url,
    toggle_pr_auto_merge,
};
use crate::memory_index::commands::HostMemoryIndex;
use crate::memory_index::service::MemorySearchRequest;
use crate::plugin_capability_registry::{
    callable_capabilities_by_group, catalog_revision, is_secret_excluded_pattern,
    lookup_capability, CapabilityBackend, CapabilityDescriptor, CapabilityExposure,
    CapabilityGroup, ConfirmLevel,
};
use crate::remote::{RemoteAccessIntentStore, RemoteServerState};
use crate::scheduled_tasks::commands::HostScheduledTasks;
use crate::skills::api_types::SkillsCatalogRequest;
use crate::skills::service::SkillsHubService;
use crate::ssh::SSHManager;
use crate::system_hotkeys::scan_system_hotkeys;
use crate::usage::UsageScanner;
use crate::worktree::cleanup::{execute_cleanup, scan_cleanup_candidates, CleanupScanOptions};
use crate::worktree::config::{build_setup_env_vars, load_project_config, WorktreeTrustStore};
use crate::worktree::ports::{kill_port, probe_port_url, scan_listening_ports};
use crate::worktree::{WorkspaceDirs, WorktreeManager};

pub const CODE_SECRET_EXCLUDED: &str = "CAPABILITY_SECRET_EXCLUDED";
pub const CODE_FORBIDDEN: &str = "CAPABILITY_FORBIDDEN";
pub const CODE_UNKNOWN: &str = "CAPABILITY_UNKNOWN";
pub const CODE_CONFIRMATION_REQUIRED: &str = "CAPABILITY_CONFIRMATION_REQUIRED";
pub const CODE_INVALID_PARAMS: &str = "CAPABILITY_INVALID_PARAMS";
pub const CODE_UNAVAILABLE: &str = "CAPABILITY_UNAVAILABLE";
pub const CODE_EXECUTION_FAILED: &str = "CAPABILITY_EXECUTION_FAILED";
pub const CODE_RENDERER_REQUIRED: &str = "CAPABILITY_RENDERER_REQUIRED";

const CONFIRMATION_TTL: Duration = Duration::from_secs(60);
const MAX_ACTIVE_CONFIRMATION_TOKENS: usize = 256;
const DEFAULT_EVENT_RING_CAPACITY: usize = 256;
const MAX_SUBSCRIPTIONS_PER_PLUGIN: usize = 16;
const MAX_FS_READ_BYTES: usize = 2 * 1024 * 1024;
const MAX_FS_WRITE_BYTES: usize = 2 * 1024 * 1024;

/// Allowed event topic namespaces. Secret-bearing namespaces are never whitelisted.
pub const WHITELISTED_EVENT_PREFIXES: &[&str] = &[
    "terminal.",
    "git.",
    "agentHooks.",
    "acp.",
    "conversation.",
    "project.",
    "theme.",
    "layout.",
    "attention.",
    "ports.",
    "plugins.",
    "settings.",
    "shortcuts.",
];

// ============================================================================
// Wire DTOs
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmationChallenge {
    pub op: String,
    pub scope: String,
    pub confirm: ConfirmLevel,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmationGrant {
    pub confirmation_token: String,
    pub plugin_id: String,
    pub op: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilitiesReply {
    pub revision: &'static str,
    pub capabilities: Vec<&'static CapabilityDescriptor>,
    pub event_topics: &'static [&'static str],
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInvokeRequest {
    pub plugin_id: String,
    pub op: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub confirmation_token: Option<String>,
    /// Optional caller-supplied authorized project root hints (always verified
    /// against host project registry when present).
    #[serde(default)]
    pub authorized_roots: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInvokeReply {
    pub op: String,
    pub exposure: CapabilityExposure,
    pub data: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeRendererOpRequest {
    pub plugin_id: String,
    pub op: String,
    #[serde(default)]
    pub confirmation_token: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeRendererOpReply {
    pub authorized: bool,
    pub op: &'static str,
    pub group: CapabilityGroup,
    pub exposure: CapabilityExposure,
    pub scope: &'static str,
    pub confirm: ConfirmLevel,
    pub requires_redaction: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmCapabilityRequest {
    pub plugin_id: String,
    pub op: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeEventsRequest {
    pub plugin_id: String,
    pub topics: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionAck {
    pub subscription_id: String,
    pub topics: Vec<String>,
    pub current_sequence: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollEventsRequest {
    pub plugin_id: String,
    pub subscription_id: String,
    #[serde(default)]
    pub after_sequence: u64,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostEventEnvelope {
    pub sequence: u64,
    pub topic: String,
    pub timestamp_ms: u64,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollEventsReply {
    pub subscription_id: String,
    pub current_sequence: u64,
    pub dropped_count: u64,
    pub events: Vec<HostEventEnvelope>,
}

/// Structured gateway error carrying stable machine code and optional
/// confirmation challenge payload for `CAPABILITY_CONFIRMATION_REQUIRED`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayError {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub challenge: Option<ConfirmationChallenge>,
}

impl GatewayError {
    pub fn secret_excluded(op: &str) -> Self {
        Self {
            code: CODE_SECRET_EXCLUDED,
            message: format!("Capability `{op}` is secret-excluded and cannot be invoked"),
            challenge: None,
        }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self {
            code: CODE_FORBIDDEN,
            message: message.into(),
            challenge: None,
        }
    }

    pub fn unknown(op: &str) -> Self {
        Self {
            code: CODE_UNKNOWN,
            message: format!("Unknown capability `{op}`"),
            challenge: None,
        }
    }

    pub fn confirmation_required(desc: &CapabilityDescriptor) -> Self {
        let summary = format!(
            "Allow plugin to invoke `{}` (scope: {}, confirmation: per-call)",
            desc.op, desc.scope
        );
        let challenge = ConfirmationChallenge {
            op: desc.op.to_string(),
            scope: desc.scope.to_string(),
            confirm: ConfirmLevel::PerCall,
            summary: summary.clone(),
        };
        let encoded_challenge =
            serde_json::to_string(&challenge).unwrap_or_else(|_| summary.clone());
        Self {
            code: CODE_CONFIRMATION_REQUIRED,
            message: encoded_challenge,
            challenge: Some(challenge),
        }
    }

    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            code: CODE_INVALID_PARAMS,
            message: message.into(),
            challenge: None,
        }
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self {
            code: CODE_UNAVAILABLE,
            message: message.into(),
            challenge: None,
        }
    }

    pub fn execution_failed(message: impl Into<String>) -> Self {
        Self {
            code: CODE_EXECUTION_FAILED,
            message: message.into(),
            challenge: None,
        }
    }

    pub fn renderer_required(op: &str) -> Self {
        Self {
            code: CODE_RENDERER_REQUIRED,
            message: format!(
                "Capability `{op}` is renderer-owned; authorize via plugin_host_authorize_renderer_op"
            ),
            challenge: None,
        }
    }

    pub fn into_ipc<T>(self) -> IpcResult<T> {
        IpcResult::error(self.message, self.code)
    }
}

// ============================================================================
// Single-Use Confirmation Token Store (60s TTL, Main-Window Only)
// ============================================================================

#[derive(Debug, Clone)]
struct ConfirmationRecord {
    plugin_id: String,
    op: String,
    expires_at: Instant,
}

#[derive(Debug, Default)]
pub struct PluginConfirmationStore {
    tokens: Mutex<HashMap<String, ConfirmationRecord>>,
}

impl PluginConfirmationStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Issue a cryptographically random single-use confirmation token bound to
    /// `(plugin_id, op)` with a 60-second TTL.
    pub fn issue(&self, plugin_id: &str, op: &str) -> Result<ConfirmationGrant, GatewayError> {
        self.issue_with_ttl(plugin_id, op, CONFIRMATION_TTL)
    }

    pub fn issue_with_ttl(
        &self,
        plugin_id: &str,
        op: &str,
        ttl: Duration,
    ) -> Result<ConfirmationGrant, GatewayError> {
        if plugin_id.trim().is_empty() || op.trim().is_empty() {
            return Err(GatewayError::invalid_params(
                "pluginId and op must be non-empty",
            ));
        }
        let desc = lookup_capability(op).ok_or_else(|| GatewayError::unknown(op))?;
        if is_secret_excluded_pattern(op) || desc.exposure == CapabilityExposure::SecretExcluded {
            return Err(GatewayError::secret_excluded(op));
        }
        if desc.exposure == CapabilityExposure::Internal {
            return Err(GatewayError::forbidden(format!(
                "Internal capability `{op}` cannot be confirmed"
            )));
        }

        let token = generate_random_hex_token()?;
        let now = Instant::now();
        let expires_at = now + ttl;
        let expires_at_ms = now_epoch_ms().saturating_add(ttl.as_millis() as u64);

        let mut guard = self
            .tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, record| record.expires_at > now);
        if guard.len() >= MAX_ACTIVE_CONFIRMATION_TOKENS {
            // Evict the earliest-expiring token so the map stays strictly bounded.
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, record)| record.expires_at)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            }
        }
        guard.insert(
            token.clone(),
            ConfirmationRecord {
                plugin_id: plugin_id.to_string(),
                op: desc.op.to_string(),
                expires_at,
            },
        );

        Ok(ConfirmationGrant {
            confirmation_token: token,
            plugin_id: plugin_id.to_string(),
            op: desc.op.to_string(),
            expires_at_ms,
        })
    }

    /// Atomically consume a token if it exists, has not expired, and matches
    /// `(plugin_id, canonical_op)`. Replay attempts always return `false`.
    pub fn consume(&self, token: &str, plugin_id: &str, canonical_op: &str) -> bool {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return false;
        }
        let now = Instant::now();
        let mut guard = self
            .tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, record| record.expires_at > now);
        let matches = guard
            .get(trimmed)
            .is_some_and(|record| record.plugin_id == plugin_id && record.op == canonical_op);
        if matches {
            guard.remove(trimmed);
            true
        } else {
            false
        }
    }
}

fn generate_random_hex_token() -> Result<String, GatewayError> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes)
        .map_err(|_| GatewayError::execution_failed("Failed to generate confirmation token"))?;
    Ok(hex::encode(bytes))
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ============================================================================
// Centralized Recursive Secret Redaction
// ============================================================================

/// Keys whose values are boolean presence flags and should remain visible.
fn is_boolean_presence_key(lower_key: &str) -> bool {
    lower_key.starts_with("has")
        || matches!(
            lower_key,
            "configured"
                | "authenticated"
                | "enabled"
                | "is_authenticated"
                | "isauthenticated"
                | "has_stored_password"
                | "has_stored_passphrase"
                | "hasstoredpassword"
                | "hasstoredpassphrase"
        )
}

/// Keys whose values MUST be stripped and replaced with a boolean presence flag.
fn is_secret_key_name(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    if is_boolean_presence_key(&lower) {
        return false;
    }
    const SECRET_PATTERNS: &[&str] = &[
        "token",
        "secret",
        "password",
        "apikey",
        "api_key",
        "privatekey",
        "private_key",
        "passphrase",
        "authorization",
        "bearer",
        "waketarget",
        "wake_target",
        "cookie",
        "credential",
        "askpass",
        "pairingcode",
        "pairing_code",
        "claim",
    ];
    SECRET_PATTERNS
        .iter()
        .any(|pattern| lower.contains(pattern))
}

fn presence_flag_key(original_key: &str) -> String {
    let lower = original_key.to_ascii_lowercase();
    if lower.contains("apikey") || lower.contains("api_key") {
        return "hasApiKey".to_string();
    }
    if lower.contains("privatekey") || lower.contains("private_key") {
        return "hasPrivateKey".to_string();
    }
    if lower.contains("passphrase") {
        return "hasPassphrase".to_string();
    }
    if lower.contains("password") {
        return "hasPassword".to_string();
    }
    if lower.contains("waketarget") || lower.contains("wake_target") {
        return "hasWakeTarget".to_string();
    }
    if lower.contains("token") || lower.contains("bearer") {
        return "hasToken".to_string();
    }
    if lower.contains("credential") {
        return "hasCredential".to_string();
    }
    if lower.contains("cookie") {
        return "hasCookie".to_string();
    }
    if lower.contains("authorization") {
        return "hasAuthorization".to_string();
    }
    if lower.contains("pairing") {
        return "hasPairingCode".to_string();
    }
    if lower.contains("claim") {
        return "hasClaim".to_string();
    }
    if lower.contains("secret") {
        return "hasSecret".to_string();
    }
    let mut chars = original_key.chars();
    match chars.next() {
        Some(first) => format!("has{}{}", first.to_ascii_uppercase(), chars.as_str()),
        None => "hasSecret".to_string(),
    }
}

fn value_is_present(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(_) => true,
        Value::String(s) => !s.trim().is_empty(),
        Value::Array(arr) => !arr.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

/// Redact query parameters carrying secrets inside URLs (e.g. `?token=...`).
fn redact_url_secrets(raw: &str) -> String {
    let Some((base, query)) = raw.split_once('?') else {
        return raw.to_string();
    };
    let mut redacted_any = false;
    let mut kept = Vec::new();
    for pair in query.split('&') {
        if let Some((k, _)) = pair.split_once('=') {
            if is_secret_key_name(k) {
                redacted_any = true;
                kept.push(format!("{k}=[REDACTED]"));
                continue;
            }
        }
        kept.push(pair.to_string());
    }
    if redacted_any {
        format!("{base}?{}", kept.join("&"))
    } else {
        raw.to_string()
    }
}

/// Recursively strips secret values from any JSON payload, replacing secret
/// fields with boolean presence flags (`hasApiKey`, `hasToken`, etc.) and
/// stripping secret values inside `headers` and `env` maps.
pub fn redact_capability_value(value: &mut Value) {
    match value {
        Value::Array(items) => {
            for item in items.iter_mut() {
                redact_capability_value(item);
            }
        }
        Value::Object(map) => {
            let keys: Vec<String> = map.keys().cloned().collect();
            let mut flags_to_insert: Vec<(String, Value)> = Vec::new();

            for key in keys {
                let lower = key.to_ascii_lowercase();

                // Strip raw `headers` / `env` maps down to key names + presence boolean
                // so no secret value (even under an arbitrary key name) can leak.
                if matches!(lower.as_str(), "headers" | "env") {
                    if let Some(removed) = map.remove(&key) {
                        let present = value_is_present(&removed);
                        let key_names: Vec<Value> = match &removed {
                            Value::Object(inner) => {
                                inner.keys().cloned().map(Value::String).collect()
                            }
                            _ => Vec::new(),
                        };
                        let flag_name = if lower == "headers" {
                            "hasHeaders"
                        } else {
                            "hasEnv"
                        };
                        let list_name = if lower == "headers" {
                            "headerKeys"
                        } else {
                            "envKeys"
                        };
                        flags_to_insert.push((flag_name.to_string(), Value::Bool(present)));
                        if !key_names.is_empty() {
                            flags_to_insert.push((list_name.to_string(), Value::Array(key_names)));
                        }
                    }
                    continue;
                }

                if is_secret_key_name(&key) {
                    if let Some(removed) = map.remove(&key) {
                        let present = value_is_present(&removed);
                        let flag_key = presence_flag_key(&key);
                        flags_to_insert.push((flag_key, Value::Bool(present)));
                    }
                    continue;
                }

                if let Some(child) = map.get_mut(&key) {
                    if let Value::String(text) = child {
                        if text.starts_with("http://")
                            || text.starts_with("https://")
                            || text.starts_with("ws://")
                            || text.starts_with("wss://")
                        {
                            *text = redact_url_secrets(text);
                        } else if text.len() > 7 && text[..7].eq_ignore_ascii_case("bearer ") {
                            *child = Value::Bool(true);
                        }
                    } else {
                        redact_capability_value(child);
                    }
                }
            }

            for (flag_key, flag_value) in flags_to_insert {
                map.entry(flag_key).or_insert(flag_value);
            }
        }
        _ => {}
    }
}

// ============================================================================
// Metadata-Only Audit Logger
// ============================================================================

fn audit_gateway_call(
    plugin_id: &str,
    op: &str,
    exposure: Option<CapabilityExposure>,
    confirm: Option<ConfirmLevel>,
    outcome: &str,
) {
    // SECURITY INVARIANT: NEVER log params or response bodies! Metadata only.
    log::info!(
        target: "se_manager::plugin_gateway",
        "operation=plugin_host_invoke plugin_id={} op={} exposure={:?} confirm={:?} outcome={}",
        sanitize_log_token(plugin_id),
        sanitize_log_token(op),
        exposure,
        confirm,
        sanitize_log_token(outcome)
    );
}

fn sanitize_log_token(raw: &str) -> String {
    raw.chars()
        .take(128)
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | ':' | '/'))
        .collect()
}

// ============================================================================
// Policy Gate (Shared Across Rust Invoke & Renderer Authorization)
// ============================================================================

/// Enforce every hard security gate BEFORE any dispatch or side effect.
pub fn evaluate_capability_gate(
    confirmations: &PluginConfirmationStore,
    plugin_id: &str,
    op: &str,
    confirmation_token: Option<&str>,
) -> Result<&'static CapabilityDescriptor, GatewayError> {
    if plugin_id.trim().is_empty() {
        audit_gateway_call("", op, None, None, CODE_INVALID_PARAMS);
        return Err(GatewayError::invalid_params("pluginId must be non-empty"));
    }

    if is_secret_excluded_pattern(op) {
        audit_gateway_call(
            plugin_id,
            op,
            Some(CapabilityExposure::SecretExcluded),
            None,
            CODE_SECRET_EXCLUDED,
        );
        return Err(GatewayError::secret_excluded(op));
    }

    let Some(desc) = lookup_capability(op) else {
        audit_gateway_call(plugin_id, op, None, None, CODE_UNKNOWN);
        return Err(GatewayError::unknown(op));
    };

    match desc.exposure {
        CapabilityExposure::SecretExcluded => {
            audit_gateway_call(
                plugin_id,
                desc.op,
                Some(desc.exposure),
                Some(desc.confirm),
                CODE_SECRET_EXCLUDED,
            );
            return Err(GatewayError::secret_excluded(desc.op));
        }
        CapabilityExposure::Internal => {
            audit_gateway_call(
                plugin_id,
                desc.op,
                Some(desc.exposure),
                Some(desc.confirm),
                CODE_FORBIDDEN,
            );
            return Err(GatewayError::forbidden(format!(
                "Capability `{}` is internal and cannot be invoked by plugins",
                desc.op
            )));
        }
        CapabilityExposure::Open | CapabilityExposure::OpenRedacted => {}
    }

    if desc.confirm == ConfirmLevel::PerCall {
        let confirmed = confirmation_token
            .is_some_and(|token| confirmations.consume(token, plugin_id, desc.op));
        if !confirmed {
            audit_gateway_call(
                plugin_id,
                desc.op,
                Some(desc.exposure),
                Some(desc.confirm),
                CODE_CONFIRMATION_REQUIRED,
            );
            return Err(GatewayError::confirmation_required(desc));
        }
    }

    Ok(desc)
}

// ============================================================================
// Unified Event Bus (Whitelisted Topics, Bounded Ring Buffer, Redacted Payloads)
// ============================================================================

#[derive(Debug)]
struct EventSubscription {
    plugin_id: String,
    topics: Vec<String>,
    buffer: VecDeque<HostEventEnvelope>,
    dropped_count: u64,
}

#[derive(Debug)]
pub struct PluginHostEventBus {
    ring_capacity: usize,
    next_sequence: AtomicU64,
    subscriptions: Mutex<HashMap<String, EventSubscription>>,
}

impl Default for PluginHostEventBus {
    fn default() -> Self {
        Self::new(DEFAULT_EVENT_RING_CAPACITY)
    }
}

impl PluginHostEventBus {
    pub fn new(ring_capacity: usize) -> Self {
        Self {
            ring_capacity: ring_capacity.max(1),
            next_sequence: AtomicU64::new(0),
            subscriptions: Mutex::new(HashMap::new()),
        }
    }

    /// Returns true if `topic_pattern` is within the whitelisted non-secret
    /// event topic namespaces (e.g. `terminal.*`, `git.status`, `project.*`).
    #[must_use]
    pub fn is_topic_whitelisted(topic_pattern: &str) -> bool {
        let trimmed = topic_pattern.trim();
        if trimmed.is_empty() || trimmed.len() > 128 || trimmed == "*" {
            return false;
        }
        if !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '*'))
        {
            return false;
        }
        WHITELISTED_EVENT_PREFIXES
            .iter()
            .any(|prefix| trimmed.starts_with(prefix))
    }

    fn topic_matches(pattern: &str, topic: &str) -> bool {
        if let Some(prefix) = pattern.strip_suffix(".*") {
            topic == prefix
                || topic
                    .strip_prefix(prefix)
                    .is_some_and(|rest| rest.starts_with('.'))
        } else {
            pattern == topic
        }
    }

    pub fn subscribe(
        &self,
        plugin_id: &str,
        topics: Vec<String>,
    ) -> Result<SubscriptionAck, GatewayError> {
        if plugin_id.trim().is_empty() {
            return Err(GatewayError::invalid_params("pluginId must be non-empty"));
        }
        if topics.is_empty() || topics.len() > 32 {
            return Err(GatewayError::invalid_params(
                "topics must contain between 1 and 32 entries",
            ));
        }

        let mut normalized = Vec::with_capacity(topics.len());
        for raw in topics {
            let trimmed = raw.trim().to_string();
            if !Self::is_topic_whitelisted(&trimmed) {
                return Err(GatewayError::forbidden(format!(
                    "Event topic `{trimmed}` is not whitelisted"
                )));
            }
            if !normalized.contains(&trimmed) {
                normalized.push(trimmed);
            }
        }

        let subscription_id = uuid::Uuid::new_v4().to_string();
        let current_sequence = self.next_sequence.load(Ordering::SeqCst);

        let mut guard = self
            .subscriptions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let existing_count = guard
            .values()
            .filter(|sub| sub.plugin_id == plugin_id)
            .count();
        if existing_count >= MAX_SUBSCRIPTIONS_PER_PLUGIN {
            return Err(GatewayError::forbidden(
                "Maximum event subscriptions reached for plugin",
            ));
        }
        guard.insert(
            subscription_id.clone(),
            EventSubscription {
                plugin_id: plugin_id.to_string(),
                topics: normalized.clone(),
                buffer: VecDeque::with_capacity(self.ring_capacity.min(64)),
                dropped_count: 0,
            },
        );

        Ok(SubscriptionAck {
            subscription_id,
            topics: normalized,
            current_sequence,
        })
    }

    pub fn unsubscribe(&self, plugin_id: &str, subscription_id: &str) -> bool {
        let mut guard = self
            .subscriptions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard
            .get(subscription_id)
            .is_some_and(|sub| sub.plugin_id == plugin_id)
        {
            guard.remove(subscription_id);
            true
        } else {
            false
        }
    }

    /// Publish an event into all matching subscriptions after stripping any
    /// secret fields via `redact_capability_value`.
    pub fn publish(&self, topic: &str, mut payload: Value) -> u64 {
        if !Self::is_topic_whitelisted(topic) {
            return self.next_sequence.load(Ordering::SeqCst);
        }
        redact_capability_value(&mut payload);
        let sequence = self.next_sequence.fetch_add(1, Ordering::SeqCst) + 1;
        let envelope = HostEventEnvelope {
            sequence,
            topic: topic.to_string(),
            timestamp_ms: now_epoch_ms(),
            payload,
        };

        let mut guard = self
            .subscriptions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for sub in guard.values_mut() {
            if sub
                .topics
                .iter()
                .any(|pattern| Self::topic_matches(pattern, topic))
            {
                if sub.buffer.len() >= self.ring_capacity {
                    sub.buffer.pop_front();
                    sub.dropped_count = sub.dropped_count.saturating_add(1);
                }
                sub.buffer.push_back(envelope.clone());
            }
        }
        sequence
    }

    pub fn poll(
        &self,
        plugin_id: &str,
        subscription_id: &str,
        after_sequence: u64,
        limit: usize,
    ) -> Result<PollEventsReply, GatewayError> {
        let capped_limit = limit.clamp(1, self.ring_capacity);
        let mut guard = self
            .subscriptions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(sub) = guard.get_mut(subscription_id) else {
            return Err(GatewayError::unknown(subscription_id));
        };
        if sub.plugin_id != plugin_id {
            return Err(GatewayError::forbidden(
                "Subscription does not belong to caller plugin",
            ));
        }

        // Discard already-acknowledged events to keep memory lean.
        while sub
            .buffer
            .front()
            .is_some_and(|event| event.sequence <= after_sequence)
        {
            sub.buffer.pop_front();
        }

        let events: Vec<HostEventEnvelope> = sub
            .buffer
            .iter()
            .filter(|event| event.sequence > after_sequence)
            .take(capped_limit)
            .cloned()
            .collect();

        Ok(PollEventsReply {
            subscription_id: subscription_id.to_string(),
            current_sequence: self.next_sequence.load(Ordering::SeqCst),
            dropped_count: sub.dropped_count,
            events,
        })
    }
}

/// Shared Tauri managed state for the plugin capability gateway.
#[derive(Debug, Default)]
pub struct PluginHostGatewayState {
    pub confirmations: PluginConfirmationStore,
    pub event_bus: PluginHostEventBus,
}

// ============================================================================
// Parameter & Path Security Helpers
// ============================================================================

fn param_str<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    let obj = params.as_object()?;
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(Value::as_str) {
            return Some(val);
        }
    }
    None
}

fn require_str<'a>(params: &'a Value, keys: &[&str]) -> Result<&'a str, GatewayError> {
    param_str(params, keys)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            GatewayError::invalid_params(format!("Missing required string parameter `{}`", keys[0]))
        })
}

fn param_bool(params: &Value, keys: &[&str]) -> Option<bool> {
    let obj = params.as_object()?;
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(Value::as_bool) {
            return Some(val);
        }
    }
    None
}

fn param_u64(params: &Value, keys: &[&str]) -> Option<u64> {
    let obj = params.as_object()?;
    for key in keys {
        if let Some(val) = obj.get(*key).and_then(Value::as_u64) {
            return Some(val);
        }
    }
    None
}

fn param_string_vec(params: &Value, keys: &[&str]) -> Vec<String> {
    let Some(obj) = params.as_object() else {
        return Vec::new();
    };
    for key in keys {
        if let Some(arr) = obj.get(*key).and_then(Value::as_array) {
            return arr
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect();
        }
    }
    Vec::new()
}

fn reject_unsafe_path_syntax(raw: &str) -> Result<PathBuf, GatewayError> {
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err(GatewayError::invalid_params("Invalid path"));
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(GatewayError::invalid_params(
            "Path must be an absolute path",
        ));
    }
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(GatewayError::forbidden(
                "Path traversal (`..`) is forbidden",
            ));
        }
    }
    Ok(path.to_path_buf())
}

fn resolve_authorized_path(
    raw_path: &str,
    authorized_roots: &[PathBuf],
    must_exist: bool,
) -> Result<PathBuf, GatewayError> {
    let candidate = reject_unsafe_path_syntax(raw_path)?;
    if authorized_roots.is_empty() {
        return Err(GatewayError::forbidden(
            "No authorized project root available for path access",
        ));
    }

    let resolved = if must_exist {
        std::fs::canonicalize(&candidate)
            .map_err(|err| GatewayError::execution_failed(format!("Path lookup failed: {err}")))?
    } else if candidate.exists() {
        std::fs::canonicalize(&candidate)
            .map_err(|err| GatewayError::execution_failed(format!("Path lookup failed: {err}")))?
    } else {
        let parent = candidate
            .parent()
            .ok_or_else(|| GatewayError::invalid_params("Target path has no parent directory"))?;
        let file_name = candidate
            .file_name()
            .ok_or_else(|| GatewayError::invalid_params("Target path has no file name"))?;
        let canon_parent = std::fs::canonicalize(parent).map_err(|err| {
            GatewayError::execution_failed(format!("Parent directory lookup failed: {err}"))
        })?;
        canon_parent.join(file_name)
    };

    let mut allowed = false;
    for root in authorized_roots {
        if let Ok(canon_root) = std::fs::canonicalize(root) {
            if resolved.starts_with(&canon_root) {
                allowed = true;
                break;
            }
        }
    }
    if !allowed {
        return Err(GatewayError::forbidden(
            "Requested path is outside authorized project roots",
        ));
    }
    Ok(resolved)
}

fn collect_authorized_roots(app: &AppHandle, caller_hints: &[String]) -> Vec<PathBuf> {
    // Prefer host-authoritative project registry when managed on AppHandle.
    if let Some(registry) = app.try_state::<std::sync::Arc<crate::web::ProjectRegistry>>() {
        let roots: Vec<PathBuf> = registry
            .snapshot()
            .projects
            .into_iter()
            .filter(|project| !project.is_archived)
            .filter_map(|project| project.path)
            .map(PathBuf::from)
            .collect();
        if !roots.is_empty() {
            return roots;
        }
    }
    caller_hints
        .iter()
        .filter_map(|raw| reject_unsafe_path_syntax(raw).ok())
        .collect()
}

// ============================================================================
// Pure / Service-Direct Dispatch (Testable Without Tauri Runtime)
// ============================================================================

/// Execute pure or filesystem-bounded operations that do not require Tauri
/// managed state. Shared by both the live gateway and unit tests.
pub fn dispatch_pure_capability(
    op: &str,
    params: &Value,
    authorized_roots: &[PathBuf],
) -> Option<Result<Value, GatewayError>> {
    match op {
        "se.github.parseUrl" => {
            let url = match require_str(params, &["url"]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            Some(
                serde_json::to_value(parse_work_item_url(url))
                    .map_err(|e| GatewayError::execution_failed(e.to_string())),
            )
        }
        "se.worktree.configEnv" => {
            let root_path = match require_str(params, &["rootPath", "root_path", "projectPath"]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let worktree_path = match require_str(params, &["worktreePath", "worktree_path"]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let workspace_name =
                match require_str(params, &["workspaceName", "workspace_name", "name"]) {
                    Ok(v) => v,
                    Err(e) => return Some(Err(e)),
                };
            let vars = build_setup_env_vars(root_path, worktree_path, workspace_name);
            Some(
                serde_json::to_value(vars)
                    .map_err(|e| GatewayError::execution_failed(e.to_string())),
            )
        }
        "se.shell.detect" => {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
            Some(Ok(json!({
                "defaultShell": shell,
                "platform": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
            })))
        }
        "se.shell.getDefault" => {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
            Some(Ok(json!({ "shell": shell })))
        }
        "se.env.homeDir" => {
            let home = std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .unwrap_or_default();
            Some(Ok(json!({ "homeDir": home })))
        }
        "se.system.hotkeysScan" => Some(
            serde_json::to_value(scan_system_hotkeys())
                .map_err(|e| GatewayError::execution_failed(e.to_string())),
        ),
        "se.fs.ls" => Some(exec_fs_ls(params, authorized_roots)),
        "se.fs.read" => Some(exec_fs_read(params, authorized_roots)),
        "se.fs.info" => Some(exec_fs_info(params, authorized_roots)),
        "se.fs.write" => Some(exec_fs_write(params, authorized_roots)),
        "se.fs.delete" => Some(exec_fs_delete(params, authorized_roots)),
        _ => None,
    }
}

fn exec_fs_ls(params: &Value, authorized_roots: &[PathBuf]) -> Result<Value, GatewayError> {
    let raw = require_str(params, &["path", "dir", "rootPath"])?;
    let target = resolve_authorized_path(raw, authorized_roots, true)?;
    let read_dir = std::fs::read_dir(&target)
        .map_err(|e| GatewayError::execution_failed(format!("Failed to list directory: {e}")))?;
    let mut entries = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let meta = entry.metadata().ok();
        let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
        let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        entries.push(json!({
            "name": name,
            "path": entry.path().to_string_lossy(),
            "isDir": is_dir,
            "size": size,
        }));
        if entries.len() >= 1000 {
            break;
        }
    }
    Ok(json!({
        "path": target.to_string_lossy(),
        "entries": entries,
    }))
}

fn exec_fs_read(params: &Value, authorized_roots: &[PathBuf]) -> Result<Value, GatewayError> {
    let raw = require_str(params, &["path", "filePath"])?;
    let target = resolve_authorized_path(raw, authorized_roots, true)?;
    let meta = std::fs::metadata(&target)
        .map_err(|e| GatewayError::execution_failed(format!("Failed to stat file: {e}")))?;
    if !meta.is_file() {
        return Err(GatewayError::invalid_params("Target path is not a file"));
    }
    if meta.len() as usize > MAX_FS_READ_BYTES {
        return Err(GatewayError::invalid_params(format!(
            "File exceeds maximum read size ({MAX_FS_READ_BYTES} bytes)"
        )));
    }
    let content = std::fs::read_to_string(&target)
        .map_err(|e| GatewayError::execution_failed(format!("Failed to read UTF-8 file: {e}")))?;
    Ok(json!({
        "path": target.to_string_lossy(),
        "size": meta.len(),
        "content": content,
    }))
}

fn exec_fs_info(params: &Value, authorized_roots: &[PathBuf]) -> Result<Value, GatewayError> {
    let raw = require_str(params, &["path", "filePath"])?;
    let target = resolve_authorized_path(raw, authorized_roots, true)?;
    let meta = std::fs::metadata(&target)
        .map_err(|e| GatewayError::execution_failed(format!("Failed to stat path: {e}")))?;
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);
    Ok(json!({
        "path": target.to_string_lossy(),
        "isFile": meta.is_file(),
        "isDir": meta.is_dir(),
        "size": meta.len(),
        "readonly": meta.permissions().readonly(),
        "modifiedAtMs": modified_ms,
    }))
}

fn exec_fs_write(params: &Value, authorized_roots: &[PathBuf]) -> Result<Value, GatewayError> {
    let raw = require_str(params, &["path", "filePath"])?;
    let content = param_str(params, &["content", "data"])
        .ok_or_else(|| GatewayError::invalid_params("Missing required `content` parameter"))?;
    if content.len() > MAX_FS_WRITE_BYTES {
        return Err(GatewayError::invalid_params(format!(
            "Content exceeds maximum write size ({MAX_FS_WRITE_BYTES} bytes)"
        )));
    }
    let target = resolve_authorized_path(raw, authorized_roots, false)?;
    std::fs::write(&target, content.as_bytes())
        .map_err(|e| GatewayError::execution_failed(format!("Failed to write file: {e}")))?;
    Ok(json!({
        "path": target.to_string_lossy(),
        "bytesWritten": content.len(),
    }))
}

fn exec_fs_delete(params: &Value, authorized_roots: &[PathBuf]) -> Result<Value, GatewayError> {
    let raw = require_str(params, &["path", "filePath"])?;
    let target = resolve_authorized_path(raw, authorized_roots, true)?;
    // Refuse deleting an authorized root directory itself.
    for root in authorized_roots {
        if let Ok(canon_root) = std::fs::canonicalize(root) {
            if target == canon_root {
                return Err(GatewayError::forbidden(
                    "Refusing to delete an authorized project root directory",
                ));
            }
        }
    }
    let meta = std::fs::metadata(&target)
        .map_err(|e| GatewayError::execution_failed(format!("Failed to stat target: {e}")))?;
    if meta.is_dir() {
        std::fs::remove_dir(&target).map_err(|e| {
            GatewayError::execution_failed(format!("Failed to remove directory: {e}"))
        })?;
    } else {
        std::fs::remove_file(&target)
            .map_err(|e| GatewayError::execution_failed(format!("Failed to remove file: {e}")))?;
    }
    Ok(json!({
        "path": target.to_string_lossy(),
        "deleted": true,
    }))
}

// ============================================================================
// Unified Rust Capability Dispatch (Groups A & B)
// ============================================================================

/// Route an already-authorized capability operation to the live shared Rust
/// service layer. Applies centralized redaction on every `OPEN-REDACTED` op.
pub async fn dispatch_rust_capability(
    app: &AppHandle,
    desc: &CapabilityDescriptor,
    params: Value,
    authorized_roots: &[PathBuf],
) -> Result<Value, GatewayError> {
    if desc.backend == CapabilityBackend::Renderer {
        return Err(GatewayError::renderer_required(desc.op));
    }

    let mut result =
        if let Some(pure_result) = dispatch_pure_capability(desc.op, &params, authorized_roots) {
            pure_result?
        } else {
            dispatch_app_capability(app, desc.op, params, authorized_roots).await?
        };

    if desc.requires_redaction() {
        redact_capability_value(&mut result);
    }

    Ok(result)
}

async fn dispatch_app_capability(
    app: &AppHandle,
    op: &str,
    params: Value,
    authorized_roots: &[PathBuf],
) -> Result<Value, GatewayError> {
    match op {
        // --------------------------------------------------------------------
        // Group A: Memory Index (read-only)
        // --------------------------------------------------------------------
        "se.memory.status" => {
            let root = resolve_authorized_path(
                require_str(&params, &["projectRoot", "project_root"])?,
                authorized_roots,
                true,
            )?;
            let host = app
                .try_state::<HostMemoryIndex>()
                .ok_or_else(|| GatewayError::unavailable("Memory index state unavailable"))?;
            let service = host
                .0
                .clone()
                .ok_or_else(|| GatewayError::unavailable("Memory index service unavailable"))?;
            let status = tokio::task::spawn_blocking(move || service.status(&root))
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(status)
        }
        "se.memory.search" | "se.memory.globalSearch" => {
            let root = resolve_authorized_path(
                require_str(&params, &["projectRoot", "project_root"])?,
                authorized_roots,
                true,
            )?;
            let query = require_str(&params, &["query"])?.to_string();
            let req = MemorySearchRequest {
                query,
                limit: param_u64(&params, &["limit"]).map(|v| v as usize),
                agents: param_string_vec(&params, &["agents"]),
                include_unscoped: param_bool(&params, &["includeUnscoped", "include_unscoped"])
                    .unwrap_or(false),
                include_stale: param_bool(&params, &["includeStale", "include_stale"])
                    .unwrap_or(false),
            };
            let host = app
                .try_state::<HostMemoryIndex>()
                .ok_or_else(|| GatewayError::unavailable("Memory index state unavailable"))?;
            let service = host
                .0
                .clone()
                .ok_or_else(|| GatewayError::unavailable("Memory index service unavailable"))?;
            let resp = tokio::task::spawn_blocking(move || service.search(&root, &req))
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(resp)
        }
        "se.memory.listSessions" => {
            let root = resolve_authorized_path(
                require_str(&params, &["projectRoot", "project_root"])?,
                authorized_roots,
                true,
            )?;
            let limit = param_u64(&params, &["limit"]).map(|v| v as usize);
            let include_unscoped =
                param_bool(&params, &["includeUnscoped", "include_unscoped"]).unwrap_or(false);
            let agents = param_string_vec(&params, &["agents"]);
            let host = app
                .try_state::<HostMemoryIndex>()
                .ok_or_else(|| GatewayError::unavailable("Memory index state unavailable"))?;
            let service = host
                .0
                .clone()
                .ok_or_else(|| GatewayError::unavailable("Memory index service unavailable"))?;
            let sessions = tokio::task::spawn_blocking(move || {
                service.list_sessions(&root, limit, include_unscoped, &agents)
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(sessions)
        }
        "se.memory.getSession" => {
            let root = resolve_authorized_path(
                require_str(&params, &["projectRoot", "project_root"])?,
                authorized_roots,
                true,
            )?;
            let session_key = require_str(&params, &["sessionKey", "session_key"])?.to_string();
            let limit = param_u64(&params, &["limit"]).map(|v| v as usize);
            let include_stale =
                param_bool(&params, &["includeStale", "include_stale"]).unwrap_or(false);
            let include_unscoped =
                param_bool(&params, &["includeUnscoped", "include_unscoped"]).unwrap_or(false);
            let host = app
                .try_state::<HostMemoryIndex>()
                .ok_or_else(|| GatewayError::unavailable("Memory index state unavailable"))?;
            let service = host
                .0
                .clone()
                .ok_or_else(|| GatewayError::unavailable("Memory index service unavailable"))?;
            let detail = tokio::task::spawn_blocking(move || {
                service.get_session(&root, &session_key, limit, include_stale, include_unscoped)
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(detail)
        }

        // --------------------------------------------------------------------
        // Group A: Skills
        // --------------------------------------------------------------------
        "se.skills.list" => {
            let project_root = param_str(&params, &["projectRoot", "project_root"])
                .map(ToOwned::to_owned);
            let items = tokio::task::spawn_blocking(move || {
                crate::skills::list_agent_skills(project_root.as_deref())
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(GatewayError::execution_failed)?;
            to_json(items)
        }
        "se.skills.read" => {
            let name = require_str(&params, &["name"])?.to_string();
            let project_root = param_str(&params, &["projectRoot", "project_root"])
                .map(ToOwned::to_owned);
            let content = tokio::task::spawn_blocking(move || {
                crate::skills::read_agent_skill(&name, project_root.as_deref())
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(GatewayError::execution_failed)?;
            to_json(content)
        }
        "se.skills.status" => {
            let service = app
                .try_state::<std::sync::Arc<SkillsHubService>>()
                .ok_or_else(|| GatewayError::unavailable("Skills service unavailable"))?;
            let service = std::sync::Arc::clone(service.inner());
            let project_id =
                param_str(&params, &["projectId", "project_id"]).map(ToOwned::to_owned);
            let project_root =
                param_str(&params, &["projectRoot", "project_root"]).map(ToOwned::to_owned);
            let status = tokio::task::spawn_blocking(move || {
                service.status(SkillsCatalogRequest {
                    project_id,
                    project_root,
                })
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(|e| GatewayError::execution_failed(e.into_string()))?;
            to_json(status)
        }

        // --------------------------------------------------------------------
        // Group A: Scheduled Tasks
        // --------------------------------------------------------------------
        "se.scheduled.list" => {
            let host = app
                .try_state::<HostScheduledTasks>()
                .ok_or_else(|| GatewayError::unavailable("Scheduled tasks unavailable"))?;
            let service = host
                .0
                .as_ref()
                .ok_or_else(|| GatewayError::unavailable("Scheduled task service unavailable"))?;
            let project_id = param_str(&params, &["projectId", "project_id"]);
            let tasks = service
                .list_tasks(project_id)
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(tasks)
        }
        "se.scheduled.get" => {
            let task_id = require_str(&params, &["taskId", "task_id"])?;
            let host = app
                .try_state::<HostScheduledTasks>()
                .ok_or_else(|| GatewayError::unavailable("Scheduled tasks unavailable"))?;
            let service = host
                .0
                .as_ref()
                .ok_or_else(|| GatewayError::unavailable("Scheduled task service unavailable"))?;
            let task = service
                .get_task(task_id)
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(task)
        }
        "se.scheduled.listRuns" => {
            let task_id = require_str(&params, &["taskId", "task_id"])?;
            let host = app
                .try_state::<HostScheduledTasks>()
                .ok_or_else(|| GatewayError::unavailable("Scheduled tasks unavailable"))?;
            let service = host
                .0
                .as_ref()
                .ok_or_else(|| GatewayError::unavailable("Scheduled task service unavailable"))?;
            let runs = service
                .list_runs(task_id)
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(runs)
        }

        // --------------------------------------------------------------------
        // Group A: AI Channels (strictly redacted — NEVER returns API keys!)
        // --------------------------------------------------------------------
        "se.ai.getChannels" => {
            let dir = app
                .path()
                .app_data_dir()
                .map_err(|e| GatewayError::unavailable(e.to_string()))?;
            let doc = crate::ai_channels::load(&dir)
                .map_err(GatewayError::execution_failed)?
                .unwrap_or_default();
            let channels: Vec<Value> = doc
                .channels
                .iter()
                .map(|ch| {
                    let has_key = crate::keyring_get(&crate::ai_channels::credential_key(&ch.id))
                        .ok()
                        .flatten()
                        .is_some_and(|v| !v.is_empty());
                    json!({
                        "id": ch.id,
                        "name": ch.name,
                        "api": ch.api,
                        "baseUrl": ch.base_url,
                        "enabled": ch.enabled,
                        "models": ch.models,
                        "hasApiKey": has_key,
                        "hasHeaders": !ch.headers.is_empty(),
                    })
                })
                .collect();
            Ok(json!({
                "schemaVersion": doc.schema_version,
                "channels": channels,
                "purposes": doc.purposes,
            }))
        }

        // --------------------------------------------------------------------
        // Group A: Agent Hooks
        // --------------------------------------------------------------------
        "se.agentHooks.status" => {
            let home = home_dir_path()?;
            let status = tokio::task::spawn_blocking(move || {
                crate::agent_hooks::install::adapters_status(&home)
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(|e| GatewayError::execution_failed(e.message))?;
            to_json(status)
        }
        "se.agentHooks.state" => {
            let req: HookStateSyncRequest = serde_json::from_value(params).unwrap_or(
                HookStateSyncRequest {
                    instance_id: None,
                    since_revision: None,
                },
            );
            let resp = crate::agent_hooks::state::sync(&req, &|_| true);
            to_json(resp)
        }
        "se.agentHooks.inferPermissionAnswered" => {
            let req: InferPermissionAnsweredRequest = serde_json::from_value(params)
                .map_err(|e| GatewayError::invalid_params(e.to_string()))?;
            let resp = infer_permission_answered_for_projects(req, &|_| true)
                .map_err(|e| GatewayError::execution_failed(e.message))?;
            to_json(resp)
        }

        // --------------------------------------------------------------------
        // Group A: Usage, Multi-Account, Doctor, GitHub Bridge
        // --------------------------------------------------------------------
        "se.usage.scan" => {
            let scanner = app
                .path()
                .app_data_dir()
                .map(|dir| UsageScanner::with_data_dir(&dir))
                .unwrap_or_else(|_| UsageScanner::default_scanner());
            let since = param_str(&params, &["sinceDate", "since_date"]).map(ToOwned::to_owned);
            let report = tokio::task::spawn_blocking(move || scanner.scan(since.as_deref()))
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?
                .map_err(GatewayError::execution_failed)?;
            to_json(report)
        }
        "se.agentAccounts.list" => {
            let manager = account_manager(app);
            let provider: Option<AgentProvider> = params
                .get("provider")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let snapshot = tokio::task::spawn_blocking(move || manager.list(provider))
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(snapshot)
        }
        "se.agentAccounts.add" => {
            let manager = account_manager(app);
            let input: AddAccountInput = serde_json::from_value(params)
                .map_err(|e| GatewayError::invalid_params(e.to_string()))?;
            let profile = tokio::task::spawn_blocking(move || manager.add_account(input))
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?
                .map_err(GatewayError::execution_failed)?;
            to_json(profile)
        }
        "se.agentAccounts.remove" => {
            let manager = account_manager(app);
            let account_id = require_str(&params, &["accountId", "account_id"])?.to_string();
            let removed =
                tokio::task::spawn_blocking(move || manager.remove_account(&account_id))
                    .await
                    .map_err(|e| GatewayError::execution_failed(e.to_string()))?
                    .map_err(GatewayError::execution_failed)?;
            Ok(json!({ "removed": removed }))
        }
        "se.agentAccounts.setActive" => {
            let manager = account_manager(app);
            let provider: AgentProvider = params
                .get("provider")
                .cloned()
                .ok_or_else(|| GatewayError::invalid_params("Missing `provider`"))
                .and_then(|v| {
                    serde_json::from_value(v)
                        .map_err(|e| GatewayError::invalid_params(e.to_string()))
                })?;
            let account_id = require_str(&params, &["accountId", "account_id"])?.to_string();
            let snapshot = tokio::task::spawn_blocking(move || -> Result<_, String> {
                manager.set_active_account(provider, &account_id)?;
                Ok(manager.list(None))
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(GatewayError::execution_failed)?;
            to_json(snapshot)
        }
        "se.agentAccounts.rotate" => {
            let manager = account_manager(app);
            let provider: AgentProvider = params
                .get("provider")
                .cloned()
                .ok_or_else(|| GatewayError::invalid_params("Missing `provider`"))
                .and_then(|v| {
                    serde_json::from_value(v)
                        .map_err(|e| GatewayError::invalid_params(e.to_string()))
                })?;
            let next = tokio::task::spawn_blocking(move || {
                manager.switch_next_available_account(provider, None)
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(GatewayError::execution_failed)?;
            to_json(next)
        }
        "se.doctor.run" => {
            let mut opts: DoctorOptions =
                serde_json::from_value(params).unwrap_or_default();
            if opts.app_data_dir.is_none() {
                if let Ok(dir) = app.path().app_data_dir() {
                    opts.app_data_dir = Some(dir.to_string_lossy().into_owned());
                }
            }
            let report = tokio::task::spawn_blocking(move || run_doctor(&opts))
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(report)
        }
        "se.github.status" => {
            let avail = tokio::task::spawn_blocking(check_gh_availability)
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(avail)
        }
        "se.github.workItem" => {
            let url = require_str(&params, &["url"])?.to_string();
            let project_path =
                param_str(&params, &["projectPath", "project_path"]).map(ToOwned::to_owned);
            let resp = tokio::task::spawn_blocking(move || {
                fetch_work_item_metadata(&url, project_path.as_deref())
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(resp)
        }
        "se.github.prStatus" => {
            let project_path =
                require_str(&params, &["projectPath", "project_path"])?.to_string();
            let branch = param_str(&params, &["branch"]).map(ToOwned::to_owned);
            let resp = tokio::task::spawn_blocking(move || {
                get_branch_pr_status(&project_path, branch.as_deref())
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(resp)
        }
        "se.github.autoMerge" => {
            let project_path =
                require_str(&params, &["projectPath", "project_path"])?.to_string();
            let pr_number = param_u64(&params, &["prNumber", "pr_number"]);
            let enable = param_bool(&params, &["enable"]).unwrap_or(true);
            let method = param_str(&params, &["method"]).map(ToOwned::to_owned);
            let resp = tokio::task::spawn_blocking(move || {
                toggle_pr_auto_merge(&project_path, pr_number, enable, method.as_deref())
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(resp)
        }

        // --------------------------------------------------------------------
        // Group A: Remote (strictly redacted; never returns pairing codes/tokens)
        // --------------------------------------------------------------------
        "se.remote.status" => {
            let state = app
                .try_state::<RemoteServerState>()
                .ok_or_else(|| GatewayError::unavailable("Remote server state unavailable"))?;
            let mut val = to_json(state.status())?;
            redact_capability_value(&mut val);
            Ok(val)
        }
        "se.remote.intentGet" => {
            let store = app
                .try_state::<std::sync::Arc<RemoteAccessIntentStore>>()
                .ok_or_else(|| GatewayError::unavailable("Remote intent store unavailable"))?;
            let intent = store
                .load()
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(intent)
        }
        "se.remote.desktop.getSettings" => {
            let settings = crate::remote::desktop::DesktopService::global().settings();
            to_json(settings)
        }

        // --------------------------------------------------------------------
        // Group A: MCP (strictly redacted — never leaks bearer/env/headers)
        // --------------------------------------------------------------------
        "se.mcp.getStatus" => {
            let res = crate::commands::mcp_get_status()
                .await
                .map_err(GatewayError::execution_failed)?;
            unwrap_ipc(res)
        }
        "se.mcp.getConfig" => {
            let res = crate::commands::mcp_get_config()
                .await
                .map_err(GatewayError::execution_failed)?;
            let mut val = unwrap_ipc(res)?;
            redact_capability_value(&mut val);
            Ok(val)
        }
        "se.mcp.getRuntimeStatus" => {
            let services = app
                .try_state::<std::sync::Arc<crate::mcp_core::service::McpServices>>()
                .ok_or_else(|| GatewayError::unavailable("MCP services unavailable"))?;
            let source_raw = param_str(&params, &["source"]);
            let source = match source_raw {
                Some("aggregator") => se_mcp_bridge::Source::Aggregator,
                _ => se_mcp_bridge::Source::Internal,
            };
            let view = services.get(source).view().await;
            let mut val = to_json(view)?;
            redact_capability_value(&mut val);
            Ok(val)
        }

        // --------------------------------------------------------------------
        // Group A: Agents / Sessions / Plugins (read-only listings)
        // --------------------------------------------------------------------
        "se.agents.probeRuntime" => to_json(crate::acp::commands::acp_probe_runtime()),
        "se.plugins.list" => {
            let service = app
                .try_state::<crate::core::PluginServiceHandle>()
                .ok_or_else(|| GatewayError::unavailable("Plugin service unavailable"))?;
            let client = service
                .client()
                .ok_or_else(|| GatewayError::unavailable("Plugin Core unavailable"))?;
            client
                .request(se_plugin_protocol::METHOD_LIST, json!({}))
                .await
                .map_err(|e| GatewayError::execution_failed(e.message))
        }

        // --------------------------------------------------------------------
        // Group B: Worktree & Worktree Ops Suite
        // --------------------------------------------------------------------
        "se.worktree.list" => {
            let project_path = resolve_authorized_path(
                require_str(&params, &["projectPath", "project_path"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let list = tokio::task::spawn_blocking(move || WorktreeManager::list(&project_path))
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(list)
        }
        "se.worktree.branches" => {
            let project_path = resolve_authorized_path(
                require_str(&params, &["projectPath", "project_path"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let branches =
                tokio::task::spawn_blocking(move || WorktreeManager::branches(&project_path))
                    .await
                    .map_err(|e| GatewayError::execution_failed(e.to_string()))?
                    .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(branches)
        }
        "se.worktree.checkDirty" => {
            let worktree_path = resolve_authorized_path(
                require_str(&params, &["worktreePath", "worktree_path", "path"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let dirty =
                tokio::task::spawn_blocking(move || WorktreeManager::check_dirty(&worktree_path))
                    .await
                    .map_err(|e| GatewayError::execution_failed(e.to_string()))?
                    .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(dirty)
        }
        "se.worktree.create" => {
            let project_path = resolve_authorized_path(
                require_str(&params, &["projectPath", "project_path"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let name = require_str(&params, &["name"])?.to_string();
            let branch = require_str(&params, &["branch"])?.to_string();
            let is_new_branch =
                param_bool(&params, &["isNewBranch", "is_new_branch"]).unwrap_or(true);
            let start_ref = param_str(&params, &["startRef", "start_ref"]).map(ToOwned::to_owned);
            let target_path =
                param_str(&params, &["targetPath", "target_path"]).map(ToOwned::to_owned);
            let dirs = WorkspaceDirs::resolve();
            let entry = tokio::task::spawn_blocking(move || {
                WorktreeManager::create(
                    &project_path,
                    &name,
                    &branch,
                    is_new_branch,
                    start_ref.as_deref(),
                    target_path.as_deref(),
                    dirs,
                )
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(entry)
        }
        "se.worktree.remove" => {
            let project_path = resolve_authorized_path(
                require_str(&params, &["projectPath", "project_path"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let worktree_path = resolve_authorized_path(
                require_str(&params, &["worktreePath", "worktree_path"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let force = param_bool(&params, &["force"]).unwrap_or(false);
            tokio::task::spawn_blocking(move || {
                WorktreeManager::remove(&project_path, &worktree_path, force)
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            Ok(json!({ "removed": true }))
        }
        "se.worktree.portsScan" => {
            let worktree_paths = param_string_vec(&params, &["worktreePaths", "worktree_paths"]);
            let ports =
                tokio::task::spawn_blocking(move || scan_listening_ports(&worktree_paths))
                    .await
                    .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(ports)
        }
        "se.worktree.portsProbe" => {
            let port = param_u64(&params, &["port"])
                .ok_or_else(|| GatewayError::invalid_params("Missing `port`"))?
                as u16;
            let res = tokio::task::spawn_blocking(move || probe_port_url(port))
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(res)
        }
        "se.worktree.portsKill" => {
            let pid = param_u64(&params, &["pid"])
                .ok_or_else(|| GatewayError::invalid_params("Missing `pid`"))?
                as u32;
            let port = param_u64(&params, &["port"])
                .ok_or_else(|| GatewayError::invalid_params("Missing `port`"))?
                as u16;
            let res = tokio::task::spawn_blocking(move || kill_port(pid, port))
                .await
                .map_err(|e| GatewayError::execution_failed(e.to_string()))?
                .map_err(GatewayError::execution_failed)?;
            to_json(res)
        }
        "se.worktree.configLoad" => {
            let project_path = resolve_authorized_path(
                require_str(&params, &["projectPath", "project_path"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let store = app
                .path()
                .app_data_dir()
                .map(|dir| WorktreeTrustStore::in_data_dir(&dir))
                .unwrap_or_else(|_| WorktreeTrustStore::default_store());
            let resp = tokio::task::spawn_blocking(move || -> Result<Value, String> {
                let loaded = load_project_config(Path::new(&project_path))?;
                let trust = loaded
                    .as_ref()
                    .map(|cfg| store.evaluate(&project_path, cfg));
                Ok(json!({ "loaded": loaded, "trust": trust }))
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(GatewayError::execution_failed)?;
            Ok(resp)
        }
        "se.worktree.cleanupScan" => {
            let project_path = resolve_authorized_path(
                require_str(&params, &["projectPath", "project_path"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let mut opts = CleanupScanOptions::default();
            if let Some(base) = param_str(&params, &["baseBranch", "base_branch"]) {
                opts.base_branch = Some(base.to_string());
            }
            if let Some(days) = param_u64(&params, &["staleDays", "stale_days"]) {
                opts.stale_days = days;
            }
            if let Some(inc) = param_bool(&params, &["includeActive", "include_active"]) {
                opts.include_active = inc;
            }
            let report = tokio::task::spawn_blocking(move || {
                scan_cleanup_candidates(&project_path, &opts)
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(report)
        }
        "se.worktree.cleanupExecute" => {
            let project_path = resolve_authorized_path(
                require_str(&params, &["projectPath", "project_path"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let worktree_paths = param_string_vec(&params, &["worktreePaths", "worktree_paths"]);
            let force = param_bool(&params, &["force"]).unwrap_or(false);
            let delete_branches =
                param_bool(&params, &["deleteBranches", "delete_branches"]).unwrap_or(false);
            let results = tokio::task::spawn_blocking(move || {
                execute_cleanup(&project_path, &worktree_paths, force, delete_branches)
            })
            .await
            .map_err(|e| GatewayError::execution_failed(e.to_string()))?;
            to_json(results)
        }

        // --------------------------------------------------------------------
        // Group B: Git (authorized-root gated!)
        // --------------------------------------------------------------------
        "se.git.status" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let items = crate::commands::git_get_status(cwd)
                .await
                .map_err(GatewayError::execution_failed)?;
            to_json(items)
        }
        "se.git.diff" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let path = require_str(&params, &["path"])?.to_string();
            let staged = param_bool(&params, &["staged"]);
            let diff = crate::commands::git_get_diff(cwd, path, staged)
                .await
                .map_err(GatewayError::execution_failed)?;
            to_json(diff)
        }
        "se.git.log" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let limit = param_u64(&params, &["limit"]).map(|v| v as u32);
            let log = crate::commands::git_get_log(cwd, limit)
                .await
                .map_err(GatewayError::execution_failed)?;
            to_json(log)
        }
        "se.git.branchList" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let branches = crate::commands::git_branch_list(cwd)
                .await
                .map_err(GatewayError::execution_failed)?;
            to_json(branches)
        }
        "se.git.stashList" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let stashes = crate::commands::git_stash_list(cwd)
                .await
                .map_err(GatewayError::execution_failed)?;
            to_json(stashes)
        }
        "se.git.stage" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let path = require_str(&params, &["path"])?.to_string();
            crate::commands::git_stage(cwd, path)
                .await
                .map_err(GatewayError::execution_failed)?;
            Ok(json!({ "ok": true }))
        }
        "se.git.unstage" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let path = require_str(&params, &["path"])?.to_string();
            crate::commands::git_unstage(cwd, path)
                .await
                .map_err(GatewayError::execution_failed)?;
            Ok(json!({ "ok": true }))
        }
        "se.git.commit" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let summary = require_str(&params, &["summary", "message"])?.to_string();
            let description = param_str(&params, &["description"]).map(ToOwned::to_owned);
            let amend = param_bool(&params, &["amend"]);
            crate::commands::git_commit(cwd, summary, description, amend)
                .await
                .map_err(GatewayError::execution_failed)?;
            Ok(json!({ "committed": true }))
        }
        "se.git.push" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            crate::commands::git_push(cwd)
                .await
                .map_err(GatewayError::execution_failed)?;
            Ok(json!({ "pushed": true }))
        }
        "se.git.discard" => {
            let cwd = resolve_authorized_path(
                require_str(&params, &["cwd", "projectPath"])?,
                authorized_roots,
                true,
            )?
            .to_string_lossy()
            .into_owned();
            let path = require_str(&params, &["path"])?.to_string();
            crate::commands::git_discard(cwd, path)
                .await
                .map_err(GatewayError::execution_failed)?;
            Ok(json!({ "discarded": true }))
        }

        // --------------------------------------------------------------------
        // Group B: Search
        // --------------------------------------------------------------------
        "se.search.rgInfo" => {
            let res = crate::commands::search_get_rg_info()
                .await
                .map_err(GatewayError::execution_failed)?;
            unwrap_ipc(res)
        }
        "se.search.content" => {
            let req: crate::commands::SearchContentRequest = serde_json::from_value(params)
                .map_err(|e| GatewayError::invalid_params(e.to_string()))?;
            let _ = resolve_authorized_path(&req.scope_root, authorized_roots, true)?;
            let res = crate::commands::search_content(req)
                .await
                .map_err(GatewayError::execution_failed)?;
            unwrap_ipc(res)
        }

        // --------------------------------------------------------------------
        // Group B: Terminal / Quick Terminal
        // --------------------------------------------------------------------
        "se.terminal.list" => {
            let terminal = app
                .try_state::<crate::core::TerminalServiceHandle>()
                .ok_or_else(|| GatewayError::unavailable("Terminal service unavailable"))?;
            let res = crate::commands::terminal_list(terminal)
                .await
                .map_err(GatewayError::execution_failed)?;
            unwrap_ipc(res)
        }
        "se.terminal.write" => {
            let terminal = app
                .try_state::<crate::core::TerminalServiceHandle>()
                .ok_or_else(|| GatewayError::unavailable("Terminal service unavailable"))?;
            let terminal_id = require_str(&params, &["terminalId", "terminal_id"])?.to_string();
            let data = param_str(&params, &["data"])
                .ok_or_else(|| GatewayError::invalid_params("Missing `data`"))?
                .to_string();
            let res = crate::commands::terminal_write(terminal_id, data, terminal)
                .await
                .map_err(GatewayError::execution_failed)?;
            unwrap_ipc(res)
        }
        "se.terminal.resize" => {
            let terminal = app
                .try_state::<crate::core::TerminalServiceHandle>()
                .ok_or_else(|| GatewayError::unavailable("Terminal service unavailable"))?;
            let terminal_id = require_str(&params, &["terminalId", "terminal_id"])?.to_string();
            let cols = param_u64(&params, &["cols"])
                .ok_or_else(|| GatewayError::invalid_params("Missing `cols`"))?
                as u16;
            let rows = param_u64(&params, &["rows"])
                .ok_or_else(|| GatewayError::invalid_params("Missing `rows`"))?
                as u16;
            let cell_width =
                param_u64(&params, &["cellWidth", "cell_width"]).map(|v| v as u16);
            let cell_height =
                param_u64(&params, &["cellHeight", "cell_height"]).map(|v| v as u16);
            let res = crate::commands::terminal_resize(
                terminal_id,
                cols,
                rows,
                cell_width,
                cell_height,
                terminal,
            )
            .await
            .map_err(GatewayError::execution_failed)?;
            unwrap_ipc(res)
        }
        "se.quick.list" => {
            let terminal = app
                .try_state::<crate::core::TerminalServiceHandle>()
                .ok_or_else(|| GatewayError::unavailable("Terminal service unavailable"))?;
            let res = crate::quick_terminal_commands::quick_terminal_list(terminal)
                .await
                .map_err(GatewayError::execution_failed)?;
            unwrap_ipc(res)
        }

        // --------------------------------------------------------------------
        // Group B: SSH (strictly redacted — NEVER leaks passwords/passphrases/keys!)
        // --------------------------------------------------------------------
        "se.ssh.listProfiles" => {
            let ssh = app
                .try_state::<std::sync::Arc<SSHManager>>()
                .ok_or_else(|| GatewayError::unavailable("SSH manager unavailable"))?;
            let profiles = ssh
                .profiles
                .list()
                .map_err(GatewayError::execution_failed)?;
            let mut value = to_json(profiles)?;
            redact_capability_value(&mut value);
            Ok(value)
        }
        "se.ssh.listConnections" => {
            let ssh = app
                .try_state::<std::sync::Arc<SSHManager>>()
                .ok_or_else(|| GatewayError::unavailable("SSH manager unavailable"))?;
            let connections = ssh.connections.list_connections().await;
            let mut value = to_json(connections)?;
            redact_capability_value(&mut value);
            Ok(value)
        }

        _ => Err(GatewayError::unavailable(format!(
            "Capability `{op}` is registered in the catalog but has no direct Rust gateway adapter wired yet"
        ))),
    }
}

fn account_manager(app: &AppHandle) -> AccountManager {
    app.path()
        .app_data_dir()
        .map(|dir| AccountManager::in_data_dir(&dir))
        .unwrap_or_else(|_| AccountManager::default_manager())
}

fn home_dir_path() -> Result<PathBuf, GatewayError> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| GatewayError::unavailable("Home directory unavailable"))
}

fn to_json<T: Serialize>(value: T) -> Result<Value, GatewayError> {
    serde_json::to_value(value).map_err(|e| GatewayError::execution_failed(e.to_string()))
}

fn unwrap_ipc<T: Serialize>(ipc: IpcResult<T>) -> Result<Value, GatewayError> {
    if ipc.success {
        match ipc.data {
            Some(data) => to_json(data),
            None => Ok(Value::Null),
        }
    } else {
        Err(GatewayError::execution_failed(
            ipc.error
                .unwrap_or_else(|| "Underlying command failed".to_string()),
        ))
    }
}

// ============================================================================
// Tauri Command Wrappers (Ready for `lib.rs` Registration in Wave 1.5)
// ============================================================================

#[tauri::command]
pub async fn plugin_host_capabilities(
    group: Option<CapabilityGroup>,
) -> Result<IpcResult<CapabilitiesReply>, String> {
    Ok(IpcResult::success(CapabilitiesReply {
        revision: catalog_revision(),
        capabilities: callable_capabilities_by_group(group),
        event_topics: WHITELISTED_EVENT_PREFIXES,
    }))
}

#[tauri::command]
pub async fn plugin_host_invoke(
    app: AppHandle,
    gateway: State<'_, PluginHostGatewayState>,
    payload: HostInvokeRequest,
) -> Result<IpcResult<HostInvokeReply>, String> {
    let desc = match evaluate_capability_gate(
        &gateway.confirmations,
        &payload.plugin_id,
        &payload.op,
        payload.confirmation_token.as_deref(),
    ) {
        Ok(desc) => desc,
        Err(err) => return Ok(err.into_ipc()),
    };

    let authorized_roots = collect_authorized_roots(&app, &payload.authorized_roots);
    Ok(
        match dispatch_rust_capability(&app, desc, payload.params, &authorized_roots).await {
            Ok(data) => {
                audit_gateway_call(
                    &payload.plugin_id,
                    desc.op,
                    Some(desc.exposure),
                    Some(desc.confirm),
                    "OK",
                );
                IpcResult::success(HostInvokeReply {
                    op: desc.op.to_string(),
                    exposure: desc.exposure,
                    data,
                })
            }
            Err(err) => {
                audit_gateway_call(
                    &payload.plugin_id,
                    desc.op,
                    Some(desc.exposure),
                    Some(desc.confirm),
                    err.code,
                );
                err.into_ipc()
            }
        },
    )
}

#[tauri::command]
pub async fn plugin_host_authorize_renderer_op(
    gateway: State<'_, PluginHostGatewayState>,
    payload: AuthorizeRendererOpRequest,
) -> Result<IpcResult<AuthorizeRendererOpReply>, String> {
    Ok(
        match authorize_renderer_op_inner(gateway.inner(), payload) {
            Ok(reply) => IpcResult::success(reply),
            Err(err) => err.into_ipc(),
        },
    )
}

pub fn authorize_renderer_op_inner(
    gateway: &PluginHostGatewayState,
    payload: AuthorizeRendererOpRequest,
) -> Result<AuthorizeRendererOpReply, GatewayError> {
    let desc = evaluate_capability_gate(
        &gateway.confirmations,
        &payload.plugin_id,
        &payload.op,
        payload.confirmation_token.as_deref(),
    )?;
    if desc.backend != CapabilityBackend::Renderer {
        audit_gateway_call(
            &payload.plugin_id,
            desc.op,
            Some(desc.exposure),
            Some(desc.confirm),
            CODE_FORBIDDEN,
        );
        return Err(GatewayError::forbidden(format!(
            "Capability `{}` is not a renderer-owned operation",
            desc.op
        )));
    }
    audit_gateway_call(
        &payload.plugin_id,
        desc.op,
        Some(desc.exposure),
        Some(desc.confirm),
        "AUTHORIZED_RENDERER",
    );
    Ok(AuthorizeRendererOpReply {
        authorized: true,
        op: desc.op,
        group: desc.group,
        exposure: desc.exposure,
        scope: desc.scope,
        confirm: desc.confirm,
        requires_redaction: desc.requires_redaction(),
    })
}

/// Issue a single-use `per-call` confirmation token. STRICTLY restricted to the
/// `main` window (`window.label() == "main"`).
#[tauri::command]
pub async fn plugin_host_confirm_capability(
    window: WebviewWindow,
    gateway: State<'_, PluginHostGatewayState>,
    payload: ConfirmCapabilityRequest,
) -> Result<IpcResult<ConfirmationGrant>, String> {
    Ok(
        match confirm_capability_from_window(window.label(), gateway.inner(), payload) {
            Ok(grant) => IpcResult::success(grant),
            Err(err) => err.into_ipc(),
        },
    )
}

pub fn confirm_capability_from_window(
    window_label: &str,
    gateway: &PluginHostGatewayState,
    payload: ConfirmCapabilityRequest,
) -> Result<ConfirmationGrant, GatewayError> {
    if window_label != "main" {
        audit_gateway_call(
            &payload.plugin_id,
            &payload.op,
            None,
            Some(ConfirmLevel::PerCall),
            "REJECTED_NON_MAIN_WINDOW",
        );
        return Err(GatewayError::forbidden(
            "Capability confirmation tokens may only be issued by the main window",
        ));
    }
    let grant = gateway
        .confirmations
        .issue(&payload.plugin_id, &payload.op)?;
    audit_gateway_call(
        &payload.plugin_id,
        &grant.op,
        None,
        Some(ConfirmLevel::PerCall),
        "CONFIRMED",
    );
    Ok(grant)
}

#[tauri::command]
pub async fn plugin_host_subscribe_events(
    gateway: State<'_, PluginHostGatewayState>,
    payload: SubscribeEventsRequest,
) -> Result<IpcResult<SubscriptionAck>, String> {
    Ok(
        match gateway
            .event_bus
            .subscribe(&payload.plugin_id, payload.topics)
        {
            Ok(ack) => IpcResult::success(ack),
            Err(err) => err.into_ipc(),
        },
    )
}

#[tauri::command]
pub async fn plugin_host_poll_events(
    gateway: State<'_, PluginHostGatewayState>,
    payload: PollEventsRequest,
) -> Result<IpcResult<PollEventsReply>, String> {
    let limit = payload.limit.unwrap_or(64);
    Ok(
        match gateway.event_bus.poll(
            &payload.plugin_id,
            &payload.subscription_id,
            payload.after_sequence,
            limit,
        ) {
            Ok(reply) => IpcResult::success(reply),
            Err(err) => err.into_ipc(),
        },
    )
}

// Unused helper guard in case Map is needed by future redaction extensions
#[allow(dead_code)]
fn _assert_map_type(_: &Map<String, Value>) {}

// ============================================================================
// Comprehensive Security & Capability Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_capability_registry::secret_excluded_capabilities;

    const SENTINEL: &str = "SENTINEL-SECRET-999";

    #[test]
    fn every_secret_excluded_op_is_physically_refused() {
        let store = PluginConfirmationStore::new();
        for desc in secret_excluded_capabilities() {
            let err = evaluate_capability_gate(&store, "example.plugin", desc.op, None)
                .expect_err("SECRET-EXCLUDED op must fail closed");
            assert_eq!(
                err.code, CODE_SECRET_EXCLUDED,
                "expected CAPABILITY_SECRET_EXCLUDED for {}",
                desc.op
            );
        }

        // Also verify arbitrary unregistered secret-pattern ops fail closed with SECRET_EXCLUDED.
        for pattern_op in [
            "se.credentials.readAnything",
            "se.ssh.setSecret",
            "se.mcp.getSecret",
            "se.remote.rotateCredential",
            "se.ai.setChannelKey",
            "se.remote.pairingCode",
            "se.terminal.rotateClaim",
            "se.ssh.createAskpass",
            "se.remote.desktop.unlock",
            "secure_storage.get",
            "webview_storage_handoff.capture",
        ] {
            let err = evaluate_capability_gate(&store, "example.plugin", pattern_op, None)
                .expect_err("secret pattern op must fail closed");
            assert_eq!(err.code, CODE_SECRET_EXCLUDED, "op={pattern_op}");
        }
    }

    #[test]
    fn internal_and_unknown_ops_fail_closed() {
        let store = PluginConfirmationStore::new();
        let internal_err =
            evaluate_capability_gate(&store, "example.plugin", "se.browser.reportUrl", None)
                .expect_err("INTERNAL op must fail closed");
        assert_eq!(internal_err.code, CODE_FORBIDDEN);

        let unknown_err =
            evaluate_capability_gate(&store, "example.plugin", "se.nonexistent.op", None)
                .expect_err("unknown op must fail closed");
        assert_eq!(unknown_err.code, CODE_UNKNOWN);
    }

    #[test]
    fn per_call_confirmation_flow_requires_main_window_and_blocks_replay() {
        let gateway = PluginHostGatewayState::default();
        let plugin_id = "example.organizer";
        let op = "se.git.push";

        // 1. Without token -> CAPABILITY_CONFIRMATION_REQUIRED with structured challenge.
        let err = evaluate_capability_gate(&gateway.confirmations, plugin_id, op, None)
            .expect_err("per-call op must reject without token");
        assert_eq!(err.code, CODE_CONFIRMATION_REQUIRED);
        let challenge = err.challenge.expect("challenge must be present");
        assert_eq!(challenge.op, op);
        assert_eq!(challenge.confirm, ConfirmLevel::PerCall);

        // 2. Non-main window cannot mint confirmation tokens.
        let non_main_err = confirm_capability_from_window(
            "plugin-floating",
            &gateway,
            ConfirmCapabilityRequest {
                plugin_id: plugin_id.into(),
                op: op.into(),
            },
        )
        .expect_err("non-main window must be denied");
        assert_eq!(non_main_err.code, CODE_FORBIDDEN);

        // 3. Main window mints single-use token.
        let grant = confirm_capability_from_window(
            "main",
            &gateway,
            ConfirmCapabilityRequest {
                plugin_id: plugin_id.into(),
                op: op.into(),
            },
        )
        .expect("main window should issue token");

        // 4. Wrong plugin or wrong op cannot spend the token.
        let wrong_plugin = evaluate_capability_gate(
            &gateway.confirmations,
            "other.plugin",
            op,
            Some(&grant.confirmation_token),
        )
        .expect_err("token must be bound to plugin_id");
        assert_eq!(wrong_plugin.code, CODE_CONFIRMATION_REQUIRED);

        let wrong_op = evaluate_capability_gate(
            &gateway.confirmations,
            plugin_id,
            "se.git.discard",
            Some(&grant.confirmation_token),
        )
        .expect_err("token must be bound to op");
        assert_eq!(wrong_op.code, CODE_CONFIRMATION_REQUIRED);

        // 5. Legitimate first use succeeds.
        let desc = evaluate_capability_gate(
            &gateway.confirmations,
            plugin_id,
            op,
            Some(&grant.confirmation_token),
        )
        .expect("valid single-use token must succeed");
        assert_eq!(desc.op, op);

        // 6. Replay with the same token is strictly rejected!
        let replay = evaluate_capability_gate(
            &gateway.confirmations,
            plugin_id,
            op,
            Some(&grant.confirmation_token),
        )
        .expect_err("replayed token must fail");
        assert_eq!(replay.code, CODE_CONFIRMATION_REQUIRED);
    }

    #[test]
    fn expired_confirmation_token_is_rejected() {
        let store = PluginConfirmationStore::new();
        let grant = store
            .issue_with_ttl("example.plugin", "se.git.push", Duration::from_millis(0))
            .expect("issue with zero ttl");
        std::thread::sleep(Duration::from_millis(2));
        let err = evaluate_capability_gate(
            &store,
            "example.plugin",
            "se.git.push",
            Some(&grant.confirmation_token),
        )
        .expect_err("expired token must fail");
        assert_eq!(err.code, CODE_CONFIRMATION_REQUIRED);
    }

    #[test]
    fn sentinel_secret_redaction_strips_all_secret_fields_and_events() {
        let mut payload = json!({
            "id": "chan-1",
            "name": "Primary",
            "apiKey": SENTINEL,
            "api_key": SENTINEL,
            "token": SENTINEL,
            "secret": SENTINEL,
            "password": SENTINEL,
            "privateKey": SENTINEL,
            "passphrase": SENTINEL,
            "authorization": format!("Bearer {SENTINEL}"),
            "wakeTarget": { "mac": SENTINEL, "ip": "192.168.1.5" },
            "cookie": SENTINEL,
            "credential": SENTINEL,
            "headers": {
                "Authorization": format!("Bearer {SENTINEL}"),
                "X-Custom": SENTINEL
            },
            "env": {
                "OPENAI_API_KEY": SENTINEL,
                "ARBITRARY_VAR": SENTINEL
            },
            "nested": [
                {
                    "url": format!("https://example.test/ws?token={SENTINEL}&mode=1"),
                    "bearer": SENTINEL
                }
            ]
        });

        redact_capability_value(&mut payload);
        let serialized = serde_json::to_string(&payload).expect("serialize redacted payload");
        assert!(
            !serialized.contains(SENTINEL),
            "SENTINEL leaked into redacted capability payload: {serialized}"
        );
        assert_eq!(payload["hasApiKey"], json!(true));
        assert_eq!(payload["hasToken"], json!(true));
        assert_eq!(payload["hasPassword"], json!(true));
        assert_eq!(payload["hasPrivateKey"], json!(true));
        assert_eq!(payload["hasPassphrase"], json!(true));
        assert_eq!(payload["hasWakeTarget"], json!(true));
        assert_eq!(payload["hasHeaders"], json!(true));
        assert_eq!(payload["hasEnv"], json!(true));
        assert_eq!(payload["id"], json!("chan-1"));

        // Verify the Event Bus also strips SENTINEL before delivering to subscribers.
        let bus = PluginHostEventBus::new(16);
        let ack = bus
            .subscribe("example.plugin", vec!["project.*".to_string()])
            .expect("subscribe project.*");
        bus.publish(
            "project.changed",
            json!({
                "projectId": "p1",
                "apiKey": SENTINEL,
                "env": { "SECRET_KEY": SENTINEL },
            }),
        );
        let polled = bus
            .poll("example.plugin", &ack.subscription_id, 0, 10)
            .expect("poll events");
        assert_eq!(polled.events.len(), 1);
        let event_json = serde_json::to_string(&polled.events[0]).expect("serialize event");
        assert!(
            !event_json.contains(SENTINEL),
            "SENTINEL leaked through PluginHostEventBus: {event_json}"
        );
        assert_eq!(polled.events[0].payload["hasApiKey"], json!(true));
        assert_eq!(polled.events[0].payload["hasEnv"], json!(true));
    }

    #[test]
    fn event_bus_rejects_non_whitelisted_topics_and_bounds_ring_buffer() {
        let bus = PluginHostEventBus::new(2);
        let err = bus
            .subscribe("example.plugin", vec!["credentials.*".to_string()])
            .expect_err("non-whitelisted topic must fail");
        assert_eq!(err.code, CODE_FORBIDDEN);

        let wildcard_err = bus
            .subscribe("example.plugin", vec!["*".to_string()])
            .expect_err("bare wildcard must fail");
        assert_eq!(wildcard_err.code, CODE_FORBIDDEN);

        let ack = bus
            .subscribe("example.plugin", vec!["terminal.*".to_string()])
            .expect("subscribe terminal.*");
        bus.publish("terminal.exit", json!({ "id": "t1" }));
        bus.publish("terminal.exit", json!({ "id": "t2" }));
        bus.publish("terminal.exit", json!({ "id": "t3" }));

        let polled = bus
            .poll("example.plugin", &ack.subscription_id, 0, 10)
            .expect("poll ring");
        assert_eq!(polled.dropped_count, 1);
        assert_eq!(polled.events.len(), 2);
        assert_eq!(polled.events[0].payload["id"], json!("t2"));
        assert_eq!(polled.events[1].payload["id"], json!("t3"));
    }

    #[test]
    fn representative_group_a_b_c_capabilities_work() {
        let gateway = PluginHostGatewayState::default();

        // Group A (pure): se.github.parseUrl
        let desc_a = evaluate_capability_gate(
            &gateway.confirmations,
            "example.plugin",
            "se.github.parseUrl",
            None,
        )
        .expect("Group A op gate");
        assert_eq!(desc_a.group, CapabilityGroup::A);
        let parsed = dispatch_pure_capability(
            desc_a.op,
            &json!({ "url": "https://github.com/acme/demo/issues/42" }),
            &[],
        )
        .expect("handled")
        .expect("ok");
        assert!(parsed.is_object());

        // Group B (pure + authorized root fs): se.worktree.configEnv & se.fs.ls/read/write
        let desc_b = evaluate_capability_gate(
            &gateway.confirmations,
            "example.plugin",
            "se.worktree.configEnv",
            None,
        )
        .expect("Group B op gate");
        assert_eq!(desc_b.group, CapabilityGroup::B);
        let env_val = dispatch_pure_capability(
            desc_b.op,
            &json!({
                "rootPath": "/tmp/repo",
                "worktreePath": "/tmp/repo/.se-manager/worktrees/feat",
                "workspaceName": "feat"
            }),
            &[],
        )
        .expect("handled")
        .expect("ok");
        assert_eq!(
            env_val["TERMINAL_GIT_CREDENTIAL_GUARD_POLICY_ENV"],
            json!("guard")
        );

        let dir = tempfile::tempdir().expect("tempdir");
        let file_path = dir.path().join("hello.txt");
        std::fs::write(&file_path, "hello plugin").expect("seed file");
        let read_res = dispatch_pure_capability(
            "se.fs.read",
            &json!({ "path": file_path.to_string_lossy() }),
            &[dir.path().to_path_buf()],
        )
        .expect("handled")
        .expect("authorized read");
        assert_eq!(read_res["content"], json!("hello plugin"));

        // Outside authorized root must fail closed!
        let escaped = dispatch_pure_capability(
            "se.fs.read",
            &json!({ "path": "/etc/hosts" }),
            &[dir.path().to_path_buf()],
        )
        .expect("handled")
        .expect_err("outside authorized root must be forbidden");
        assert_eq!(escaped.code, CODE_FORBIDDEN);

        // Group C (renderer): authorize_renderer_op succeeds for OPEN renderer ops
        // and enforces per-call confirmation for destructive renderer ops.
        let auth_read = authorize_renderer_op_inner(
            &gateway,
            AuthorizeRendererOpRequest {
                plugin_id: "example.plugin".into(),
                op: "se.settings.get".into(),
                confirmation_token: None,
            },
        )
        .expect("Group C read op authorized");
        assert!(auth_read.authorized);
        assert_eq!(auth_read.group, CapabilityGroup::C);

        let delete_err = authorize_renderer_op_inner(
            &gateway,
            AuthorizeRendererOpRequest {
                plugin_id: "example.plugin".into(),
                op: "se.projects.delete".into(),
                confirmation_token: None,
            },
        )
        .expect_err("Group C per-call op requires confirmation");
        assert_eq!(delete_err.code, CODE_CONFIRMATION_REQUIRED);

        let token = confirm_capability_from_window(
            "main",
            &gateway,
            ConfirmCapabilityRequest {
                plugin_id: "example.plugin".into(),
                op: "se.projects.delete".into(),
            },
        )
        .expect("mint token");
        let auth_delete = authorize_renderer_op_inner(
            &gateway,
            AuthorizeRendererOpRequest {
                plugin_id: "example.plugin".into(),
                op: "se.projects.delete".into(),
                confirmation_token: Some(token.confirmation_token),
            },
        )
        .expect("Group C per-call op authorized after confirmation");
        assert!(auth_delete.authorized);
    }
}
