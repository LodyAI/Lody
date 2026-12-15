use lody_engine::LoroEngineHub;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, MachineId, McpServerTransport, SessionId, WorkspaceId,
};
use lody_runtime::McpStdioMountBuilder;
use mcp_mounts::{
    MountEnv, build_session_mcp_mounts, contains_reserved_mcp_env_reference, external_mcp_digest,
    load_external_mcp, resolve_external_mcp,
};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;

#[path = "../src/mcp_mounts.rs"]
mod mcp_mounts;

fn put_server(hub: &LoroEngineHub, ws: &WorkspaceId, name: &str, connection: Value) {
    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", ws.0),
    };
    let record = json!({
        "name": name,
        "transport": connection["transport"],
        "connection": connection,
    });
    hub.flock_put_batch(ws, &room, &[(&["mcpServer", name], &record)])
        .expect("persist MCP configuration");
}

#[tokio::test]
async fn external_credentials_reach_the_mount_and_rotation_changes_its_digest() {
    let dir = tempfile::tempdir().unwrap();
    let machine = MachineId("mcp-host".into());
    let hub = LoroEngineHub::open_dir(dir.path(), machine.clone()).unwrap();
    let ws = WorkspaceId("local".into());
    let sid = SessionId("mcp-config".into());

    put_server(
        &hub,
        &ws,
        "files",
        json!({
            "transport": "stdio",
            "command": "${MCP_BIN}",
            "args": ["--scope=${SCOPE}", "${NON_RECURSIVE}"],
            "env": {"API_KEY": "${MCP_TOKEN}", "MODE": "literal", "OVERRIDE": "explicit"},
            "envPassthrough": ["HOME", "OVERRIDE", "HOME"],
        }),
    );
    for transport in ["http", "sse"] {
        put_server(
            &hub,
            &ws,
            transport,
            json!({
                "transport": transport,
                "url": "https://${MCP_HOST}/mcp",
                "bearerToken": "${MCP_TOKEN}",
                "headers": {"X-API-Key": "${HEADER_KEY}", "X-Scope": "project-${SCOPE}"},
            }),
        );
    }

    let mut env = MountEnv(
        [
            ("MCP_BIN", "/opt/test/mcp"),
            ("SCOPE", "docs"),
            ("NON_RECURSIVE", "${SCOPE}"),
            ("MCP_TOKEN", "bearer-fixture"),
            ("HOME", "/home/test"),
            ("OVERRIDE", "from-host"),
            ("MCP_HOST", "mcp.example.test"),
            ("HEADER_KEY", "key-fixture"),
        ]
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .into(),
    );
    let ids = ["files", "http", "sse"].map(str::to_owned);
    let selected = load_external_mcp(hub.as_ref(), &ws, &sid, &ids, &env);
    let mounts = build_session_mcp_mounts(
        &Arc::new(RwLock::new(None)),
        None,
        &machine,
        &ws,
        &sid,
        Path::new("."),
        &selected,
    );

    let [files, http, sse] = mounts.as_slice() else {
        panic!("expected all three selected transports");
    };
    let McpServerTransport::Stdio {
        command,
        args,
        env: stdio_env,
    } = &files.transport
    else {
        panic!("expected stdio mount");
    };
    assert_eq!(command, Path::new("/opt/test/mcp"));
    assert_eq!(args, &["--scope=docs", "${SCOPE}"]);
    assert_eq!(
        stdio_env
            .iter()
            .map(|pair| (pair.name.as_str(), pair.value.as_str()))
            .collect::<Vec<_>>(),
        [
            ("API_KEY", "bearer-fixture"),
            ("HOME", "/home/test"),
            ("MODE", "literal"),
            ("OVERRIDE", "explicit")
        ]
    );
    let McpServerTransport::Http {
        url: http_url,
        headers: http_headers,
        ..
    } = &http.transport
    else {
        panic!("expected HTTP mount");
    };
    let McpServerTransport::Sse {
        url: sse_url,
        headers: sse_headers,
    } = &sse.transport
    else {
        panic!("expected SSE mount");
    };
    assert_eq!(http_url, "https://mcp.example.test/mcp");
    assert_eq!(sse_url, http_url);
    assert_eq!(sse_headers, http_headers);
    assert_eq!(
        http_headers
            .iter()
            .map(|pair| (pair.name.as_str(), pair.value.as_str()))
            .collect::<Vec<_>>(),
        [
            ("Authorization", "Bearer bearer-fixture"),
            ("X-API-Key", "key-fixture"),
            ("X-Scope", "project-docs")
        ]
    );

    let original = external_mcp_digest(&mounts);
    let mut previous = original.clone();
    for (name, value) in [
        ("HOME", "/another/home"),
        ("HEADER_KEY", "key-rotated"),
        ("MCP_TOKEN", "bearer-rotated"),
    ] {
        env.0.insert(name.to_owned(), value.to_owned());
        let new = external_mcp_digest(&load_external_mcp(hub.as_ref(), &ws, &sid, &ids, &env));
        assert_ne!(new, previous);
        previous = new;
    }
    assert_ne!(previous, original);
    assert!(!previous.contains("bearer-rotated"));
}

