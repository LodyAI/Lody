use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_kernel::{FrozenTurnInvocation, TurnSourceKind, WarmAgentHandle};
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, MachineId, McpHttpHeader, McpServerMount, McpServerTransport,
    SessionId, UserId, WorkspaceId,
};
use lody_runtime::McpStdioMountBuilder;
pub use mcp_mounts::auth_local::McpFileGrant;
use mcp_mounts::auth_local::StoredCredential;
use mcp_mounts::auth_local::{CredentialFailure, LocalAuth, LocalMcpCredentialResolver};
use mcp_mounts::{
    McpMountContext, McpTurnAdmission, McpTurnContext, McpWorkspaceBinding, MountEnv,
    build_session_mcp_mounts, contains_reserved_mcp_env_reference, external_mcp_digest,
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
    let selected = load_external_mcp(
        hub.as_ref(),
        &ws,
        &sid,
        &ids,
        &env,
        &McpMountContext::default(),
    )
    .mounts;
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

    for mount in &mounts {
        let debug = format!("{mount:?}");
        assert!(debug.contains("[REDACTED]"));
        assert!(!debug.contains("bearer-fixture"));
        assert!(!debug.contains("key-fixture"));
    }
    let explicit_bearer = McpServerMount {
        name: "built-in".into(),
        transport: McpServerTransport::Http {
            url: "https://localhost/path-secret".into(),
            bearer_token: Some("direct-bearer-secret".into()),
            headers: vec![McpHttpHeader {
                name: "Authorization".into(),
                value: "header-secret".into(),
            }],
        },
    };
    let debug = format!("{explicit_bearer:?}");
    assert!(debug.contains("[REDACTED]"));
    for secret in ["path-secret", "direct-bearer-secret", "header-secret"] {
        assert!(!debug.contains(secret));
    }

    let original = external_mcp_digest(&mounts);
    let mut previous = original.clone();
    for (name, value) in [
        ("HOME", "/another/home"),
        ("HEADER_KEY", "key-rotated"),
        ("MCP_TOKEN", "bearer-rotated"),
    ] {
        env.0.insert(name.to_owned(), value.to_owned());
        let new = external_mcp_digest(
            &load_external_mcp(
                hub.as_ref(),
                &ws,
                &sid,
                &ids,
                &env,
                &McpMountContext::default(),
            )
            .mounts,
        );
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
    let mounts = load_external_mcp(
        hub.as_ref(),
        &ws,
        &sid,
        &ids,
        &env,
        &McpMountContext::default(),
    );
    assert_eq!(mounts.unverified, ["local-auth".to_string()].into());
    let mounts = mounts.mounts;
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
        (
            "local-auth",
            "local MCP credentials require the verified machine account",
        ),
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

struct VaultFixture(RwLock<Option<Value>>);

impl LocalMcpCredentialResolver for VaultFixture {
    fn read(&self, key: &str) -> Result<Option<StoredCredential>, CredentialFailure> {
        // Computed independently using Node's JSON.stringify and createHash.
        assert_eq!(
            key,
            "bdac06c3d9c59c2bcbfc2558bcf52c251c6a3cbaa943d32d4fc2bcc467bd7159"
        );
        Ok(self
            .0
            .read()
            .as_ref()
            .map(|record| serde_json::from_value(record.clone()).unwrap()))
    }
}

#[test]
fn encrypted_mount_requires_matching_verified_binding_and_current_oauth_credentials() {
    let root = tempfile::tempdir().unwrap();
    let machine = MachineId("mcp-host".into());
    let ws = WorkspaceId("encrypted-mcp".into());
    let sid = SessionId("bound".into());
    let hub = LoroEngineHub::open_dir(root.path(), machine.clone()).unwrap();
    put_server(
        &hub,
        &ws,
        "local-auth",
        json!({
            "transport": "http",
            "url": "https://${MCP_HOST}/mcp",
            "authentication": "local",
            "headers": {"X-Public": "${PUBLIC_VALUE}"},
        }),
    );
    put_server(
        &hub,
        &ws,
        "stdio",
        json!({
            "transport": "stdio",
            "command": "tools",
            "env": {"LOCAL_MODE": "${PUBLIC_VALUE}"},
            "envPassthrough": ["MCP_HOST"],
        }),
    );
    hub.configure_workspace_e2ee(&ws, [42; 32], [19; 32], &[])
        .unwrap();
    let account = UserId("account".into());
    let target = r#"{"transport":"http","url":"https://mcp.example.test/mcp","authentication":"local","headers":{"X-Public":"${PUBLIC_VALUE}"}}"#;
    let vault = VaultFixture(RwLock::new(Some(json!({
        "target": target,
        "settings": {"mode":"oauth", "headers":{"X-Vault":"vault-header"}},
        "expiresAt": 2000,
        "tokens":{"access_token":"oauth-v1", "token_type":"Bearer", "refresh_token":"unused"}
    }))));
    let env = MountEnv(
        [
            ("MCP_HOST".into(), "mcp.example.test".into()),
            ("PUBLIC_VALUE".into(), "docs".into()),
        ]
        .into(),
    );
    let ids = ["local-auth", "stdio"].map(str::to_owned);
    let resolve = |binding| {
        load_external_mcp(
            hub.as_ref(),
            &ws,
            &sid,
            &ids,
            &env,
            &McpMountContext {
                binding,
                auth: Some(LocalAuth {
                    machine: &machine,
                    workspace: &ws,
                    account: &account,
                    now_ms: &|| 1000,
                    resolver: &vault,
                }),
            },
        )
        .mounts
    };
    let unlocked = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let trust_state = Arc::clone(&unlocked);
    let trusted_workspace = ws.clone();
    let admission = McpTurnAdmission {
        engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
        was_encrypted: true,
        trust: Some(Arc::new(move |workspace, genesis| {
            workspace == &trusted_workspace
                && genesis == hex::encode([42; 32])
                && trust_state.load(std::sync::atomic::Ordering::SeqCst)
        })),
        turn_verified: true,
    };
    let synced = McpTurnContext::for_synced_turn(
        Arc::clone(&admission.engine),
        admission.was_encrypted,
        admission.trust.clone(),
    );
    let verified = || admission.binding(&ws);
    assert!(resolve(synced.admission.unwrap().binding(&ws)).is_empty());
    assert!(resolve(McpWorkspaceBinding::Unverified).is_empty());
    assert!(
        resolve(McpWorkspaceBinding::VerifiedEncrypted(hex::encode(
            [24; 32]
        )))
        .is_empty()
    );
    assert!(resolve(McpWorkspaceBinding::Blocked("workspace is locked")).is_empty());

    let mounts = resolve(verified());
    let [remote, stdio] = mounts.as_slice() else {
        panic!("expected selected HTTP and stdio mounts");
    };
    let McpServerTransport::Http { headers, .. } = &remote.transport else {
        panic!("expected an HTTP mount");
    };
    assert!(headers.iter().any(|header| {
        header.name.eq_ignore_ascii_case("authorization") && header.value == "Bearer oauth-v1"
    }));
    assert!(
        headers
            .iter()
            .any(|header| header.name == "x-vault" && header.value == "vault-header")
    );
    assert!(
        headers
            .iter()
            .any(|header| header.name == "X-Public" && header.value == "docs")
    );
    let McpServerTransport::Stdio { env, .. } = &stdio.transport else {
        panic!("expected a stdio mount");
    };
    assert_eq!(
        env.iter()
            .map(|item| item.value.as_str())
            .collect::<Vec<_>>(),
        ["docs", "mcp.example.test"]
    );

    vault.0.write().as_mut().unwrap()["tokens"]["access_token"] = json!("oauth-v2");
    let rotated = resolve(verified());
    let warm = WarmAgentHandle {
        agent_instance_id: "warm".into(),
        adapter_id: "adapter".into(),
        mcp_selection_digest: external_mcp_digest(&mounts),
        owner_user_id: account.0.clone(),
        advertises_session_activity: false,
    };
    let mut next_turn = FrozenTurnInvocation {
        turn_id: "next".into(),
        requester_user_id: account.0.clone(),
        prompt_text: "next".into(),
        source: TurnSourceKind::Human,
        adapter_id: warm.adapter_id.clone(),
        mcp_selection_digest: external_mcp_digest(&mounts),
        signed_intent_verified: true,
        from_inbox: false,
    };
    assert!(warm.compatible_with(&next_turn));
    next_turn.mcp_selection_digest = external_mcp_digest(&rotated);
    assert!(!warm.compatible_with(&next_turn));

    vault.0.write().as_mut().unwrap()["target"] =
        json!(target.replace("mcp.example.test", "other.example.test"));
    assert_eq!(resolve(verified()), &mounts[1..]);
    vault.0.write().as_mut().unwrap()["target"] = json!(target);
    vault.0.write().as_mut().unwrap()["expiresAt"] = json!(1000);
    assert_eq!(resolve(verified()), &mounts[1..]);
    *vault.0.write() = None;
    assert_eq!(resolve(verified()), &mounts[1..]);
    unlocked.store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(resolve(verified()).is_empty());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn missing_linux_helper_uses_only_private_matching_machine_secrets() {
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};
    struct Helper<'a>(&'a Path, &'a str);
    impl LocalMcpCredentialResolver for Helper<'_> {
        fn read(&self, key: &str) -> Result<Option<StoredCredential>, CredentialFailure> {
            mcp_mounts::auth_local::read_with_helper(
                key,
                &self.0.join(self.1),
                &[],
                Some(self.0),
                Some(self.0),
            )
        }
    }
    let root = tempfile::tempdir().unwrap();
    let secret = root.path().join("LODY_MCP_CREDENTIALS");
    let machine = MachineId("headless".into());
    let hub = LoroEngineHub::open_dir(root.path(), machine.clone()).unwrap();
    let ws = WorkspaceId("local".into());
    let sid = SessionId("test".into());
    let user = UserId("owner".into());
    let target = json!({"transport":"http","url":"https://metrics.example.test/mcp","authentication":"local"});
    put_server(&hub, &ws, "metrics", target.clone());
    let entry = json!({
        "machineId":machine.0, "workspaceId":ws.0, "userId":user.0, "serverId":"metrics",
        "target":target, "settings":{"mode":"manual","bearerToken":"fixture-v1"}
    });
    let write = |data: &Value| {
        fs::write(&secret, serde_json::to_vec(data).unwrap()).unwrap();
        fs::set_permissions(&secret, fs::Permissions::from_mode(0o600)).unwrap();
    };
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let _guard = runtime.enter();
    let absent = Helper(root.path(), "missing-secret-tool");
    fs::write(root.path().join("denied"), b"").unwrap();
    let denied = Helper(root.path(), "denied");
    let resolve = |resolver: Option<&dyn LocalMcpCredentialResolver>| {
        load_external_mcp(
            hub.as_ref(),
            &ws,
            &sid,
            &["metrics".into()],
            &MountEnv(Default::default()),
            &McpMountContext {
                binding: McpWorkspaceBinding::Plaintext,
                auth: resolver.map(|resolver| LocalAuth {
                    machine: &machine,
                    workspace: &ws,
                    account: &user,
                    now_ms: &|| 1000,
                    resolver,
                }),
            },
        )
        .mounts
    };
    let grant = McpFileGrant::new(root.path(), &machine.0, &ws.0, &user.0, "metrics").unwrap();
    let endpoint = target["url"].as_str().unwrap();
    grant.persist(endpoint, "fallback-only").unwrap();
    assert_eq!(resolve(Some(&absent)).len(), 1);
    assert!(resolve(Some(&denied)).is_empty());
    write(&json!([entry]));
    assert!(resolve(None).is_empty());
    assert!(resolve(Some(&denied)).is_empty());
    let mounts = resolve(Some(&absent));
    let [
        McpServerMount {
            transport: McpServerTransport::Http { headers, .. },
            ..
        },
    ] = mounts.as_slice()
    else {
        panic!("expected one authenticated HTTP mount");
    };
    assert!(
        headers
            .iter()
            .any(|header| header.name.eq_ignore_ascii_case("authorization")
                && header.value == "Bearer fixture-v1")
    );
    assert!(!format!("{mounts:?}").contains("fixture-v1"));
    let mut rotated = entry.clone();
    rotated["settings"]["bearerToken"] = json!("fixture-v2");
    write(&json!([rotated]));
    let fresh = resolve(Some(&absent));
    assert_eq!(fresh.len(), 1);
    assert_ne!(external_mcp_digest(&mounts), external_mcp_digest(&fresh));
    for key in ["machineId", "workspaceId", "userId", "serverId"] {
        let mut foreign = entry.clone();
        foreign[key] = json!("other");
        write(&json!([foreign]));
        assert!(resolve(Some(&absent)).is_empty());
    }
    let mut changed = entry.clone();
    changed["target"]["url"] = json!("https://different.example.test/mcp");
    write(&json!([changed]));
    assert!(resolve(Some(&absent)).is_empty());
    write(&json!([entry, rotated]));
    assert!(resolve(Some(&absent)).is_empty());
    write(&json!([entry]));
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(resolve(Some(&absent)).is_empty());
    write(&json!([entry]));
    let moved = root.path().join("moved");
    assert!(grant.remove().unwrap());
    fs::rename(&secret, &moved).unwrap();
    assert!(resolve(Some(&absent)).is_empty());
    grant.persist(endpoint, "fallback-only").unwrap();
    symlink(&moved, &secret).unwrap();
    assert!(resolve(Some(&absent)).is_empty());

    fs::remove_file(&moved).unwrap();
    assert!(resolve(Some(&absent)).is_empty());
    fs::remove_file(&secret).unwrap();
    let local = resolve(Some(&absent));
    assert_eq!(local.len(), 1);
    assert_ne!(external_mcp_digest(&local), external_mcp_digest(&mounts));
    assert!(!format!("{local:?}").contains("fallback-only"));
    grant.persist(endpoint, "rotated").unwrap();
    let fresh = resolve(Some(&absent));
    assert_eq!(fresh.len(), 1);
    assert_ne!(external_mcp_digest(&fresh), external_mcp_digest(&local));
    grant
        .persist("https://other.example.test/mcp", "wrong-host")
        .unwrap();
    assert!(resolve(Some(&absent)).is_empty());
    assert!(grant.persist("http://metrics.example.test", "bad").is_err());
    assert!(grant.persist(endpoint, "bad\nheader").is_err());
    grant.persist(endpoint, "rotated").unwrap();
    let dir = root.path().join("auth/mcp");
    let file = fs::read_dir(&dir).unwrap().next().unwrap().unwrap().path();
    assert_eq!(
        fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    for i in 0..4 {
        let mut ids = [
            machine.0.as_str(),
            ws.0.as_str(),
            user.0.as_str(),
            "metrics",
        ];
        ids[i] = "unrelated";
        let foreign = McpFileGrant::new(root.path(), ids[0], ids[1], ids[2], ids[3]).unwrap();
        assert!(!foreign.remove().unwrap());
    }
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(resolve(Some(&absent)).is_empty());
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    let alias = root.path().join("original");
    fs::rename(&file, &alias).unwrap();
    symlink(&alias, &file).unwrap();
    assert!(resolve(Some(&absent)).is_empty());
    assert!(grant.persist(endpoint, "unsafe").is_err());
    assert!(grant.remove().is_err());
    fs::rename(&alias, &file).unwrap();
    assert_eq!(resolve(Some(&absent)).len(), 1);
    assert!(grant.remove().unwrap());
    assert!(!grant.remove().unwrap());
    assert!(resolve(Some(&absent)).is_empty());
    fs::rename(&dir, &alias).unwrap();
    symlink(&alias, &dir).unwrap();
    assert!(grant.persist(endpoint, "unsafe").is_err());
}
