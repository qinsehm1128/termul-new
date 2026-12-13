//! Multi-account manager for Claude Code and Codex CLI profiles (P1-6).
//!
//! Manages named accounts per provider with isolated configuration directories
//! (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`), active account selection, rate-limit
//! cooldown tracking (`rate_limited_until`), conflict-free environment patching
//! (`apply_account_env_patch`), and automatic next-available rotation
//! (`switch_next_available_account`).

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Supported agent CLI providers for multi-account isolation.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum AgentProvider {
    Claude,
    Codex,
}

impl AgentProvider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }

    pub fn config_env_var(self) -> &'static str {
        match self {
            Self::Claude => "CLAUDE_CONFIG_DIR",
            Self::Codex => "CODEX_HOME",
        }
    }

    /// API-key env vars that override OAuth login when left in the environment.
    pub fn conflicting_api_key_vars(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &[
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "CLAUDE_API_KEY",
            ],
            Self::Codex => &["OPENAI_API_KEY", "CODEX_API_KEY"],
        }
    }
}

/// Authentication mode for an account profile.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AccountAuthMode {
    #[default]
    OAuth,
    ApiKey,
}

/// Named account profile with isolated config dir and optional rate-limit cooldown.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentAccountProfile {
    pub id: String,
    pub provider: AgentProvider,
    pub name: String,
    pub config_dir: String,
    #[serde(default)]
    pub auth_mode: AccountAuthMode,
    /// Unix epoch seconds until which this account is rate-limited / cooling down.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_limited_until: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    pub created_at: String,
}

impl AgentAccountProfile {
    /// True if the account is not currently inside an active cooldown window.
    pub fn is_available_at(&self, now_epoch_secs: i64) -> bool {
        match self.rate_limited_until {
            Some(until) => until <= now_epoch_secs,
            None => true,
        }
    }
}

/// Environment delta computed for spawning an agent process with an account.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountEnvPatch {
    pub set: BTreeMap<String, String>,
    pub unset: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_name: Option<String>,
}

/// Snapshot returned to UI/API callers listing all profiles + active selection.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountListSnapshot {
    pub accounts: Vec<AgentAccountProfile>,
    pub active_by_provider: BTreeMap<String, String>,
}

/// Input payload for creating a new account profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddAccountInput {
    pub provider: AgentProvider,
    pub name: String,
    #[serde(default)]
    pub config_dir: Option<String>,
    #[serde(default)]
    pub auth_mode: AccountAuthMode,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountStoreFile {
    #[serde(default = "default_schema_version")]
    schema_version: u32,
    #[serde(default)]
    accounts: Vec<AgentAccountProfile>,
    #[serde(default)]
    active_by_provider: HashMap<AgentProvider, String>,
}

fn default_schema_version() -> u32 {
    1
}

/// Persistent store for multi-account agent profiles.
#[derive(Debug, Clone)]
pub struct AccountManager {
    store_path: PathBuf,
    profiles_base_dir: PathBuf,
}

impl AccountManager {
    /// Construct with explicit store JSON path and base directory for auto-generated
    /// isolated profile config directories.
    pub fn new(store_path: PathBuf, profiles_base_dir: PathBuf) -> Self {
        Self {
            store_path,
            profiles_base_dir,
        }
    }

    /// Construct under an app data directory.
    pub fn in_data_dir(app_data_dir: &Path) -> Self {
        Self::new(
            app_data_dir.join("agent-accounts.json"),
            app_data_dir.join("agent-account-profiles"),
        )
    }

    /// Default store under `$HOME/<workspace_dir>/`.
    /// Call on the request thread (reads `brand::canonical()`).
    pub fn default_manager() -> Self {
        let workspace_dir = crate::brand::canonical().workspace_dir;
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        Self::in_data_dir(&home.join(workspace_dir))
    }

    /// Return all accounts (optionally filtered by provider) + active IDs.
    pub fn list(&self, provider: Option<AgentProvider>) -> AccountListSnapshot {
        let data = self.load_file();
        let accounts = data
            .accounts
            .into_iter()
            .filter(|a| provider.is_none_or(|p| a.provider == p))
            .collect();
        let active_by_provider = data
            .active_by_provider
            .into_iter()
            .filter(|(p, _)| provider.is_none_or(|target| *p == target))
            .map(|(p, id)| (p.as_str().to_string(), id))
            .collect();
        AccountListSnapshot {
            accounts,
            active_by_provider,
        }
    }

