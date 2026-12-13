use super::super::{
    auth::{IngressProvenance, RemoteRouteClass},
    upgraded_connections::UpgradedConnectionRegistry,
};
use super::*;
use axum::{body::to_bytes, middleware, routing::get, Router};
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};
use tower::ServiceExt;

fn authority() -> Arc<RemoteAccessAuthority> {
    let authority = Arc::new(RemoteAccessAuthority::for_tests("desktop-test-legacy"));
    authority
        .set_public_origin(url::Url::parse("https://desktop.test").unwrap())
        .unwrap();
    authority
}
fn pair(authority: &RemoteAccessAuthority) -> crate::web::devices::PairResponse {
    authority
        .pair_device(crate::web::devices::PairRequest {
            code: authority.issue_pairing_code().unwrap().code,
            name: "Desktop test phone".into(),
            platform: "test".into(),
        })
        .unwrap()
}
fn desktop_app(authority: Arc<RemoteAccessAuthority>, service: Arc<DesktopService>) -> Router {
    Router::new()
        .route("/remote/desktop/info", get(info))
        .layer(middleware::from_fn(crate::web::auth::capability_middleware))
        .layer(Extension(RemoteRouteClass::RemoteDesktop))
        .layer(Extension(IngressProvenance::PublicTunnel))
        .layer(Extension(authority))
        .layer(Extension(service))
}
async fn request_info(app: Router, token: &str) -> (StatusCode, Value) {
    let response = app
        .oneshot(
            axum::http::Request::builder()
                .uri("/remote/desktop/info")
                .header("authorization", format!("Bearer {token}"))
                .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 1))))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    (status, value)
}
#[tokio::test]
async fn info_route_view_disabled_and_missing_scope() {
    let authority = authority();
    let paired = pair(&authority);
    authority
        .set_device_scopes(&paired.device_id, vec!["screen.view".into()])
        .unwrap();
    let app = desktop_app(authority.clone(), DesktopService::for_tests(false, false));
    let (status, body) = request_info(app.clone(), &paired.device_token).await;
    if screen::supported() {
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["code"], "DESKTOP_DISABLED");
    } else {
        assert_eq!(body["supported"], false);
    }
    authority
        .set_device_scopes(&paired.device_id, vec!["view".into()])
        .unwrap();
    let (status, body) = request_info(app, &paired.device_token).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "FORBIDDEN");
    assert_eq!(body["capability"], "screen.view");
}
#[test]
fn input_control_is_rejected_when_desktop_consent_is_off() {
    let authority = authority();
    let paired = pair(&authority);
    authority
        .set_device_scopes(
            &paired.device_id,
            vec!["screen.view".into(), "screen.control".into()],
        )
        .unwrap();
    let principal = authority.verify_bearer(&paired.device_token).unwrap();
    let service = DesktopService::for_tests(true, false);
    assert_eq!(
        authorize(&authority, &principal, &service, true).map_err(|error| error.code),
        Err(if screen::supported() {
            "CONTROL_DISABLED"
        } else {
            "SCREEN_UNSUPPORTED"
        })
    );
    authority
        .set_device_scopes(&paired.device_id, vec!["screen.view".into()])
        .unwrap();
    assert_eq!(
        authorize(&authority, &principal, &service, true).map_err(|error| error.code),
        Err("FORBIDDEN")
    );
}
#[tokio::test]
async fn revoke_closes_live_desktop_websocket_with_policy_code() {
    use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};
    let authority = authority();
    let paired = pair(&authority);
    authority
        .set_device_scopes(&paired.device_id, vec!["screen.view".into()])
        .unwrap();
    let registry = Arc::new(UpgradedConnectionRegistry::new());
    authority
        .set_device_scopes(
            &paired.device_id,
            vec!["screen.view".into(), "screen.control".into()],
        )
        .unwrap();
    let app = Router::new()
        .route("/remote/desktop/stream", get(stream))
        .layer(middleware::from_fn(crate::web::auth::capability_middleware))
        .layer(Extension(RemoteRouteClass::RemoteDesktop))
        .layer(Extension(IngressProvenance::PublicTunnel))
        .layer(Extension(authority.clone()))
        .layer(Extension(DesktopService::for_tests(true, false)))
        .layer(Extension(registry.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap()
    });
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut request = format!("ws://{addr}/remote/desktop/stream")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("origin", "https://desktop.test".parse().unwrap());
    let (mut socket, _) = connect_async(request).await.unwrap();
    socket
        .send(WsMessage::Text(
            json!({"id":"auth","type":"authenticate","payload":{"token":paired.device_token}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        matches!(reply,WsMessage::Text(text) if serde_json::from_str::<Value>(&text).unwrap()["success"]==true)
    );
    authority.revoke_device(&paired.device_id).unwrap();
    assert_eq!(registry.cancel_device(&paired.device_id), 1);
    let revoked = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        matches!(revoked,WsMessage::Text(text) if serde_json::from_str::<Value>(&text).unwrap()==json!({"type":"error","code":"DEVICE_REVOKED","capability":"screen.view"}))
    );
    let close = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(close,WsMessage::Close(Some(frame)) if u16::from(frame.code)==1008));
    server.abort();
}
#[test]
fn upgrade_origin_and_bearer_match_terminal_authentication() {
    let authority = authority();
    let peer = IpAddr::from([192, 0, 2, 10]);
    assert!(upgrade_principal(&authority, peer, &HeaderMap::new()).is_err());
    let mut headers = HeaderMap::new();
    headers.insert("origin", "https://desktop.test".parse().unwrap());
    assert!(upgrade_principal(&authority, peer, &headers)
        .unwrap()
        .is_none());
    headers.insert("authorization", "Bearer invalid".parse().unwrap());
    assert!(upgrade_principal(&authority, peer, &headers).is_err());
    headers.remove("authorization");
    headers.insert("origin", "https://evil.example".parse().unwrap());
    assert!(upgrade_principal(&authority, peer, &headers).is_err());
}

