//! Configuration loading, validation, and CLI parsing for `se-relay`.
//!
//! The relay reads a small JSON document (or falls back to sensible defaults)
//! describing where to listen, which shared secret hosts must present, and
//! where to persist the TLS identity used to pin clients.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use serde::Deserialize;

/// Default listen port when the config does not pick one.
pub const DEFAULT_PORT: u16 = 8443;

/// The DNS label baked into a freshly generated certificate when the config
/// does not supply any SAN names.
const DEFAULT_SAN: &str = "localhost";

/// Runtime configuration for a single relay process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayConfig {
    /// Address both the QUIC (UDP) and TCP listeners bind to.
    pub listen_addr: SocketAddr,
    /// Shared 256-bit secret a host must present to register.
    pub relay_secret: String,
    /// Directory holding the persisted `cert.der` / `key.der` / `spki.txt`.
    pub cert_dir: PathBuf,
    /// Subject alternative names baked into a freshly generated certificate.
    pub san_names: Vec<String>,
    /// Optional secondary UDP port for a stateless STUN-style observer.
    ///
    /// When set, a tiny responder echoes `[0x53,0x54,0x55,0x4E][addr_utf8]`
    /// so a peer can compare its public mapping from two source ports and
    /// detect symmetric NAT. Off (`None`) unless configured.
    pub observe_port: Option<u16>,
}

impl RelayConfig {
    /// Parse and validate a JSON config document.
    ///
    /// `require_secret` is `false` for `--print-spki`, which only needs the
    /// certificate directory and SAN names, not a usable relay secret.
    pub fn from_json_str(text: &str, require_secret: bool) -> ConfigResult<Self> {
        let raw: RawConfig = serde_json::from_str(text)?;
        Self::from_raw(raw, require_secret)
    }

    /// Read a config file from disk and validate it.
    pub fn load(path: impl AsRef<Path>, require_secret: bool) -> ConfigResult<Self> {
        let path = path.as_ref();
        let text = std::fs::read_to_string(path).map_err(|source| ConfigError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        Self::from_json_str(&text, require_secret)
    }

    fn from_raw(raw: RawConfig, require_secret: bool) -> ConfigResult<Self> {
        let listen_addr = match raw.listen_addr.as_deref() {
            Some(value) if !value.trim().is_empty() => {
                value.parse::<SocketAddr>().map_err(|_| {
                    ConfigError::InvalidListenAddr(value.to_string())
                })?
            }
            _ => SocketAddr::from(([0, 0, 0, 0], DEFAULT_PORT)),
        };

        let cert_dir = match raw.cert_dir {
            Some(value) if !value.trim().is_empty() => PathBuf::from(value),
            _ => default_state_dir(),
        };

        let san_names = if raw.san_names.is_empty() {
            vec![DEFAULT_SAN.to_string()]
        } else {
            raw.san_names
        };

        if require_secret && raw.relay_secret.trim().is_empty() {
            return Err(ConfigError::EmptySecret);
        }

        Ok(RelayConfig {
            listen_addr,
            relay_secret: raw.relay_secret,
            cert_dir,
            san_names,
            observe_port: raw.observe_port,
        })
    }
}

/// A parsed command-line intent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliCommand {
    /// `--version`: print the version and exit.
    Version,
    /// `--help`: print usage and exit.
    Help,
    /// `--print-spki`: load/generate the identity, print its SPKI, and exit.
    PrintSpki { config_path: Option<PathBuf> },
    /// Run the relay until a shutdown signal arrives.
    Run { config_path: Option<PathBuf> },
}

/// Errors from config loading, validation, and CLI parsing.
#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("cannot read config file {path}: {source}")]
    Io {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("invalid config JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid listen_addr {0}")]
    InvalidListenAddr(String),
    #[error("relay_secret must not be empty")]
    EmptySecret,
    #[error("usage: {0}")]
    Usage(String),
}

/// Convenience alias for config operations.
pub type ConfigResult<T> = Result<T, ConfigError>;

#[derive(Debug, Deserialize)]
struct RawConfig {
    #[serde(default)]
    listen_addr: Option<String>,
    #[serde(default)]
    relay_secret: String,
    #[serde(default)]
    cert_dir: Option<String>,
    #[serde(default)]
    san_names: Vec<String>,
    #[serde(default)]
    observe_port: Option<u16>,
}

/// Parse the process argument vector (excluding the program name).
///
/// Recognised flags:
/// * `--version` / `-V`
/// * `--help` / `-h`
/// * `--print-spki`
/// * `--config <path>` or `--config=<path>`
pub fn parse_args<I>(args: I) -> ConfigResult<CliCommand>
where
    I: IntoIterator<Item = String>,
{
    let mut config_path: Option<PathBuf> = None;
    let mut print_spki = false;
    let mut version = false;
    let mut help = false;

    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--version" | "-V" => version = true,
            "--help" | "-h" => help = true,
            "--print-spki" => print_spki = true,
            "--config" => {
                let path = iter
                    .next()
                    .ok_or_else(|| ConfigError::Usage("--config requires a path".into()))?;
                config_path = Some(PathBuf::from(path));
            }
            _ if arg.starts_with("--config=") => {
                let path = &arg["--config=".len()..];
                if path.is_empty() {
                    return Err(ConfigError::Usage("--config requires a path".into()));
                }
                config_path = Some(PathBuf::from(path));
            }
            other => {
                return Err(ConfigError::Usage(format!("unknown argument: {other}")));
            }
        }
    }

    // Precedence: informational flags win over running the relay.
    if version {
        return Ok(CliCommand::Version);
    }
    if help {
        return Ok(CliCommand::Help);
    }
    if print_spki {
        return Ok(CliCommand::PrintSpki { config_path });
    }
    Ok(CliCommand::Run { config_path })
}

