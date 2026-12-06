//! `se-transport` — Se QUIC transport base.
//!
//! This crate owns the transport primitives shared by the desktop host, the
//! standalone `se-relay` and (as the reference implementation of the wire
//! format) the iOS client:
//!
//! * [`wire`] — the `se-wire/1` multiplexing codec: 3-byte channel header per
//!   QUIC stream and `[type][len: u32 BE][payload]` frames, with typed
//!   control / HTTP-RPC / transport-descriptor messages and strict frame
//!   limits (16 MiB, 64 MiB on the Desktop channel).
//! * [`datagram`] — RFC 9221 Unreliable Datagram chunking and newest-`seq`
//!   wins reassembly with stale TTL and bounded memory, plus the `se-relay`
//!   datagram envelope.
//! * [`tls`] — persistent ECDSA P-256 identity (`cert.der` + `key.der` at
//!   0600), a minimal ASN.1 DER walker that computes the SPKI SHA-256 pin, and
//!   the strict [`tls::SpkiPinnedServerVerifier`].
//! * [`quic`] — `quinn` transport/server/client configs tuned for weak or
//!   mobile networks and the [`quic::bind_server`] /
//!   [`quic::connect_pinned`] helpers.
//!
//! Nothing here touches app-level auth; the host feeds verified identity into
//! the Control channel and closes with [`wire::APP_ERR_DEVICE_REVOKED`] etc.
//!
//! All tests, including real loopback QUIC integration tests, live in
//! [`tests`] at the bottom of this file so a single `cargo test -p
//! se-transport` exercises the whole crate.

pub mod datagram;
pub mod path;
pub mod quic;
pub mod tls;
pub mod wire;

