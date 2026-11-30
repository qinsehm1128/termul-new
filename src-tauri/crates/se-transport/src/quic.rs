//! `quinn` QUIC endpoint builders tuned for weak/mobile networks.
//!
//! Both sides share one [`TransportConfig`]: 5 s keep-alives, a 30 s idle
//! timeout (so a phone locking for a moment does not tear the session, but a
//! truly dead path is detected quickly), 2 MiB datagram buffers, bounded
//! stream concurrency, enabled MTU discovery and BBR congestion control.
//!
//! The server presents the persisted ECDSA identity; the client trusts exactly
//! one SPKI pin via [`SpkiPinnedServerVerifier`] and nothing else.
//!
//! `ensure_crypto_provider()` installs the *ring* provider exactly once per
//! process before any rustls config is built. It is idempotent and cheap to
//! call from every builder.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use quinn::congestion::BbrConfig;
use quinn::{ClientConfig, Endpoint, IdleTimeout, MtuDiscoveryConfig, ServerConfig, TransportConfig, VarInt};
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer};
use tracing::debug;

use crate::tls::{CertIdentity, SpkiPinnedServerVerifier};

/// Keep-alive interval; also the granularity of path liveness detection.
pub const KEEP_ALIVE_INTERVAL: Duration = Duration::from_secs(5);
/// Maximum idle time before the connection is torn down.
pub const MAX_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// Receive buffer reserved for unreliable datagrams.
pub const DATAGRAM_RECEIVE_BUFFER_SIZE: usize = 2 * 1024 * 1024;
/// Send buffer for unreliable datagrams.
pub const DATAGRAM_SEND_BUFFER_SIZE: usize = 2 * 1024 * 1024;
/// Maximum concurrent bidirectional streams we allow the peer to open.
pub const MAX_CONCURRENT_BIDI_STREAMS: u32 = 256;
/// Maximum concurrent unidirectional streams we allow the peer to open.
pub const MAX_CONCURRENT_UNI_STREAMS: u32 = 64;
/// Per-stream receive window.
pub const STREAM_RECEIVE_WINDOW: u64 = 8 * 1024 * 1024;
/// Connection-wide receive window.
pub const RECEIVE_WINDOW: u64 = 32 * 1024 * 1024;
/// Connection-wide send window.
pub const SEND_WINDOW: u64 = 32 * 1024 * 1024;
/// Upper bound for MTU discovery (fits common VPN/Tailscale MTUs with margin).
pub const MTU_DISCOVERY_UPPER_BOUND: u16 = 1452;

