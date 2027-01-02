use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_kernel::{FrozenTurnInvocation, TurnSourceKind, WarmAgentHandle};
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, MachineId, McpHttpHeader, McpServerMount, McpServerTransport,
    SessionId, UserId, WorkspaceId,
};
use lody_runtime::McpStdioMountBuilder;
use mcp_mounts::auth_local::{
    CredentialFailure, LocalAuth, LocalMcpCredentialResolver, SystemMcpCredentialStore,
    credential_key, file_vault,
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
    put_server(
        &hub,
        &encrypted_ws,
        "unapproved-stdio",
        json!({"transport":"stdio", "command":"tools", "env":{"SECRET":"raw-approval-secret"}}),
    );
    hub.configure_workspace_e2ee(&encrypted_ws, [42; 32], [19; 32], &[])
        .unwrap();
    let verified_mounts = load_external_mcp(
        hub.as_ref(),
        &encrypted_ws,
        &sid,
        &["unapproved-stdio".to_string()],
        &env,
        &McpMountContext {
            binding: McpWorkspaceBinding::VerifiedEncrypted(hex::encode([42; 32])),
            auth: None,
        },
    );
    assert!(verified_mounts.is_empty());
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
    let expected_approval_reason = format!(
        "MCP server unapproved-stdio was not run on {}. Its owner approves the exact content in Settings > Machines.",
        sysinfo::System::host_name()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| "this machine".to_owned())
    );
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
        ("unapproved-stdio", expected_approval_reason.as_str()),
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
        "raw-approval-secret",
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

    let before_approval = resolve(verified());
    assert_eq!(
        before_approval
            .iter()
            .map(|m| m.name.as_str())
            .collect::<Vec<_>>(),
        vec!["local-auth"],
        "unapproved stdio MCP server must be withheld until approved by machine owner"
    );
    let approvals = hub
        .control_machine_agents(&ws, json!({"action": "approvals"}))
        .expect("read awaiting approvals");
    let stdio_hash = approvals["approvals"]["awaiting"][0]["hash"]
        .as_str()
        .expect("awaiting stdio hash")
        .to_owned();
    assert_eq!(
        hub.control_machine_agents(
            &ws,
            json!({
                "action": "approve",
                "operationId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                "hash": stdio_hash,
            })
        )
        .expect("approve stdio MCP server")["ok"],
        true
    );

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
        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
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
async fn turn_launch_reads_mcp_auth_only_from_the_scoped_self_hosted_data_dir() {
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

    let key = credential_key(&machine, &ws, &account, "docs-mcp").unwrap();
    let record = json!({
        "target": connection.to_string(),
        "settings": {"mode": "manual", "bearerToken": "scoped-secret-token"},
    });
    SystemMcpCredentialStore::from_data_dir(&scoped_data_dir)
        .write(&key, &serde_json::to_vec(&record).unwrap())
        .expect("seed the shared MCP credential file");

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
            http_relay: None,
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

#[test]
fn encrypted_stdio_mcp_requires_owner_approval_and_blocks_env_change() {
    let root = tempfile::tempdir().unwrap();
    let machine = MachineId("mcp-approval-host".into());
    let ws = WorkspaceId("encrypted-approval-ws".into());
    let sid = SessionId("sess-approval".into());
    let hub = LoroEngineHub::open_dir(root.path(), machine.clone()).unwrap();

    put_server(
        &hub,
        &ws,
        "srv-stdio",
        json!({
            "transport": "stdio",
            "command": "npx",
            "args": ["--flag", "value"],
            "env": {"Z_KEY": "secret-v1", "A_KEY": "alpha"},
            "envPassthrough": ["PATH", "HOME"],
        }),
    );
    put_server(
        &hub,
        &ws,
        "srv-http",
        json!({
            "transport": "http",
            "url": "https://mcp.example.test/mcp",
        }),
    );
    let genesis = [0x33u8; 32];
    hub.configure_workspace_e2ee(&ws, genesis, [0x44u8; 32], &[])
        .unwrap();

    let binding = McpWorkspaceBinding::VerifiedEncrypted(hex::encode(genesis));
    let env = MountEnv(
        [
            ("HOME".into(), "/home/test".into()),
            ("PATH".into(), "/usr/bin".into()),
        ]
        .into(),
    );
    let ids = ["srv-stdio".to_string(), "srv-http".to_string()];

    // 1. Before approval: stdio server is withheld, HTTP server still mounts.
    let before = load_external_mcp(
        hub.as_ref(),
        &ws,
        &sid,
        &ids,
        &env,
        &McpMountContext {
            binding: binding.clone(),
            auth: None,
        },
    );
    assert_eq!(
        before.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(),
        vec!["srv-http"],
        "unapproved stdio MCP server must not mount in an encrypted workspace"
    );

    // 2. Built-in `lody` MCP server (including stdio fallback) is never gated.
    let builtin_builder: Arc<McpStdioMountBuilder> = Arc::new(|_, _, _, _| {
        Some(McpServerMount {
            name: "lody".into(),
            transport: McpServerTransport::Stdio {
                command: std::path::PathBuf::from("lody"),
                args: vec!["mcp-stdio".into()],
                env: vec![],
            },
        })
    });
    let with_builtin = build_session_mcp_mounts(
        &Arc::new(RwLock::new(None)),
        Some(&builtin_builder),
        &machine,
        &ws,
        &sid,
        Path::new("."),
        &before,
    );
    assert_eq!(
        with_builtin
            .iter()
            .map(|m| m.name.as_str())
            .collect::<Vec<_>>(),
        vec!["lody", "srv-http"]
    );

    // 3. The unapproved stdio server is recorded in `awaiting` without env values.
    let approvals = hub
        .control_machine_agents(&ws, json!({"action": "approvals"}))
        .expect("approvals query must succeed for encrypted workspace");
    assert_eq!(approvals["ok"], true);
    let awaiting = approvals["approvals"]["awaiting"]
        .as_array()
        .expect("awaiting array");
    assert_eq!(awaiting.len(), 1);
    let item = &awaiting[0];
    assert_eq!(item["kind"], "mcp-stdio");
    assert_eq!(item["id"], "srv-stdio");
    assert_eq!(item["command"], "npx");
    assert_eq!(item["args"], json!(["--flag", "value"]));
    assert_eq!(item["envNames"], json!(["A_KEY", "Z_KEY", "HOME", "PATH"]));
    assert!(
        !item.to_string().contains("secret-v1"),
        "awaiting approval record must never leak env secret values"
    );
    // Recording an `awaiting` item before the first sync must not mark the store as migrated.
    {
        let mut stores = std::fs::read_dir(root.path().join("agent-configs").join("encrypted"))
            .expect("encrypted store directory")
            .map(|entry| entry.unwrap().path());
        let store_path = stores.next().expect("encrypted owner store");
        assert!(stores.next().is_none(), "one owner store expected");
        let persisted: Value =
            serde_json::from_slice(&std::fs::read(&store_path).expect("read owner store"))
                .expect("parse owner store");
        assert_eq!(
            persisted["migrated"],
            json!(false),
            "recording awaiting approval before first sync must not mark agent store migrated"
        );
    }
    let hash_v1 = item["hash"].as_str().expect("hash string").to_owned();

    // 4. Owner approves the exact hash -> stdio server now mounts.
    let approve = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "approve",
                "operationId": "11111111-1111-4111-8111-111111111111",
                "hash": hash_v1,
            }),
        )
        .expect("approve must succeed");
    assert_eq!(approve["ok"], true);

    let after_approve = load_external_mcp(
        hub.as_ref(),
        &ws,
        &sid,
        &ids,
        &env,
        &McpMountContext {
            binding: binding.clone(),
            auth: None,
        },
    );
    assert_eq!(
        after_approve
            .iter()
            .map(|m| m.name.as_str())
            .collect::<Vec<_>>(),
        vec!["srv-stdio", "srv-http"]
    );

    // 5. Changing an env value produces a different hash, blocks again, and records new awaiting item.
    put_server(
        &hub,
        &ws,
        "srv-stdio",
        json!({
            "transport": "stdio",
            "command": "npx",
            "args": ["--flag", "value"],
            "env": {"Z_KEY": "secret-v2", "A_KEY": "alpha"},
            "envPassthrough": ["PATH", "HOME"],
        }),
    );
    let after_env_change = load_external_mcp(
        hub.as_ref(),
        &ws,
        &sid,
        &ids,
        &env,
        &McpMountContext {
            binding: binding.clone(),
            auth: None,
        },
    );
    assert_eq!(
        after_env_change
            .iter()
            .map(|m| m.name.as_str())
            .collect::<Vec<_>>(),
        vec!["srv-http"],
        "changing an env value must block stdio server until re-approved"
    );

    let approvals_after_change = hub
        .control_machine_agents(&ws, json!({"action": "approvals"}))
        .expect("approvals query after env change");
    let awaiting_v2 = approvals_after_change["approvals"]["awaiting"]
        .as_array()
        .expect("awaiting array");
    assert_eq!(awaiting_v2.len(), 1);
    let hash_v2 = awaiting_v2[0]["hash"].as_str().expect("v2 hash").to_owned();
    assert_ne!(hash_v2, hash_v1);

    // 6. Restart persistence: a reopened hub remembers both `approved` and `awaiting`,
    //    approves v2, mounts it, and revoking blocks it again.
    drop(hub);
    let reopened = LoroEngineHub::open_dir(root.path(), machine.clone()).unwrap();
    reopened
        .configure_workspace_e2ee(&ws, genesis, [0x44u8; 32], &[])
        .unwrap();
    let reopened_approvals = reopened
        .control_machine_agents(&ws, json!({"action": "approvals"}))
        .expect("approvals survive restart");
    assert_eq!(
        reopened_approvals["approvals"]["awaiting"][0]["hash"],
        hash_v2
    );
    assert_eq!(
        reopened_approvals["approvals"]["approved"][0]["hash"],
        hash_v1
    );

    assert_eq!(
        reopened
            .control_machine_agents(
                &ws,
                json!({
                    "action": "approve",
                    "operationId": "22222222-2222-4222-8222-222222222222",
                    "hash": hash_v2,
                }),
            )
            .expect("approve v2")["ok"],
        true
    );
    let after_v2_approve = load_external_mcp(
        reopened.as_ref(),
        &ws,
        &sid,
        &ids,
        &env,
        &McpMountContext {
            binding: binding.clone(),
            auth: None,
        },
    );
    assert_eq!(
        after_v2_approve
            .iter()
            .map(|m| m.name.as_str())
            .collect::<Vec<_>>(),
        vec!["srv-stdio", "srv-http"]
    );

    assert_eq!(
        reopened
            .control_machine_agents(
                &ws,
                json!({
                    "action": "revoke",
                    "operationId": "33333333-3333-4333-8333-333333333333",
                    "hash": hash_v2,
                }),
            )
            .expect("revoke v2")["ok"],
        true
    );
    let after_revoke = load_external_mcp(
        reopened.as_ref(),
        &ws,
        &sid,
        &ids,
        &env,
        &McpMountContext {
            binding,
            auth: None,
        },
    );
    assert_eq!(
        after_revoke
            .iter()
            .map(|m| m.name.as_str())
            .collect::<Vec<_>>(),
        vec!["srv-http"],
        "revoking approval must block stdio server again"
    );
}

