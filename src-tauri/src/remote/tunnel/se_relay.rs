//! One-click `se-relay` deployment over SSH plus public reachability probes.
//!
//! The Mac host resolves an SSH target (saved profile keychain credential or
//! ad-hoc config), uploads the matching Linux `se-relay` binary over SFTP,
//! writes its `0600` config with a 256-bit shared secret, prints the pinned
//! SPKI, installs a persistent service and finally probes the public
//! UDP/QUIC + TCP ports so the operator gets an actionable firewall message.
//!
//! Secrets (`relay_secret`, SSH passwords, private keys) are never logged and
//! never returned to the renderer.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ssh2::{CheckResult, HostKeyType, KnownHostFileKind, Session};

use super::config::{TunnelConfig, TunnelConfigStore};
use crate::ssh::profile_manager::SSHProfile;
use crate::ssh::SSHManager;

/// Result mirrored by `SeRelayDeployResult` in `src/shared/types/ipc.types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeRelayDeployResult {
    pub host: String,
    pub port: u16,
    pub version: String,
    pub spki_sha256: String,
    pub service_manager: String,
    pub udp_quic_reachable: bool,
    pub tcp_http_reachable: bool,
    pub diagnostic: String,
}

#[derive(Debug, Clone)]
struct SshTarget {
    host: String,
    port: u16,
    username: String,
    auth: SshAuth,
}

#[derive(Debug, Clone)]
enum SshAuth {
    Password(String),
    KeyFile {
        path: PathBuf,
        passphrase: Option<String>,
    },
    InlineKey {
        key: String,
        passphrase: Option<String>,
    },
    Agent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ServiceManager {
    SystemdSystem,
    SystemdUser,
    Nohup,
}

impl ServiceManager {
    const fn as_str(self) -> &'static str {
        match self {
            Self::SystemdSystem => "systemd-system",
            Self::SystemdUser => "systemd-user",
            Self::Nohup => "nohup",
        }
    }
}

/// Resolve the SSH target from the selected saved profile (keychain-loaded) or
/// the ad-hoc `ssh*` config fields and tunnel secrets.
fn resolve_target(
    config: &TunnelConfig,
    store: &TunnelConfigStore,
    ssh_manager: Option<&SSHManager>,
) -> Result<SshTarget, String> {
    if let Some(id) = config
        .se_relay_ssh_profile_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        let manager = ssh_manager
            .ok_or_else(|| "SSH profile store is unavailable in this context".to_string())?;
        let profile = manager
            .profiles
            .get_with_credentials(id)?
            .ok_or_else(|| "Selected SSH profile no longer exists".to_string())?;
        return target_from_profile(profile);
    }

    let host = config
        .ssh_host
        .as_deref()
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .ok_or_else(|| {
            "Select a saved SSH profile (or fill the SSH host) before deploying se-relay"
                .to_string()
        })?
        .to_string();
    let username = config
        .ssh_user
        .as_deref()
        .map(str::trim)
        .filter(|user| !user.is_empty())
        .ok_or_else(|| "SSH user is required to deploy se-relay".to_string())?
        .to_string();
    let port = config.ssh_port.unwrap_or(22);

    let auth = if let Some(key) = store.ssh_private_key()? {
        SshAuth::InlineKey {
            key,
            passphrase: None,
        }
    } else if let Some(password) = store.ssh_password()? {
        SshAuth::Password(password)
    } else if let Some(path) = config
        .ssh_identity_file
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        SshAuth::KeyFile {
            path: expand_home(path),
            passphrase: None,
        }
    } else {
        SshAuth::Agent
    };

    Ok(SshTarget {
        host,
        port,
        username,
        auth,
    })
}

fn target_from_profile(profile: SSHProfile) -> Result<SshTarget, String> {
    if profile.host.trim().is_empty() || profile.username.trim().is_empty() {
        return Err("Selected SSH profile is missing a host or user".to_string());
    }
    let auth = match profile.auth_method.as_str() {
        "key" => {
            let path = profile
                .private_key_path
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .ok_or_else(|| "Selected SSH profile has no private key path".to_string())?;
            SshAuth::KeyFile {
                path: expand_home(path),
                passphrase: profile.passphrase,
            }
        }
        "agent" => SshAuth::Agent,
        // `password`, and any legacy/unknown value, fall through to password
        // when one is available; otherwise use the agent.
        _ => match profile.password {
            Some(password) if !password.is_empty() => SshAuth::Password(password),
            _ => SshAuth::Agent,
        },
    };
    Ok(SshTarget {
        host: profile.host,
        port: if profile.port == 0 { 22 } else { profile.port },
        username: profile.username,
        auth,
    })
}

fn expand_home(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}

/// Deploy `se-relay` to the configured VPS and probe its public ports.
pub async fn deploy_se_relay(
    config: &TunnelConfig,
    store: &TunnelConfigStore,
    ssh_manager: Option<&SSHManager>,
    resource_dir: Option<PathBuf>,
) -> Result<SeRelayDeployResult, String> {
    let target = resolve_target(config, store, ssh_manager)?;
    let public_host = relay_public_host(config, &target.host)?;
    let port = config.effective_se_relay_port();
    let secret = store.ensure_se_relay_secret()?;
    let relay_config = config.clone();

    let rt_handle = tokio::runtime::Handle::current();
    let deployed = tokio::task::spawn_blocking(move || {
        deploy_blocking(
            target,
            public_host,
            port,
            secret,
            relay_config,
            resource_dir,
            rt_handle,
        )
    })
    .await
    .map_err(|error| format!("se-relay deploy task failed: {error}"))??;

    store.record_se_relay_deployment(deployed.0.spki_sha256.clone(), deployed.0.version.clone())?;

    let probe =
        probe_public_endpoints(&deployed.0.host, deployed.0.port, &deployed.0.spki_sha256).await;
    Ok(SeRelayDeployResult {
        udp_quic_reachable: probe.udp_quic_reachable,
        tcp_http_reachable: probe.tcp_http_reachable,
        diagnostic: probe.diagnostic,
        ..deployed.0
    })
}

fn relay_public_host(config: &TunnelConfig, fallback: &str) -> Result<String, String> {
    if let Some(host) = config
        .se_relay_public_hostname
        .as_deref()
        .map(str::trim)
        .filter(|host| !host.is_empty())
    {
        // `se_relay_public_hostname` may include a scheme; reduce it to a host.
        let host = host
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(host)
            .trim_end_matches('/');
        let host = host.split('/').next().unwrap_or(host);
        return Ok(host.to_string());
    }
    Ok(fallback.to_string())
}

fn deploy_blocking(
    target: SshTarget,
    public_host: String,
    port: u16,
    secret: String,
    _config: TunnelConfig,
    resource_dir: Option<PathBuf>,
    rt_handle: tokio::runtime::Handle,
) -> Result<(SeRelayDeployResult, PathBuf), String> {
    let session = connect_session(&target)?;

    let os = run_command(&session, "uname -s")?.trim().to_string();
    if os != "Linux" {
        return Err(format!(
            "se-relay deployment requires a Linux host (remote reported {os:?})"
        ));
    }
    let machine = run_command(&session, "uname -m")?.trim().to_string();
    let arch = match machine.as_str() {
        "x86_64" | "amd64" => "x86_64",
        "aarch64" | "arm64" => "aarch64",
        other => {
            return Err(format!(
                "unsupported remote architecture {other:?}; build a se-relay binary for it first"
            ))
        }
    };

    let local_binary = resolve_or_download_relay_binary(arch, resource_dir.as_deref(), &rt_handle)?;
    let binary = std::fs::read(&local_binary)
        .map_err(|error| format!("failed to read {}: {error}", local_binary.display()))?;
    let local_sha = hex::encode(Sha256::digest(&binary));
    let remote_sha = run_command(
        &session,
        "sha256sum ~/.se-relay/se-relay 2>/dev/null | cut -d' ' -f1 || true",
    )?;
    if remote_sha.trim() != local_sha {
        upload_binary(&session, &binary)?;
    }

    let version = run_command(
        &session,
        "~/.se-relay/se-relay --version 2>/dev/null || true",
    )?;
    let version = if version.trim().is_empty() {
        "0.1.0".to_string()
    } else {
        version.trim().lines().next().unwrap_or("0.1.0").to_string()
    };

    let remote_home = run_command(&session, "printf %s \"$HOME\"")?
        .trim()
        .to_string();
    let remote_home = if remote_home.is_empty() {
        "/root".to_string()
    } else {
        remote_home
    };

    write_remote_config(
        &session,
        &remote_home,
        &public_host,
        &target.host,
        port,
        &secret,
    )?;

    let spki_res = run_command_detailed(
        &session,
        "~/.se-relay/se-relay --config ~/.se-relay/config.json --print-spki",
    )?;
    let spki_sha256 = extract_spki(&spki_res.stdout).ok_or_else(|| {
        let msg = format_print_spki_error(&spki_res);
        log::warn!(
            target: "se_manager::remote::tunnel::se_relay",
            "operation=se_relay_print_spki status=error exit_status={} detail={}",
            spki_res.exit_status,
            msg
        );
        msg
    })?;

    let service_manager = install_service(&session, &remote_home, port)?;
    std::thread::sleep(Duration::from_millis(700));

    Ok((
        SeRelayDeployResult {
            host: public_host,
            port,
            version,
            spki_sha256,
            service_manager: service_manager.as_str().to_string(),
            udp_quic_reachable: false,
            tcp_http_reachable: false,
            diagnostic: "Deployment complete; running reachability probes…".to_string(),
        },
        local_binary,
    ))
}