#[test]
fn desktop_operator_requires_loopback_legacy_and_local_ingress() {
    let authority = authority();
    let legacy = authority.verify_bearer("desktop-test-legacy").unwrap();
    let paired = pair(&authority);
    let device = authority.verify_bearer(&paired.device_token).unwrap();
    let local = SocketAddr::from(([127, 0, 0, 1], 1));
    let lan = SocketAddr::from(([192, 0, 2, 4], 1));
    assert!(require_desktop_operator(
        Some(Extension(legacy.clone())),
        Some(Extension(IngressProvenance::LocalOperator)),
        local
    )
    .is_ok());
    assert_eq!(
        require_desktop_operator(
            Some(Extension(legacy.clone())),
            Some(Extension(IngressProvenance::PublicTunnel)),
            local
        ),
        Err("FORBIDDEN")
    );
    assert_eq!(
        require_desktop_operator(
            Some(Extension(legacy)),
            Some(Extension(IngressProvenance::LocalOperator)),
            lan
        ),
        Err("FORBIDDEN")
    );
    assert_eq!(
        require_desktop_operator(
            Some(Extension(device)),
            Some(Extension(IngressProvenance::LocalOperator)),
            local
        ),
        Err("FORBIDDEN")
    );
}

#[tokio::test]
async fn paired_device_cannot_read_or_set_local_consent_or_emergency_endpoint() {
    let authority = authority();
    let paired = pair(&authority);
    let device = authority.verify_bearer(&paired.device_token).unwrap();
    let app = Router::new()
        .route(
            "/api/remote-desktop/settings",
            get(get_settings).put(set_settings),
        )
        .route(
            "/api/remote-desktop/stop",
            axum::routing::post(emergency_stop),
        )
        .layer(Extension(device))
        .layer(Extension(IngressProvenance::LocalOperator));
    for (method, path, body) in [
        ("GET", "/api/remote-desktop/settings", ""),
        (
            "PUT",
            "/api/remote-desktop/settings",
            r#"{"viewEnabled":true,"controlEnabled":true}"#,
        ),
        ("POST", "/api/remote-desktop/stop", ""),
    ] {
        let response = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .method(method)
                    .uri(path)
                    .header("content-type", "application/json")
                    .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 1))))
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{method} {path}");
    }
}

fn stream_app(authority: Arc<RemoteAccessAuthority>, service: Arc<DesktopService>) -> Router {
    Router::new()
        .route("/remote/desktop/info", get(info))
        .route("/remote/desktop/stream", get(stream))
        .layer(middleware::from_fn(crate::web::auth::capability_middleware))
        .layer(Extension(RemoteRouteClass::RemoteDesktop))
        .layer(Extension(IngressProvenance::PublicTunnel))
        .layer(Extension(authority))
        .layer(Extension(service))
}

type TestSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn next_message(socket: &mut TestSocket) -> WsMessage {
    tokio::time::timeout(Duration::from_secs(10), socket.next())
        .await
        .expect("timed out waiting for a websocket message")
        .expect("websocket closed")
        .expect("websocket error")
}

async fn next_meta(socket: &mut TestSocket) -> Value {
    loop {
        if let WsMessage::Text(text) = next_message(socket).await {
            let value: Value = serde_json::from_str(&text).unwrap();
            if value["type"] == "meta" {
                return value;
            }
        }
    }
}

async fn next_binary(socket: &mut TestSocket) -> Vec<u8> {
    loop {
        if let WsMessage::Binary(bytes) = next_message(socket).await {
            return bytes.to_vec();
        }
    }
}

