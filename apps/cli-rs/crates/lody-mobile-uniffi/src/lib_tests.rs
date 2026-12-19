#[cfg(test)]
mod tests {
    use super::super::*;
    use lody_client::ClientReply;
    use lody_ports::VirtualClock;
    use std::sync::Mutex as StdMutex;

    #[test]
    fn native_file_continuation_distinguishes_refresh_from_conflict_and_denial() {
        use lody_ports::{PortError, PortErrorKind};
        let stale = || PortError::new(PortErrorKind::Conflict, "stale");
        for method in [
            "workspaceChanges",
            "listDir",
            "fileDiff",
            "turnDiff",
            "readFileChunk",
        ] {
            assert_eq!(
                map_runtime_call_error(method, stale()),
                MobileClientError::new("stale", "stale")
            );
            let denied = PortError::new(PortErrorKind::Forbidden, "permission_denied");
            assert_eq!(
                map_runtime_call_error(method, denied),
                MobileClientError::new("forbidden", "permission_denied")
            );
        }
        assert_eq!(
            map_runtime_call_error("sendTurn", stale()),
            MobileClientError::conflict("stale")
        );
    }

    struct MockAuthBridge {
        token: Option<String>,
    }

    impl MobileAuthBridge for MockAuthBridge {
        fn current_auth_token(
            &self,
            _server_id: String,
        ) -> Result<Option<String>, MobileClientError> {
            Ok(self.token.clone())
        }
    }

    struct MockKekBridge {
        deleted: StdMutex<Vec<(String, String)>>,
    }

    impl MobileKekCustodyBridge for MockKekBridge {
        fn wrap_kek(
            &self,
            _namespace: String,
            _key_id: String,
            plaintext_kek: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            let mut out = vec![0xAA];
            out.extend_from_slice(&plaintext_kek);
            Ok(out)
        }

        fn unwrap_kek(
            &self,
            _namespace: String,
            _key_id: String,
            wrapped_kek: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            if wrapped_kek.first() != Some(&0xAA) {
                return Err(MobileClientError::invalid_input(
                    "invalid wrapped kek frame",
                ));
            }
            Ok(wrapped_kek[1..].to_vec())
        }

        fn delete_kek(&self, namespace: String, key_id: String) -> Result<(), MobileClientError> {
            let mut guard = self.deleted.lock().expect("deleted lock");
            guard.push((namespace, key_id));
            Ok(())
        }
    }

    struct MockPasskeyBridge {
        reg: MobilePasskeyRegistrationOutcome,
        outcome: MobilePasskeyAssertionOutcome,
    }

    impl Default for MockPasskeyBridge {
        fn default() -> Self {
            Self {
                reg: MobilePasskeyRegistrationOutcome {
                    credential_id: vec![1, 2, 3],
                    user_verified: true,
                    prf_enabled: true,
                    prf_output: Some(vec![0x42u8; 32]),
                    attestation_object: None,
                    client_data_json: None,
                },
                outcome: MobilePasskeyAssertionOutcome {
                    credential_id: vec![1, 2, 3],
                    user_verified: true,
                    prf_enabled: true,
                    prf_output: Some(vec![0x42u8; 32]),
                    authenticator_data: None,
                    client_data_json: None,
                    signature: None,
                },
            }
        }
    }

    impl MobilePasskeyBridge for MockPasskeyBridge {
        fn create_credential(
            &self,
            _challenge: Vec<u8>,
            _rp_id: String,
            _user_id: String,
        ) -> Result<MobilePasskeyRegistrationOutcome, MobileClientError> {
            Ok(self.reg.clone())
        }

        fn get_assertion(
            &self,
            _challenge: Vec<u8>,
            _rp_id: String,
            _allow_credential_ids: Vec<Vec<u8>>,
        ) -> Result<MobilePasskeyAssertionOutcome, MobileClientError> {
            Ok(self.outcome.clone())
        }
    }

    #[derive(Default)]
    struct MockEventListener {
        events: StdMutex<Vec<MobileClientEvent>>,
    }

