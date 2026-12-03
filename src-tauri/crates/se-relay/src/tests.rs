//! Integration tests for `se-relay`.
//!
//! Each test spins up a real relay on `127.0.0.1:0` (so TCP and QUIC share the
//! same OS-assigned port) and simulates the host side over real QUIC. The
//! assertions pin the wire contract the rest of the system depends on: the
//! `RelayClientStream`/`RelayTcpStream` channel framing and the relay datagram
//! envelope.

use std::net::SocketAddr;
use std::time::Duration;

use quinn::{Connection, Endpoint};
use se_transport::{
    connect_pinned, encode_datagram, read_channel_header, read_frame, read_frame_for, write_frame,
    write_channel_header, ChannelKind, DatagramKind, Frame, FrameType, ALPN_SE_RELAY, ALPN_SE_WIRE,
    APP_ERR_AUTH_FAILED,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::config::RelayConfig;
use crate::server::{start, RunningRelay};

/// Generous upper bound for any single awaited step in a test.
const STEP: Duration = Duration::from_secs(20);

/// A relay bound to a temporary cert directory; the `TempDir` keeps the cert
/// files on disk for the lifetime of the test.
struct Fixture {
    relay: RunningRelay,
    _dir: tempfile::TempDir,
}

async fn start_relay(secret: &str) -> Fixture {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("se_relay=debug")),
        )
        .try_init();
    let dir = tempfile::tempdir().expect("temp dir");
    let config = RelayConfig {
        listen_addr: "127.0.0.1:0".parse().expect("loopback addr"),
        relay_secret: secret.to_string(),
        cert_dir: dir.path().to_path_buf(),
        san_names: vec!["localhost".to_string()],
    };
    let relay = start(config).await.expect("relay starts");
    Fixture { relay, _dir: dir }
}

/// Dial the relay as a host (`se-relay/1`), pinning the relay's SPKI.
async fn connect_host(relay: &RunningRelay) -> (Endpoint, Connection) {
    connect_pinned(
        relay.addr,
        "localhost",
        &relay.spki_sha256,
        &[ALPN_SE_RELAY],
    )
    .await
    .expect("host connects to relay")
}

/// Dial the relay as a client (`se-wire/1`), pinning the relay's SPKI.
async fn connect_client(relay: &RunningRelay) -> (Endpoint, Connection) {
    connect_pinned(
        relay.addr,
        "localhost",
        &relay.spki_sha256,
        &[ALPN_SE_WIRE],
    )
    .await
    .expect("client connects to relay")
}

/// Register and immediately read the response, leaving the register stream idle.
async fn register(conn: &Connection, secret: &str) -> serde_json::Value {
    let (mut tx, mut rx) = conn.open_bi().await.expect("open register stream");
    write_channel_header(&mut tx, ChannelKind::RelayRegister)
        .await
        .expect("write register header");
    let request = serde_json::json!({
        "type": "register",
        "secret": secret,
        "hostId": "host-1",
        "version": "test",
    });
    write_frame(&mut tx, &Frame::text(serde_json::to_vec(&request).unwrap()))
        .await
        .expect("write register frame");
    tx.flush().await.expect("flush register");
    let response = read_frame(&mut rx, 64 * 1024).await.expect("read register reply");
    serde_json::from_slice(&response.payload).expect("register reply is JSON")
}