fn connect_session(target: &SshTarget) -> Result<Session, String> {
    let address = (target.host.as_str(), target.port)
        .to_socket_addrs()
        .map_err(|error| format!("failed to resolve {}: {error}", target.host))?
        .next()
        .ok_or_else(|| format!("{} resolved to no address", target.host))?;
    let tcp = TcpStream::connect_timeout(&address, Duration::from_secs(15)).map_err(|error| {
        format!(
            "SSH connect to {}:{} failed: {error}",
            target.host, target.port
        )
    })?;
    tcp.set_read_timeout(Some(Duration::from_secs(30))).ok();
    tcp.set_write_timeout(Some(Duration::from_secs(30))).ok();

    let mut session = Session::new().map_err(|error| format!("SSH session failed: {error}"))?;
    session.set_timeout(30_000);
    session.set_tcp_stream(tcp);
    session
        .handshake()
        .map_err(|error| format!("SSH handshake failed: {error}"))?;
    verify_accept_new_host(&session, &target.host, target.port)?;

    match &target.auth {
        SshAuth::Password(password) => session
            .userauth_password(&target.username, password)
            .map_err(|error| format!("SSH password authentication failed: {error}"))?,
        SshAuth::KeyFile { path, passphrase } => session
            .userauth_pubkey_file(
                &target.username,
                None,
                path,
                passphrase.as_deref().filter(|value| !value.is_empty()),
            )
            .map_err(|error| format!("SSH key authentication failed: {error}"))?,
        SshAuth::InlineKey { key, passphrase } => {
            let temp_key = TempKeyFile::write(key)?;
            session
                .userauth_pubkey_file(
                    &target.username,
                    None,
                    temp_key.path(),
                    passphrase.as_deref().filter(|value| !value.is_empty()),
                )
                .map_err(|error| format!("SSH inline key authentication failed: {error}"))?;
        }
        SshAuth::Agent => session
            .userauth_agent(&target.username)
            .map_err(|error| format!("SSH agent authentication failed: {error}"))?,
    }
    if !session.authenticated() {
        return Err("SSH authentication did not complete".to_string());
    }
    Ok(session)
}

/// Ephemeral private-key file used so `ssh2::Session::userauth_pubkey_file`
/// works identically across macOS/Linux (OpenSSL) and Windows (WinCNG, where
/// `userauth_pubkey_memory` is unavailable).
struct TempKeyFile {
    path: PathBuf,
    len: usize,
}