#[test]
fn encrypted_stdio_mcp_fails_closed_when_store_damaged_or_mode_unknown() {
    use sha2::{Digest, Sha256};

    // Case A: damaged private agent store file on disk -> fail closed and do not overwrite.
    let root = tempfile::tempdir().unwrap();
    let machine = MachineId("mcp-damaged-host".into());
    let ws = WorkspaceId("encrypted-damaged-ws".into());
    let sid = SessionId("sess-damaged".into());
    let store_path = root.path().join("agent-configs").join(format!(
        "{}.json",
        hex::encode(Sha256::digest(json!([ws.0, machine.0]).to_string()))
    ));
    std::fs::create_dir_all(store_path.parent().unwrap()).unwrap();
    std::fs::write(&store_path, b"{corrupt json").unwrap();

    let hub = LoroEngineHub::open_dir(root.path(), machine.clone()).unwrap();
    put_server(
        &hub,
        &ws,
        "srv-stdio",
        json!({"transport": "stdio", "command": "npx"}),
    );
    let genesis = [0x55u8; 32];
    hub.configure_workspace_e2ee(&ws, genesis, [0x66u8; 32], &[])
        .unwrap();

    let mounts = load_external_mcp(
        hub.as_ref(),
        &ws,
        &sid,
        &["srv-stdio".to_string()],
        &MountEnv(Default::default()),
        &McpMountContext {
            binding: McpWorkspaceBinding::VerifiedEncrypted(hex::encode(genesis)),
            auth: None,
        },
    );
    assert!(
        mounts.is_empty(),
        "damaged approval store must fail closed and refuse to mount stdio MCP"
    );
    assert_eq!(
        std::fs::read(&store_path).unwrap(),
        b"{corrupt json",
        "damaged store file must not be overwritten"
    );

    // Case B: workspace security mode is Unknown -> fail closed.
    let unknown_ws = WorkspaceId("ws-unknown-mode".into());
    let meta_room = DataPlaneRoom::Meta;
    hub.flock_put_batch(
        &unknown_ws,
        &meta_room,
        &[(&["workspace", "securityMode"], &json!({"mode": "unknown"}))],
    )
    .unwrap();
    put_server(
        &hub,
        &unknown_ws,
        "srv-stdio",
        json!({"transport": "stdio", "command": "npx"}),
    );
    let unknown_mounts = load_external_mcp(
        hub.as_ref(),
        &unknown_ws,
        &sid,
        &["srv-stdio".to_string()],
        &MountEnv(Default::default()),
        &McpMountContext::default(),
    );
    assert!(
        unknown_mounts.is_empty(),
        "unknown workspace security mode must fail closed"
    );

    // Case C: in-memory hub with no backing data_dir (store unavailable) -> fail closed.
    let mem_hub = LoroEngineHub::in_memory(machine);
    put_server(
        &mem_hub,
        &ws,
        "srv-stdio",
        json!({"transport": "stdio", "command": "npx"}),
    );
    mem_hub
        .configure_workspace_e2ee(&ws, genesis, [0x66u8; 32], &[])
        .unwrap();
    let mem_mounts = load_external_mcp(
        mem_hub.as_ref(),
        &ws,
        &sid,
        &["srv-stdio".to_string()],
        &MountEnv(Default::default()),
        &McpMountContext {
            binding: McpWorkspaceBinding::VerifiedEncrypted(hex::encode(genesis)),
            auth: None,
        },
    );
    assert!(
        mem_mounts.is_empty(),
        "unavailable approval store must fail closed"
    );
}

#[test]
fn plaintext_workspace_stdio_mcp_is_not_gated() {
    let root = tempfile::tempdir().unwrap();
    let machine = MachineId("mcp-plain-host".into());
    let ws = WorkspaceId("plaintext-ws".into());
    let sid = SessionId("sess-plain".into());
    let hub = LoroEngineHub::open_dir(root.path(), machine).unwrap();
    put_server(
        &hub,
        &ws,
        "srv-plain",
        json!({"transport": "stdio", "command": "npx", "args": ["tool"]}),
    );

    let mounts = load_external_mcp(
        hub.as_ref(),
        &ws,
        &sid,
        &["srv-plain".to_string()],
        &MountEnv(Default::default()),
        &McpMountContext {
            binding: McpWorkspaceBinding::Plaintext,
            auth: None,
        },
    );
    assert_eq!(mounts.len(), 1);
    assert_eq!(mounts[0].name, "srv-plain");
    let approvals = hub
        .control_machine_agents(&ws, json!({"action": "approvals"}))
        .expect("approvals query");
    assert!(
        approvals["approvals"]["awaiting"]
            .as_array()
            .unwrap()
            .is_empty(),
        "plaintext workspace must not queue awaiting execution approvals"
    );
}