    /// Add a new named account profile, provisioning its isolated config directory
    /// if none was provided. Auto-activates if it is the first profile for its provider.
    pub fn add_account(&self, input: AddAccountInput) -> Result<AgentAccountProfile, String> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err("Account name must not be empty".to_string());
        }

        let mut data = self.load_file();
        if data
            .accounts
            .iter()
            .any(|a| a.provider == input.provider && a.name.eq_ignore_ascii_case(&name))
        {
            return Err(format!(
                "An account named '{name}' already exists for {}",
                input.provider.as_str()
            ));
        }

        let id = Uuid::new_v4().to_string();
        let config_dir = match input.config_dir.filter(|s| !s.trim().is_empty()) {
            Some(dir) => dir.trim().to_string(),
            None => {
                let slug = sanitize_slug(&name);
                let dir = self
                    .profiles_base_dir
                    .join(input.provider.as_str())
                    .join(format!("{slug}-{}", &id[..8]));
                std::fs::create_dir_all(&dir)
                    .map_err(|e| format!("Failed to create isolated config dir: {e}"))?;
                dir.to_string_lossy().to_string()
            }
        };

        let profile = AgentAccountProfile {
            id: id.clone(),
            provider: input.provider,
            name,
            config_dir,
            auth_mode: input.auth_mode,
            rate_limited_until: None,
            email: input.email.filter(|s| !s.trim().is_empty()),
            notes: input.notes.filter(|s| !s.trim().is_empty()),
            created_at: Utc::now().to_rfc3339(),
        };

        data.accounts.push(profile.clone());
        data.active_by_provider.entry(input.provider).or_insert(id);
        self.save_file(&data)?;
        Ok(profile)
    }

    /// Remove an account by ID. If it was active, promotes the first remaining
    /// account for the same provider (if any).
    pub fn remove_account(&self, account_id: &str) -> Result<bool, String> {
        let mut data = self.load_file();
        let Some(pos) = data.accounts.iter().position(|a| a.id == account_id) else {
            return Ok(false);
        };
        let removed = data.accounts.remove(pos);
        if data
            .active_by_provider
            .get(&removed.provider)
            .map(String::as_str)
            == Some(account_id)
        {
            data.active_by_provider.remove(&removed.provider);
            if let Some(next) = data
                .accounts
                .iter()
                .find(|a| a.provider == removed.provider)
            {
                data.active_by_provider
                    .insert(removed.provider, next.id.clone());
            }
        }
        self.save_file(&data)?;
        Ok(true)
    }

    /// Select the active account for a provider.
    pub fn set_active_account(
        &self,
        provider: AgentProvider,
        account_id: &str,
    ) -> Result<AgentAccountProfile, String> {
        let mut data = self.load_file();
        let profile = data
            .accounts
            .iter()
            .find(|a| a.id == account_id && a.provider == provider)
            .cloned()
            .ok_or_else(|| {
                format!(
                    "Account '{account_id}' not found for provider {}",
                    provider.as_str()
                )
            })?;
        data.active_by_provider
            .insert(provider, account_id.to_string());
        self.save_file(&data)?;
        Ok(profile)
    }

    /// Retrieve the active account for `provider`, if any.
    pub fn get_active_account(&self, provider: AgentProvider) -> Option<AgentAccountProfile> {
        let data = self.load_file();
        let active_id = data.active_by_provider.get(&provider)?;
        data.accounts
            .into_iter()
            .find(|a| a.id == *active_id && a.provider == provider)
    }

    /// Mark an account as rate-limited until `now_epoch_secs + cooldown_secs`
    /// (pass `cooldown_secs == 0` to clear the cooldown).
    pub fn mark_rate_limited(
        &self,
        account_id: &str,
        cooldown_secs: i64,
        now_epoch_secs: Option<i64>,
    ) -> Result<AgentAccountProfile, String> {
        let mut data = self.load_file();
        let now = now_epoch_secs.unwrap_or_else(current_epoch_secs);
        let account = data
            .accounts
            .iter_mut()
            .find(|a| a.id == account_id)
            .ok_or_else(|| format!("Account '{account_id}' not found"))?;
        account.rate_limited_until = if cooldown_secs > 0 {
            Some(now.saturating_add(cooldown_secs))
        } else {
            None
        };
        let updated = account.clone();
        self.save_file(&data)?;
        Ok(updated)
    }

    /// Rotate to the next non-cooldown account for `provider` in cyclic order
    /// after the currently active account.
    ///
    /// Returns `Ok(Some(profile))` when a healthy fallback was selected, or
    /// `Ok(None)` if no available account exists (all cooling down or empty).
    pub fn switch_next_available_account(
        &self,
        provider: AgentProvider,
        now_epoch_secs: Option<i64>,
    ) -> Result<Option<AgentAccountProfile>, String> {
        let mut data = self.load_file();
        let now = now_epoch_secs.unwrap_or_else(current_epoch_secs);
        let provider_accounts: Vec<AgentAccountProfile> = data
            .accounts
            .iter()
            .filter(|a| a.provider == provider)
            .cloned()
            .collect();

        if provider_accounts.is_empty() {
            return Ok(None);
        }

        let current_idx = data
            .active_by_provider
            .get(&provider)
            .and_then(|active_id| provider_accounts.iter().position(|a| a.id == *active_id));

        let n = provider_accounts.len();
        let start = current_idx.map(|i| (i + 1) % n).unwrap_or(0);

        for offset in 0..n {
            let candidate = &provider_accounts[(start + offset) % n];
            if candidate.is_available_at(now) {
                data.active_by_provider
                    .insert(provider, candidate.id.clone());
                self.save_file(&data)?;
                return Ok(Some(candidate.clone()));
            }
        }

        Ok(None)
    }

    /// Compute and apply the active account's environment patch for `provider`
    /// onto `env`: strips conflicting API key env vars (for OAuth accounts) and
    /// injects the isolated config directory (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`).
    pub fn apply_account_env_patch(
        &self,
        provider: AgentProvider,
        env: &mut BTreeMap<String, String>,
    ) -> AccountEnvPatch {
        let Some(account) = self.get_active_account(provider) else {
            return AccountEnvPatch::default();
        };
        let patch = build_account_env_patch(&account);
        apply_patch_to_env(&patch, env);
        patch
    }

    fn load_file(&self) -> AccountStoreFile {
        match std::fs::read_to_string(&self.store_path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
            Err(_) => AccountStoreFile::default(),
        }
    }

    fn save_file(&self, data: &AccountStoreFile) -> Result<(), String> {
        if let Some(parent) = self.store_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create account store dir: {e}"))?;
        }
        let body = serde_json::to_string_pretty(data)
            .map_err(|e| format!("Failed to serialize account store: {e}"))?;
        let tmp = self.store_path.with_extension("json.tmp");
        std::fs::write(&tmp, body)
            .map_err(|e| format!("Failed to write account store temp file: {e}"))?;
        std::fs::rename(&tmp, &self.store_path)
            .map_err(|e| format!("Failed to commit account store: {e}"))?;
        Ok(())
    }
}