/// Resolve the configuration for `Run`, requiring a usable relay secret.
///
/// Without `--config` the default `~/.se-relay/config.json` is used if present.
pub fn load_for_run(config_path: Option<PathBuf>) -> ConfigResult<RelayConfig> {
    match config_path {
        Some(path) => RelayConfig::load(path, true),
        None => {
            let default = default_config_path();
            if default.exists() {
                RelayConfig::load(default, true)
            } else {
                Err(ConfigError::Usage(format!(
                    "no config given; pass --config <path> (default {} not found)",
                    default.display()
                )))
            }
        }
    }
}

/// Resolve the configuration for `--print-spki`, which needs no relay secret.
pub fn load_for_print_spki(config_path: Option<PathBuf>) -> ConfigResult<RelayConfig> {
    match config_path {
        Some(path) => RelayConfig::load(path, false),
        None => Ok(RelayConfig {
            listen_addr: SocketAddr::from(([0, 0, 0, 0], DEFAULT_PORT)),
            relay_secret: String::new(),
            cert_dir: default_state_dir(),
            san_names: vec![DEFAULT_SAN.to_string()],
            observe_port: None,
        }),
    }
}

/// The per-user state directory (`~/.se-relay`, or `./.se-relay` without HOME).
fn default_state_dir() -> PathBuf {
    match std::env::var_os("HOME") {
        Some(home) => PathBuf::from(home).join(".se-relay"),
        None => PathBuf::from(".se-relay"),
    }
}

/// The default config file path (`<state-dir>/config.json`).
fn default_config_path() -> PathBuf {
    default_state_dir().join("config.json")
}

#[cfg(test)]
mod unit {
    use super::*;

    #[test]
    fn parses_version_flag() {
        assert_eq!(
            parse_args(vec!["--version".to_string()]).unwrap(),
            CliCommand::Version
        );
        assert_eq!(
            parse_args(vec!["-V".to_string()]).unwrap(),
            CliCommand::Version
        );
    }

    #[test]
    fn parses_config_with_space_and_equals() {
        assert_eq!(
            parse_args(vec!["--config".into(), "cfg.json".into()]).unwrap(),
            CliCommand::Run {
                config_path: Some(PathBuf::from("cfg.json")),
            }
        );
        assert_eq!(
            parse_args(vec!["--config=cfg.json".into()]).unwrap(),
            CliCommand::Run {
                config_path: Some(PathBuf::from("cfg.json")),
            }
        );
    }

    #[test]
    fn parses_print_spki_with_config() {
        assert_eq!(
            parse_args(vec!["--print-spki".into()]).unwrap(),
            CliCommand::PrintSpki { config_path: None }
        );
        assert_eq!(
            parse_args(vec!["--print-spki".into(), "--config".into(), "c.json".into()]).unwrap(),
            CliCommand::PrintSpki {
                config_path: Some(PathBuf::from("c.json")),
            }
        );
    }

    #[test]
    fn rejects_unknown_argument_and_missing_config_value() {
        assert!(matches!(
            parse_args(vec!["--bogus".into()]),
            Err(ConfigError::Usage(_))
        ));
        assert!(matches!(
            parse_args(vec!["--config".into()]),
            Err(ConfigError::Usage(_))
        ));
        assert!(matches!(
            parse_args(vec!["--config=".into()]),
            Err(ConfigError::Usage(_))
        ));
    }

    #[test]
    fn parses_and_validates_json() {
        let cfg = RelayConfig::from_json_str(
            r#"{
                "listen_addr": "127.0.0.1:9000",
                "relay_secret": "s3cret",
                "cert_dir": "/tmp/certs",
                "san_names": ["relay.example.com"]
            }"#,
            true,
        )
        .unwrap();
        assert_eq!(cfg.listen_addr, "127.0.0.1:9000".parse().unwrap());
        assert_eq!(cfg.relay_secret, "s3cret");
        assert_eq!(cfg.cert_dir, PathBuf::from("/tmp/certs"));
        assert_eq!(cfg.san_names, vec!["relay.example.com".to_string()]);
    }

    #[test]
    fn defaults_fill_in_omitted_fields() {
        let cfg = RelayConfig::from_json_str(
            r#"{"relay_secret": "s3cret"}"#,
            true,
        )
        .unwrap();
        assert_eq!(cfg.listen_addr.port(), DEFAULT_PORT);
        assert_eq!(cfg.san_names, vec!["localhost".to_string()]);
        assert!(!cfg.cert_dir.as_os_str().is_empty());
    }

    #[test]
    fn rejects_empty_secret_when_required() {
        assert!(matches!(
            RelayConfig::from_json_str(r#"{"relay_secret": "  "}"#, true),
            Err(ConfigError::EmptySecret)
        ));
        // Allowed for --print-spki.
        assert!(RelayConfig::from_json_str(r#"{"relay_secret": ""}"#, false).is_ok());
    }

    #[test]
    fn rejects_invalid_listen_addr() {
        assert!(matches!(
            RelayConfig::from_json_str(r#"{"listen_addr": "nope", "relay_secret": "x"}"#, true),
            Err(ConfigError::InvalidListenAddr(_))
        ));
    }
}