async fn connect_stream(addr: SocketAddr, token: &str) -> TestSocket {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut request = format!("ws://{addr}/remote/desktop/stream")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("origin", "https://desktop.test".parse().unwrap());
    let (mut socket, _) = connect_async(request).await.unwrap();
    socket
        .send(WsMessage::Text(
            json!({"id":"auth","type":"authenticate","payload":{"token":token}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    loop {
        if let WsMessage::Text(text) = next_message(&mut socket).await {
            let value: Value = serde_json::from_str(&text).unwrap();
            if value["success"] == true {
                break;
            }
            if value["type"] == "error" {
                panic!("authentication failed: {value}");
            }
        }
    }
    socket
}

async fn next_json(socket: &mut TestSocket) -> Value {
    loop {
        if let WsMessage::Text(text) = next_message(socket).await {
            return serde_json::from_str(&text).unwrap();
        }
    }
}

async fn write_json(socket: &mut TestSocket, value: Value) {
    socket
        .send(WsMessage::Text(value.to_string().into()))
        .await
        .unwrap();
}

#[tokio::test]
async fn v1_ws_caps_intersection_actions_and_connection_reset() {
    let (authority, paired) = paired_control_authority(&["screen.view"]).await;
    let (addr, server) = serve_stream_app(authority, DesktopService::for_tests(true, false)).await;
    let mut socket = connect_stream(addr, &paired.device_token).await;
    const ID: &str = "10000000-0000-4000-8000-000000000001";
    let visibility = json!({"type":"set_visibility","visible":false});
    write_json(&mut socket, visibility.clone()).await;
    assert_eq!(
        next_json(&mut socket).await,
        json!({"type":"error","code":"INVALID_REQUEST"})
    );
    let caps = json!({"pathStats":true,"visibilityPause":true,"hostState":true,
        "audioCodecs":["opus"],"cursorModes":["separateV1"],"unlock":true,"dictation":true,"ignored":42});
    write_json(
        &mut socket,
        json!({"type":"desktop_capabilities","requestId":ID,"version":2,"capabilities":caps}),
    )
    .await;
    assert_eq!(next_json(&mut socket).await["code"], "INVALID_REQUEST");
    write_json(
        &mut socket,
        json!({"type":"desktop_capabilities","requestId":ID,"version":1,"capabilities":caps}),
    )
    .await;
    assert_eq!(
        next_json(&mut socket).await,
        json!({"type":"desktop_capabilities_ok","requestId":ID,"version":1,
        "capabilities":{"cursorModes":[],"systemKeys":[],"audioCodecs":[],"virtualDisplayModes":[],
        "hostState":true,"dictation":false,"unlock":false,"wakeOnLan":false,"clipboardImage":false,
        "disconnectLock":false,"pathStats":true,"visibilityPause":true}})
    );
    let host = next_json(&mut socket).await;
    assert_eq!(host["type"], "host_state");
    assert!(host["revision"].is_u64());
    let path = next_json(&mut socket).await;
    assert_eq!(path["type"], "path_stats");
    assert_eq!(path["kind"], "unknown");
    assert!(path["observedAtMs"].is_u64());
    assert!(path.get("rttUs").is_none());

    write_json(&mut socket, json!({"type":"desktop_unlock","requestId":ID,"lockRevision":1,"password":"sensitive-fixture"})).await;
    assert_eq!(
        next_json(&mut socket).await,
        json!({"type":"desktop_action_result","requestId":ID,
        "action":"desktop_unlock","ok":false,"code":"UNLOCK_OS_DENIED"})
    );
    write_json(
        &mut socket,
        json!({"type":"copy_image_to_clipboard","requestId":ID,"pngBase64":"nope"}),
    )
    .await;
    assert_eq!(next_json(&mut socket).await["code"], "INVALID_REQUEST");
    socket.close(None).await.unwrap();

    let mut new_connection = connect_stream(addr, &paired.device_token).await;
    write_json(&mut new_connection, visibility).await;
    assert_eq!(
        next_json(&mut new_connection).await["code"],
        "INVALID_REQUEST"
    );
    server.abort();
}

#[tokio::test]
async fn v1_virtual_display_view_only_never_gets_a_native_lease() {
    let (authority, paired) = paired_control_authority(&["screen.view"]).await;
    let service = DesktopService::for_tests(true, true);
    service
        .update_settings(DesktopSettingsUpdate {
            allow_virtual_display: Some(true),
            ..Default::default()
        })
        .unwrap();
    let (addr, server) = serve_stream_app(authority, service).await;
    let mut socket = connect_stream(addr, &paired.device_token).await;
    const ID: &str = "10000000-0000-4000-8000-000000000001";
    write_json(
        &mut socket,
        json!({"type":"desktop_capabilities","requestId":ID,"version":1,
        "capabilities":{"virtualDisplayModes":["fitPhone"]}}),
    )
    .await;
    assert_eq!(
        next_json(&mut socket).await["capabilities"]["virtualDisplayModes"],
        json!([])
    );
    write_json(
        &mut socket,
        json!({"type":"set_virtual_display","requestId":ID,
        "mode":"fitPhone","moveWindows":true}),
    )
    .await;
    assert_eq!(
        next_json(&mut socket).await,
        json!({"type":"virtual_display_state","requestId":ID,
        "status":"unavailable","code":"FORBIDDEN"})
    );
    socket.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
async fn unnegotiated_websocket_matches_v01598_golden_transcript() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let (authority, paired) = paired_control_authority(&["screen.view"]).await;
    let (addr, server) = serve_stream_app(authority, DesktopService::for_tests(true, false)).await;
    let mut request = format!("ws://{addr}/remote/desktop/stream")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("origin", "https://desktop.test".parse().unwrap());
    let (mut socket, _) = connect_async(request).await.unwrap();
    write_json(
        &mut socket,
        json!({"id":"auth","type":"authenticate","payload":{"token":paired.device_token}}),
    )
    .await;
    assert_eq!(
        next_message(&mut socket).await,
        WsMessage::Text(r#"{"id":"auth","type":"response","success":true,"payload":{}}"#.into())
    );
    let id = "10000000-0000-4000-8000-000000000001";
    // v0.15.98 rejected these at serde's unknown-variant boundary, i.e. no capability or v1 event.
    for mut value in [
        json!({"type":"set_visibility","visible":false}),
        json!({"type":"desktop_unlock","lockRevision":1}),
        json!({"type":"set_audio","enabled":true}),
        json!({"type":"set_virtual_display","mode":"off","moveWindows":false}),
        json!({"type":"system_key","key":"spotlight"}),
        json!({"type":"dictation_text","text":"test"}),
        json!({"type":"set_disconnect_policy","mode":"none"}),
        json!({"type":"copy_image_to_clipboard","pngBase64":""}),
    ] {
        if value["type"] != "set_visibility" {
            value["requestId"] = json!(id);
        }
        if value["type"] == "desktop_unlock" {
            value["password"] = json!("REDACTION_SENTINEL_UNLOCK");
        }
        write_json(&mut socket, value).await;
        assert_eq!(
            next_message(&mut socket).await,
            WsMessage::Text(r#"{"code":"INVALID_REQUEST","type":"error"}"#.into())
        );
    }
    if let Some(display) = first_display().await {
        let displays = screen::list_displays_async().await.unwrap();
        set_test_capture(fake_capture());
        write_json(
            &mut socket,
            json!({"type":"start","display":display,"maxWidth":320}),
        )
        .await;
        assert_eq!(
            next_json(&mut socket).await,
            json!({"type":"meta","displays":displays,"display":display,
            "fps":3,"codec":"jpeg","bitrate":4000,"maxWidth":320,"cursorHidden":false,"features":[]})
        );
        assert_eq!(
            next_json(&mut socket).await,
            json!({"type":"control_state","enabled":false,"active":false})
        );
        let binary = next_binary(&mut socket).await;
        assert_eq!(
            screen::decode_frame(&binary).unwrap().header.r#type,
            screen::FrameType::Key
        );
    } else {
        eprintln!("legacy golden: no display, verifying auth, unknown actions and close only");
    }
    write_json(&mut socket, json!({"type":"stop"})).await;
    assert_eq!(
        next_json(&mut socket).await,
        json!({"type":"error","code":"DESKTOP_STOPPED","capability":"screen.view"})
    );
    assert!(
        matches!(next_message(&mut socket).await, WsMessage::Close(Some(frame))
        if u16::from(frame.code) == 1000 && frame.reason == "DESKTOP_STOPPED")
    );
    server.abort();
}

fn fake_capture(
) -> Box<dyn FnMut(&str, u32) -> Result<image::RgbaImage, screen::ScreenError> + Send> {
    Box::new(|_, _| {
        Ok(image::RgbaImage::from_pixel(
            320,
            240,
            image::Rgba([1, 2, 3, 255]),
        ))
    })
}

/// `info` always advertises `jpeg`, and `h264` exactly when a session is usable.
#[tokio::test]
async fn info_advertises_codecs_array() {
    let authority = authority();
    let paired = pair(&authority);
    authority
        .set_device_scopes(&paired.device_id, vec!["screen.view".into()])
        .unwrap();
    let app = desktop_app(authority, DesktopService::for_tests(true, false));
    let (status, body) = request_info(app, &paired.device_token).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["desktopCapsVersion"], 1);
    assert!(body["hostState"]["revision"].is_u64());
    assert!(
        body.get("wakeTarget").is_none(),
        "external callers cannot receive interface details"
    );
    assert!(
        body.get("allowWakeOnLan").is_none(),
        "local consent settings are not sent to paired clients"
    );
    let codecs = body["codecs"].as_array().expect("codecs must be an array");
    assert!(
        codecs.iter().any(|codec| codec == "jpeg"),
        "jpeg is always advertised"
    );
    assert_eq!(
        codecs.iter().any(|codec| codec == "h264"),
        screen::available_codecs().contains(&"h264")
    );
    // `streamFeatures` tells a new phone it may declare `start.features` on
    // the very first start; `ltr` only when an encoder lists EnableLTR.
    let features = body["streamFeatures"]
        .as_array()
        .expect("streamFeatures must be an array");
    assert!(features.iter().any(|feature| feature == "delayAbr"));
    assert_eq!(
        features.iter().any(|feature| feature == "ltr"),
        screen::ltr_supported(screen::VideoCodec::H264)
            || screen::ltr_supported(screen::VideoCodec::Hevc)
    );
    // Seams are additive: one entry per advertised display, same identities.
    let displays = body["displays"]
        .as_array()
        .expect("displays must be an array");
    let topology = body["displayTopology"]
        .as_array()
        .expect("displayTopology must be an array");
    assert_eq!(topology.len(), displays.len());
    for display in topology {
        let id = display["id"]
            .as_str()
            .expect("topology entry carries an id");
        assert!(displays.iter().any(|entry| entry["id"] == id));
    }
}

/// RV-010: legacy start → JPEG @3fps, unusable h264 → JPEG @3fps, and an h264
/// start round trip that publishes a real IDR (fake capture, no TCC prompt).
#[tokio::test]
async fn stream_start_negotiates_the_frozen_meta() {
    if !screen::supported() {
        eprintln!("skipping: desktop capture is unavailable in this test session");
        return;
    }
    let authority = authority();
    let paired = pair(&authority);
    authority
        .set_device_scopes(&paired.device_id, vec!["screen.view".into()])
        .unwrap();
    let service = DesktopService::for_tests(true, false);
    let app = stream_app(authority.clone(), service);
    let (status, body) = request_info(app.clone(), &paired.device_token).await;
    assert_eq!(status, StatusCode::OK);
    let Some(display) = body["displays"]
        .as_array()
        .and_then(|list| list.first())
        .and_then(|display| display["id"].as_str())
        .map(str::to_owned)
    else {
        eprintln!("skipping: this host has no display");
        return;
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap()
    });
    let mut socket = connect_stream(addr, &paired.device_token).await;

    // 1. Legacy payload (no codec/bitrate): JPEG at the legacy default 3 fps.
    set_test_capture(fake_capture());
    socket
        .send(WsMessage::Text(
            json!({"type":"start","display":display,"maxWidth":320,"quality":60})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let meta = next_meta(&mut socket).await;
    assert_eq!(meta["codec"], "jpeg");
    assert_eq!(meta["fps"], 3);
    assert_eq!(meta["display"], display);
    // Test capture uses the `xcap`-shaped RGBA path, so the OS cursor is drawn.
    assert_eq!(meta["cursorHidden"], false);
    // An old client declares no features, so none are negotiated.
    assert_eq!(meta["features"], json!([]));

    // 2. h264 requested while the host cannot create a session: honest fallback.
    let previous = screen::force_availability_for_tests(Some(false));
    set_test_capture(fake_capture());
    socket
        .send(WsMessage::Text(
            json!({"type":"start","display":display,"fps":30,"maxWidth":320,
                   "quality":60,"codec":"h264","bitrate":4000})
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let meta = next_meta(&mut socket).await;
    assert_eq!(meta["codec"], "jpeg", "unusable h264 must report jpeg");
    // A requested 30 fps clamps to the JPEG ceiling, not the JPEG default.
    assert_eq!(meta["fps"], 5);
    assert_eq!(meta["cursorHidden"], false);
    screen::force_availability_for_tests(previous);

    // 3. h264 start round trip: meta says h264 and a decodable IDR arrives.
    if screen::available_codecs().contains(&"h264") {
        // Parallel VideoToolbox sessions would slow the encoder benchmark test.
        let _encoder_guard = screen::lock_test_encoder_async().await;
        set_test_capture(fake_capture());
        socket
            .send(WsMessage::Text(
                json!({"type":"start","display":display,"fps":30,"maxWidth":320,
                       "quality":60,"codec":"h264","bitrate":4000,
                       "features":["ltr","delayAbr","futureThing"]})
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let meta = next_meta(&mut socket).await;
        assert_eq!(meta["codec"], "h264");
        assert_eq!(meta["fps"], 30);
        // meta.features = host capabilities intersected with the client's:
        // unknown client names are dropped, `ltr` only when the encoder has it.
        let mut expected = Vec::new();
        if screen::ltr_supported(screen::VideoCodec::H264) {
            expected.push("ltr");
        }
        expected.push("delayAbr");
        assert_eq!(meta["features"], json!(expected));
        // Fake capture never uses ScreenCaptureKit, so no cursor suppression.
        assert_eq!(meta["cursorHidden"], false);
        let packet = next_binary(&mut socket).await;
        let frame = screen::decode_h264_frame(&packet).expect("frozen wire framing");
        assert!(frame.header.key, "the first h264 frame must be an IDR");
        assert_eq!(frame.header.ps.len(), 2);
        assert_eq!((frame.header.w, frame.header.h), (320, 240));
    } else {
        eprintln!("skipping h264 round trip: VideoToolbox unavailable on this host");
    }
    server.abort();
}

// ---------------------------------------------------------------------------
// P1 host upgrades: clipboard, reconfigure and control-preserving switch
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct MockClipboard {
    text: Arc<std::sync::Mutex<String>>,
    writes: Arc<std::sync::atomic::AtomicUsize>,
}

impl MockClipboard {
    fn new(text: &str) -> Self {
        Self {
            text: Arc::new(std::sync::Mutex::new(text.to_owned())),
            writes: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }
    }

    fn set(&self, text: &str) {
        *self.text.lock().unwrap() = text.to_owned();
    }

    fn text(&self) -> String {
        self.text.lock().unwrap().clone()
    }

    fn writes(&self) -> usize {
        self.writes.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl screen::Clipboard for MockClipboard {
    fn read_text(&self) -> Result<String, screen::ScreenError> {
        Ok(self.text())
    }

    fn write_text(&self, text: &str) -> Result<(), screen::ScreenError> {
        self.set(text);
        self.writes
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
}

async fn serve_stream_app(
    authority: Arc<RemoteAccessAuthority>,
    service: Arc<DesktopService>,
) -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let app = stream_app(authority, service);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap()
    });
    (addr, server)
}

async fn paired_control_authority(
    scopes: &[&str],
) -> (
    Arc<RemoteAccessAuthority>,
    crate::web::devices::PairResponse,
) {
    let authority = authority();
    let paired = pair(&authority);
    authority
        .set_device_scopes(
            &paired.device_id,
            scopes.iter().map(|scope| (*scope).to_owned()).collect(),
        )
        .unwrap();
    (authority, paired)
}

async fn first_display() -> Option<String> {
    screen::list_displays_async()
        .await
        .ok()
        .and_then(|displays| displays.first().map(|display| display.id.clone()))
}

async fn start_stream(socket: &mut TestSocket, display: &str, max_width: u32) -> Value {
    socket
        .send(WsMessage::Text(
            json!({"type":"start","display":display,"maxWidth":max_width,"quality":60})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    next_meta(socket).await
}

async fn next_clipboard_sync(socket: &mut TestSocket) -> Option<String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, socket.next()).await {
            Ok(Some(Ok(WsMessage::Text(text)))) => {
                let value: Value = serde_json::from_str(&text).unwrap();
                if value["type"] == "clipboard_sync" {
                    return value["text"].as_str().map(str::to_owned);
                }
            }
            Ok(Some(Ok(_))) => continue,
            _ => return None,
        }
    }
    None
}

/// Clipboard is strictly gated by `screen.control`: a view-only device gets a
/// non-terminal FORBIDDEN and keeps its view socket.
#[tokio::test]
async fn clipboard_requires_control_scope() {
    if !screen::supported() {
        eprintln!("skipping: desktop capture is unavailable in this test session");
        return;
    }
    let (authority, paired) = paired_control_authority(&["screen.view"]).await;
    let (_addr, server) = serve_stream_app(authority, DesktopService::for_tests(true, true)).await;
    let mut socket = connect_stream(_addr, &paired.device_token).await;
    socket
        .send(WsMessage::Text(
            json!({"type":"clipboard_get"}).to_string().into(),
        ))
        .await
        .unwrap();
    let control_state: Value = match next_message(&mut socket).await {
        WsMessage::Text(text) => serde_json::from_str(&text).unwrap(),
        other => panic!("expected control_state, got {other:?}"),
    };
    assert_eq!(
        control_state,
        json!({"type":"control_state","enabled":false,"active":false})
    );
    let error: Value = match next_message(&mut socket).await {
        WsMessage::Text(text) => serde_json::from_str(&text).unwrap(),
        other => panic!("expected error, got {other:?}"),
    };
    assert_eq!(
        error,
        json!({"type":"error","code":"FORBIDDEN","capability":"screen.control"})
    );
    socket.send(WsMessage::Ping(vec![5].into())).await.unwrap();
    assert!(matches!(
        next_message(&mut socket).await,
        WsMessage::Pong(data) if data.as_ref() == [5]
    ));
    server.abort();
}

/// Clipboard set/get round-trips through the injected host clipboard and the
/// 1s poll pushes host-side changes without echoing the client's own write.
#[tokio::test]
async fn clipboard_round_trip_and_host_changes_push_sync() {
    if !screen::supported() {
        eprintln!("skipping: desktop capture is unavailable in this test session");
        return;
    }
    let Some(display) = first_display().await else {
        eprintln!("skipping: this host has no display");
        return;
    };
    let (authority, paired) = paired_control_authority(&["screen.view", "screen.control"]).await;
    let (addr, server) = serve_stream_app(authority, DesktopService::for_tests(true, true)).await;
    let mock = MockClipboard::new("host-initial");
    set_test_clipboard(Box::new(mock.clone()));
    set_test_capture(fake_capture());
    let mut socket = connect_stream(addr, &paired.device_token).await;
    let meta = start_stream(&mut socket, &display, 320).await;
    assert_eq!(meta["codec"], "jpeg");

    socket
        .send(WsMessage::Text(
            json!({"type":"clipboard_get"}).to_string().into(),
        ))
        .await
        .unwrap();
    assert_eq!(
        next_clipboard_sync(&mut socket).await.as_deref(),
        Some("host-initial")
    );

    socket
        .send(WsMessage::Text(
            json!({"type":"clipboard_set","text":"from-client"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while mock.writes() == 0 && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(mock.text(), "from-client");
    assert_eq!(mock.writes(), 1);

    // Another app changes the host clipboard; the next poll must push it, and
    // it must be the host value, not an echo of the client's write.
    mock.set("from-host");
    assert_eq!(
        next_clipboard_sync(&mut socket).await.as_deref(),
        Some("from-host")
    );
    server.abort();
}

/// A payload above 256 KiB is rejected before it reaches the host clipboard.
#[tokio::test]
async fn clipboard_oversized_payload_is_rejected() {
    if !screen::supported() {
        eprintln!("skipping: desktop capture is unavailable in this test session");
        return;
    }
    let (authority, paired) = paired_control_authority(&["screen.view", "screen.control"]).await;
    let (addr, server) = serve_stream_app(authority, DesktopService::for_tests(true, true)).await;
    let mock = MockClipboard::new("untouched");
    set_test_clipboard(Box::new(mock.clone()));
    let mut socket = connect_stream(addr, &paired.device_token).await;
    let oversized = "a".repeat(screen::MAX_CLIPBOARD_BYTES + 1);
    socket
        .send(WsMessage::Text(
            json!({"type":"clipboard_set","text":oversized})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let error: Value = match next_message(&mut socket).await {
        WsMessage::Text(text) => serde_json::from_str(&text).unwrap(),
        other => panic!("expected error, got {other:?}"),
    };
    assert_eq!(error["code"], "INVALID_REQUEST");
    assert_eq!(mock.writes(), 0, "oversized text must never reach the host");
    socket.send(WsMessage::Ping(vec![6].into())).await.unwrap();
    assert!(matches!(
        next_message(&mut socket).await,
        WsMessage::Pong(data) if data.as_ref() == [6]
    ));
    server.abort();
}

/// Reconfigure applies clamped settings in place and replies with a full meta
/// while the same stream keeps delivering frames.
#[tokio::test]
async fn reconfigure_updates_meta_and_keeps_the_stream_live() {
    if !screen::supported() {
        eprintln!("skipping: desktop capture is unavailable in this test session");
        return;
    }
    let Some(display) = first_display().await else {
        eprintln!("skipping: this host has no display");
        return;
    };
    let (authority, paired) = paired_control_authority(&["screen.view"]).await;
    let (addr, server) = serve_stream_app(authority, DesktopService::for_tests(true, false)).await;
    set_test_capture(fake_capture());
    let mut socket = connect_stream(addr, &paired.device_token).await;
    start_stream(&mut socket, &display, 320).await;

    socket
        .send(WsMessage::Text(
            json!({"type":"reconfigure","fps":4,"maxWidth":640,"bitrate":9000,"quality":50})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let meta = next_meta(&mut socket).await;
    assert_eq!(meta["display"], display);
    assert_eq!(meta["fps"], 4);
    assert_eq!(meta["maxWidth"], 640);
    assert_eq!(meta["bitrate"], 9000);
    assert_eq!(meta["codec"], "jpeg");

    // The socket and capture worker are still alive after the hot update.
    socket
        .send(WsMessage::Text(
            json!({"type":"keyframe"}).to_string().into(),
        ))
        .await
        .unwrap();
    let packet = next_binary(&mut socket).await;
    assert!(
        screen::decode_frame(&packet).is_ok(),
        "the stream must keep publishing valid frames"
    );
    server.abort();
}

/// `switch_display` no longer drops control; the meta carries the same
/// authoritative settings fields as reconfigure.
#[tokio::test]
async fn switch_display_preserves_control_and_sends_extended_meta() {
    if !screen::supported() {
        eprintln!("skipping: desktop capture is unavailable in this test session");
        return;
    }
    let Some(display) = first_display().await else {
        eprintln!("skipping: this host has no display");
        return;
    };
    let (authority, paired) = paired_control_authority(&["screen.view", "screen.control"]).await;
    let (addr, server) = serve_stream_app(authority, DesktopService::for_tests(true, true)).await;
    set_test_capture(fake_capture());
    let mut socket = connect_stream(addr, &paired.device_token).await;
    let legacy_meta = start_stream(&mut socket, &display, 320).await;
    assert!(legacy_meta.get("cursorEpoch").is_none());
    let cursor_epoch = if cfg!(target_os = "macos") {
        write_json(
            &mut socket,
            json!({"type":"desktop_capabilities","version":1,
            "requestId":"10000000-0000-4000-8000-000000000001",
            "capabilities":{"cursorModes":["positionReliableV1"]}}),
        )
        .await;
        // The initial legacy control_state may still be queued. No cursor
        // update from this epoch is allowed before the refreshed meta.
        let mut started = false;
        loop {
            let text = next_json(&mut socket).await;
            match text["type"].as_str() {
                Some("desktop_capabilities_ok") => started = true,
                Some("cursor_state") => panic!("cursor update preceded its metadata"),
                Some("meta") => {
                    assert!(started);
                    break Some(text["cursorEpoch"].as_u64().unwrap());
                }
                Some("control_state") => {}
                other => panic!("unexpected message: {other:?}"),
            }
        }
    } else {
        None
    };

    write_json(
        &mut socket,
        json!({"type":"switch_display","display":display}),
    )
    .await;
    let meta = loop {
        let text = next_json(&mut socket).await;
        if text["type"] == "meta" {
            break text;
        }
        if text["type"] == "cursor_state" {
            assert_eq!(
                text["epoch"].as_u64(),
                cursor_epoch,
                "new epoch preceded its metadata"
            );
        }
    };
    if let Some(previous) = cursor_epoch {
        let next = meta["cursorEpoch"].as_u64().unwrap();
        assert_ne!(next, previous);
    }
    assert_eq!(meta["display"], display);
    assert_eq!(meta["fps"], 3);
    assert_eq!(meta["maxWidth"], 320);
    assert_eq!(meta["bitrate"], 4000);
    assert_eq!(meta["codec"], "jpeg");
    server.abort();
}

/// The display-switch rebind flushes old-display work but keeps the controller
/// token valid, so an active control session survives the switch.
#[test]
fn display_rebind_flushes_queue_and_preserves_the_control_token() {
    let (controller, probe) = InputController::for_tests(None);
    let mut input = Some(controller);
    rebind_controller(&mut input);
    assert!(input.is_some(), "control must not be dropped on a switch");
    assert_eq!(probe.queued(), 0, "old-display work is discarded");
    assert!(
        probe.emit(),
        "the controller token must survive a display switch"
    );
}

// ---------------------------------------------------------------------------
// P2 host upgrades: client stats telemetry
// ---------------------------------------------------------------------------

/// `recover` carries camelCase `fromSeq`, is view-only, and the new optional
/// `start`/`stats` fields default when absent (old clients) and parse when sent.
#[test]
fn ltr_and_delay_fields_parse_and_default() {
    let msg = serde_json::from_str::<ClientMessage>(r#"{"type":"recover","fromSeq":17}"#)
        .expect("recover parses");
    assert!(matches!(msg, ClientMessage::Recover { _from_seq: 17 }));
    assert!(!msg.input());
    assert!(serde_json::from_str::<ClientMessage>(r#"{"type":"recover","from_seq":17}"#).is_err());

    let old = serde_json::from_str::<ClientMessage>(r#"{"type":"start","display":"1"}"#)
        .expect("legacy start parses");
    assert!(matches!(old, ClientMessage::Start { ref features, .. } if features.is_empty()));
    let new = serde_json::from_str::<ClientMessage>(
        r#"{"type":"start","display":"1","features":["ltr","delayAbr"]}"#,
    )
    .expect("start with features parses");
    assert!(
        matches!(new, ClientMessage::Start { ref features, .. } if features == &["ltr", "delayAbr"])
    );

    let stats = serde_json::from_str::<ClientMessage>(
        r#"{"type":"stats","ackedSeq":1,"lostFrames":0,"receivedFrames":1,"jitterMs":1,"rttMs":1,"ltrAcks":[5,6],"queueMs":30,"trendMs":-2}"#,
    )
    .expect("extended stats parse");
    match stats {
        ClientMessage::Stats {
            ltr_acks,
            queue_ms,
            trend_ms,
            ..
        } => {
            assert_eq!(ltr_acks, Some(vec![5, 6]));
            assert_eq!(queue_ms, Some(30));
            assert_eq!(trend_ms, Some(-2));
        }
        _ => panic!("expected stats"),
    }
}

/// The shared stats contract is camelCase, complete and view-only.
#[test]
fn stats_message_parses_camel_case_and_never_requires_control() {
    let msg = serde_json::from_str::<ClientMessage>(
        r#"{"type":"stats","ackedSeq":42,"lostFrames":3,"receivedFrames":97,"jitterMs":12,"rttMs":80}"#,
    )
    .expect("stats message parses");
    match &msg {
        ClientMessage::Stats {
            acked_seq,
            lost_frames,
            received_frames,
            jitter_ms,
            rtt_ms,
            ..
        } => assert_eq!(
            (
                *acked_seq,
                *lost_frames,
                *received_frames,
                *jitter_ms,
                *rtt_ms
            ),
            (42, 3, 97, 12, 80)
        ),
        _ => panic!("expected stats"),
    }
    // Telemetry only: `screen.view` is sufficient, `screen.control` is not.
    assert!(!msg.input());
    assert_eq!(gate(true, true, false, msg.input()), Ok(()));
    assert_eq!(
        gate(true, false, false, msg.input()),
        Err("DESKTOP_DISABLED")
    );
    // snake_case, partial payloads and negative counters are rejected.
    for bad in [
        r#"{"type":"stats","acked_seq":1,"lost_frames":0,"received_frames":1,"jitter_ms":0,"rtt_ms":0}"#,
        r#"{"type":"stats","ackedSeq":1}"#,
        r#"{"type":"stats","ackedSeq":-1,"lostFrames":0,"receivedFrames":1,"jitterMs":0,"rttMs":0}"#,
        r#"{"type":"stats","ackedSeq":1,"lostFrames":0,"receivedFrames":1,"jitterMs":0,"rttMs":0,"extra":1}"#,
    ] {
        assert!(serde_json::from_str::<ClientMessage>(bad).is_err(), "{bad}");
    }
}

#[test]
fn loss_permille_hook_is_bounded_and_readable() {
    // The transport hook is a plain global; it must never exceed 1000 even if
    // a hostile peer reports nonsense counters.
    record_desktop_loss_permille(50);
    assert_eq!(current_loss_permille(), 50);
    record_desktop_loss_permille(5_000);
    assert_eq!(current_loss_permille(), 1000);
    record_desktop_loss_permille(0);
    assert_eq!(current_loss_permille(), 0);
}
