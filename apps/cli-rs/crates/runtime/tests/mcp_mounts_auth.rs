use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_kernel::{FrozenTurnInvocation, TurnSourceKind, WarmAgentHandle};
use lody_ports::PortErrorKind;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, MachineId, McpHttpHeader, McpServerMount, McpServerTransport,
    SessionId, UserId, WorkspaceId,
};
use lody_runtime::McpStdioMountBuilder;
use mcp_mounts::auth_local::local_rpc::{LocalMcpRpc, list_http_tools};
use mcp_mounts::auth_local::{
    CredentialFailure, LocalAuth, LocalMcpCredentialResolver, LocalMcpCredentialStore,
    SystemMcpCredentialStore, credential_key, file_vault,
};
use mcp_mounts::{
    McpMachineAccount, McpMountContext, McpTurnAdmission, McpTurnContext, McpWorkspaceBinding,
    MountEnv, build_session_mcp_mounts, contains_reserved_mcp_env_reference, external_mcp_digest,
    load_external_mcp, resolve_external_mcp, resolve_external_mcp_for_turn,
};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use zeroize::Zeroizing;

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
    );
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
        let new = external_mcp_digest(&load_external_mcp(
            hub.as_ref(),
            &ws,
            &sid,
            &ids,
            &env,
            &McpMountContext::default(),
        ));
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
    fn read(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        // Computed independently using Node's JSON.stringify and createHash.
        assert_eq!(
            key,
            "bdac06c3d9c59c2bcbfc2558bcf52c251c6a3cbaa943d32d4fc2bcc467bd7159"
        );
        Ok(self
            .0
            .read()
            .as_ref()
            .map(|record| Zeroizing::new(serde_json::to_vec(record).unwrap())))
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

/// In-memory stand-in for the OS vault, pinned to the TS key of one entry.
#[derive(Default)]
struct MemoryVault(parking_lot::Mutex<std::collections::BTreeMap<String, Vec<u8>>>);

// Node: sha256(JSON.stringify([JSON.stringify(["mcp-host","local","account"]), "docs-mcp"])).
const DOCS_KEY: &str = "1e17b2e37decfe51cdd55569cd3dd8c967c352d31aed0a99819a7d7883838dd8";

impl LocalMcpCredentialResolver for MemoryVault {
    fn read(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, CredentialFailure> {
        assert_eq!(key, DOCS_KEY);
        Ok(self.0.lock().get(key).cloned().map(Zeroizing::new))
    }
}

impl LocalMcpCredentialStore for MemoryVault {
    fn write(&self, key: &str, value: &[u8]) -> Result<(), CredentialFailure> {
        assert_eq!(key, DOCS_KEY);
        self.0.lock().insert(key.to_owned(), value.to_vec());
        Ok(())
    }

    fn remove(&self, key: &str) -> Result<(), CredentialFailure> {
        assert_eq!(key, DOCS_KEY);
        self.0.lock().remove(key);
        Ok(())
    }
}

/// A loopback MCP Streamable HTTP server that answers only the expected bearer token and
/// records every request's credentials.
async fn spawn_mcp_server(
    bearer: String,
) -> (
    u16,
    Arc<parking_lot::Mutex<Vec<(String, Value, Option<String>)>>>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let log = Arc::clone(&log);
            let bearer = bearer.clone();
            tokio::spawn(async move {
                let mut buffer = Vec::new();
                loop {
                    let head_end = loop {
                        if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                            break end + 4;
                        }
                        let mut chunk = [0; 4096];
                        match socket.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buffer.extend_from_slice(&chunk[..n]),
                        }
                    };
                    let head = String::from_utf8_lossy(&buffer[..head_end]).to_lowercase();
                    let header = |name: &str| {
                        head.lines()
                            .find_map(|line| line.strip_prefix(&format!("{name}: ")))
                            .map(str::to_owned)
                    };
                    let length: usize = header("content-length").map_or(0, |v| v.parse().unwrap());
                    while buffer.len() < head_end + length {
                        let mut chunk = [0; 4096];
                        let n = socket.read(&mut chunk).await.unwrap();
                        buffer.extend_from_slice(&chunk[..n]);
                    }
                    let body: Value = serde_json::from_slice(&buffer[head_end..head_end + length])
                        .unwrap_or(Value::Null);
                    buffer.drain(..head_end + length);
                    let authorization = header("authorization").unwrap_or_default();
                    log.lock()
                        .push((authorization.clone(), body.clone(), header("x-team")));
                    let reply = if authorization != format!("bearer {}", bearer.to_lowercase()) {
                        "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n".to_owned()
                    } else {
                        match body["method"].as_str() {
                            Some("initialize") => {
                                let event = format!(
                                    "event: message\ndata: {}\n\n",
                                    json!({"jsonrpc":"2.0","id":body["id"],"result":{
                                        "protocolVersion":"2025-06-18","capabilities":{"tools":{}},
                                        "serverInfo":{"name":"fixture","version":"1"}}})
                                );
                                format!(
                                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nmcp-session-id: fixture-session\r\ncontent-length: {}\r\n\r\n{event}",
                                    event.len()
                                )
                            }
                            Some("tools/list") => {
                                let page = if body["params"]["cursor"] == "page-2" {
                                    json!({"tools":[{"name":"fetch","inputSchema":{}}]})
                                } else {
                                    json!({"tools":[{"name":"search","description":"Search docs","inputSchema":{}}],"nextCursor":"page-2"})
                                };
                                let text = json!({"jsonrpc":"2.0","id":body["id"],"result":page})
                                    .to_string();
                                format!(
                                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{text}",
                                    text.len()
                                )
                            }
                            _ => "HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\n\r\n".to_owned(),
                        }
                    };
                    if socket.write_all(reply.as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    (port, seen)
}

fn files_contain(dir: &Path, needle: &[u8]) -> bool {
    std::fs::read_dir(dir).unwrap().any(|entry| {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files_contain(&path, needle)
        } else {
            std::fs::read(&path).is_ok_and(|bytes| bytes.windows(needle.len()).any(|w| w == needle))
        }
    })
}

#[tokio::test]
async fn local_authentication_reaches_mounts_and_discovery_but_never_the_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let machine = MachineId("mcp-host".into());
    let hub = LoroEngineHub::open_dir(dir.path(), machine.clone()).unwrap();
    let ws = WorkspaceId("local".into());
    let account = UserId("account".into());
    let canary = format!("canary-{}", uuid::Uuid::new_v4().simple());
    let (port, seen) = spawn_mcp_server(canary.clone()).await;
    let connection = json!({
        "transport": "http",
        "url": "http://${MCP_HOST}/mcp",
        "authentication": "local",
        "headers": {"X-Public": "${PUBLIC_VALUE}"},
    });
    put_server(&hub, &ws, "docs-mcp", connection.clone());
    let server = json!({
        "id": "docs-mcp", "name": "docs-mcp", "transport": "http",
        "createdAt": 1, "updatedAt": 1, "connection": connection,
    });
    let env = MountEnv(
        [
            ("MCP_HOST".to_owned(), format!("127.0.0.1:{port}")),
            ("PUBLIC_VALUE".to_owned(), "docs".to_owned()),
        ]
        .into(),
    );
    let vault = MemoryVault::default();
    let owner = LocalMcpRpc {
        machine: &machine,
        workspace: &ws,
        owner: Some(&account),
        store: &vault,
        host: &env,
        now_ms: &|| 1,
    };
    let request = |action: &str, extra: Value| {
        let mut params = json!({"server": server, "requesterUserId": "account", "action": action});
        params
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        params
    };
    let required = json!({"type":"mcp/authentication","status":"required","hasCredentials":false});
    assert_eq!(
        owner.authentication(&request("status", json!({}))).unwrap(),
        required
    );

    let settings = json!({
        "mode": "manual",
        "bearerToken": canary,
        "headers": {"X-Team": format!("team-{canary}")},
    });
    assert_eq!(
        owner
            .authentication(&request("configure", json!({ "authentication": settings })))
            .unwrap(),
        json!({"type":"mcp/authentication","status":"authorized","hasCredentials":true,"mode":"manual"})
    );
    // The record TS `McpStoredAuthenticationSchema` reads, bound to `mcpConnectionIdentity`.
    let stored: Value = serde_json::from_slice(&vault.0.lock()[DOCS_KEY]).unwrap();
    assert_eq!(
        stored,
        json!({
            "target": format!(
                r#"{{"transport":"http","url":"http://127.0.0.1:{port}/mcp","authentication":"local","headers":{{"X-Public":"${{PUBLIC_VALUE}}"}}}}"#
            ),
            "settings": settings,
        })
    );

    let sid = SessionId("mcp-local-auth".into());
    let mounts = load_external_mcp(
        hub.as_ref(),
        &ws,
        &sid,
        &["docs-mcp".to_owned()],
        &env,
        &McpMountContext {
            binding: McpWorkspaceBinding::Unverified,
            auth: Some(LocalAuth {
                machine: &machine,
                workspace: &ws,
                account: &account,
                now_ms: &|| 1,
                resolver: &vault,
            }),
        },
    );
    let [mount] = mounts.as_slice() else {
        panic!("expected the locally authenticated mount");
    };
    let McpServerTransport::Http { headers, .. } = &mount.transport else {
        panic!("expected an HTTP mount");
    };
    assert!(
        headers
            .iter()
            .any(|h| h.name == "authorization" && h.value == format!("Bearer {canary}"))
    );

    let (url, discovery_headers) = owner
        .list_tools_target(&json!({"server": server, "requesterUserId": "account"}))
        .unwrap();
    assert_eq!(
        list_http_tools(&url, &discovery_headers).await.unwrap(),
        json!({"type":"mcp/tools","tools":[{"name":"search","description":"Search docs"},{"name":"fetch"}]})
    );
    let requests = std::mem::take(&mut *seen.lock());
    assert_eq!(
        requests
            .iter()
            .map(|(_, body, _)| body["method"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "initialize",
            "notifications/initialized",
            "tools/list",
            "tools/list"
        ]
    );
    let team = format!("team-{canary}").to_lowercase();
    assert!(requests.iter().all(|(authorization, _, x_team)| {
        authorization == &format!("bearer {canary}") && x_team.as_deref() == Some(team.as_str())
    }));

    // Without the requester's local credentials the upstream refuses, and the failure is redacted.
    let anonymous = list_http_tools(&url, &[]).await.unwrap_err();
    assert!(!anonymous.to_string().contains(&port.to_string()));

    drop(hub);
    assert!(!files_contain(dir.path(), canary.as_bytes()));

    assert_eq!(
        owner
            .authentication(&request("signout", json!({})))
            .unwrap(),
        required
    );
    assert!(vault.0.lock().is_empty());
    assert_eq!(
        owner.authentication(&request("status", json!({}))).unwrap(),
        required
    );
}

#[test]
fn local_authentication_fails_closed_for_other_accounts_and_malformed_input() {
    let machine = MachineId("mcp-host".into());
    let ws = WorkspaceId("local".into());
    let account = UserId("account".into());
    let env = MountEnv(Default::default());
    let vault = MemoryVault::default();
    let rpc = |owner| LocalMcpRpc {
        machine: &machine,
        workspace: &ws,
        owner,
        store: &vault,
        host: &env,
        now_ms: &|| 1,
    };
    let server = json!({
        "id": "docs-mcp", "name": "docs-mcp", "transport": "http", "createdAt": 1, "updatedAt": 1,
        "connection": {"transport":"http","url":"https://mcp.example.test/mcp","authentication":"local"},
    });
    let configure = |requester: &str, authentication: Value, server: &Value| json!({"server": server, "requesterUserId": requester, "action": "configure", "authentication": authentication});
    let token = json!({"mode": "manual", "bearerToken": "secret-value"});
    for (owner, requester) in [(Some(&account), "intruder"), (None, "account")] {
        let err = rpc(owner)
            .authentication(&configure(requester, token.clone(), &server))
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        let err = rpc(owner)
            .list_tools_target(&json!({"server": server, "requesterUserId": requester}))
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }

    let many: serde_json::Map<String, Value> =
        (0..65).map(|i| (format!("X-{i}"), json!("v"))).collect();
    let literal_server = {
        let mut server = server.clone();
        server["connection"]["bearerToken"] = json!("literal-secret");
        server
    };
    for (authentication, server) in [
        (
            json!({"mode": "manual", "bearerToken": "t", "extra": 1}),
            &server,
        ),
        (json!({"mode": "manual", "headers": many}), &server),
        (
            json!({"mode": "manual", "bearerToken": "x".repeat(16_385)}),
            &server,
        ),
        (token.clone(), &literal_server),
    ] {
        let err = rpc(Some(&account))
            .authentication(&configure("account", authentication, server))
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
    }
    let mut unknown = configure("account", token.clone(), &server);
    unknown["extra"] = json!(true);
    assert_eq!(
        rpc(Some(&account))
            .authentication(&unknown)
            .unwrap_err()
            .kind,
        PortErrorKind::InvalidInput
    );

    // OAuth needs the browser relay this daemon does not run; it answers, never stores.
    let oauth = rpc(Some(&account))
        .authentication(&configure("account", json!({"mode": "oauth"}), &server))
        .unwrap();
    assert_eq!(
        oauth,
        json!({"type":"mcp/authentication","status":"error","hasCredentials":false,"reason":"unsupported"})
    );
    assert!(vault.0.lock().is_empty());
}

#[test]
fn file_backed_mcp_credential_store_matches_ts_layout_and_enforces_owner_only_files() {
    use sha2::{Digest, Sha256};

    let data_dir = tempfile::tempdir().unwrap();
    let store = SystemMcpCredentialStore::from_data_dir(data_dir.path());
    let key = credential_key(
        &MachineId("mcp-host".into()),
        &WorkspaceId("ws-1".into()),
        &UserId("user-1".into()),
        "docs-mcp",
    )
    .expect("credential key");
    let expected_name = format!("{}.secret", hex::encode(Sha256::digest(key.as_bytes())));
    let expected_path = data_dir.path().join("mcp-auth").join(&expected_name);

    assert!(store.read(&key).expect("missing read").is_none());
    store
        .write(&key, br#"{"mode":"manual","token":"first"}"#)
        .expect("write");
    assert_eq!(
        std::fs::read(&expected_path).expect("raw file"),
        br#"{"mode":"manual","token":"first"}"#
    );
    assert_eq!(
        store
            .read(&key)
            .expect("read")
            .as_deref()
            .map(Vec::as_slice),
        Some(br#"{"mode":"manual","token":"first"}"#.as_slice())
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(data_dir.path().join("mcp-auth"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::metadata(&expected_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        std::fs::set_permissions(&expected_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(
            store.read(&key),
            Err(CredentialFailure::Unavailable)
        ));
        std::fs::set_permissions(&expected_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        std::fs::remove_file(&expected_path).unwrap();
        let decoy = data_dir.path().join("decoy.txt");
        std::fs::write(&decoy, b"decoy").unwrap();
        std::os::unix::fs::symlink(&decoy, &expected_path).unwrap();
        assert!(matches!(
            store.read(&key),
            Err(CredentialFailure::Unavailable)
        ));
        assert!(matches!(
            store.write(&key, b"new"),
            Err(CredentialFailure::Unavailable)
        ));
        std::fs::remove_file(&expected_path).unwrap();
    }

    store
        .write(&key, br#"{"mode":"manual","token":"second"}"#)
        .expect("atomic overwrite");
    assert_eq!(
        store
            .read(&key)
            .expect("read")
            .as_deref()
            .map(Vec::as_slice),
        Some(br#"{"mode":"manual","token":"second"}"#.as_slice())
    );
    store.remove(&key).expect("remove");
    store.remove(&key).expect("idempotent remove");
    assert!(store.read(&key).expect("after remove").is_none());
}

#[test]
fn windows_mcp_auth_acl_script_initializes_only_when_requested_and_always_verifies() {
    let dir = Path::new(r"C:\Users\alice\.lody\mcp-auth");
    let init_script = file_vault::windows_owner_acl_script(dir, true);
    assert!(init_script.contains("Set-Acl -LiteralPath $p -AclObject $a"));
    assert!(init_script.contains("SetAccessRuleProtection($true, $false)"));
    assert!(init_script.contains("ReparsePoint"));
    assert!(init_script.contains("GetOwner([Security.Principal.SecurityIdentifier])"));
    assert!(init_script.contains("$r.AccessControlType -eq 'Allow'"));

    let verify_script = file_vault::windows_owner_acl_script(dir, false);
    assert!(!verify_script.contains("Set-Acl"));
    assert!(verify_script.contains("ReparsePoint"));
    assert!(verify_script.contains("GetOwner([Security.Principal.SecurityIdentifier])"));
    assert!(verify_script.contains("$r.AccessControlType -eq 'Allow'"));
}

#[tokio::test]
async fn scoped_self_hosted_data_dir_shares_mcp_auth_between_rpc_and_turn_launch() {
    use lody_ports::{
        BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet, ClockPort,
        ControlPlanePort, EpochMs, MachineAccessCheck, MachineAccessDecision, MonotonicMs,
        PortResult, ProfileId, StreamsSyncToken, WellKnownDiscoveryDocument,
    };

    struct AccountBackend {
        profile: BackendProfile,
        account: UserId,
    }
    impl BackendPort for AccountBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
    }
    impl ControlPlanePort for AccountBackend {
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(self.account.clone()))
        }
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            unreachable!()
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            unreachable!()
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            unreachable!()
        }
    }
    struct FixedClock(u64);
    impl ClockPort for FixedClock {
        fn now_epoch_ms(&self) -> EpochMs {
            EpochMs(self.0)
        }
        fn now_monotonic_ms(&self) -> MonotonicMs {
            MonotonicMs(self.0)
        }
        fn now_iso_utc(&self) -> String {
            "2026-01-01T00:00:00Z".to_string()
        }
    }

    let root = tempfile::tempdir().unwrap();
    let base_data_dir = root.path().join("base-data");
    let scoped_data_dir = base_data_dir.join("servers").join("self-hosted-alpha");
    std::fs::create_dir_all(&scoped_data_dir).unwrap();

    let machine = MachineId("mcp-host".into());
    let ws = WorkspaceId("local".into());
    let sid = SessionId("self-hosted-turn".into());
    let account = UserId("alice".into());
    let hub = LoroEngineHub::open_dir(root.path(), machine.clone()).unwrap();

    let connection = json!({
        "transport": "http",
        "url": "https://mcp.selfhosted.test/mcp",
        "authentication": "local",
    });
    put_server(&hub, &ws, "docs-mcp", connection.clone());

    let store = SystemMcpCredentialStore::from_data_dir(&scoped_data_dir);
    let host = MountEnv(Default::default());
    let now = || 1_000_u64;
    let rpc = LocalMcpRpc {
        machine: &machine,
        workspace: &ws,
        owner: Some(&account),
        store: &store,
        host: &host,
        now_ms: &now,
    };
    let saved = rpc
        .authentication(&json!({
            "action": "configure",
            "requesterUserId": "alice",
            "server": {
                "id": "docs-mcp",
                "name": "docs-mcp",
                "transport": "http",
                "connection": connection,
            },
            "authentication": {
                "mode": "manual",
                "bearerToken": "scoped-secret-token",
            },
        }))
        .expect("save MCP auth into scoped server data dir");
    assert_eq!(saved["status"], json!("authorized"));

    let profile = BackendProfile {
        profile_id: ProfileId("self-hosted".into()),
        server_origin: "https://selfhosted.invalid".into(),
        discovery: WellKnownDiscoveryDocument {
            schema_version: 1,
            instance_id: "self-hosted".into(),
            control_api_url: "https://selfhosted.invalid".into(),
            auth_issuer_url: "https://selfhosted.invalid".into(),
            site_origin: None,
            auth_methods: vec![],
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: CapabilitySet::default(),
        },
        network: BackendNetworkPolicy::default(),
    };
    let backend: Arc<dyn BackendPort> = Arc::new(AccountBackend {
        profile,
        account: account.clone(),
    });
    let clock: Arc<dyn ClockPort> = Arc::new(FixedClock(1_500));

    let make_context = |data_dir: Option<std::path::PathBuf>| McpTurnContext {
        admission: Some(McpTurnAdmission {
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            was_encrypted: false,
            trust: None,
            turn_verified: true,
        }),
        machine_account: Some(McpMachineAccount {
            machine: machine.clone(),
            requester: account.clone(),
            backend: Arc::clone(&backend),
            clock: Arc::clone(&clock),
            data_dir,
        }),
    };

    let scoped_mounts = resolve_external_mcp_for_turn(
        Some(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>),
        &ws,
        &sid,
        vec!["docs-mcp".into()],
        make_context(Some(scoped_data_dir.clone())),
    )
    .await;
    assert_eq!(scoped_mounts.len(), 1);
    let McpServerTransport::Http { headers, .. } = &scoped_mounts[0].transport else {
        panic!("expected HTTP mount");
    };
    assert!(headers.iter().any(|h| {
        h.name.eq_ignore_ascii_case("authorization") && h.value == "Bearer scoped-secret-token"
    }));

    // Credentials stored under the scoped self-hosted dir must not bleed into the base data dir.
    let base_mounts = resolve_external_mcp_for_turn(
        Some(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>),
        &ws,
        &sid,
        vec!["docs-mcp".into()],
        make_context(Some(base_data_dir)),
    )
    .await;
    assert!(
        base_mounts.is_empty(),
        "base data dir must not resolve or mount self-hosted server credentials"
    );
}
