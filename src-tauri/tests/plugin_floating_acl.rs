use tauri::ipc::Origin;

const FLOATING_LABEL: &str = "plugin-floating";

#[test]
fn floating_runtime_acl_allows_only_local_event_listen_and_unlisten() {
    let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    let acl = context.runtime_authority_mut();

    // Positive: plugin-floating local host shell can listen/unlisten lifecycle events,
    // and the grant comes strictly from the dedicated `plugin-floating` capability.
    for command in ["plugin:event|listen", "plugin:event|unlisten"] {
        let resolved = acl
            .resolve_access(command, FLOATING_LABEL, FLOATING_LABEL, &Origin::Local)
            .unwrap_or_else(|| panic!("plugin-floating local host shell must allow {command}"));
        assert!(
            !resolved.is_empty()
                && resolved
                    .iter()
                    .all(|entry| entry.referenced_by.capability == "plugin-floating"),
            "expected {command} on plugin-floating to be granted solely by plugin-floating capability, got {resolved:?}"
        );
    }

    // Negative: plugin-floating must NOT inherit main's broad capabilities or even event emit.
    let forbidden = [
        "plugin:event|emit",
        "plugin:event|emit_to",
        "plugin:fs|read_text_file",
        "plugin:fs|write_text_file",
        "plugin:shell|execute",
        "plugin:shell|open",
        "plugin:dialog|open",
        "plugin:window|close",
        "plugin:window|show",
        "plugin:window|start_dragging",
        "plugin:window|set_position",
        "plugin:window|outer_position",
        "plugin:webview|set_webview_zoom",
        "plugin:notification|notify",
        "plugin:store|get",
        "plugin:clipboard-manager|read_text",
        "plugin:process|restart",
        "plugin:updater|check",
        "plugin:os|platform",
        "plugin:opener|open_path",
    ];
    for command in forbidden {
        assert!(
            acl.resolve_access(command, FLOATING_LABEL, FLOATING_LABEL, &Origin::Local)
                .is_none(),
            "plugin-floating must NOT be allowed {command}"
        );
    }

    // Negative: plugin iframe (se-plugin://) and remote URLs never receive ACL permissions.
    for raw_url in [
        "se-plugin://localhost/org.qincode.board/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333/ui/index.html",
        "https://example.com/",
    ] {
        let remote = Origin::Remote {
            url: raw_url.parse().expect("valid test url"),
        };
        for command in ["plugin:event|listen", "plugin:event|unlisten"] {
            assert!(
                acl.resolve_access(command, FLOATING_LABEL, FLOATING_LABEL, &remote)
                    .is_none(),
                "remote/iframe origin {raw_url} must NOT receive {command}"
            );
        }
    }

    // Negative: unrelated windows never receive plugin-floating's permissions.
    for other_window in ["secondary", "plugin-other", "plugin-floating-2", ""] {
        for command in ["plugin:event|listen", "plugin:event|unlisten"] {
            assert!(
                acl.resolve_access(command, other_window, other_window, &Origin::Local)
                    .is_none(),
                "unrelated window {other_window:?} must NOT receive {command}"
            );
        }
    }

    // Positive sanity check: main window keeps its own capabilities unaffected.
    assert!(acl
        .resolve_access("plugin:event|listen", "main", "main", &Origin::Local)
        .is_some());
    assert!(acl
        .resolve_access("plugin:window|show", "main", "main", &Origin::Local)
        .is_some());
}