/// Pure function building the environment patch for a specific account profile.
pub fn build_account_env_patch(account: &AgentAccountProfile) -> AccountEnvPatch {
    let mut set = BTreeMap::new();
    set.insert(
        account.provider.config_env_var().to_string(),
        account.config_dir.clone(),
    );

    let unset = if account.auth_mode == AccountAuthMode::OAuth {
        account
            .provider
            .conflicting_api_key_vars()
            .iter()
            .map(|s| (*s).to_string())
            .collect()
    } else {
        Vec::new()
    };

    AccountEnvPatch {
        set,
        unset,
        account_id: Some(account.id.clone()),
        account_name: Some(account.name.clone()),
    }
}

/// Apply an [`AccountEnvPatch`] in-place to an environment variable map.
pub fn apply_patch_to_env(patch: &AccountEnvPatch, env: &mut BTreeMap<String, String>) {
    for key in &patch.unset {
        env.remove(key);
    }
    for (k, v) in &patch.set {
        env.insert(k.clone(), v.clone());
    }
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "account".to_string()
    } else {
        trimmed.chars().take(24).collect()
    }
}

fn current_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oauth_env_patch_strips_api_keys_and_sets_isolated_config_dir() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = AccountManager::in_data_dir(dir.path());

        let work = mgr
            .add_account(AddAccountInput {
                provider: AgentProvider::Claude,
                name: "Work OAuth".to_string(),
                config_dir: None,
                auth_mode: AccountAuthMode::OAuth,
                email: Some("dev@work.io".to_string()),
                notes: None,
            })
            .expect("add claude account");

        assert!(Path::new(&work.config_dir).is_dir());

        let mut env = BTreeMap::new();
        env.insert(
            "ANTHROPIC_API_KEY".to_string(),
            "sk-ant-conflict".to_string(),
        );
        env.insert("ANTHROPIC_AUTH_TOKEN".to_string(), "tok".to_string());
        env.insert("PATH".to_string(), "/usr/bin".to_string());

        let patch = mgr.apply_account_env_patch(AgentProvider::Claude, &mut env);
        assert_eq!(patch.account_id.as_deref(), Some(work.id.as_str()));
        assert!(!env.contains_key("ANTHROPIC_API_KEY"));
        assert!(!env.contains_key("ANTHROPIC_AUTH_TOKEN"));
        assert_eq!(
            env.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some(work.config_dir.as_str())
        );
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
    }

    #[test]
    fn codex_api_key_mode_preserves_openai_key_and_sets_codex_home() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = AccountManager::in_data_dir(dir.path());

        let codex = mgr
            .add_account(AddAccountInput {
                provider: AgentProvider::Codex,
                name: "API Profile".to_string(),
                config_dir: Some(dir.path().join("codex-a").to_string_lossy().to_string()),
                auth_mode: AccountAuthMode::ApiKey,
                email: None,
                notes: None,
            })
            .unwrap();

        let mut env = BTreeMap::new();
        env.insert("OPENAI_API_KEY".to_string(), "sk-keep".to_string());

        mgr.apply_account_env_patch(AgentProvider::Codex, &mut env);
        assert_eq!(
            env.get("OPENAI_API_KEY").map(String::as_str),
            Some("sk-keep")
        );
        assert_eq!(
            env.get("CODEX_HOME").map(String::as_str),
            Some(codex.config_dir.as_str())
        );
    }

    #[test]
    fn rate_limit_rotation_skips_cooling_down_accounts_and_returns_none_when_all_limited() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = AccountManager::in_data_dir(dir.path());

        let a1 = mgr
            .add_account(AddAccountInput {
                provider: AgentProvider::Claude,
                name: "acct-1".to_string(),
                config_dir: None,
                auth_mode: AccountAuthMode::OAuth,
                email: None,
                notes: None,
            })
            .unwrap();
        let a2 = mgr
            .add_account(AddAccountInput {
                provider: AgentProvider::Claude,
                name: "acct-2".to_string(),
                config_dir: None,
                auth_mode: AccountAuthMode::OAuth,
                email: None,
                notes: None,
            })
            .unwrap();
        let a3 = mgr
            .add_account(AddAccountInput {
                provider: AgentProvider::Claude,
                name: "acct-3".to_string(),
                config_dir: None,
                auth_mode: AccountAuthMode::OAuth,
                email: None,
                notes: None,
            })
            .unwrap();

        let now = 1_700_000_000i64;
        // Active starts at a1. Mark a1 and a2 rate-limited for 300s.
        mgr.mark_rate_limited(&a1.id, 300, Some(now)).unwrap();
        mgr.mark_rate_limited(&a2.id, 300, Some(now)).unwrap();

        let rotated = mgr
            .switch_next_available_account(AgentProvider::Claude, Some(now))
            .unwrap()
            .expect("should rotate to a3");
        assert_eq!(rotated.id, a3.id);

        // Mark a3 limited too -> no available account.
        mgr.mark_rate_limited(&a3.id, 300, Some(now)).unwrap();
        let none = mgr
            .switch_next_available_account(AgentProvider::Claude, Some(now + 10))
            .unwrap();
        assert!(none.is_none());

        // After cooldown expires, rotation succeeds again.
        let recovered = mgr
            .switch_next_available_account(AgentProvider::Claude, Some(now + 301))
            .unwrap()
            .expect("cooldown expired");
        assert_eq!(recovered.id, a1.id);
    }
}