pub use datagram::{
    DATAGRAM_HEADER_LEN, DEFAULT_MAX_BUFFERED_BYTES, DEFAULT_MAX_INFLIGHT, DEFAULT_STALE_TTL,
    DatagramError, DatagramKind, DatagramReassembler, DatagramRef, FEC_HEADER_LEN, FEC_STRIPE_SIZE,
    FecPacket, FecPolicy, PATH_ACK_LEN, PATH_PROBE_LEN, ReassembleLimits, ReassembleStats,
    ReassembledFrame, RELAY_ENVELOPE_HEADER_LEN, chunk_payload, decode_datagram,
    decode_fec_packet, decode_path_ack, decode_path_probe, decode_relay_datagram,
    encode_datagram, encode_fec_stripe, encode_path_ack, encode_path_probe,
    encode_relay_datagram, recover_fec_chunk,
    decode_desktop_audio, decode_desktop_cursor, encode_desktop_audio, encode_desktop_cursor,
    DesktopAudioRef, DesktopCursor, DESKTOP_AUDIO_HEADER_LEN, DESKTOP_CURSOR_LEN,
    MAX_DESKTOP_OPUS_BYTES,
};
pub use path::{
    ActivePathKind, PathController, PathEvent, PathState, PathStats, DEFAULT_DIRECT_PROBE_INTERVAL,
    DEFAULT_RELAY_RETRY_INTERVAL, DIRECT_ACKS_TO_CONFIRM, MISSED_ACKS_TO_FALLBACK,
};
pub use quic::{
    QuicError, QuicResult, app_close_code, app_close_reason, bind_server,
    bind_server_shared_socket, build_pinned_client_config, build_server_config,
    build_transport_config, connect_pinned, connect_pinned_from_socket, ensure_crypto_provider,
};
pub use tls::{
    CERT_FILE, CertIdentity, IdentityError, IdentityResult, KEY_FILE, PinError, SpkiError,
    SpkiPinnedServerVerifier, SpkiResult, extract_spki_der, extract_spki_sha256_from_cert_der,
    generate_identity, load_or_generate_identity, persist_identity,
};
pub use wire::{
    ALPN_SE_RELAY, ALPN_SE_WIRE, APP_ERR_AUTH_FAILED, APP_ERR_DEVICE_REVOKED, APP_ERR_GOING_AWAY,
    CHANNEL_HEADER_LEN, ChannelKind, CloseCode, ControlAuthErr, ControlAuthOk, ControlAuthRequest,
    ControlClientDatagramLimit, ControlClientHello, ControlClientHelloOk, ControlClosePayload,
    ControlPathSwitch,
    ControlPunchCandidates, FRAME_HEADER_LEN, Frame, FrameType, HttpRpcRequestMeta,
    HttpRpcResponseMeta, KEYFRAME_UNI_HEADER_LEN, KeyframeUniHeader, MAX_DESKTOP_FRAME_BYTES,
    MAX_DESKTOP_FRAME_SIZE, MAX_FRAME_SIZE, NatKind, ObservedEndpoint, PING_PAYLOAD_LEN,
    RELAY_KEYFRAME_UNI_HEADER_LEN, HybridTransportDescriptor, TransportCandidate,
    TransportDescriptor, TransportEndpoint, WireError, WireResult,
    channel_header_bytes, decode_channel_header, decode_desktop_keyframe_uni_header,
    decode_relay_desktop_keyframe_uni_header, encode_desktop_keyframe_uni, encode_frame,
    encode_relay_desktop_keyframe_uni, is_desktop_keyframe_packet, is_valid_spki_pin, ping_nonce,
    read_channel_header, read_desktop_keyframe_uni, read_frame, read_frame_for,
    read_relay_desktop_keyframe_uni, write_channel_header, write_frame,
};

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use quinn::{Connection, Endpoint, VarInt};
    use sha2::Digest;
    use std::net::{Ipv4Addr, SocketAddr};
    use std::time::Duration;
    use tokio::io::AsyncWriteExt;
    use tokio::time::timeout;

    const TEST_TIMEOUT: Duration = Duration::from_secs(20);

    #[test]
    fn desktop_media_wire_goldens() {
        let audio = [
            0x16, 0x01, 0x02, 0x03, 0x04, 0x11, 0x22, 0x33, 0x44,
            0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0xf8, 0xff,
        ];
        let cursor = [
            0x17, 0x01, 0x02, 0x03, 0x04, 0x11, 0x22, 0x33, 0x44,
            0x12, 0x34, 0xab, 0xcd, 0x01, 0x07,
        ];
        let state = DesktopCursor {
            epoch: 0x0102_0304,
            seq: 0x1122_3344,
            u: 0x1234,
            v: 0xabcd,
            visible: true,
            shape: 7,
        };
        let opus = DesktopAudioRef {
            epoch: state.epoch,
            seq: state.seq,
            sample_time: 0x0123_4567_89ab_cdef,
            discontinuity: true,
            opus: &[0xf8, 0xff],
        };
        assert_eq!(decode_desktop_audio(&audio), Some(opus));
        assert_eq!(
            encode_desktop_audio(opus.epoch, opus.seq, opus.sample_time, true, opus.opus)
                .unwrap().as_ref(),
            audio,
        );
        assert_eq!(decode_desktop_cursor(&cursor), Some(state));
        assert_eq!(encode_desktop_cursor(state).unwrap().as_ref(), cursor);
        assert!(matches!(decode_datagram(&audio), Err(DatagramError::MediaNotAChunk(0x16))));
        assert!(matches!(decode_datagram(&cursor), Err(DatagramError::MediaNotAChunk(0x17))));

        assert!(decode_desktop_audio(&audio[..DESKTOP_AUDIO_HEADER_LEN]).is_none());
        let mut bad_flags = audio;
        bad_flags[17] = 2;
        assert!(decode_desktop_audio(&bad_flags).is_none());
        let largest = [0xf8; MAX_DESKTOP_OPUS_BYTES];
        let mut largest = encode_desktop_audio(0, 0, 0, false, &largest).unwrap().to_vec();
        assert!(decode_desktop_audio(&largest).is_some());
        largest.push(0);
        assert!(decode_desktop_audio(&largest).is_none());

        assert!(decode_desktop_cursor(&cursor[..14]).is_none());
        let mut bad_visibility = cursor;
        bad_visibility[13] = 2;
        assert!(decode_desktop_cursor(&bad_visibility).is_none());
        assert!(encode_desktop_cursor(DesktopCursor { shape: 8, ..state }).is_none());
    }

    fn init_tracing() {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "se_transport=debug,quinn=info".into()))
            .with_test_writer()
            .try_init();
    }

    async fn free_port() -> SocketAddr {
        let std = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        std.local_addr().unwrap()
    }

    /// Start a loopback server on a free port and connect a pinned client.
    async fn loopback_pair(alpns: &[&[u8]]) -> (Endpoint, Connection, Connection, Endpoint) {
        init_tracing();
        let identity = tls::generate_identity(&["localhost".into(), "127.0.0.1".into()]).unwrap();
        let addr = free_port().await;
        let server_endpoint = quic::bind_server(addr, &identity, alpns).unwrap();
        let server_accept = server_endpoint.clone();
        let server_task = tokio::spawn(async move {
            let incoming = server_accept.accept().await.expect("server accepts");
            incoming.await.expect("handshake")
        });

        let (client_endpoint, client_conn) = timeout(
            TEST_TIMEOUT,
            quic::connect_pinned(addr, "localhost", &identity.spki_sha256, alpns),
        )
        .await
        .expect("client handshake within timeout")
        .unwrap();

        let server_conn = timeout(TEST_TIMEOUT, server_task)
            .await
            .expect("server handshake within timeout")
            .expect("server task join");
        (client_endpoint, client_conn, server_conn, server_endpoint)
    }

    // -----------------------------------------------------------------------
    // wire: stream-level round trips over a real QUIC stream
    // -----------------------------------------------------------------------

    #[test]
    fn wire_frame_over_duplex_round_trip() {
        use tokio::io::duplex;
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let (mut a, mut b) = duplex(64 * 1024);
            write_channel_header(&mut a, ChannelKind::Terminal).await.unwrap();
            let frames = [
                Frame::text("{\"type\":\"input\"}"),
                Frame::binary(Bytes::from_static(&[0x54, 0x4D, 0x4C, 0x32, 0, 1, 2])),
                Frame::ping([9; 8]),
                Frame::pong([9; 8]),
                Frame::close_json(&ControlClosePayload::new("GOING_AWAY", "restart")).unwrap(),
            ];
            for f in &frames {
                write_frame(&mut a, f).await.unwrap();
            }
            a.flush().await.unwrap();

            assert_eq!(read_channel_header(&mut b).await.unwrap(), ChannelKind::Terminal);
            for f in &frames {
                let got = read_frame_for(&mut b, ChannelKind::Terminal).await.unwrap();
                assert_eq!(&got, f);
            }
        });
    }

    #[test]
    fn wire_oversize_frame_is_rejected_before_allocation() {
        use tokio::io::duplex;
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let (mut a, mut b) = duplex(1024);
            // Hand-craft a frame header claiming 0x7FFF_FFFF bytes.
            a.write_all(&[0x02, 0x7F, 0xFF, 0xFF, 0xFF]).await.unwrap();
            a.flush().await.unwrap();
            let err = read_frame(&mut b, 1024).await.unwrap_err();
            assert!(matches!(err, WireError::FrameTooLarge { len: 0x7FFF_FFFF, max_len: 1024 }), "{err:?}");
        });
    }

    #[test]
    fn wire_exact_limit_is_accepted_and_one_over_is_rejected() {
        use tokio::io::duplex;
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let (mut a, mut b) = duplex(4096);
            write_frame(&mut a, &Frame::binary(vec![7u8; 1000])).await.unwrap();
            a.flush().await.unwrap();
            assert!(read_frame(&mut b, 1000).await.is_ok());

            write_frame(&mut a, &Frame::binary(vec![7u8; 1001])).await.unwrap();
            a.flush().await.unwrap();
            assert!(matches!(read_frame(&mut b, 1000).await.unwrap_err(), WireError::FrameTooLarge { .. }));
        });
    }

    #[test]
    fn wire_bad_magic_and_unknown_kind_are_errors_on_stream() {
        use tokio::io::duplex;
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let (mut a, mut b) = duplex(64);
            a.write_all(&[0x52, 0x01, 0x01]).await.unwrap();
            a.flush().await.unwrap();
            assert!(matches!(read_channel_header(&mut b).await.unwrap_err(), WireError::BadHeader { .. }));

            let (mut a, mut b) = duplex(64);
            a.write_all(&[0x53, 0x01, 0x42]).await.unwrap();
            a.flush().await.unwrap();
            assert!(matches!(read_channel_header(&mut b).await.unwrap_err(), WireError::UnknownChannelKind(0x42)));
        });
    }

    // -----------------------------------------------------------------------
    // real QUIC loopback
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quic_loopback_concurrent_rpc_and_control_ping_pong() {
        let (_client_endpoint, client, server, _server_endpoint) =
            loopback_pair(&[ALPN_SE_WIRE]).await;
        let _server_keepalive = server.clone();

        // Server task: accept 8 streams, each is HttpRpc except one Control.
        let server_task = tokio::spawn(async move {
            let mut control_nonce = None;
            let mut rpc_echoes = 0usize;
            for _ in 0..9 {
                let (mut tx, mut rx) = server.accept_bi().await.expect("bi stream");
                let kind = read_channel_header(&mut rx).await.unwrap();
                match kind {
                    ChannelKind::Control => {
                        let ping = read_frame_for(&mut rx, kind).await.unwrap();
                        assert_eq!(ping.frame_type, FrameType::Ping);
                        let nonce = ping_nonce(&ping).unwrap();
                        control_nonce = Some(nonce);
                        write_frame(&mut tx, &Frame::pong(nonce)).await.unwrap();
                        tx.flush().await.unwrap();
                    }
                    ChannelKind::HttpRpc => {
                        let meta = read_frame_for(&mut rx, kind).await.unwrap();
                        let meta: HttpRpcRequestMeta = meta.as_json().expect("request meta json");
                        let body = read_frame_for(&mut rx, kind).await.unwrap();
                        assert_eq!(body.frame_type, FrameType::Binary);
                        assert_eq!(body.payload.len() as u64, meta.body_len);
                        let resp = HttpRpcResponseMeta {
                            status: 200,
                            headers: vec![("x-echo-path".into(), meta.path.clone())],
                            body_len: body.payload.len() as u64,
                        };
                        write_frame(&mut tx, &Frame::text(serde_json::to_vec(&resp).unwrap())).await.unwrap();
                        write_frame(&mut tx, &Frame::binary(body.payload.clone())).await.unwrap();
                        tx.flush().await.unwrap();
                        rpc_echoes += 1;
                    }
                    other => panic!("unexpected channel {other:?}"),
                }
            }
            (control_nonce, rpc_echoes)
        });

        // Client: 8 concurrent RPC streams + 1 control ping, all in flight together.
        let mut handles = Vec::new();
        for i in 0..8u32 {
            let conn = client.clone();
            handles.push(tokio::spawn(async move {
                let (mut tx, mut rx) = conn.open_bi().await.expect("open bi");
                write_channel_header(&mut tx, ChannelKind::HttpRpc).await.unwrap();
                let body = Bytes::from(format!("payload-{i}").into_bytes());
                let meta = HttpRpcRequestMeta {
                    method: "POST".into(),
                    path: format!("/api/echo/{i}"),
                    headers: vec![],
                    body_len: body.len() as u64,
                };
                write_frame(&mut tx, &Frame::text(serde_json::to_vec(&meta).unwrap())).await.unwrap();
                write_frame(&mut tx, &Frame::binary(body.clone())).await.unwrap();
                tx.flush().await.unwrap();

                let resp = read_frame_for(&mut rx, ChannelKind::HttpRpc).await.unwrap();
                let resp: HttpRpcResponseMeta = resp.as_json().unwrap();
                assert_eq!(resp.status, 200);
                assert_eq!(resp.headers[0].1, format!("/api/echo/{i}"));
                let echoed = read_frame_for(&mut rx, ChannelKind::HttpRpc).await.unwrap();
                assert_eq!(&echoed.payload[..], &body[..]);
                i
            }));
        }

        let (mut ctx, mut crx) = client.open_bi().await.unwrap();
        write_channel_header(&mut ctx, ChannelKind::Control).await.unwrap();
        let nonce = [0xABu8; 8];
        write_frame(&mut ctx, &Frame::ping(nonce)).await.unwrap();
        ctx.flush().await.unwrap();
        let pong = read_frame_for(&mut crx, ChannelKind::Control).await.unwrap();
        assert_eq!(pong.frame_type, FrameType::Pong);
        assert_eq!(ping_nonce(&pong).unwrap(), nonce);

        for h in handles {
            h.await.unwrap();
        }
        let (control_nonce, rpc_echoes) = server_task.await.unwrap();
        assert_eq!(control_nonce, Some(nonce));
        assert_eq!(rpc_echoes, 8);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quic_loopback_datagram_chunking_and_reassembly() {
        let (_ce, client, server, _se) = loopback_pair(&[ALPN_SE_WIRE]).await;
        let max = client.max_datagram_size().expect("datagrams negotiated");
        assert!(max >= 1000, "expected a usable datagram size, got {max}");

        let receiver = tokio::spawn(async move {
            let mut r = DatagramReassembler::new();
            let mut frames = Vec::new();
            let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
            while frames.len() < 2 {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                let dg = timeout(remaining, server.read_datagram())
                    .await
                    .expect("datagram arrives")
                    .expect("read ok");
                if let Some(f) = r.push(&dg).unwrap() {
                    frames.push(f);
                }
            }
            frames
        });

        for seq in 1..=3u32 {
            let payload: Vec<u8> = (0..(max * 2 + 123) as u16).map(|i| (seq as u8).wrapping_add(i as u8)).collect();
            let chunks = chunk_payload(DatagramKind::DesktopFrameChunk, seq, &payload, max).unwrap();
            assert!(chunks.len() >= 3);
            // Simulate loss: drop the first chunk of seq 2 only.
            for (i, c) in chunks.iter().enumerate() {
                if seq == 2 && i == 0 {
                    continue;
                }
                client.send_datagram(c.clone()).expect("send datagram");
            }
        }

        let frames = receiver.await.unwrap();
        // seq 2 is incomplete → dropped as soon as seq 3 arrives; 1 and 3 arrive intact.
        let seqs: Vec<u32> = frames.iter().map(|f| f.seq).collect();
        assert_eq!(seqs, vec![1, 3], "incomplete older frame must be dropped, newer delivered");
        for f in &frames {
            let expect_len = max * 2 + 123;
            assert_eq!(f.payload.len(), expect_len);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quic_loopback_server_closes_with_device_revoked() {
        let (_ce, client, server, _se) = loopback_pair(&[ALPN_SE_WIRE]).await;
        server.close(
            VarInt::from_u32(APP_ERR_DEVICE_REVOKED),
            b"DEVICE_REVOKED",
        );
        let err = timeout(TEST_TIMEOUT, client.closed()).await.expect("closes promptly");
        assert_eq!(app_close_code(&err), Some(APP_ERR_DEVICE_REVOKED));
        assert_eq!(app_close_reason(&err).unwrap(), b"DEVICE_REVOKED");
        assert!(matches!(err, quinn::ConnectionError::ApplicationClosed(_)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quic_loopback_control_close_frame_then_app_close() {
        let (_ce, client, server, _se) = loopback_pair(&[ALPN_SE_WIRE]).await;
        let _server_keepalive = server.clone();
        let server_task = tokio::spawn(async move {
            let (mut tx, mut rx) = server.accept_bi().await.unwrap();
            let kind = read_channel_header(&mut rx).await.unwrap();
            assert_eq!(kind, ChannelKind::Control);
            let auth = read_frame_for(&mut rx, kind).await.unwrap();
            let auth: ControlAuthRequest = auth.as_json().unwrap();
            let deny = ControlAuthErr {
                code: "AUTH_FAILED".into(),
                message: "unknown device".into(),
            };
            write_frame(&mut tx, &Frame::text(serde_json::to_vec(&deny).unwrap())).await.unwrap();
            let close = Frame::close_json(&ControlClosePayload::new(
                CloseCode::DeviceRevoked.as_str(),
                "device revoked by owner",
            ))
            .unwrap();
            write_frame(&mut tx, &close).await.unwrap();
            tx.flush().await.unwrap();
            tx.finish().unwrap();
            auth.device_id
        });

        let (mut tx, mut rx) = client.open_bi().await.unwrap();
        write_channel_header(&mut tx, ChannelKind::Control).await.unwrap();
        let req = ControlAuthRequest {
            token: "secret-token".into(),
            device_id: "dev-1".into(),
            client_name: "iPhone".into(),
            protocol_version: 1,
            capabilities: vec![],
        };
        write_frame(&mut tx, &Frame::text(serde_json::to_vec(&req).unwrap())).await.unwrap();
        tx.flush().await.unwrap();

        let err_frame = read_frame_for(&mut rx, ChannelKind::Control).await.unwrap();
        let err: ControlAuthErr = err_frame.as_json().unwrap();
        assert_eq!(err.code, "AUTH_FAILED");
        let close = read_frame_for(&mut rx, ChannelKind::Control).await.unwrap();
        assert_eq!(close.frame_type, FrameType::Close);
        let payload: ControlClosePayload = close.as_json().unwrap();
        assert_eq!(CloseCode::parse(&payload.code), Some(CloseCode::DeviceRevoked));

        // Stream finishes (server called finish) → subsequent read hits EOF (None).
        let mut buf = [0u8; 1];
        let n = rx.read(&mut buf).await.expect("stream finished");
        assert_eq!(n, None);
        assert_eq!(server_task.await.unwrap(), "dev-1");

        client.close(VarInt::from_u32(APP_ERR_GOING_AWAY), b"client done");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quic_wrong_spki_pin_is_rejected_at_handshake() {
        init_tracing();
        let identity = tls::generate_identity(&["localhost".into()]).unwrap();
        let other = tls::generate_identity(&["localhost".into()]).unwrap();
        assert_ne!(identity.spki_sha256, other.spki_sha256);
        let addr = free_port().await;
        let server = quic::bind_server(addr, &identity, &[ALPN_SE_WIRE]).unwrap();
        let server_accept = server.clone();
        let _server_task = tokio::spawn(async move {
            if let Some(incoming) = server_accept.accept().await {
                let _ = incoming.await;
            }
        });

        let result = timeout(
            TEST_TIMEOUT,
            quic::connect_pinned(addr, "localhost", &other.spki_sha256, &[ALPN_SE_WIRE]),
        )
        .await
        .expect("handshake completes (with failure) in time");
        assert!(result.is_err(), "client with wrong pin must NOT establish a connection");
        let msg = format!("{}", result.unwrap_err());
        assert!(
            msg.contains("certificate") || msg.contains("alert") || msg.contains("Certificate"),
            "expected a certificate alert, got: {msg}"
        );
        server.close(0u32.into(), b"");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quic_alpn_mismatch_is_rejected() {
        init_tracing();
        let identity = tls::generate_identity(&["localhost".into()]).unwrap();
        let addr = free_port().await;
        let server = quic::bind_server(addr, &identity, &[ALPN_SE_RELAY]).unwrap();
        let server_accept = server.clone();
        let _server_task = tokio::spawn(async move {
            if let Some(incoming) = server_accept.accept().await {
                let _ = incoming.await;
            }
        });
        let result = timeout(
            TEST_TIMEOUT,
            quic::connect_pinned(addr, "localhost", &identity.spki_sha256, &[ALPN_SE_WIRE]),
        )
        .await
        .expect("completes");
        assert!(result.is_err(), "ALPN mismatch must abort the handshake");
        server.close(0u32.into(), b"");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quic_stream_reset_is_surfaced_as_read_error() {
        let (_ce, client, server, _se) = loopback_pair(&[ALPN_SE_WIRE]).await;
        let server_task = tokio::spawn(async move {
            let (mut tx, mut rx) = server.accept_bi().await.unwrap();
            let _ = read_channel_header(&mut rx).await;
            let _ = tx.reset(7u32.into());
        });
        let (mut tx, mut rx) = client.open_bi().await.unwrap();
        write_channel_header(&mut tx, ChannelKind::Acp).await.unwrap();
        write_frame(&mut tx, &Frame::text("{}")).await.unwrap();
        tx.flush().await.unwrap();
        let err = timeout(TEST_TIMEOUT, read_frame_for(&mut rx, ChannelKind::Acp))
            .await
            .expect("read resolves");
        assert!(matches!(err, Err(WireError::Io(_))), "reset must surface as io error: {err:?}");
        server_task.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quic_many_streams_respect_bidi_limit_without_deadlock() {
        let (_ce, client, server, _se) = loopback_pair(&[ALPN_SE_WIRE]).await;
        let _server_keepalive = server.clone();
        let server_task = tokio::spawn(async move {
            let mut count = 0usize;
            while let Ok((mut tx, mut rx)) = server.accept_bi().await {
                let kind = read_channel_header(&mut rx).await.unwrap();
                let f = read_frame_for(&mut rx, kind).await.unwrap();
                write_frame(&mut tx, &f).await.unwrap();
                tx.flush().await.unwrap();
                let _ = tx.finish();
                count += 1;
                if count == 64 {
                    break;
                }
            }
            count
        });
        let mut handles = Vec::new();
        for i in 0..64u8 {
            let conn = client.clone();
            handles.push(tokio::spawn(async move {
                let (mut tx, mut rx) = conn.open_bi().await.unwrap();
                write_channel_header(&mut tx, ChannelKind::Acp).await.unwrap();
                write_frame(&mut tx, &Frame::text(format!("{{\"i\":{i}}}"))).await.unwrap();
                tx.flush().await.unwrap();
                let f = read_frame_for(&mut rx, ChannelKind::Acp).await.unwrap();
                assert_eq!(f.as_text().unwrap(), format!("{{\"i\":{i}}}"));
            }));
        }
        for h in handles {
            timeout(TEST_TIMEOUT, h).await.expect("stream completes").unwrap();
        }
        assert_eq!(server_task.await.unwrap(), 64);
    }

    // -----------------------------------------------------------------------
    // SPKI / identity (cross-checked against rcgen)
    // -----------------------------------------------------------------------

    #[test]
    fn spki_extraction_cross_checked_with_rcgen_public_key() {
        let id = tls::generate_identity(&["localhost".into()]).unwrap();
        let key = rcgen::KeyPair::from_der_and_sign_algo(
            &rustls::pki_types::PrivateKeyDer::Pkcs8(rustls::pki_types::PrivatePkcs8KeyDer::from(
                id.key_der.clone(),
            )),
            &rcgen::PKCS_ECDSA_P256_SHA256,
        )
        .unwrap();
        let expected = hex::encode(sha2::Sha256::digest(key.public_key_der()));
        assert_eq!(id.spki_sha256, expected);
        assert_eq!(extract_spki_sha256_from_cert_der(&id.cert_der).unwrap(), expected);
    }

    #[test]
    fn persisted_identity_round_trips_with_0600_key() {
        let dir = tempfile::tempdir().unwrap();
        let sans = ["localhost".to_string()];
        let a = load_or_generate_identity(dir.path(), &sans).unwrap();
        let b = load_or_generate_identity(dir.path(), &sans).unwrap();
        assert_eq!(a.spki_sha256, b.spki_sha256);
        assert_eq!(a.cert_der, b.cert_der);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(KEY_FILE)).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn transport_descriptor_json_contract() {
        let d = TransportDescriptor {
            quic_port: 4433,
            quic_host: None,
            spki_sha256: "00".repeat(32),
            alpn: "se-wire/1".into(),
            mode: "lan".into(),
            datagrams: true,
            candidates: Vec::new(),
        };
        let v = serde_json::to_value(&d).unwrap();
        assert_eq!(v, serde_json::json!({
            "quic_port": 4433,
            "spki_sha256": "00".repeat(32),
            "alpn": "se-wire/1",
            "mode": "lan",
            "datagrams": true,
        }));
        assert!(d.validate().is_ok());
    }
}