// ----------------------------------------------------------------------------
// 1. Host registration
// ----------------------------------------------------------------------------
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_registration_rejects_wrong_secret() {
    let fixture = start_relay("correct-secret").await;

    let (endpoint, conn) = connect_host(&fixture.relay).await;
    let reply = register(&conn, "wrong-secret").await;

    assert_eq!(reply["type"], "register_err");
    assert_eq!(reply["code"], "UNAUTHORIZED");

    let error = timeout(STEP, conn.closed())
        .await
        .expect("relay closes after auth failure");
    assert_eq!(
        se_transport::quic::app_close_code(&error),
        Some(APP_ERR_AUTH_FAILED),
        "connection must close with APP_ERR_AUTH_FAILED, got: {error}"
    );

    drop(endpoint);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_registration_accepts_valid_secret_and_answers_ping() {
    let fixture = start_relay("correct-secret").await;

    let (endpoint, conn) = connect_host(&fixture.relay).await;
    let (mut tx, mut rx) = conn.open_bi().await.expect("open register stream");
    write_channel_header(&mut tx, ChannelKind::RelayRegister)
        .await
        .expect("write register header");
    let request = serde_json::json!({
        "type": "register",
        "secret": "correct-secret",
        "hostId": "host-1",
        "version": "test",
    });
    write_frame(&mut tx, &Frame::text(serde_json::to_vec(&request).unwrap()))
        .await
        .expect("write register frame");
    tx.flush().await.expect("flush register");

    let reply: serde_json::Value = serde_json::from_slice(
        &read_frame(&mut rx, 64 * 1024)
            .await
            .expect("read register reply")
            .payload,
    )
    .expect("register reply is JSON");
    assert_eq!(reply["type"], "register_ok");
    assert!(reply["relayVersion"].is_string());
    assert_eq!(
        reply["spkiSha256"].as_str(),
        Some(fixture.relay.spki_sha256.as_str())
    );

    // Ping/Pong on the register stream.
    let nonce = [0xA5u8, 0x5A, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06];
    write_frame(&mut tx, &Frame::ping(nonce))
        .await
        .expect("write ping");
    tx.flush().await.expect("flush ping");
    let pong = read_frame(&mut rx, 64 * 1024).await.expect("read pong");
    assert_eq!(pong.frame_type, FrameType::Pong);
    assert_eq!(pong.ping_nonce(), Some(nonce));

    drop(endpoint);
}

// ----------------------------------------------------------------------------
// 2. Client QUIC stream end-to-end echo (RelayClientStream 0x11 framing)
// ----------------------------------------------------------------------------
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_stream_echoes_through_relay() {
    let fixture = start_relay("s3cret").await;

    let (host_endpoint, host_conn) = connect_host(&fixture.relay).await;
    let reply = register(&host_conn, "s3cret").await;
    assert_eq!(reply["type"], "register_ok");

    // Simulated host: accept the relay-opened stream, verify the 0x11 framing,
    // preserve the inner se-wire header, echo the frame, then finish. Keep a
    // host-side connection handle alive for the whole test: quinn's
    // implicit_close-on-last-handle would otherwise tear the host connection
    // down as soon as this task returns, racing the echo away from the client.
    let host_conn_for_task = host_conn.clone();
    let host = tokio::spawn(async move {
        let (mut h_tx, mut h_rx) = host_conn_for_task
            .accept_bi()
            .await
            .expect("host accepts relay stream");
        let mut relay_header = [0u8; 11];
        h_rx.read_exact(&mut relay_header)
            .await
            .expect("read relay stream header");
        assert_eq!(
            relay_header[..3],
            [0x53u8, 0x01, 0x11],
            "RelayClientStream framing"
        );
        let client_id = u64::from_be_bytes(relay_header[3..11].try_into().unwrap());
        assert!(client_id >= 1, "client ids are monotonic and start at 1");

        let kind = read_channel_header(&mut h_rx)
            .await
            .expect("inner channel header");
        assert_eq!(kind, ChannelKind::HttpRpc, "inner se-wire header preserved");
        let frame = read_frame_for(&mut h_rx, kind)
            .await
            .expect("read request frame");

        write_frame(&mut h_tx, &frame).await.expect("echo frame");
        h_tx.flush().await.expect("flush echo");
        h_tx.finish().expect("finish echo");
        client_id
    });

    let (_client_endpoint, client_conn) = connect_client(&fixture.relay).await;
    let (mut c_tx, mut c_rx) = client_conn.open_bi().await.expect("open client stream");
    write_channel_header(&mut c_tx, ChannelKind::HttpRpc)
        .await
        .expect("write client header");
    let payload = bytes::Bytes::from_static(b"hello-via-relay");
    write_frame(&mut c_tx, &Frame::binary(payload.clone()))
        .await
        .expect("write request frame");
    c_tx.flush().await.expect("flush request");

    let echoed = timeout(STEP, read_frame_for(&mut c_rx, ChannelKind::HttpRpc))
        .await
        .expect("echo within timeout")
        .expect("read echoed frame");
    assert_eq!(echoed.frame_type, FrameType::Binary);
    assert_eq!(echoed.payload, payload);

    let client_id = timeout(STEP, host).await.expect("host task done").unwrap();
    assert!(client_id >= 1);

    let _ = c_tx.finish();
    drop(host_endpoint);
}

// ----------------------------------------------------------------------------
// 3. Client <-> Host unreliable datagram round-trip (RelayEnvelope 0x12)
// ----------------------------------------------------------------------------
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_datagram_round_trips_through_relay() {
    let fixture = start_relay("s3cret").await;

    let (host_endpoint, host_conn) = connect_host(&fixture.relay).await;
    let reply = register(&host_conn, "s3cret").await;
    assert_eq!(reply["type"], "register_ok");

    // Keep a host-side connection handle alive for the whole test (see the
    // stream test): dropping the last handle implicitly closes the host
    // connection and would race the echoed datagram away from the client.
    let host_conn_for_task = host_conn.clone();
    let host = tokio::spawn(async move {
        let datagram = timeout(STEP, host_conn_for_task.read_datagram())
            .await
            .expect("host receives datagram")
            .expect("read datagram ok");
        assert_eq!(datagram[0], 0x12, "RelayEnvelope framing");
        let (client_id, inner) = se_transport::decode_relay_datagram(datagram.as_ref())
            .expect("valid relay envelope");
        assert!(client_id >= 1);
        let inner = inner.to_vec();
        let echo = se_transport::encode_relay_datagram(client_id, &inner);
        host_conn_for_task
            .send_datagram(echo)
            .expect("host echoes datagram");
        inner
    });

    let (_client_endpoint, client_conn) = connect_client(&fixture.relay).await;
    let inner = encode_datagram(DatagramKind::DesktopPointer, 7, b"pointer");
    let max = client_conn
        .max_datagram_size()
        .expect("datagrams negotiated with relay");
    assert!(inner.len() <= max, "test datagram must fit the send limit");
    client_conn
        .send_datagram(inner.clone())
        .expect("client sends datagram");

    let received = timeout(STEP, client_conn.read_datagram())
        .await
        .expect("client receives echo")
        .expect("read echo ok");
    assert_eq!(received.as_ref(), inner.as_ref());

    let host_saw = timeout(STEP, host).await.expect("host task done").unwrap();
    assert_eq!(host_saw, inner.as_ref());

    drop(host_endpoint);
}

// ----------------------------------------------------------------------------
// 4. TCP /relay-status health JSON
// ----------------------------------------------------------------------------
async fn raw_tcp_request(addr: SocketAddr, request: &str) -> String {
    let mut stream = TcpStream::connect(addr).await.expect("tcp connect");
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write request");
    stream.flush().await.expect("flush request");
    let mut response = Vec::new();
    stream
        .read_to_end(&mut response)
        .await
        .expect("read response");
    String::from_utf8_lossy(&response).into_owned()
}

async fn relay_status(addr: SocketAddr) -> serde_json::Value {
    let raw = raw_tcp_request(
        addr,
        "GET /relay-status HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(raw.starts_with("HTTP/1.1 200 OK"), "got: {raw}");
    let body = raw
        .split_once("\r\n\r\n")
        .map(|(_, body)| body)
        .unwrap_or_default();
    serde_json::from_str(body).expect("status body is JSON")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tcp_relay_status_tracks_host_connection() {
    let fixture = start_relay("s3cret").await;

    let offline = relay_status(fixture.relay.addr).await;
    assert_eq!(offline["ok"], true);
    assert_eq!(offline["hostConnected"], false);
    assert_eq!(
        offline["quicPort"].as_u64(),
        Some(u64::from(fixture.relay.quic_port))
    );

    let (host_endpoint, host_conn) = connect_host(&fixture.relay).await;
    let reply = register(&host_conn, "s3cret").await;
    assert_eq!(reply["type"], "register_ok");

    let online = relay_status(fixture.relay.addr).await;
    assert_eq!(online["hostConnected"], true);
    assert_eq!(
        online["spkiSha256"].as_str(),
        Some(fixture.relay.spki_sha256.as_str())
    );

    drop(host_endpoint);
}

// ----------------------------------------------------------------------------
// 5. TCP HTTP fallback: 503 offline, proxied through RelayTcpStream 0x12 online
// ----------------------------------------------------------------------------
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tcp_fallback_is_503_offline_and_proxied_online() {
    let fixture = start_relay("s3cret").await;

    // Offline: no host registered yet.
    let offline = raw_tcp_request(
        fixture.relay.addr,
        "GET /health HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(
        offline.starts_with("HTTP/1.1 503 Service Unavailable"),
        "got: {offline}"
    );
    assert!(offline.contains("se-relay host offline"), "got: {offline}");

    // Register a host that answers a single proxied request.
    let (host_endpoint, host_conn) = connect_host(&fixture.relay).await;
    let reply = register(&host_conn, "s3cret").await;
    assert_eq!(reply["type"], "register_ok");

    // Keep a host-side connection handle alive for the whole test (see the
    // stream test): dropping the last handle would implicitly close the host
    // connection and race the proxied response away from the TCP client.
    let host_conn_for_task = host_conn.clone();
    let host = tokio::spawn(async move {
        let (mut h_tx, mut h_rx) = host_conn_for_task
            .accept_bi()
            .await
            .expect("host accepts tcp relay stream");
        let mut relay_header = [0u8; 3];
        h_rx.read_exact(&mut relay_header)
            .await
            .expect("read tcp relay header");
        assert_eq!(
            relay_header,
            [0x53u8, 0x01, 0x12],
            "RelayTcpStream framing"
        );

        // Read the HTTP request up to the end of its headers.
        let mut request = Vec::new();
        loop {
            let mut chunk = [0u8; 256];
            let read = h_rx.read(&mut chunk).await.expect("read request bytes");
            let Some(read) = read else {
                break;
            };
            request.extend_from_slice(&chunk[..read]);
            if request.windows(4).any(|window| window == b"\r\n\r\n") {
                break;
            }
        }
        assert!(
            String::from_utf8_lossy(&request).starts_with("GET /health "),
            "proxied request line must be preserved"
        );

        let response = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 6\r\nConnection: close\r\n\r\nonline";
        h_tx.write_all(response.as_bytes())
            .await
            .expect("write host response");
        h_tx.flush().await.expect("flush host response");
        h_tx.finish().expect("finish host response");
    });

    let online = raw_tcp_request(
        fixture.relay.addr,
        "GET /health HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert!(online.starts_with("HTTP/1.1 200 OK"), "got: {online}");
    assert!(online.contains("online"), "got: {online}");

    timeout(STEP, host).await.expect("host task done").unwrap();
    drop(host_endpoint);
}

// ----------------------------------------------------------------------------
// 6. Desktop IDR keyframe uni-stream forwarding (0x13 → 0x06)
// ----------------------------------------------------------------------------
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_keyframe_uni_stream_is_forwarded_to_client() {
    let fixture = start_relay("s3cret").await;

    let (host_endpoint, host_conn) = connect_host(&fixture.relay).await;
    let reply = register(&host_conn, "s3cret").await;
    assert_eq!(reply["type"], "register_ok");

    let (_client_endpoint, client_conn) = connect_client(&fixture.relay).await;

    // The host learns its relay-assigned client id from the relay envelope on
    // the pointer datagram, exactly as the production reverse connector does.
    let pointer = encode_datagram(DatagramKind::DesktopPointer, 0, b"pointer");
    let max = client_conn.max_datagram_size().expect("datagrams negotiated");
    assert!(pointer.len() <= max);
    client_conn
        .send_datagram(pointer)
        .expect("client sends pointer datagram");

    let host_conn_for_task = host_conn.clone();
    let host = tokio::spawn(async move {
        let datagram = timeout(STEP, host_conn_for_task.read_datagram())
            .await
            .expect("host receives datagram")
            .expect("read datagram ok");
        let (client_id, _inner) =
            se_transport::decode_relay_datagram(datagram.as_ref()).expect("relay envelope");

        let payload = b"idr-keyframe-payload".to_vec();
        let mut send = host_conn_for_task
            .open_uni()
            .await
            .expect("host opens keyframe uni-stream");
        let body = se_transport::encode_relay_desktop_keyframe_uni(client_id, 7, &payload)
            .expect("encode relay keyframe envelope");
        send.write_all(&body)
            .await
            .expect("write keyframe uni-stream");
        send.finish().expect("finish keyframe uni-stream");
        payload
    });

    let mut recv = timeout(STEP, client_conn.accept_uni())
        .await
        .expect("client accepts server uni-stream within timeout")
        .expect("accept uni ok");
    let (header, payload) = timeout(STEP, se_transport::read_desktop_keyframe_uni(&mut recv))
        .await
        .expect("keyframe read within timeout")
        .expect("valid 0x06 header + payload");
    assert_eq!(header.seq, 7, "sequence number preserved end to end");
    assert_eq!(&payload[..], b"idr-keyframe-payload");

    // The server finishes the uni-stream after the payload: the client sees EOF.
    let mut extra = [0u8; 1];
    let read = timeout(STEP, recv.read(&mut extra))
        .await
        .expect("EOF within timeout")
        .expect("read ok");
    assert_eq!(read, None, "uni-stream must finish cleanly after the keyframe");

    let expected = timeout(STEP, host).await.expect("host task done").unwrap();
    assert_eq!(expected, b"idr-keyframe-payload");

    drop(host_endpoint);
}

// ----------------------------------------------------------------------------
// --print-spki helper (unit-level, no network)
// ----------------------------------------------------------------------------
#[tokio::test]
async fn print_spki_returns_64_char_hex() {
    let dir = tempfile::tempdir().expect("temp dir");
    let config = RelayConfig {
        listen_addr: "127.0.0.1:0".parse().expect("addr"),
        relay_secret: String::new(),
        cert_dir: dir.path().to_path_buf(),
        san_names: vec!["localhost".to_string()],
    };
    let spki = crate::server::persist_spki(&config).expect("persist spki");
    assert_eq!(spki.len(), 64, "SPKI SHA-256 is 64 hex chars");
    assert!(
        spki.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        "SPKI must be lowercase hex: {spki}"
    );
    assert!(
        dir.path().join("spki.txt").exists(),
        "spki.txt written next to the cert"
    );
}