impl TempKeyFile {
    fn write(key: &str) -> Result<Self, String> {
        let dir = std::env::temp_dir();
        let pid = std::process::id();
        let mut last_err = None;
        for attempt in 0..8u32 {
            let nonce = uuid::Uuid::new_v4().simple();
            let path = dir.join(format!("se-relay-key-{pid}-{nonce}-{attempt}.pem"));
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&path) {
                Ok(mut file) => {
                    let bytes = key.as_bytes();
                    if let Err(error) = file.write_all(bytes).and_then(|()| file.sync_all()) {
                        let _ = std::fs::remove_file(&path);
                        return Err(format!("Failed to write temporary SSH key file: {error}"));
                    }
                    return Ok(Self {
                        path,
                        len: bytes.len(),
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    last_err = Some(error);
                }
                Err(error) => {
                    return Err(format!("Failed to create temporary SSH key file: {error}"));
                }
            }
        }
        Err(format!(
            "Failed to allocate unique temporary SSH key file: {}",
            last_err
                .map(|error| error.to_string())
                .unwrap_or_else(|| "unknown error".to_string())
        ))
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempKeyFile {
    fn drop(&mut self) {
        if self.len > 0 {
            if let Ok(mut file) = std::fs::OpenOptions::new().write(true).open(&self.path) {
                let zeros = vec![0u8; self.len];
                let _ = file.write_all(&zeros);
                let _ = file.sync_all();
            }
        }
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Accept-new host-key policy: verify an existing entry, append an unknown one,
/// and reject a mismatch loudly.
fn verify_accept_new_host(session: &Session, host: &str, port: u16) -> Result<(), String> {
    let Some((key, key_type)) = session.host_key() else {
        return Ok(());
    };
    let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) else {
        return Ok(());
    };
    let path = PathBuf::from(home).join(".ssh").join("known_hosts");
    let Ok(mut known) = session.known_hosts() else {
        return Ok(());
    };
    if path.exists() {
        let _ = known.read_file(&path, KnownHostFileKind::OpenSSH);
    }
    let label = if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    };
    match known.check(&label, key) {
        CheckResult::Match => {}
        CheckResult::Mismatch => {
            return Err(format!(
                "SSH host key for {host} does not match ~/.ssh/known_hosts; refusing to deploy"
            ));
        }
        CheckResult::NotFound | CheckResult::Failure => {
            let format = match key_type {
                HostKeyType::Rsa => ssh2::KnownHostKeyFormat::SshRsa,
                HostKeyType::Dss => ssh2::KnownHostKeyFormat::SshDss,
                HostKeyType::Ecdsa256 => ssh2::KnownHostKeyFormat::Ecdsa256,
                HostKeyType::Ecdsa384 => ssh2::KnownHostKeyFormat::Ecdsa384,
                HostKeyType::Ecdsa521 => ssh2::KnownHostKeyFormat::Ecdsa521,
                HostKeyType::Ed25519 => ssh2::KnownHostKeyFormat::Ed25519,
                HostKeyType::Unknown => return Ok(()),
            };
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if known
                .add(&label, key, "se-manager accept-new", format)
                .and_then(|()| known.write_file(&path, KnownHostFileKind::OpenSSH))
                .is_ok()
            {
                log::info!(
                    target: "se_manager::remote::tunnel::se_relay",
                    "pinned new SSH host key for {host}"
                );
            }
        }
    }
    Ok(())
}

struct CommandOutput {
    stdout: String,
    stderr: String,
    exit_status: i32,
}

fn run_command_detailed(session: &Session, command: &str) -> Result<CommandOutput, String> {
    let mut channel = session
        .channel_session()
        .map_err(|error| format!("SSH command channel failed: {error}"))?;
    channel
        .exec(command)
        .map_err(|error| format!("SSH exec failed: {error}"))?;
    let mut stdout = String::new();
    channel
        .read_to_string(&mut stdout)
        .map_err(|error| format!("SSH command read failed: {error}"))?;
    let mut stderr = String::new();
    channel
        .stderr()
        .read_to_string(&mut stderr)
        .map_err(|error| format!("SSH stderr read failed: {error}"))?;
    channel
        .wait_close()
        .map_err(|error| format!("SSH command wait failed: {error}"))?;
    let exit_status = channel.exit_status().unwrap_or(-1);
    if !stderr.trim().is_empty() {
        log::debug!(
            target: "se_manager::remote::tunnel::se_relay",
            "remote command exit={} stderr: {}",
            exit_status,
            stderr.trim()
        );
    }
    Ok(CommandOutput {
        stdout,
        stderr,
        exit_status,
    })
}

fn run_command(session: &Session, command: &str) -> Result<String, String> {
    Ok(run_command_detailed(session, command)?.stdout)
}

fn format_print_spki_error(output: &CommandOutput) -> String {
    let stderr_summary: String = output
        .stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" | ");
    let stderr_summary = truncate_summary(&stderr_summary, 280);
    let stdout_summary = truncate_summary(output.stdout.trim(), 160);

    let mut detail_parts = vec![format!("exit {}", output.exit_status)];
    if !stderr_summary.is_empty() {
        detail_parts.push(format!("stderr: {stderr_summary}"));
    } else if !stdout_summary.is_empty() {
        detail_parts.push(format!("stdout: {stdout_summary}"));
    }
    format!(
        "se-relay did not print a 64-character SPKI SHA-256 ({}); check the remote logs",
        detail_parts.join("; ")
    )
}

fn truncate_summary(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn upload_binary(session: &Session, binary: &[u8]) -> Result<(), String> {
    run_command(session, "mkdir -p ~/.se-relay && chmod 700 ~/.se-relay")?;
    let sftp = session
        .sftp()
        .map_err(|error| format!("SFTP session failed: {error}"))?;
    let temp = Path::new(".se-relay/se-relay.tmp");
    let mut file = sftp
        .create(temp)
        .map_err(|error| format!("SFTP create failed: {error}"))?;
    file.write_all(binary)
        .map_err(|error| format!("SFTP upload failed: {error}"))?;
    file.flush()
        .map_err(|error| format!("SFTP upload flush failed: {error}"))?;
    drop(file);
    sftp.setstat(
        temp,
        ssh2::FileStat {
            size: None,
            uid: None,
            gid: None,
            perm: Some(0o755),
            atime: None,
            mtime: None,
        },
    )
    .map_err(|error| format!("SFTP chmod failed: {error}"))?;
    run_command(
        session,
        "mv -f ~/.se-relay/se-relay.tmp ~/.se-relay/se-relay",
    )?;
    Ok(())
}

fn write_remote_config(
    session: &Session,
    remote_home: &str,
    public_host: &str,
    target_host: &str,
    port: u16,
    secret: &str,
) -> Result<(), String> {
    let mut san_names = vec![public_host.to_string()];
    if !target_host.is_empty() && !san_names.iter().any(|item| item == target_host) {
        san_names.push(target_host.to_string());
    }
    if !san_names.iter().any(|item| item == "localhost") {
        san_names.push("localhost".to_string());
    }
    let config = serde_json::json!({
        "listen_addr": format!("0.0.0.0:{port}"),
        "relay_secret": secret,
        "cert_dir": format!("{remote_home}/.se-relay"),
        "san_names": san_names,
    });
    let bytes = serde_json::to_vec_pretty(&config)
        .map_err(|error| format!("failed to serialize relay config: {error}"))?;
    let sftp = session
        .sftp()
        .map_err(|error| format!("SFTP session failed: {error}"))?;
    let path = Path::new(".se-relay/config.json");
    let mut file = sftp
        .create(path)
        .map_err(|error| format!("SFTP config create failed: {error}"))?;
    file.write_all(&bytes)
        .map_err(|error| format!("SFTP config write failed: {error}"))?;
    file.flush()
        .map_err(|error| format!("SFTP config flush failed: {error}"))?;
    drop(file);
    sftp.setstat(
        path,
        ssh2::FileStat {
            size: None,
            uid: None,
            gid: None,
            perm: Some(0o600),
            atime: None,
            mtime: None,
        },
    )
    .map_err(|error| format!("SFTP config chmod failed: {error}"))?;
    Ok(())
}

fn extract_spki(output: &str) -> Option<String> {
    output
        .split_whitespace()
        .find(|token| {
            token.len() == 64
                && token
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
        .map(str::to_string)
}

fn build_systemd_unit(
    remote_home: &str,
    run_as_user: Option<&str>,
    is_user_service: bool,
) -> String {
    let wanted_by = if is_user_service {
        "default.target"
    } else {
        "multi-user.target"
    };
    let user_line = match run_as_user {
        Some(user) if !user.is_empty() => format!("User={user}\n"),
        _ => String::new(),
    };
    format!(
        "[Unit]\nDescription=Se Relay\nAfter=network-online.target\n\n\
         [Service]\nType=simple\n{user_line}ExecStart={remote_home}/.se-relay/se-relay --config {remote_home}/.se-relay/config.json\n\
         Restart=always\nRestartSec=3\n\n[Install]\nWantedBy={wanted_by}\n"
    )
}

fn ensure_linger_ready(remote_user: &str, linger_value: &str) -> Result<(), String> {
    if linger_value.trim().eq_ignore_ascii_case("yes") {
        return Ok(());
    }
    let user = if remote_user.trim().is_empty() {
        "$USER"
    } else {
        remote_user.trim()
    };
    Err(format!(
        "Remote user '{user}' has systemd linger disabled (Linger={}), so systemd --user would stop se-relay ~10s after SSH disconnects. \
         Run `sudo loginctl enable-linger {user}` on the server (or use root / passwordless sudo) and click Save & Deploy again.",
        if linger_value.trim().is_empty() {
            "no"
        } else {
            linger_value.trim()
        }
    ))
}

fn install_service(
    session: &Session,
    remote_home: &str,
    port: u16,
) -> Result<ServiceManager, String> {
    let uid = run_command(session, "id -u")?.trim().to_string();
    let remote_user = run_command(session, "id -un")?.trim().to_string();
    let has_systemctl = run_command(
        session,
        "command -v systemctl >/dev/null 2>&1 && echo yes || true",
    )?
    .trim()
        == "yes";

    if uid == "0" && has_systemctl {
        let unit = build_systemd_unit(remote_home, None, false);
        write_remote_file(
            session,
            "/etc/systemd/system/se-relay.service",
            unit.as_bytes(),
            0o644,
        )?;
        run_command(
            session,
            "systemctl daemon-reload && systemctl enable se-relay.service && systemctl restart se-relay.service",
        )?;
        let ufw = run_command(
            session,
            "command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null || true",
        )?;
        if ufw.contains("Status: active") {
            let _ = run_command(
                session,
                &format!("ufw allow {port}/udp && ufw allow {port}/tcp"),
            );
        }
        return Ok(ServiceManager::SystemdSystem);
    }

    // Non-root with passwordless sudo: prefer a system-level unit running as
    // `remote_user` so se-relay survives SSH logout and reboot without relying
    // on per-user logind linger.
    let has_passwordless_sudo = has_systemctl
        && run_command(session, "sudo -n true >/dev/null 2>&1 && echo yes || true")?.trim()
            == "yes";
    if has_passwordless_sudo {
        let unit = build_systemd_unit(remote_home, Some(&remote_user), false);
        let staging_path = format!("{remote_home}/.se-relay/se-relay.service.tmp");
        write_remote_file(session, &staging_path, unit.as_bytes(), 0o644)?;
        let _ = run_command(
            session,
            "systemctl --user disable --now se-relay.service >/dev/null 2>&1 || true",
        );
        run_command(
            session,
            &format!(
                "sudo -n install -m 0644 {} /etc/systemd/system/se-relay.service && \
                 rm -f {} && \
                 sudo -n systemctl daemon-reload && \
                 sudo -n systemctl enable se-relay.service && \
                 sudo -n systemctl restart se-relay.service",
                shell_single_quote(&staging_path),
                shell_single_quote(&staging_path),
            ),
        )?;
        let ufw = run_command(
            session,
            "command -v ufw >/dev/null 2>&1 && sudo -n ufw status 2>/dev/null || true",
        )?;
        if ufw.contains("Status: active") {
            let _ = run_command(
                session,
                &format!("sudo -n ufw allow {port}/udp && sudo -n ufw allow {port}/tcp"),
            );
        }
        log::info!(
            target: "se_manager::remote::tunnel::se_relay",
            "operation=se_relay_install_service mode=systemd_system_via_sudo user={remote_user}"
        );
        return Ok(ServiceManager::SystemdSystem);
    }

    let user_systemctl = run_command(
        session,
        "systemctl --user show-environment >/dev/null 2>&1 && echo yes || true",
    )?;
    if user_systemctl.trim() == "yes" {
        let quoted_user = shell_single_quote(&remote_user);
        let mut linger = run_command(
            session,
            &format!("loginctl show-user {quoted_user} -p Linger --value 2>/dev/null || true"),
        )?
        .trim()
        .to_string();
        if !linger.eq_ignore_ascii_case("yes") {
            let _ = run_command(
                session,
                &format!(
                    "loginctl enable-linger {quoted_user} >/dev/null 2>&1 || \
                     sudo -n loginctl enable-linger {quoted_user} >/dev/null 2>&1 || true"
                ),
            );
            linger = run_command(
                session,
                &format!("loginctl show-user {quoted_user} -p Linger --value 2>/dev/null || true"),
            )?
            .trim()
            .to_string();
        }
        ensure_linger_ready(&remote_user, &linger)?;

        let unit = build_systemd_unit(remote_home, None, true);
        let _ = run_command(session, "mkdir -p ~/.config/systemd/user");
        let path = format!("{remote_home}/.config/systemd/user/se-relay.service");
        write_remote_file(session, &path, unit.as_bytes(), 0o644)?;
        run_command(
            session,
            "systemctl --user daemon-reload && systemctl --user enable se-relay.service && systemctl --user restart se-relay.service",
        )?;
        log::info!(
            target: "se_manager::remote::tunnel::se_relay",
            "operation=se_relay_install_service mode=systemd_user linger=yes user={remote_user}"
        );
        return Ok(ServiceManager::SystemdUser);
    }

    // Last resort: a supervised nohup process with a pidfile.
    let script = "( [ -f ~/.se-relay/se-relay.pid ] && kill \"$(cat ~/.se-relay/se-relay.pid)\" 2>/dev/null ) || true; \
                  nohup ~/.se-relay/se-relay --config ~/.se-relay/config.json \
                  > ~/.se-relay/se-relay.log 2>&1 & echo $! > ~/.se-relay/se-relay.pid";
    run_command(session, &format!("sh -c '{script}'"))?;
    Ok(ServiceManager::Nohup)
}

fn shell_single_quote(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "'\\''"))
}

fn write_remote_file(
    session: &Session,
    path: &str,
    contents: &[u8],
    mode: u32,
) -> Result<(), String> {
    let sftp = session
        .sftp()
        .map_err(|error| format!("SFTP session failed: {error}"))?;
    let path = Path::new(path);
    let mut file = sftp
        .create(path)
        .map_err(|error| format!("SFTP create {path:?} failed: {error}"))?;
    file.write_all(contents)
        .map_err(|error| format!("SFTP write {path:?} failed: {error}"))?;
    file.flush().ok();
    drop(file);
    sftp.setstat(
        path,
        ssh2::FileStat {
            size: None,
            uid: None,
            gid: None,
            perm: Some(mode),
            atime: None,
            mtime: None,
        },
    )
    .map_err(|error| format!("SFTP chmod {path:?} failed: {error}"))?;
    Ok(())
}

const RELEASE_DOWNLOAD_BASE: &str = "https://github.com/qinsehm1128/termul-new/releases";
const MAX_RELAY_BINARY_BYTES: usize = 64 * 1024 * 1024;
const RELAY_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(45);

fn user_relay_cache_root() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".se-manager").join("se-relay"))
}