#[tokio::test]
async fn bad_catalog_entries_warn_without_disclosing_connection_values() {
    let root = tempfile::tempdir().unwrap();
    let log_dir = root.path().join("logs");
    let log_guard = lody_telemetry::init_telemetry(lody_telemetry::TelemetryConfig {
        level: Some("warn".into()),
        log_dir: Some(log_dir.clone()),
        ..Default::default()
    });
    let hub = LoroEngineHub::open_dir(
        root.path().join("repo").as_path(),
        MachineId("mcp-host".into()),
    )
    .unwrap();
    let ws = WorkspaceId("local".into());
    let sid = SessionId("mcp-invalid".into());
    for (name, connection) in [
        (
            "missing-env",
            json!({"transport":"stdio", "command":"${MISSING_EXECUTABLE}"}),
        ),
        (
            "blocked-env",
            json!({"transport":"stdio", "command":"mcp", "envPassthrough":["lody_e2ee_offer"]}),
        ),
        (
            "blocked-header",
            json!({"transport":"http", "url":"https://mcp.example.test/", "headers":{"X-Key":"${LODY_APP_SERVER_HOST_SECRET}"}}),
        ),
        (
            "bad-url",
            json!({"transport":"http", "url":"https://url-fixture:raw-url-secret@mcp.test/"}),
        ),
        (
            "bad-auth",
            json!({"transport":"http", "url":"https://mcp.test/", "authentication":{"bearerToken":"inline-auth-secret"}}),
        ),
        (
            "local-auth",
            json!({"transport":"http", "url":"https://mcp.test/", "authentication":"local"}),
        ),
        (
            "bad-token",
            json!({"transport":"http", "url":"https://mcp.test/", "bearerToken":"${INVALID_TOKEN}"}),
        ),
        ("good", json!({"transport":"stdio", "command":"tools"})),
    ] {
        put_server(&hub, &ws, name, connection);
    }
    assert!(contains_reserved_mcp_env_reference(
        "prefix/${LODY_SUPERVISOR_TOKEN}"
    ));
    let ids = [
        "missing-env",
        "blocked-env",
        "blocked-header",
        "bad-url",
        "bad-auth",
        "local-auth",
        "bad-token",
        "good",
    ]
    .map(str::to_owned);
    let env = MountEnv(
        [
            (
                "INVALID_TOKEN".into(),
                "raw-bearer-secret\ninjected-header".into(),
            ),
            (
                "LODY_APP_SERVER_HOST_SECRET".into(),
                "raw-internal-secret".into(),
            ),
        ]
        .into(),
    );
    let mounts = load_external_mcp(hub.as_ref(), &ws, &sid, &ids, &env);
    assert_eq!(mounts.len(), 1);
    assert_eq!(mounts[0].name, "good");

    let encrypted_ws = WorkspaceId("encrypted-mcp".into());
    put_server(
        &hub,
        &encrypted_ws,
        "unbound",
        json!({"transport":"stdio", "command":"tools"}),
    );
    hub.configure_workspace_e2ee(&encrypted_ws, [42; 32], [19; 32], &[])
        .unwrap();
    let data_plane: Arc<dyn DataPlaneSyncPort> = hub;
    assert!(
        resolve_external_mcp(
            Some(data_plane),
            &encrypted_ws,
            &sid,
            vec!["unbound".into()]
        )
        .await
        .is_empty()
    );

    drop(log_guard);
    let logs =
        std::fs::read_to_string(log_dir.join(lody_telemetry::daily_jsonl_file_name("1970-01-01")))
            .expect("write structured MCP diagnostics");
    let events: Vec<Value> = logs
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    for (server, reason) in [
        ("missing-env", "MISSING_EXECUTABLE"),
        ("blocked-env", "reserved child environment"),
        ("blocked-header", "reserved child environment"),
        ("bad-url", "without user information"),
        ("bad-auth", "invalid authentication"),
        ("local-auth", "local MCP credentials are unavailable"),
        ("bad-token", "invalid bearerToken"),
        ("unbound", "no verified binding"),
    ] {
        assert!(
            events.iter().any(|event| {
                let formatted = event.to_string();
                formatted.contains(server) && formatted.contains(reason)
            }),
            "missing warning for {server}"
        );
    }
    for secret in [
        "raw-url-secret",
        "inline-auth-secret",
        "raw-bearer-secret",
        "raw-internal-secret",
    ] {
        assert!(!logs.contains(secret));
    }
}