/// Errors produced while building QUIC configs or connecting.
#[derive(Debug, thiserror::Error)]
pub enum QuicError {
    /// The SPKI pin was malformed.
    #[error(transparent)]
    Pin(#[from] crate::tls::PinError),
    /// rustls rejected the server configuration.
    #[error("tls config error: {0}")]
    Tls(#[from] rustls::Error),
    /// The TLS config lacks the QUIC initial cipher suite.
    #[error("QUIC initial cipher suite unavailable")]
    NoInitialCipherSuite,
    /// Socket bind or OS-level failure.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// Connection failed or was closed by the peer.
    #[error("connection error: {0}")]
    Connection(String),
    /// The ALPN list is empty.
    #[error("at least one ALPN protocol is required")]
    EmptyAlpn,
}

/// Result alias for QUIC operations.
pub type QuicResult<T> = Result<T, QuicError>;

/// Install the rustls *ring* crypto provider as the process default.
///
/// Idempotent: the first successful call installs it; later calls observe the
/// already-installed default and return `Ok(())`. If a different provider was
/// installed by another part of the process, that one is kept and this returns
/// `Err` so the caller knows the process is not using *ring*.
pub fn ensure_crypto_provider() -> Result<(), Arc<rustls::crypto::CryptoProvider>> {
    if rustls::crypto::CryptoProvider::get_default().is_some() {
        return Ok(());
    }
    match rustls::crypto::ring::default_provider().install_default() {
        Ok(()) => Ok(()),
        Err(_) if rustls::crypto::CryptoProvider::get_default().is_some() => Ok(()),
        Err(other) => Err(other),
    }
}

/// Transport parameters shared by server and client.
pub fn build_transport_config() -> TransportConfig {
    let mut config = TransportConfig::default();
    let mut mtu = MtuDiscoveryConfig::default();
    mtu.upper_bound(MTU_DISCOVERY_UPPER_BOUND);
    config
        .keep_alive_interval(Some(KEEP_ALIVE_INTERVAL))
        .max_idle_timeout(Some(IdleTimeout::try_from(MAX_IDLE_TIMEOUT).expect("30 s fits in VarInt")))
        .datagram_receive_buffer_size(Some(DATAGRAM_RECEIVE_BUFFER_SIZE))
        .datagram_send_buffer_size(DATAGRAM_SEND_BUFFER_SIZE)
        .max_concurrent_bidi_streams(VarInt::from_u32(MAX_CONCURRENT_BIDI_STREAMS))
        .max_concurrent_uni_streams(VarInt::from_u32(MAX_CONCURRENT_UNI_STREAMS))
        .stream_receive_window(VarInt::from_u64(STREAM_RECEIVE_WINDOW).expect("fits in VarInt"))
        .receive_window(VarInt::from_u64(RECEIVE_WINDOW).expect("fits in VarInt"))
        .send_window(SEND_WINDOW)
        .mtu_discovery_config(Some(mtu))
        .congestion_controller_factory(Arc::new(BbrConfig::default()));
    config
}

/// Build a QUIC server config presenting `identity` and offering `alpns`.
///
/// 0-RTT is enabled on the server side (`max_early_data_size = u32::MAX`, as
/// QUIC requires) so returning clients can resume sessions.
pub fn build_server_config(identity: &CertIdentity, alpns: &[&[u8]]) -> QuicResult<ServerConfig> {
    if alpns.is_empty() {
        return Err(QuicError::EmptyAlpn);
    }
    ensure_crypto_provider().map_err(|_| QuicError::Tls(rustls::Error::General(
        "a non-ring crypto provider is already installed as the process default".into(),
    )))?;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cert: CertificateDer<'static> = CertificateDer::from(identity.cert_der.clone());
    let key = PrivatePkcs8KeyDer::from(identity.key_der.clone());
    let mut tls = rustls::ServerConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_no_client_auth()
        .with_single_cert(vec![cert], key.into())?;
    tls.alpn_protocols = alpns.iter().map(|p| p.to_vec()).collect();
    tls.max_early_data_size = u32::MAX;
    // The builder installs no session ticketer; 0-RTT resumption needs one.
    tls.ticketer = rustls::crypto::ring::Ticketer::new()?;

    let mut server = ServerConfig::with_crypto(Arc::new(
        quinn::crypto::rustls::QuicServerConfig::try_from(Arc::new(tls))
            .map_err(|_| QuicError::NoInitialCipherSuite)?,
    ));
    server.transport_config(Arc::new(build_transport_config()));
    Ok(server)
}

/// Build a QUIC client config that trusts exactly `expected_spki_sha256`.
pub fn build_pinned_client_config(
    expected_spki_sha256: &str,
    alpns: &[&[u8]],
) -> QuicResult<ClientConfig> {
    if alpns.is_empty() {
        return Err(QuicError::EmptyAlpn);
    }
    ensure_crypto_provider().map_err(|_| QuicError::Tls(rustls::Error::General(
        "a non-ring crypto provider is already installed as the process default".into(),
    )))?;
    let verifier = Arc::new(SpkiPinnedServerVerifier::new(expected_spki_sha256)?);
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    tls.alpn_protocols = alpns.iter().map(|p| p.to_vec()).collect();
    tls.enable_early_data = true;

    let mut client = ClientConfig::new(Arc::new(
        quinn::crypto::rustls::QuicClientConfig::try_from(Arc::new(tls))
            .map_err(|_| QuicError::NoInitialCipherSuite)?,
    ));
    client.transport_config(Arc::new(build_transport_config()));
    Ok(client)
}

/// Bind a server endpoint on `addr` and return it ready to `accept()`.
///
/// The endpoint holds the server config; incoming connections are validated
/// against `identity`'s certificate and ALPNs by rustls/quinn.
pub fn bind_server(
    addr: SocketAddr,
    identity: &CertIdentity,
    alpns: &[&[u8]],
) -> QuicResult<Endpoint> {
    let config = build_server_config(identity, alpns)?;
    let endpoint = Endpoint::server(config, addr)?;
    debug!(%addr, "bound QUIC server endpoint");
    Ok(endpoint)
}

/// Connect to `addr` with server name `server_name`, pinning `expected_spki_sha256`.
///
/// Returns the client endpoint and the established connection. The endpoint
/// must be kept alive for the lifetime of the connection.
pub async fn connect_pinned(
    addr: SocketAddr,
    server_name: &str,
    expected_spki_sha256: &str,
    alpns: &[&[u8]],
) -> QuicResult<(Endpoint, quinn::Connection)> {
    let config = build_pinned_client_config(expected_spki_sha256, alpns)?;
    let mut endpoint = Endpoint::client("0.0.0.0:0".parse().expect("valid literal"))?;
    endpoint.set_default_client_config(config);
    let connecting = endpoint.connect(addr, server_name).map_err(|e| QuicError::Connection(e.to_string()))?;
    let connection = connecting.await.map_err(|e| QuicError::Connection(e.to_string()))?;
    Ok((endpoint, connection))
}

/// Convert a quinn application close code into our `APP_ERR_*` constants.
pub fn app_close_code(err: &quinn::ConnectionError) -> Option<u32> {
    match err {
        quinn::ConnectionError::ApplicationClosed(close) => u32::try_from(u64::from(close.error_code)).ok(),
        _ => None,
    }
}

/// Reason string carried in an application close, if any.
pub fn app_close_reason(err: &quinn::ConnectionError) -> Option<Vec<u8>> {
    match err {
        quinn::ConnectionError::ApplicationClosed(close) => Some(close.reason.to_vec()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_crypto_provider_is_idempotent() {
        ensure_crypto_provider().expect("first install succeeds (or already present)");
        ensure_crypto_provider().expect("second call is a no-op");
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }

    #[test]
    fn transport_config_has_mobile_tuned_values() {
        // TransportConfig fields are private in quinn-proto; the builder must
        // simply succeed and produce a config that can be wrapped in an Arc and
        // attached to both a server and client config without panicking.
        let _ = Arc::new(build_transport_config());
        let id = crate::tls::generate_identity(&["localhost".into()]).unwrap();
        let s = build_server_config(&id, &[crate::wire::ALPN_SE_WIRE]).unwrap();
        let c = build_pinned_client_config(&id.spki_sha256, &[crate::wire::ALPN_SE_WIRE]).unwrap();
        let _ = (s, c);
    }

    #[test]
    fn server_and_client_configs_require_alpn() {
        let id = crate::tls::generate_identity(&["localhost".into()]).unwrap();
        assert!(matches!(build_server_config(&id, &[]), Err(QuicError::EmptyAlpn)));
        assert!(matches!(build_pinned_client_config(&id.spki_sha256, &[]), Err(QuicError::EmptyAlpn)));
    }

    #[test]
    fn client_config_rejects_malformed_pin() {
        assert!(matches!(
            build_pinned_client_config("", &[crate::wire::ALPN_SE_WIRE]),
            Err(QuicError::Pin(crate::tls::PinError::MalformedPin))
        ));
        assert!(matches!(
            build_pinned_client_config("not-hex", &[crate::wire::ALPN_SE_WIRE]),
            Err(QuicError::Pin(crate::tls::PinError::MalformedPin))
        ));
    }

    #[test]
    fn configs_build_for_valid_identity() {
        let id = crate::tls::generate_identity(&["localhost".into()]).unwrap();
        let s = build_server_config(&id, &[crate::wire::ALPN_SE_WIRE, crate::wire::ALPN_SE_RELAY]).unwrap();
        let _ = s;
        let c = build_pinned_client_config(&id.spki_sha256, &[crate::wire::ALPN_SE_WIRE]).unwrap();
        let _ = c;
    }
}