fn versioned_relay_cache_dir(cache_root: &Path, version: &str) -> PathBuf {
    let tag = version.trim().trim_start_matches('v');
    cache_root.join(format!("v{tag}"))
}

/// Find a matching local Linux `se-relay` binary.
///
/// Priority order:
/// 1. `SE_RELAY_BIN_DIR` developer override
/// 2. Bundled app resources (`resource_dir/se-relay/` then `resource_dir/`)
/// 3. Version-pinned user cache (`~/.se-manager/se-relay/v<version>/`) and flat cache
/// 4. Repo-relative dev paths (`src-tauri/resources/se-relay/`, `resources/se-relay/`)
fn locate_relay_binary(arch: &str, resource_dir: Option<&Path>) -> Option<PathBuf> {
    let env_dir = std::env::var_os("SE_RELAY_BIN_DIR").map(PathBuf::from);
    let cache_root = user_relay_cache_root();
    locate_relay_binary_in(
        arch,
        env_dir.as_deref(),
        resource_dir,
        cache_root.as_deref(),
        env!("CARGO_PKG_VERSION"),
        true,
    )
}

fn locate_relay_binary_in(
    arch: &str,
    env_dir: Option<&Path>,
    resource_dir: Option<&Path>,
    cache_root: Option<&Path>,
    app_version: &str,
    include_repo_fallbacks: bool,
) -> Option<PathBuf> {
    let names = [
        format!("se-relay-linux-{arch}"),
        format!("se-relay-linux-{arch}-musl"),
    ];
    let mut roots = Vec::new();
    if let Some(dir) = env_dir {
        roots.push(dir.to_path_buf());
    }
    if let Some(dir) = resource_dir {
        roots.push(dir.join("se-relay-bin"));
        roots.push(dir.join("se-relay"));
        roots.push(dir.to_path_buf());
    }
    if let Some(cache) = cache_root {
        roots.push(versioned_relay_cache_dir(cache, app_version));
        roots.push(cache.to_path_buf());
    }
    if include_repo_fallbacks {
        roots.push(PathBuf::from("src-tauri/resources/se-relay"));
        roots.push(PathBuf::from("resources/se-relay"));
    }
    for root in roots {
        for name in &names {
            let candidate = root.join(name);
            if is_valid_local_elf(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

const ELF_PT_INTERP: u32 = 3;

/// Verify that `bytes` is a valid Linux ELF executable without a `PT_INTERP`
/// dynamic interpreter segment (i.e. statically linked, portable across Debian/Ubuntu/Alpine).
fn verify_static_elf_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 64 || !bytes.starts_with(b"\x7fELF") {
        return Err("se-relay artifact is not a valid Linux ELF binary".to_string());
    }
    let ei_class = bytes[4];
    let ei_data = bytes[5];
    let is_le = match ei_data {
        1 => true,
        2 => false,
        other => return Err(format!("se-relay ELF has unsupported endianness {other}")),
    };
    let read_u16 = |off: usize| -> Result<u16, String> {
        let slice: [u8; 2] = bytes
            .get(off..off + 2)
            .ok_or_else(|| "truncated ELF header".to_string())?
            .try_into()
            .unwrap();
        Ok(if is_le {
            u16::from_le_bytes(slice)
        } else {
            u16::from_be_bytes(slice)
        })
    };
    let read_u32 = |off: usize| -> Result<u32, String> {
        let slice: [u8; 4] = bytes
            .get(off..off + 4)
            .ok_or_else(|| "truncated ELF program header".to_string())?
            .try_into()
            .unwrap();
        Ok(if is_le {
            u32::from_le_bytes(slice)
        } else {
            u32::from_be_bytes(slice)
        })
    };
    let read_u64 = |off: usize| -> Result<u64, String> {
        let slice: [u8; 8] = bytes
            .get(off..off + 8)
            .ok_or_else(|| "truncated ELF64 header".to_string())?
            .try_into()
            .unwrap();
        Ok(if is_le {
            u64::from_le_bytes(slice)
        } else {
            u64::from_be_bytes(slice)
        })
    };

    let (e_phoff, e_phentsize, e_phnum) = match ei_class {
        2 => (
            usize::try_from(read_u64(32)?).map_err(|_| "ELF64 phoff overflow".to_string())?,
            usize::from(read_u16(54)?),
            usize::from(read_u16(56)?),
        ),
        1 => (
            usize::try_from(read_u32(28)?).map_err(|_| "ELF32 phoff overflow".to_string())?,
            usize::from(read_u16(42)?),
            usize::from(read_u16(44)?),
        ),
        other => return Err(format!("se-relay ELF has unsupported class {other}")),
    };

    if e_phnum > 0 && e_phentsize < 4 {
        return Err(format!("se-relay ELF has invalid phentsize {e_phentsize}"));
    }
    for i in 0..e_phnum {
        let off = e_phoff
            .checked_add(
                i.checked_mul(e_phentsize)
                    .ok_or_else(|| "ELF program header table overflow".to_string())?,
            )
            .ok_or_else(|| "ELF program header offset overflow".to_string())?;
        let p_type = read_u32(off)?;
        if p_type == ELF_PT_INTERP {
            return Err(
                "se-relay binary is dynamically linked (contains PT_INTERP); a static musl binary is required"
                    .to_string(),
            );
        }
    }
    Ok(())
}

fn is_valid_local_elf(path: &Path) -> bool {
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    verify_static_elf_bytes(&bytes).is_ok()
}

fn parse_sha256_file(contents: &str) -> Result<String, String> {
    let token = contents
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(token)
    } else {
        Err(format!(
            "invalid se-relay checksum format (expected 64 hex chars, got {} chars)",
            token.len()
        ))
    }
}

fn verify_relay_binary_bytes(bytes: &[u8], expected_sha256: &str) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("downloaded se-relay binary is empty".to_string());
    }
    if bytes.len() > MAX_RELAY_BINARY_BYTES {
        return Err(format!(
            "downloaded se-relay binary exceeds maximum allowed size ({} bytes)",
            MAX_RELAY_BINARY_BYTES
        ));
    }
    verify_static_elf_bytes(bytes)?;
    let actual = hex::encode(Sha256::digest(bytes));
    if !actual.eq_ignore_ascii_case(expected_sha256) {
        return Err(format!(
            "se-relay SHA-256 verification failed (expected {expected_sha256}, got {actual})"
        ));
    }
    Ok(())
}