    impl MobileEventListener for MockEventListener {
        fn on_client_event(&self, event: MobileClientEvent) {
            self.events.lock().expect("events lock").push(event);
        }
    }

    fn test_config() -> MobileClientConfig {
        MobileClientConfig {
            server_id: String::new(),
            base_data_dir: "/var/mobile/lody".to_string(),
            initial_workspace_id: Some("ws-mobile-1".to_string()),
            read_only_offline: false,
        }
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "lody-mobile-uniffi-test-{}-{label}-{id}",
            std::process::id()
        ));
        if dir.exists() {
            let _rm = std::fs::remove_dir_all(&dir);
        }
        std::fs::create_dir_all(&dir).expect("create test temp dir");
        dir
    }

    fn production_test_config(
        dir: &std::path::Path,
        initial_ws: Option<&str>,
    ) -> MobileProductionConfig {
        MobileProductionConfig {
            server_id: String::new(),
            base_data_dir: dir.to_string_lossy().into_owned(),
            initial_workspace_id: initial_ws.map(ToOwned::to_owned),
            read_only_offline: true,
            instance_id: "inst-mobile-prod-test".to_string(),
            control_api_url: "http://127.0.0.1:1/api".to_string(),
            auth_issuer_url: "http://127.0.0.1:1".to_string(),
            streams_sync_url: None,
            user_id: Some("mobile-u1".to_string()),
        }
    }

    #[test]
    fn missing_client_port_never_emits_ready_and_fails_closed_with_unavailable() {
        let client = create_mobile_lody_client(test_config()).expect("create bare mobile client");
        assert_eq!(client.server_id(), OFFICIAL_CLOUD_SERVER_ID);
        assert_eq!(client.official_cloud_server_id(), OFFICIAL_CLOUD_SERVER_ID);
        assert_eq!(client.status(), MobileClientStatus::Stopped);

        // Pre-start command still rejects with conflict.
        let pre_start_err = client
        .execute_json(r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#.to_string())
        .expect_err("execute_json before start must fail");
        assert!(matches!(
            pre_start_err,
            MobileClientError::Failed { ref code, .. } if code == "conflict"
        ));

        let events = Arc::new(MockEventListener::default());
        struct ArcMockListener(Arc<MockEventListener>);
        impl MobileEventListener for ArcMockListener {
            fn on_client_event(&self, event: MobileClientEvent) {
                self.0.on_client_event(event);
            }
        }

        client
            .start(
                Box::new(MockAuthBridge {
                    token: Some("tok-1".to_string()),
                }),
                Some(Box::new(MockKekBridge {
                    deleted: StdMutex::new(Vec::new()),
                })),
                Some(Box::new(MockPasskeyBridge::default())),
                Box::new(ArcMockListener(Arc::clone(&events))),
            )
            .expect("start without port enters Degraded");

        // Never emits Ready without client_port or production storage!
        assert!(matches!(
            client.status(),
            MobileClientStatus::Degraded { .. }
        ));
        assert!(!client.is_active());
        assert!(
            !events
                .events
                .lock()
                .expect("events")
                .iter()
                .any(|e| matches!(
                    e.kind,
                    MobileClientEventKind::Status {
                        status: MobileClientStatus::Ready { .. }
                    }
                ))
        );

        // Commands, pin, suspend, and trim_memory all fail closed with Unavailable.
        for err in [
        client
            .verify_plaintext_workspace("ws-mobile-1".to_string())
            .expect_err("pin without port must fail"),
        client
            .execute_json(r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#.to_string())
            .expect_err("execute_json without port must fail"),
        client
            .suspend(100)
            .expect_err("suspend without repo_engine must fail"),
        client
            .trim_memory(0, 0)
            .expect_err("trim_memory without repo_engine must fail"),
    ] {
        assert!(
            matches!(err, MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"),
            "expected upstream_unavailable, got {err:?}"
        );
    }

        client.stop().expect("stop succeeds");
        assert_eq!(client.status(), MobileClientStatus::Stopped);
    }

    #[test]
    fn production_factory_wires_real_repo_engine_sqlite_store_and_lifecycle() {
        let dir = unique_temp_dir("prod-lifecycle");
        let client =
            open_mobile_lody_client_production(production_test_config(&dir, Some("ws-prod-1")))
                .expect("open production mobile client");
        assert_eq!(client.status(), MobileClientStatus::Stopped);

        let events = Arc::new(MockEventListener::default());
        struct ArcListener(Arc<MockEventListener>);
        impl MobileEventListener for ArcListener {
            fn on_client_event(&self, event: MobileClientEvent) {
                self.0.on_client_event(event);
            }
        }

        let valid_prf = vec![0x42u8; 32];
        client
            .start(
                Box::new(MockAuthBridge {
                    token: Some("tok-prod-1".to_string()),
                }),
                Some(Box::new(MockKekBridge {
                    deleted: StdMutex::new(Vec::new()),
                })),
                Some(Box::new(MockPasskeyBridge {
                    reg: MobilePasskeyRegistrationOutcome {
                        credential_id: vec![1, 2, 3],
                        user_verified: true,
                        prf_enabled: true,
                        prf_output: Some(valid_prf.clone()),
                        attestation_object: None,
                        client_data_json: None,
                    },
                    outcome: MobilePasskeyAssertionOutcome {
                        credential_id: vec![1, 2, 3],
                        user_verified: true,
                        prf_enabled: true,
                        prf_output: Some(valid_prf),
                        authenticator_data: None,
                        client_data_json: None,
                        signature: None,
                    },
                })),
                Box::new(ArcListener(Arc::clone(&events))),
            )
            .expect("production start succeeds");
        assert!(matches!(client.status(), MobileClientStatus::Ready { .. }));
        assert!(client.is_active());

        // Real RepoEngine + SqliteE2eeStore directory artifacts exist on disk.
        assert!(dir.join("repo").exists());
        assert!(dir.join("e2ee.sqlite3").exists());

        // Auth status works without leaking raw token, unsupported schemaVersion rejected.
        let auth_reply = client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                .to_string(),
        )
        .expect("auth status succeeds");
        assert!(auth_reply.contains(r#""authenticated":true"#));
        assert!(!auth_reply.contains("tok-prod-1"));

        let bad_ver = client
        .execute_json(
            r#"{"schemaVersion":99,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                .to_string(),
        )
        .expect_err("unsupported schemaVersion must fail");
        assert!(matches!(
            bad_ver,
            MobileClientError::Failed { ref code, .. } if code == "invalid_input"
        ));

        // Verify passkey bridge v2 returns typed outcome via HostBridge.
        let host = client
            .host_bridge_adapter()
            .expect("lock")
            .expect("host bridge");
        let rt = tokio::runtime::Runtime::new().expect("rt");
        let reg_typed = rt
            .block_on(
                host.passkey()
                    .expect("passkey")
                    .create_credential_typed(b"ch", "lody.ai", "u1"),
            )
            .expect("typed registration");
        assert!(reg_typed.user_verified);
        assert!(reg_typed.prf_enabled);
        assert_eq!(reg_typed.prf_output, Some([0x42u8; 32]));

        // Plaintext workspace opens a real persisted LoroDoc via RepoEngine!
        client
            .verify_plaintext_workspace("ws-prod-1".to_string())
            .expect("pin plaintext");
        // Verify runtime-backed Today document opens & saves offline in plaintext workspace.
        let today = client
            .today_open_page(
                "ws-prod-1".to_string(),
                "mobile-u1".to_string(),
                "2026-12-11".to_string(),
                None,
            )
            .expect("open today page on real RepoEngine");
        assert_eq!(today.date, "2026-12-11");

        // Real RepoEngine suspend -> suspended -> resume -> trim_memory!
        let repo_engine = client
            .attached_repo_engine()
            .expect("lock")
            .expect("repo engine");
        client.suspend(250).expect("suspend forwards to RepoEngine");
        assert_eq!(client.status(), MobileClientStatus::Suspended);
        assert_eq!(
            repo_engine.lifecycle_state(),
            loro_repo_engine::EngineLifecycleState::Suspended
        );
        assert!(!client.is_active());

        let suspended_err = client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                .to_string(),
        )
        .expect_err("execute_json while suspended must fail");
        assert!(matches!(
            suspended_err,
            MobileClientError::Failed { ref code, .. } if code == "conflict"
        ));

        client.resume().expect("resume forwards to RepoEngine");
        assert_eq!(
            repo_engine.lifecycle_state(),
            loro_repo_engine::EngineLifecycleState::Active
        );
        assert!(matches!(client.status(), MobileClientStatus::Ready { .. }));

        let trimmed = client
            .trim_memory(0, 0)
            .expect("trim_memory forwards to RepoEngine");
        assert!(trimmed.evicted_rooms <= 4);

        client.stop().expect("stop succeeds");
        assert_eq!(client.status(), MobileClientStatus::Stopped);
        let _rm = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn today_ops_enforce_plaintext_pin_and_reject_unverified_or_downgrade() {
        let dir = unique_temp_dir("today-gates");
        let client =
            open_mobile_lody_client_production(production_test_config(&dir, Some("ws-plain")))
                .expect("open production mobile client");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start succeeds");

        // Unverified workspace must fail closed before opening Today docs.
        let unverified = client
            .today_open_page(
                "ws-unverified".to_string(),
                "mobile-u1".to_string(),
                "2026-12-11".to_string(),
                None,
            )
            .expect_err("unverified workspace must block today open");
        assert!(matches!(
            unverified,
            MobileClientError::Failed { ref code, .. } if code == "forbidden"
        ));

        // Encrypted workspace without initialized custody locks/fails closed and blocks downgrade.
        client
        .execute_json(format!(
            r#"{{"schemaVersion":1,"command":{{"domain":"workspace","action":"pin_security_mode","workspace_id":"ws-enc","payload":{{"mode":"encrypted","genesis_hash":"{}"}}}}}}"#,
            "a".repeat(64)
        ))
        .expect("pin encrypted workspace on LoroE2eeRuntimeEngine");

        let enc_doc_err = client
            .today_open_page(
                "ws-enc".to_string(),
                "mobile-u1".to_string(),
                "2026-12-11".to_string(),
                None,
            )
            .expect_err("locked encrypted workspace must block today open");
        assert!(matches!(
            enc_doc_err,
            MobileClientError::Failed { ref code, ref message }
                if code == "forbidden" && message == "e2ee_workspace_locked"
        ));

        let downgrade_err = client
            .verify_plaintext_workspace("ws-enc".to_string())
            .expect_err("downgrade from encrypted to plaintext must fail");
        assert!(matches!(
            downgrade_err,
            MobileClientError::Failed { ref code, .. } if code == "forbidden"
        ));

        client
            .verify_plaintext_workspace("ws-plain".to_string())
            .expect("pin plaintext");
        let opened = client
            .today_open_page(
                "ws-plain".to_string(),
                "mobile-u1".to_string(),
                "2026-12-11".to_string(),
                None,
            )
            .expect("open plaintext today page");
        assert_eq!(opened.date, "2026-12-11");
        client.stop().expect("stop");
        let _rm = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn passkey_bridge_rejects_mismatched_or_disabled_prf() {
        let rt = tokio::runtime::Runtime::new().expect("rt");
        let host_bad = MobileHostBridgeAdapter::new(
            Arc::new(MockAuthBridge { token: None }),
            None,
            Some(Arc::new(MockPasskeyBridge {
                reg: MobilePasskeyRegistrationOutcome {
                    credential_id: vec![1],
                    user_verified: true,
                    prf_enabled: false,
                    prf_output: Some(vec![7u8; 32]),
                    attestation_object: None,
                    client_data_json: None,
                },
                outcome: MobilePasskeyAssertionOutcome {
                    credential_id: vec![1],
                    user_verified: true,
                    prf_enabled: true,
                    prf_output: Some(vec![7u8; 16]),
                    authenticator_data: None,
                    client_data_json: None,
                    signature: None,
                },
            })),
        );
        let disabled_err = rt
            .block_on(
                host_bad
                    .passkey()
                    .expect("passkey")
                    .create_credential_typed(b"ch", "lody.ai", "u1"),
            )
            .expect_err("prf_output when prf_enabled = false must fail closed");
        assert_eq!(disabled_err.kind, lody_ports::PortErrorKind::Forbidden);

        let len_err = rt
            .block_on(host_bad.passkey().expect("passkey").get_assertion_typed(
                b"ch",
                "lody.ai",
                &[],
            ))
            .expect_err("non-32B prf_output must fail closed");
        assert_eq!(len_err.kind, lody_ports::PortErrorKind::InvalidInput);
    }

    #[test]
    fn kek_custody_bridge_roundtrips_raw_bytes_across_trait() {
        let client = create_mobile_lody_client(test_config()).expect("create mobile client");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                Some(Box::new(MockKekBridge {
                    deleted: StdMutex::new(Vec::new()),
                })),
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start succeeds");
        let kek = client
            .kek_custody_bridge()
            .expect("lock ok")
            .expect("kek custody attached");
        let wrapped = kek
            .wrap_kek("lody-cloud".to_string(), "k1".to_string(), vec![1, 2, 3, 4])
            .expect("wrap kek");
        let unwrapped = kek
            .unwrap_kek("lody-cloud".to_string(), "k1".to_string(), wrapped)
            .expect("unwrap kek");
        assert_eq!(unwrapped, vec![1, 2, 3, 4]);
        kek.delete_kek("lody-cloud".to_string(), "k1".to_string())
            .expect("delete kek");
    }

    struct MockDocBridge {
        applied: StdMutex<Vec<(String, Vec<u8>)>>,
        closed: StdMutex<Vec<String>>,
        update_tx: tokio::sync::broadcast::Sender<Vec<u8>>,
    }

    #[async_trait::async_trait]
    impl lody_client::ExternalDocBridgePort for MockDocBridge {
        async fn open_doc(&self, _doc_id: &str) -> lody_ports::PortResult<Vec<u8>> {
            Ok(vec![0xDE, 0xAD, 0xBE, 0xEF])
        }

        async fn apply_local_update(
            &self,
            doc_id: &str,
            update: Vec<u8>,
        ) -> lody_ports::PortResult<()> {
            self.applied
                .lock()
                .expect("applied lock")
                .push((doc_id.to_string(), update));
            Ok(())
        }

        async fn subscribe_updates(
            &self,
            _doc_id: &str,
        ) -> lody_ports::PortResult<tokio::sync::broadcast::Receiver<Vec<u8>>> {
            Ok(self.update_tx.subscribe())
        }

        async fn close_doc(&self, doc_id: &str) -> lody_ports::PortResult<()> {
            self.closed
                .lock()
                .expect("closed lock")
                .push(doc_id.to_string());
            Ok(())
        }
    }

    struct MockClientPort {
        doc_bridge: MockDocBridge,
        e2ee: lody_client::PlaintextStubE2eeEngine,
        event_tx: tokio::sync::broadcast::Sender<lody_client::ClientEvent>,
        stopped: StdMutex<bool>,
    }

    #[async_trait::async_trait]
    impl LodyClientPort for MockClientPort {
        async fn start(
            &self,
            _config: lody_client::ClientStartConfig,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }

        async fn set_active(
            &self,
            _workspace_id: Option<WorkspaceId>,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }

        async fn stop(&self) -> lody_ports::PortResult<()> {
            *self.stopped.lock().expect("stopped lock") = true;
            Ok(())
        }

        async fn execute(&self, _command: ClientCommand) -> lody_ports::PortResult<ClientReply> {
            Ok(ClientReply::Json {
                schema_version: 1,
                data: json!({ "handledByPort": true }),
            })
        }

        async fn subscribe_events(
            &self,
        ) -> lody_ports::PortResult<tokio::sync::broadcast::Receiver<lody_client::ClientEvent>>
        {
            Ok(self.event_tx.subscribe())
        }

        fn doc_bridge(&self) -> &dyn lody_client::ExternalDocBridgePort {
            &self.doc_bridge
        }

        fn e2ee_engine(&self) -> Option<&dyn ClientE2eeEngine> {
            Some(&self.e2ee)
        }
    }

    #[test]
    fn attached_lody_client_port_delegates_json_commands() {
        let (event_tx, _) = tokio::sync::broadcast::channel(16);
        let (update_tx, _) = tokio::sync::broadcast::channel(16);
        let port = Arc::new(MockClientPort {
            doc_bridge: MockDocBridge {
                applied: StdMutex::new(Vec::new()),
                closed: StdMutex::new(Vec::new()),
                update_tx,
            },
            e2ee: lody_client::PlaintextStubE2eeEngine::new(),
            event_tx,
            stopped: StdMutex::new(false),
        });

        let client = create_mobile_lody_client(test_config()).expect("create mobile client");
        client
            .attach_client_port(Arc::clone(&port) as Arc<dyn LodyClientPort>)
            .expect("attach client port");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start succeeds");

        let reply = client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"session","action":"list","workspace_id":"ws-1","payload":{}}}"#
                .to_string(),
        )
        .expect("delegated execute_json succeeds");
        assert!(reply.contains(r#""handledByPort":true"#));

        client
            .verify_plaintext_workspace("ws-1".to_string())
            .expect("pin plaintext");

        client.stop().expect("stop succeeds");
        assert!(*port.stopped.lock().expect("stopped lock"));
    }

    struct SmokeAuthAccess;

    #[async_trait::async_trait]
    impl lody_core::AuthAndAccessPort for SmokeAuthAccess {
        async fn verify_machine_access(
            &self,
            _check: &lody_ports::MachineAccessCheck,
        ) -> lody_ports::PortResult<lody_ports::MachineAccessDecision> {
            Ok(lody_ports::MachineAccessDecision::Allowed)
        }

        async fn register_machine(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &lody_ports::MachineId,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }

        async fn current_user_id(&self) -> lody_ports::PortResult<Option<lody_ports::UserId>> {
            Ok(Some(lody_ports::UserId("mobile-u1".to_string())))
        }
    }

    struct SmokeStreamsTokens;

    #[async_trait::async_trait]
    impl lody_core::StreamsTokenPort for SmokeStreamsTokens {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> lody_ports::PortResult<lody_ports::StreamsSyncToken> {
            Ok(lody_ports::StreamsSyncToken {
                token: "tok".to_string(),
                sync_url: "https://streams.invalid".to_string(),
                expires_at_epoch_ms: 1_760_000_060_000,
            })
        }
    }

    struct SmokeBackend {
        profile: lody_core::ServerProfile,
        auth: SmokeAuthAccess,
        streams: SmokeStreamsTokens,
    }

    impl lody_core::LodyControlBackend for SmokeBackend {
        fn profile(&self) -> &lody_core::ServerProfile {
            &self.profile
        }

        fn auth_and_access(&self) -> &dyn lody_core::AuthAndAccessPort {
            &self.auth
        }

        fn streams_tokens(&self) -> &dyn lody_core::StreamsTokenPort {
            &self.streams
        }
    }

    #[test]
    fn attach_client_port_wires_real_lody_client_runtime_smoke() {
        use lody_client::{ClientStartConfig, LodyClientRuntime};
        use lody_core::{
            BackendCapabilities, BackendNetworkPolicy, ServerProfile, WellKnownDiscoveryDoc,
        };
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
        use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("tokio rt");

        let (repo_client, server_task) = rt.block_on(async {
            let (client_io, server_io) = duplex(64 * 1024);
            let task = tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(server_io);
                let mut len_buf = [0u8; 4];
                let mut tx = 1u64;
                while reader.read_exact(&mut len_buf).await.is_ok() {
                    let len = u32::from_be_bytes(len_buf) as usize;
                    let mut body = vec![0u8; len];
                    if reader.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                        continue;
                    };
                    tx += 1;
                    let data = match env.request {
                        ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(1),
                            // Base64 encoding of [0x00, 0xFF, 0x42].
                            bytes_b64: "AP9C".to_string(),
                        },
                        ClientRequest::FlockSubscribeChanges { .. }
                        | ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                            sub_id: tx,
                            tx_id: TxId(tx),
                            room_tx_id: TxId(0),
                            snapshot: loro_repo_client::loro_repo_types::WireValue::default(),
                        },
                        ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(0),
                            entries: Vec::new(),
                        },
                        ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(0),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries: Vec::new(),
                                cursor: None,
                                eof: true,
                                examined_rows: 0,
                                examined_bytes: 0,
                            },
                        },
                        _ => RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(1),
                        },
                    };
                    let msg = ServerMessage::Ok {
                        req_id: env.req_id,
                        data,
                    };
                    if let Ok(frame) = encode_length_prefixed(&msg)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
            });
            let client = RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            );
            (client, task)
        });

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-mobile-smoke".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };

        let mobile_client = create_mobile_lody_client(test_config()).expect("create mobile client");
        mobile_client
            .start(
                Box::new(MockAuthBridge {
                    token: Some("mobile-token".to_string()),
                }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("mobile start");

        let host_bridge = mobile_client
            .host_bridge_adapter()
            .expect("lock")
            .expect("host bridge");
        let runtime = Arc::new(LodyClientRuntime::with_plaintext_stub(
            repo_client,
            Arc::new(SmokeBackend {
                profile: profile.clone(),
                auth: SmokeAuthAccess,
                streams: SmokeStreamsTokens,
            }),
            host_bridge,
            Arc::new(VirtualClock::default()),
        ));

        rt.block_on(runtime.start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: PathBuf::from("/tmp/lody-mobile-smoke"),
            initial_workspace_id: None,
            read_only_offline: true,
        }))
        .expect("runtime start");

        mobile_client
            .attach_client_port(Arc::clone(&runtime) as Arc<dyn LodyClientPort>)
            .expect("attach LodyClientRuntime");

        mobile_client
            .verify_plaintext_workspace("ws-smoke".to_string())
            .expect("pin mobile stub");
        let _pin_reply = mobile_client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"pin_security_mode","workspace_id":"ws-smoke","payload":{"mode":"plaintext"}}}"#
                .to_string(),
        )
        .expect("pin runtime");
        let _active_reply = mobile_client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"set_active","workspace_id":"ws-smoke","payload":{}}}"#
                .to_string(),
        )
        .expect("set active");
        let reply = mobile_client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"list_sessions","workspace_id":"ws-smoke","payload":{}}}"#
                .to_string(),
        )
        .expect("list sessions");
        assert!(reply.contains("ws-smoke"));

        mobile_client.stop().expect("stop mobile client");
        server_task.abort();
    }

    #[test]
    fn runtime_event_kind_bridges_to_mobile_event_listener() {
        let dir = unique_temp_dir("runtime-event-bridge");
        let client =
            open_mobile_lody_client_production(production_test_config(&dir, Some("ws-ev-1")))
                .expect("open production client");
        let listener = Arc::new(MockEventListener::default());
        struct ArcListener(Arc<MockEventListener>);
        impl MobileEventListener for ArcListener {
            fn on_client_event(&self, event: MobileClientEvent) {
                self.0.on_client_event(event);
            }
        }
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(ArcListener(Arc::clone(&listener))),
            )
            .expect("start");

        let env = lody_mobile_projection::RuntimeEventEnvelope::for_topic(
            2,
            lody_mobile_projection::RuntimeEventTopic::SyncState,
            Some("ws-ev-1".to_string()),
            Some(1_765_803_516_500),
            json!({ "revision": 9, "streams": 3 }),
        );
        let event_json = env.to_json_string().expect("serialize envelope");

        let kind = map_client_event_kind(
            ClientEventKind::Runtime {
                event_json: event_json.clone(),
            },
            false,
        )
        .expect("mapping must produce Runtime");
        assert_eq!(
            kind,
            MobileClientEventKind::Runtime {
                event_json: event_json.clone()
            }
        );

        // Emit directly through attached LodyClientRuntime if downcastable or via ClientEventKind::Runtime forwarding.
        let port = client.require_client_port().expect("attached port");
        let mut rx = client
            .tokio_runtime
            .block_on(port.subscribe_events())
            .expect("subscribe");
        drop(rx.try_recv());

        // Verify runtime_call works on production MobileLodyClient in offline mode too.
        let caps_json = client
            .runtime_call("capabilities".to_string(), "{}".to_string())
            .expect("capabilities");
        let caps: Value = serde_json::from_str(&caps_json).expect("parse caps");
        assert_eq!(caps["engine"], json!("rust"));
        assert_eq!(caps["e2ee"], json!(true));
        assert_eq!(caps["todayNative"], json!(true));
        assert_eq!(caps["readOnlyOffline"], json!(true));
        assert_eq!(caps["workspaceId"], json!("ws-ev-1"));

        let err = client
            .runtime_call("androidEmulatorControl".to_string(), "{}".to_string())
            .expect_err("androidEmulatorControl must fail closed");
        assert!(matches!(
            err,
            MobileClientError::Failed { ref code, .. } if code == "unsupported_method"
        ));

        client.stop().expect("stop");
        let _rm = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn start_failure_rolls_back_to_stopped_and_allows_retry() {
        let dir = unique_temp_dir("start-failure-rollback-retry");
        let ws = "ws-start-retry";
        let client = open_mobile_lody_client_production(production_test_config(&dir, Some(ws)))
            .expect("open production client");

        let profile = client
            .production_plan
            .as_ref()
            .expect("production client has plan")
            .profile
            .clone();
        let scoped_dir = profile.scoped_data_dir(&dir);
        std::fs::create_dir_all(&scoped_dir).expect("create scoped dir");
        let pins_path = scoped_dir.join("workspace_mode_pins.json");
        let encrypted_mode = serde_json::to_value(WorkspaceSecurityMode::Encrypted {
            genesis_hash: "ab".repeat(32),
        })
        .expect("serialize mode");
        let pins_payload = serde_json::to_vec_pretty(&json!({
            "v": 1,
            "server_id": profile.server_id.as_str(),
            "pins": {
                ws: encrypted_mode,
            }
        }))
        .expect("serialize pins");
        std::fs::write(&pins_path, pins_payload).expect("write pins");

        let err = client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect_err(
                "missing e2ee custody for pinned encrypted initial workspace must fail start",
            );
        assert!(!matches!(
            err,
            MobileClientError::Failed { ref code, .. } if code == "conflict"
        ));
        assert_eq!(client.status(), MobileClientStatus::Stopped);
        assert!(
            client.require_client_port().is_err(),
            "failed start must not leave half-initialized port attached"
        );
        {
            let guard = client.state.lock().expect("state lock");
            assert!(
                matches!(guard.facade, MobileFacadeState::Stopped),
                "failed start must roll MobileFacadeState back to Stopped"
            );
        }

        // Removing the blocking encrypted pin simulates recovery before retrying start().
        std::fs::remove_file(&pins_path).expect("remove pins");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("retry start after failure rollback must succeed");
        assert_eq!(
            client.status(),
            MobileClientStatus::Ready {
                active_workspace: Some(ws.to_string()),
            }
        );

        client.stop().expect("stop");
        drop(std::fs::remove_dir_all(&dir));
    }
}