fn resolve_or_download_relay_binary(
    arch: &str,
    resource_dir: Option<&Path>,
    rt_handle: &tokio::runtime::Handle,
) -> Result<PathBuf, String> {
    if let Some(found) = locate_relay_binary(arch, resource_dir) {
        log::info!(
            "operation=se_relay_binary_resolve source=local arch={} path={}",
            arch,
            found.display()
        );
        return Ok(found);
    }

    let app_version = env!("CARGO_PKG_VERSION");
    let cache_root = user_relay_cache_root().ok_or_else(|| {
        format!(
            "No local se-relay-linux-{arch} binary found and HOME/USERPROFILE is unset for cache fallback."
        )
    })?;
    let cache_dir = versioned_relay_cache_dir(&cache_root, app_version);
    let release_bases = [
        format!("{RELEASE_DOWNLOAD_BASE}/download/v{app_version}"),
        format!("{RELEASE_DOWNLOAD_BASE}/latest/download"),
    ];

    log::info!(
        "operation=se_relay_binary_resolve source=release_fallback arch={} version={}",
        arch,
        app_version
    );
    let mut last_error = String::new();
    let mut saw_not_found = false;
    for base in &release_bases {
        match rt_handle.block_on(download_and_verify_relay_binary(base, arch, &cache_dir)) {
            Ok(path) => {
                log::info!(
                    "operation=se_relay_binary_download status=ok arch={} path={}",
                    arch,
                    path.display()
                );
                return Ok(path);
            }
            Err(DownloadError::NotFound(detail)) => {
                saw_not_found = true;
                last_error = detail;
            }
            Err(DownloadError::Other(detail)) => {
                log::warn!(
                    "operation=se_relay_binary_download status=error arch={} base={} error={}",
                    arch,
                    base,
                    detail
                );
                last_error = detail;
            }
        }
    }

    if arch == "aarch64" && saw_not_found {
        return Err(
            "Prebuilt Se releases currently ship se-relay-linux-x86_64 only. \
             For an ARM64 Linux server, build se-relay-linux-aarch64 with \
             `scripts/build-se-relay.sh --target aarch64-unknown-linux-musl` \
             and place it in `~/.se-manager/se-relay/` (or set SE_RELAY_BIN_DIR)."
                .to_string(),
        );
    }

    Err(format!(
        "No local se-relay-linux-{arch} binary found and automatic download failed ({last_error}). \
         Build it with `scripts/build-se-relay.sh` (or set SE_RELAY_BIN_DIR to the directory containing it)."
    ))
}

#[derive(Debug)]
enum DownloadError {
    NotFound(String),
    Other(String),
}

async fn download_and_verify_relay_binary(
    base_url: &str,
    arch: &str,
    cache_dir: &Path,
) -> Result<PathBuf, DownloadError> {
    let base = base_url.trim_end_matches('/');
    let bin_name = format!("se-relay-linux-{arch}");
    let sha_name = format!("{bin_name}.sha256");
    let sha_url = format!("{base}/{sha_name}");
    let bin_url = format!("{base}/{bin_name}");

    let client = reqwest::Client::builder()
        .timeout(RELAY_DOWNLOAD_TIMEOUT)
        .user_agent(format!("se-manager/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| DownloadError::Other(format!("HTTP client init failed: {error}")))?;

    let sha_resp =
        client.get(&sha_url).send().await.map_err(|error| {
            DownloadError::Other(format!("failed to fetch {sha_name}: {error}"))
        })?;
    if sha_resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(DownloadError::NotFound(format!(
            "{sha_name} not published at {base}"
        )));
    }
    if !sha_resp.status().is_success() {
        return Err(DownloadError::Other(format!(
            "{sha_name} returned HTTP {}",
            sha_resp.status()
        )));
    }
    let sha_text = sha_resp
        .text()
        .await
        .map_err(|error| DownloadError::Other(format!("failed to read {sha_name}: {error}")))?;
    let expected_sha = parse_sha256_file(&sha_text).map_err(DownloadError::Other)?;

    let bin_resp =
        client.get(&bin_url).send().await.map_err(|error| {
            DownloadError::Other(format!("failed to fetch {bin_name}: {error}"))
        })?;
    if bin_resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(DownloadError::NotFound(format!(
            "{bin_name} not published at {base}"
        )));
    }
    if !bin_resp.status().is_success() {
        return Err(DownloadError::Other(format!(
            "{bin_name} returned HTTP {}",
            bin_resp.status()
        )));
    }
    if let Some(len) = bin_resp.content_length() {
        if len > MAX_RELAY_BINARY_BYTES as u64 {
            return Err(DownloadError::Other(format!(
                "{bin_name} content-length {len} exceeds limit"
            )));
        }
    }
    let bytes = bin_resp
        .bytes()
        .await
        .map_err(|error| DownloadError::Other(format!("failed to read {bin_name}: {error}")))?;
    verify_relay_binary_bytes(&bytes, &expected_sha).map_err(DownloadError::Other)?;

    std::fs::create_dir_all(cache_dir).map_err(|error| {
        DownloadError::Other(format!(
            "failed to create cache dir {}: {error}",
            cache_dir.display()
        ))
    })?;
    let final_path = cache_dir.join(&bin_name);
    let tmp_path = cache_dir.join(format!("{bin_name}.{}.tmp", uuid::Uuid::new_v4().simple()));
    {
        let mut file = std::fs::File::create(&tmp_path).map_err(|error| {
            DownloadError::Other(format!("failed to create temp file: {error}"))
        })?;
        file.write_all(&bytes)
            .and_then(|()| file.sync_all())
            .map_err(|error| {
                let _ = std::fs::remove_file(&tmp_path);
                DownloadError::Other(format!("failed to write temp file: {error}"))
            })?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o644));
    }
    std::fs::rename(&tmp_path, &final_path).map_err(|error| {
        let _ = std::fs::remove_file(&tmp_path);
        DownloadError::Other(format!("failed to finalize cached binary: {error}"))
    })?;
    let _ = std::fs::write(
        cache_dir.join(&sha_name),
        format!("{expected_sha}  {bin_name}\n"),
    );

    Ok(final_path)
}

// ---------------------------------------------------------------------------
// Reachability probes
// ---------------------------------------------------------------------------

struct ProbeOutcome {
    udp_quic_reachable: bool,
    tcp_http_reachable: bool,
    diagnostic: String,
}

async fn probe_public_endpoints(host: &str, port: u16, spki_sha256: &str) -> ProbeOutcome {
    let tcp = probe_tcp(host, port).await;
    let udp = probe_quic(host, port, spki_sha256).await;
    let diagnostic = match (udp, tcp) {
        (true, true) => format!(
            "UDP {port} (QUIC) and TCP {port} are reachable and the SPKI pin matches."
        ),
        (true, false) => format!(
            "QUIC works, but TCP {port} is blocked. Open TCP {port} on the VPS firewall/security group \
             so browser fallback and plain HTTP/WS keep working."
        ),
        (false, true) => format!(
            "TCP {port} works, but UDP {port} is blocked. Open UDP {port} on the VPS firewall/security group \
             so the QUIC transport (and remote desktop datagrams) can connect."
        ),
        (false, false) => format!(
            "Neither UDP {port} nor TCP {port} is reachable. Open both UDP {port} and TCP {port} on the VPS \
             firewall/security group and confirm the service is running."
        ),
    };
    ProbeOutcome {
        udp_quic_reachable: udp,
        tcp_http_reachable: tcp,
        diagnostic,
    }
}

async fn probe_tcp(host: &str, port: u16) -> bool {
    let Ok(mut resolved) = tokio::net::lookup_host(format!("{host}:{port}")).await else {
        return false;
    };
    let Some(addr) = resolved.next() else {
        return false;
    };
    let connect =
        tokio::time::timeout(Duration::from_secs(4), tokio::net::TcpStream::connect(addr));
    let Ok(Ok(mut stream)) = connect.await else {
        return false;
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let request =
        format!("GET /relay-status HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    if tokio::time::timeout(Duration::from_secs(4), stream.write_all(request.as_bytes()))
        .await
        .is_err()
    {
        return false;
    }
    let mut buffer = [0u8; 64];
    match tokio::time::timeout(Duration::from_secs(4), stream.read(&mut buffer)).await {
        Ok(Ok(read)) => read > 0 && buffer.starts_with(b"HTTP/"),
        _ => false,
    }
}

async fn probe_quic(host: &str, port: u16, spki_sha256: &str) -> bool {
    let Ok(mut resolved) = tokio::net::lookup_host(format!("{host}:{port}")).await else {
        return false;
    };
    let Some(addr) = resolved.next() else {
        return false;
    };
    let connect = tokio::time::timeout(
        Duration::from_secs(4),
        se_transport::connect_pinned(addr, host, spki_sha256, &[se_transport::ALPN_SE_WIRE]),
    )
    .await;
    match connect {
        Ok(Ok((endpoint, conn))) => {
            conn.close(quinn::VarInt::from_u32(0), b"probe");
            endpoint.close(quinn::VarInt::from_u32(0), b"probe");
            true
        }
        _ => false,
    }
}

/// Probe an already-deployed relay using the persisted config.
pub async fn probe_configured(
    config: &TunnelConfig,
    store: &TunnelConfigStore,
) -> Result<SeRelayDeployResult, String> {
    let host = relay_public_host(config, config.ssh_host.as_deref().unwrap_or(""))?;
    if host.trim().is_empty() {
        return Err("No relay host configured".to_string());
    }
    let port = config.effective_se_relay_port();
    let spki = config
        .se_relay_spki_sha256
        .clone()
        .or_else(|| store.load().ok().and_then(|c| c.se_relay_spki_sha256))
        .ok_or_else(|| "Deploy se-relay first to record its SPKI pin".to_string())?;
    let probe = probe_public_endpoints(&host, port, &spki).await;
    Ok(SeRelayDeployResult {
        host,
        port,
        version: config
            .se_relay_deployed_version
            .clone()
            .unwrap_or_else(|| "unknown".to_string()),
        spki_sha256: spki,
        service_manager: "nohup".to_string(),
        udp_quic_reachable: probe.udp_quic_reachable,
        tcp_http_reachable: probe.tcp_http_reachable,
        diagnostic: probe.diagnostic,
    })
}

// ---------------------------------------------------------------------------
// In-process reverse connector (M3)
// ---------------------------------------------------------------------------

/// Start the in-process reverse `se-relay/1` connector for an active
/// `SeRelay` tunnel and point discovery at the relay descriptor.
pub async fn start_in_process_connector(
    config: &TunnelConfig,
    store: &TunnelConfigStore,
    local_http_port: u16,
) -> Result<crate::web::quic_bridge::RelayReverseConnector, String> {
    let host = relay_public_host(config, config.ssh_host.as_deref().unwrap_or(""))?;
    if host.is_empty() {
        return Err("Relay public host is required".to_string());
    }
    let port = config.effective_se_relay_port();
    let spki = config
        .se_relay_spki_sha256
        .clone()
        .or_else(|| store.load().ok().and_then(|c| c.se_relay_spki_sha256))
        .ok_or_else(|| "Deploy se-relay first to record its SPKI pin".to_string())?;
    let secret = store
        .se_relay_secret()?
        .ok_or_else(|| "Deploy se-relay first to provision its shared secret".to_string())?;
    let handle = crate::web::quic_bridge::global_handle()
        .ok_or_else(|| "QUIC host is not running".to_string())?;
    let app = crate::web::quic_bridge::global_app()
        .ok_or_else(|| "QUIC host router is unavailable".to_string())?;
    let authority = crate::web::quic_bridge::global_authority()
        .ok_or_else(|| "remote authority is unavailable".to_string())?;

    let parsed = host
        .split_once(':')
        .filter(|(_, p)| p.parse::<u16>().is_ok())
        .map(|(h, p)| (h.to_string(), p.parse::<u16>().unwrap_or(port)))
        .unwrap_or((host.clone(), port));

    let connector = crate::web::quic_bridge::run_relay_reverse_connector(
        parsed.0.clone(),
        parsed.1,
        spki.clone(),
        secret,
        local_http_port,
        app,
        authority,
    )
    .await?;

    let direct_candidates = crate::web::quic_bridge::global_handle()
        .map(|handle| crate::remote::host::advertised_transport_candidates(handle.local_quic_port))
        .unwrap_or_default();
    handle.set_active_descriptor(Some(se_transport::TransportDescriptor {
        quic_port: parsed.1,
        quic_host: Some(parsed.0),
        spki_sha256: spki,
        alpn: "se-wire/1".to_string(),
        mode: "relay".to_string(),
        datagrams: true,
        candidates: direct_candidates,
    }));
    Ok(connector)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spki_extraction_accepts_only_64_hex() {
        let pin = "a".repeat(64);
        assert_eq!(extract_spki(&format!("spki: {pin}\n")), Some(pin.clone()));
        assert_eq!(extract_spki(&"z".repeat(64)), None);
        assert_eq!(extract_spki("short"), None);
    }

    #[test]
    fn relay_public_host_strips_scheme_and_path() {
        let config = TunnelConfig {
            se_relay_public_hostname: Some("https://relay.example.com/".to_string()),
            ..TunnelConfig::default()
        };
        assert_eq!(
            relay_public_host(&config, "1.2.3.4").unwrap(),
            "relay.example.com"
        );
        let config = TunnelConfig::default();
        assert_eq!(relay_public_host(&config, "1.2.3.4").unwrap(), "1.2.3.4");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "live VPS SSH auto-deploy and public QUIC/TCP end-to-end test; set SE_RELAY_LIVE_HOST"]
    async fn live_deploy_and_round_trip_through_vps() {
        let host = std::env::var("SE_RELAY_LIVE_HOST").expect("SE_RELAY_LIVE_HOST");
        let user = std::env::var("SE_RELAY_LIVE_USER").unwrap_or_else(|_| "root".to_string());
        let ssh_port: u16 = std::env::var("SE_RELAY_LIVE_SSH_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(22);
        let relay_port: u16 = std::env::var("SE_RELAY_LIVE_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(8443);
        let identity_file = std::env::var("SE_RELAY_LIVE_KEY").ok();

        let temp = tempfile::tempdir().expect("tempdir");
        let store = TunnelConfigStore::new(temp.path().to_path_buf());
        let cfg = TunnelConfig {
            provider: super::super::config::TunnelProviderKind::SeRelay,
            ssh_host: Some(host.clone()),
            ssh_port: Some(ssh_port),
            ssh_user: Some(user),
            ssh_identity_file: identity_file,
            se_relay_port: Some(relay_port),
            ..TunnelConfig::default()
        };
        store.save(&cfg).expect("save config");

        let deployed = deploy_se_relay(&cfg, &store, None, None)
            .await
            .expect("deploy_se_relay succeeded");
        eprintln!(
            "LIVE DEPLOY RESULT: host={} port={} version={} manager={} spki={} udp={} tcp={} diag={}",
            deployed.host,
            deployed.port,
            deployed.version,
            deployed.service_manager,
            deployed.spki_sha256,
            deployed.udp_quic_reachable,
            deployed.tcp_http_reachable,
            deployed.diagnostic
        );
        assert!(
            deployed.udp_quic_reachable,
            "UDP/QUIC must be reachable: {}",
            deployed.diagnostic
        );
        assert!(
            deployed.tcp_http_reachable,
            "TCP fallback must be reachable: {}",
            deployed.diagnostic
        );

        // Start a local HTTP server + authority + outbound se-relay/1 reverse connector.
        let authority =
            std::sync::Arc::new(crate::web::auth::RemoteAccessAuthority::desktop_memory());
        let lease = authority.rotate_desktop_credential().expect("bearer");
        let bearer = lease.bearer().to_string();
        let app = axum::Router::new()
            .route("/health", axum::routing::get(|| async { "OK" }))
            .route(
                "/echo-check",
                axum::routing::get(|| async {
                    axum::Json(serde_json::json!({"ok": true, "via": "se-relay"}))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local http");
        let local_port = listener.local_addr().unwrap().port();
        let app_clone = app.clone();
        let http_task = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app_clone.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await;
        });

        let secret = store
            .se_relay_secret()
            .expect("read secret")
            .expect("secret set");
        let connector = crate::web::quic_bridge::run_relay_reverse_connector(
            deployed.host.clone(),
            deployed.port,
            deployed.spki_sha256.clone(),
            secret,
            local_port,
            app,
            std::sync::Arc::clone(&authority),
        )
        .await
        .expect("reverse connector started");

        // Wait briefly for registration to complete on the VPS.
        tokio::time::sleep(Duration::from_millis(800)).await;

        // 1. Public QUIC se-wire/1 client -> VPS -> Mac Host: Auth + Ping/Pong + HttpRpc
        let addr: std::net::SocketAddr =
            tokio::net::lookup_host(format!("{}:{}", deployed.host, deployed.port))
                .await
                .expect("resolve")
                .next()
                .expect("addr");
        let (client_ep, client_conn) = se_transport::connect_pinned(
            addr,
            &deployed.host,
            &deployed.spki_sha256,
            &[se_transport::ALPN_SE_WIRE],
        )
        .await
        .expect("public QUIC connect_pinned");

        let (mut ctx, mut crx) = client_conn.open_bi().await.expect("open control");
        se_transport::write_channel_header(&mut ctx, se_transport::ChannelKind::Control)
            .await
            .expect("ctrl header");
        let auth_req = se_transport::ControlAuthRequest {
            token: bearer.clone(),
            device_id: "live-test-device".into(),
            client_name: "m5-live-test".into(),
            protocol_version: 1,
            capabilities: vec![],
        };
        se_transport::write_frame(
            &mut ctx,
            &se_transport::Frame::text(serde_json::to_vec(&auth_req).unwrap()),
        )
        .await
        .expect("send auth");
        let auth_reply = se_transport::read_frame_for(&mut crx, se_transport::ChannelKind::Control)
            .await
            .expect("auth reply");
        let auth_json: serde_json::Value = auth_reply.as_json().expect("auth json");
        eprintln!("LIVE QUIC AUTH REPLY: {auth_json}");
        assert_eq!(
            auth_json.get("type").and_then(|v| v.as_str()),
            Some("auth_ok")
        );

        let ping_start = std::time::Instant::now();
        let nonce = [0x42u8; 8];
        se_transport::write_frame(&mut ctx, &se_transport::Frame::ping(nonce))
            .await
            .expect("send ping");
        let pong = se_transport::read_frame_for(&mut crx, se_transport::ChannelKind::Control)
            .await
            .expect("read pong");
        assert_eq!(se_transport::ping_nonce(&pong).unwrap(), nonce);
        eprintln!("LIVE QUIC PING RTT: {:?}", ping_start.elapsed());

        let (mut rtx, mut rrx) = client_conn.open_bi().await.expect("open rpc");
        se_transport::write_channel_header(&mut rtx, se_transport::ChannelKind::HttpRpc)
            .await
            .expect("rpc header");
        let rpc_meta = se_transport::HttpRpcRequestMeta {
            method: "GET".into(),
            path: "/echo-check".into(),
            headers: vec![("authorization".into(), format!("Bearer {bearer}"))],
            body_len: 0,
        };
        se_transport::write_frame(
            &mut rtx,
            &se_transport::Frame::text(serde_json::to_vec(&rpc_meta).unwrap()),
        )
        .await
        .expect("rpc meta");
        let _ = rtx.finish();
        let resp_meta: se_transport::HttpRpcResponseMeta =
            se_transport::read_frame_for(&mut rrx, se_transport::ChannelKind::HttpRpc)
                .await
                .expect("rpc resp meta")
                .as_json()
                .expect("resp meta json");
        let resp_body = se_transport::read_frame_for(&mut rrx, se_transport::ChannelKind::HttpRpc)
            .await
            .expect("rpc resp body");
        eprintln!(
            "LIVE QUIC HTTP-RPC /echo-check: status={} body={}",
            resp_meta.status,
            String::from_utf8_lossy(&resp_body.payload)
        );
        assert_eq!(resp_meta.status, 200);
        assert!(String::from_utf8_lossy(&resp_body.payload).contains("se-relay"));

        // 2. Public TCP fallback -> VPS -> Mac Host: GET /relay-status & GET /health
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s1 = tokio::net::TcpStream::connect(addr)
            .await
            .expect("tcp status");
        s1.write_all(
            format!(
                "GET /relay-status HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
                deployed.host
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        let mut buf1 = String::new();
        s1.read_to_string(&mut buf1).await.unwrap();
        eprintln!("LIVE TCP /relay-status: {}", buf1.replace('\r', ""));
        assert!(buf1.contains("200 OK") && buf1.contains("\"hostConnected\":true"));

        let mut s2 = tokio::net::TcpStream::connect(addr)
            .await
            .expect("tcp health");
        s2.write_all(
            format!(
                "GET /health HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
                deployed.host
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        let mut buf2 = String::new();
        s2.read_to_string(&mut buf2).await.unwrap();
        eprintln!(
            "LIVE TCP /health via QUIC reverse tunnel: {}",
            buf2.replace('\r', "")
        );
        assert!(buf2.contains("200 OK") && buf2.ends_with("OK"));

        client_conn.close(quinn::VarInt::from_u32(0), b"done");
        client_ep.close(quinn::VarInt::from_u32(0), b"done");
        connector.stop();
        http_task.abort();
    }

    #[test]
    fn temp_key_file_writes_restrictive_mode_and_cleans_up_on_drop() {
        let key_body =
            "-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----\n";
        let path = {
            let file = TempKeyFile::write(key_body).expect("temp key file");
            let p = file.path().to_path_buf();
            assert_eq!(std::fs::read_to_string(&p).expect("read"), key_body);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&p).expect("meta").permissions().mode() & 0o777;
                assert_eq!(mode, 0o600);
            }
            p
        };
        assert!(!path.exists(), "temp key file must be removed on drop");
    }

    fn make_fake_elf64(with_interp: bool) -> Vec<u8> {
        let mut buf = vec![0u8; 64 + 56 * 2];
        buf[0..4].copy_from_slice(b"\x7fELF");
        buf[4] = 2; // ELFCLASS64
        buf[5] = 1; // ELFDATA2LSB
        buf[6] = 1; // EV_CURRENT
                    // e_phoff = 64
        buf[32..40].copy_from_slice(&64u64.to_le_bytes());
        // e_phentsize = 56
        buf[54..56].copy_from_slice(&56u16.to_le_bytes());
        // e_phnum = 2
        buf[56..58].copy_from_slice(&2u16.to_le_bytes());
        // phdr[0]: PT_LOAD (1)
        buf[64..68].copy_from_slice(&1u32.to_le_bytes());
        // phdr[1]: PT_INTERP (3) when with_interp else PT_LOAD (1)
        let second_type: u32 = if with_interp { ELF_PT_INTERP } else { 1 };
        buf[64 + 56..64 + 60].copy_from_slice(&second_type.to_le_bytes());
        buf
    }

    #[test]
    fn locate_relay_binary_prefers_env_then_bundled_then_cache() {
        let dir = tempfile::tempdir().expect("tempdir");
        let env_dir = dir.path().join("env");
        let resource_dir = dir.path().join("resources");
        let bundled_dir = resource_dir.join("se-relay-bin");
        let cache_root = dir.path().join("cache");
        let versioned_cache = versioned_relay_cache_dir(&cache_root, "0.15.79");
        std::fs::create_dir_all(&env_dir).unwrap();
        std::fs::create_dir_all(&bundled_dir).unwrap();
        std::fs::create_dir_all(&versioned_cache).unwrap();

        let static_elf = make_fake_elf64(false);
        let dynamic_elf = make_fake_elf64(true);
        let cached_bin = versioned_cache.join("se-relay-linux-x86_64");
        std::fs::write(&cached_bin, &static_elf).unwrap();
        // A dynamically linked ELF (with PT_INTERP) in bundled_dir must be ignored.
        std::fs::write(bundled_dir.join("se-relay-linux-x86_64"), &dynamic_elf).unwrap();

        let found_cache = locate_relay_binary_in(
            "x86_64",
            None,
            Some(&resource_dir),
            Some(&cache_root),
            "0.15.79",
            false,
        );
        assert_eq!(found_cache.as_deref(), Some(cached_bin.as_path()));

        // Valid static bundled ELF beats user cache.
        let bundled_bin = bundled_dir.join("se-relay-linux-x86_64");
        std::fs::write(&bundled_bin, &static_elf).unwrap();
        let found_bundled = locate_relay_binary_in(
            "x86_64",
            None,
            Some(&resource_dir),
            Some(&cache_root),
            "0.15.79",
            false,
        );
        assert_eq!(found_bundled.as_deref(), Some(bundled_bin.as_path()));

        // Explicit SE_RELAY_BIN_DIR override beats bundled resource.
        let env_bin = env_dir.join("se-relay-linux-x86_64");
        std::fs::write(&env_bin, &static_elf).unwrap();
        let found_env = locate_relay_binary_in(
            "x86_64",
            Some(&env_dir),
            Some(&resource_dir),
            Some(&cache_root),
            "0.15.79",
            false,
        );
        assert_eq!(found_env.as_deref(), Some(env_bin.as_path()));
    }

    #[test]
    fn parse_sha256_file_and_verify_relay_binary_bytes_enforce_static_elf_and_digest() {
        let payload = make_fake_elf64(false);
        let digest = hex::encode(Sha256::digest(&payload));
        let parsed = parse_sha256_file(&format!("{digest}  se-relay-linux-x86_64\n"))
            .expect("valid sha256 line");
        assert_eq!(parsed, digest);
        assert!(parse_sha256_file("not-a-hash").is_err());

        assert!(verify_relay_binary_bytes(&payload, &digest).is_ok());
        assert!(verify_relay_binary_bytes(&payload, &"0".repeat(64)).is_err());
        assert!(verify_relay_binary_bytes(b"<html>404</html>", &digest).is_err());
        assert!(verify_relay_binary_bytes(b"", &digest).is_err());

        // Dynamically linked ELF with PT_INTERP must be rejected even with matching digest.
        let dyn_payload = make_fake_elf64(true);
        let dyn_digest = hex::encode(Sha256::digest(&dyn_payload));
        let err = verify_relay_binary_bytes(&dyn_payload, &dyn_digest).unwrap_err();
        assert!(err.contains("PT_INTERP"), "unexpected error: {err}");
    }

    #[test]
    fn format_print_spki_error_includes_exit_code_and_stderr_summary() {
        let err = format_print_spki_error(&CommandOutput {
            stdout: String::new(),
            stderr:
                "bash: line 1: /root/.se-relay/se-relay: cannot execute: required file not found\n"
                    .to_string(),
            exit_status: 127,
        });
        assert!(err.contains("exit 127"), "{err}");
        assert!(err.contains("required file not found"), "{err}");
    }

    #[test]
    fn build_systemd_unit_sets_user_and_target_correctly() {
        let root_unit = build_systemd_unit("/root", None, false);
        assert!(root_unit.contains("WantedBy=multi-user.target"));
        assert!(!root_unit.contains("User="));

        let sudo_unit = build_systemd_unit("/home/hunk", Some("hunk"), false);
        assert!(sudo_unit.contains("User=hunk\n"));
        assert!(sudo_unit.contains("WantedBy=multi-user.target"));
        assert!(sudo_unit.contains("/home/hunk/.se-relay/se-relay"));

        let user_unit = build_systemd_unit("/home/hunk", None, true);
        assert!(!user_unit.contains("User="));
        assert!(user_unit.contains("WantedBy=default.target"));
    }

    #[test]
    fn ensure_linger_ready_accepts_yes_and_gives_actionable_error_on_no() {
        assert!(ensure_linger_ready("hunk", "yes\n").is_ok());
        assert!(ensure_linger_ready("hunk", "YES").is_ok());

        let err = ensure_linger_ready("hunk", "no").unwrap_err();
        assert!(err.contains("Linger=no"), "{err}");
        assert!(err.contains("sudo loginctl enable-linger hunk"), "{err}");

        let empty_err = ensure_linger_ready("hunk", "").unwrap_err();
        assert!(empty_err.contains("Linger=no"), "{empty_err}");
    }

    #[tokio::test]
    async fn download_and_verify_relay_binary_caches_verified_elf_and_rejects_tampered_or_missing()
    {
        use axum::{routing::get, Router};

        let valid_elf = make_fake_elf64(false);
        let valid_sha = hex::encode(Sha256::digest(&valid_elf));
        let sha_body_ok = format!("{valid_sha}  se-relay-linux-x86_64\n");
        let sha_body_bad = format!("{}  se-relay-linux-x86_64\n", "f".repeat(64));

        let valid_elf_good = valid_elf.clone();
        let valid_elf_tampered = valid_elf.clone();
        let app = Router::new()
            .route(
                "/good/se-relay-linux-x86_64",
                get(move || {
                    let body = valid_elf_good.clone();
                    async move { body }
                }),
            )
            .route(
                "/good/se-relay-linux-x86_64.sha256",
                get(move || {
                    let body = sha_body_ok.clone();
                    async move { body }
                }),
            )
            .route(
                "/tampered/se-relay-linux-x86_64",
                get(move || {
                    let body = valid_elf_tampered.clone();
                    async move { body }
                }),
            )
            .route(
                "/tampered/se-relay-linux-x86_64.sha256",
                get(move || {
                    let body = sha_body_bad.clone();
                    async move { body }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let cache = tempfile::tempdir().unwrap();
        let good_cache = cache.path().join("good");
        let saved =
            download_and_verify_relay_binary(&format!("http://{addr}/good"), "x86_64", &good_cache)
                .await
                .expect("verified download should succeed");
        assert_eq!(std::fs::read(&saved).unwrap(), valid_elf);
        assert!(good_cache.join("se-relay-linux-x86_64.sha256").is_file());

        let tampered_cache = cache.path().join("tampered");
        let err = download_and_verify_relay_binary(
            &format!("http://{addr}/tampered"),
            "x86_64",
            &tampered_cache,
        )
        .await;
        assert!(matches!(err, Err(DownloadError::Other(_))));
        assert!(!tampered_cache.join("se-relay-linux-x86_64").exists());

        let missing_cache = cache.path().join("missing");
        let missing = download_and_verify_relay_binary(
            &format!("http://{addr}/good"),
            "aarch64",
            &missing_cache,
        )
        .await;
        assert!(matches!(missing, Err(DownloadError::NotFound(_))));

        server.abort();
    }

    #[test]
    fn tauri_configs_bundle_se_relay_resources_and_placeholder_exists() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        assert!(
            manifest_dir.join("resources/se-relay/README.md").is_file(),
            "src-tauri/resources/se-relay/README.md must exist for clean checkouts"
        );
        for file in [
            "tauri.conf.json",
            "tauri.conf.prod.json",
            "tauri.conf.dev.json",
        ] {
            let raw = std::fs::read_to_string(manifest_dir.join(file))
                .unwrap_or_else(|e| panic!("read {file}: {e}"));
            let json: serde_json::Value =
                serde_json::from_str(&raw).unwrap_or_else(|e| panic!("parse {file}: {e}"));
            let mapped = json["bundle"]["resources"]["resources/se-relay/"]
                .as_str()
                .unwrap_or("");
            assert_eq!(
                mapped, "se-relay-bin/",
                "{file} must bundle resources/se-relay/ -> se-relay-bin/"
            );
        }
    }
}
