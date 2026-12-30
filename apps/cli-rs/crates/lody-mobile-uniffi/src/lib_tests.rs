#[cfg(test)]
mod tests {
    use super::super::*;
    use lody_ports::VirtualClock;
    use std::sync::Mutex as StdMutex;

    #[test]
    fn native_pairing_keeps_unrelated_conflicts_distinct_from_direction_changes() {
        use lody_ports::{PortError, PortErrorKind};

        let conflict = PortError::new(PortErrorKind::Conflict, "pairing request already used");
        assert_eq!(
            map_runtime_call_error("e2eePairStart", conflict),
            MobileClientError::conflict("pairing request already used")
        );
        let direction = lody_client::e2ee::E2EE_PAIRING_SHOWN_BY_NEW_DEVICE;
        assert_eq!(
            map_runtime_call_error(
                "e2eePairApprove",
                PortError::new(PortErrorKind::Conflict, direction)
            ),
            MobileClientError::conflict(direction)
        );
    }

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
        let delete_denied = PortError::new(PortErrorKind::Forbidden, "session_delete_denied");
        let delete_offline = PortError::retryable("session_delete_verify_unavailable", Some(1000));
        for method in ["deleteSession", "delete"] {
            assert_eq!(
                map_runtime_call_error(method, delete_denied.clone()),
                MobileClientError::new("session_delete_denied", "session_delete_denied")
            );
            assert_eq!(
                map_runtime_call_error(method, delete_offline.clone()),
                MobileClientError::new(
                    "session_delete_verify_unavailable",
                    "session_delete_verify_unavailable"
                )
            );
        }
        assert_eq!(
            map_runtime_call_error(
                "deleteSession",
                PortError::new(PortErrorKind::NotFound, "session_not_found: s1"),
            ),
            MobileClientError::not_found("session_not_found: s1")
        );
        assert_eq!(
            map_runtime_call_error(
                "deleteSession",
                PortError::new(PortErrorKind::Conflict, "session_busy"),
            ),
            MobileClientError::conflict("session_busy")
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

    /// Exercise the same engine and long-lived Meta subscription across foreground cycles.
    #[test]
    #[ignore = "requires riverrun-sqlite on PATH and a loopback listener"]
    fn machine_presence_survives_repeated_mobile_resume() {
        use lody_mobile_projection::{catalog::MACHINE_PRESENCE_TTL_MS, project_machine_presence};
        use loro_repo_client::{
            Observed,
            loro_repo_types::{RoomKey, WireValue},
        };
        use loro_repo_engine::RemoteConfig;
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::time::timeout;

        let dir = tempfile::tempdir().unwrap();
        let client =
            open_mobile_lody_client_production(production_test_config(dir.path(), None)).unwrap();
        client
            .start(
                Box::new(MockAuthBridge {
                    token: Some("test".into()),
                }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .unwrap();
        let rt = &client.tokio_runtime;
        let (mut server, publisher, mut observation, peer) = rt.block_on(async {
            let mut server = tokio::process::Command::new("riverrun-sqlite")
                .args(["serve", "--host", "127.0.0.1", "--port", "0", "--json"])
                .current_dir(dir.path())
                .args([
                    "--auth-mode",
                    "none",
                    "--db-path",
                    "streams.sqlite",
                    "--data-dir",
                    "streams-data",
                ])
                .stdout(std::process::Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap();
            let mut lines = BufReader::new(server.stdout.take().unwrap()).lines();
            let ready = timeout(Duration::from_secs(10), lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let endpoint: Value = serde_json::from_str(&ready).unwrap();
            let port = endpoint["data"]["port"].as_u64().unwrap();
            let base_url = format!("http://127.0.0.1:{port}");
            let http = reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(10))
                .build()
                .unwrap();
            for path in ["ds/test", "ds/test/mobile%3Ameta"] {
                http.put(format!("{base_url}/{path}"))
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap();
            }
            let remote = RemoteConfig {
                remote_id: "default".into(),
                base_url,
                encrypted: false,
                bucket: Some("test".into()),
                space: None,
                snapshot_zstd: true,
                paused: false,
                auth_token: None,
                routes: vec![],
                shard_urls: None,
                aad_domain: None,
            };
            let mobile = client
                .production_plan
                .repo_client
                .read()
                .unwrap()
                .as_ref()
                .unwrap()
                .namespace("mobile", Default::default());
            let machine = RepoEngine::new_in_memory();
            let peer = machine.connect_in_process(ClientOptions::default());
            let publisher = peer.namespace("mobile", Default::default());
            mobile.configure_remote(remote.clone()).await.unwrap();
            publisher.configure_remote(remote).await.unwrap();
            let observation = mobile.ephemeral(RoomKey::meta(), "presence").observe();
            timeout(Duration::from_secs(10), observation.ready())
                .await
                .unwrap()
                .unwrap();
            (
                server,
                publisher.ephemeral(RoomKey::meta(), "presence"),
                observation,
                peer,
            )
        });

        let mut publish = |update: Option<Value>| {
            rt.block_on(async {
                let expected: Option<WireValue> =
                    update.map(|v| serde_json::from_value(v).unwrap());
                publisher
                    .set(
                        "machine",
                        expected.clone().map(|value| value.0),
                        Default::default(),
                    )
                    .await
                    .unwrap();
                timeout(Duration::from_secs(10), async {
                    loop {
                        let rows = match observation
                            .next()
                            .await
                            .expect("presence subscription ended")
                        {
                            Observed::Snapshot(rows) | Observed::Delta(rows) => rows,
                            Observed::Invalidated => continue,
                        };
                        for row in rows {
                            if row.key == "machine" && row.value == expected {
                                return row.value.map(|value| serde_json::to_value(value).unwrap());
                            }
                        }
                    }
                })
                .await
            })
        };
        // Use synthetic timestamps so the previous sample is already expired.
        for cycle in 0..=3 {
            if cycle > 0 {
                client.suspend(5_000).unwrap();
                assert_eq!(client.status(), MobileClientStatus::Suspended);
                client.resume().unwrap();
                assert!(matches!(client.status(), MobileClientStatus::Ready { .. }));
            }
            let now = (cycle + 1) * MACHINE_PRESENCE_TTL_MS;
            let received = publish(Some(json!({
                "kind": "machine", "machineId": "m", "instanceId": "i", "updatedAt": now
            })))
            .unwrap_or_else(|_| panic!("no new heartbeat after {cycle} resumes"));
            let project = |at| project_machine_presence([("machine", received.as_ref())], at, true);
            assert_eq!(project(now).online_machine_ids, ["m"]);
            assert!(
                project(now + MACHINE_PRESENCE_TTL_MS)
                    .online_machine_ids
                    .is_empty()
            );
        }
        assert_eq!(publish(None).expect("machine withdrawal"), None);
        rt.block_on(async {
            observation.release().await.unwrap();
            peer.close().await.unwrap();
            server.kill().await.unwrap();
        });
        client.stop().unwrap();
    }

    #[test]
    fn production_factory_wires_real_repo_engine_sqlite_store_and_lifecycle() {
        let dir = unique_temp_dir("prod-lifecycle");
        let client =
            open_mobile_lody_client_production(production_test_config(&dir, Some("ws-prod-1")))
                .expect("open production mobile client");
        assert_eq!(client.status(), MobileClientStatus::Stopped);

        let pre_start_err = client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                    .to_string(),
            )
            .expect_err("execute_json before start must fail");
        assert!(matches!(
            pre_start_err,
            MobileClientError::Failed { ref code, .. } if code == "conflict"
        ));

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
        let repo_engine = &client.repo_engine;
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

        let runtime = client.require_client_runtime().expect("started runtime");
        client.stop().expect("stop succeeds");
        assert!(!runtime.is_started(), "stop also stops the runtime");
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
        let dir = unique_temp_dir("kek-custody");
        let client = open_mobile_lody_client_production(production_test_config(&dir, None))
            .expect("open production mobile client");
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
        client.stop().expect("stop");
        drop(std::fs::remove_dir_all(&dir));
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
        let runtime = client.require_client_runtime().expect("attached runtime");
        let mut rx = client
            .tokio_runtime
            .block_on(runtime.subscribe_events())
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
        assert_eq!(caps["sessionInputProtocol"], json!(1));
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

        let profile = client.production_plan.profile.clone();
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
            client.require_client_runtime().is_err(),
            "failed start must not leave half-initialized runtime attached"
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

    #[test]
    fn e2ee_attachment_token_enforces_receive_halted_and_evicts_cached_token() {
        use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2};
        use lody_ports::PortResult;
        use loro_repo_client::loro_repo_types::ClientRequest;

        struct UnlockedE2eeStub {
            ws: WorkspaceId,
            genesis: String,
        }

        #[async_trait::async_trait]
        impl ClientE2eeEngine for UnlockedE2eeStub {
            fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
                (workspace_id == &self.ws).then(|| WorkspaceSecurityMode::Encrypted {
                    genesis_hash: self.genesis.clone(),
                })
            }

            async fn state_v2(
                &self,
                workspace_id: &WorkspaceId,
            ) -> PortResult<Option<E2eeStateV2>> {
                if workspace_id == &self.ws {
                    Ok(Some(E2eeStateV2::Unlocked {
                        workspace_id: self.ws.clone(),
                        genesis_hash: self.genesis.clone(),
                        epoch: Some(1),
                        can_seal_writes: true,
                        installed_epochs: vec![1],
                        write_grace_deadline_ms: None,
                    }))
                } else {
                    Ok(None)
                }
            }

            fn verify_and_pin_mode(
                &self,
                _workspace_id: &WorkspaceId,
                _next_mode: &WorkspaceSecurityMode,
            ) -> PortResult<()> {
                Ok(())
            }

            async fn open_inbound_bytes(
                &self,
                _workspace_id: &WorkspaceId,
                bytes: &[u8],
            ) -> PortResult<Vec<u8>> {
                Ok(bytes.to_vec())
            }

            async fn seal_outbound_bytes(
                &self,
                _workspace_id: &WorkspaceId,
                bytes: &[u8],
            ) -> PortResult<Vec<u8>> {
                Ok(bytes.to_vec())
            }
        }

        let dir = unique_temp_dir("att-token-receive-halted");
        let ws = WorkspaceId("ws-att-halted".to_string());
        let genesis = "44".repeat(32);
        let client = open_mobile_lody_client_production(production_test_config(&dir, None))
            .expect("open production client");
        client
            .start(
                Box::new(MockAuthBridge {
                    token: Some("tok".to_string()),
                }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start production client");

        let plan = &client.production_plan;
        let engine = Arc::clone(&client.repo_engine);
        let backend = client
            .mobile_backend
            .read()
            .expect("backend lock")
            .as_ref()
            .expect("mobile backend")
            .clone();
        backend.seed_cached_attachment_token_for_test(&ws, "cached-secret-tok".to_string());

        let (primary_client, peer_client) = {
            let _enter = client.tokio_runtime.enter();
            (
                engine.connect_in_process(ClientOptions::default()),
                engine.connect_in_process(ClientOptions::default()),
            )
        };
        let stub_e2ee: Arc<dyn ClientE2eeEngine> = Arc::new(UnlockedE2eeStub {
            ws: ws.clone(),
            genesis: genesis.clone(),
        });
        let custom_rt = Arc::new(LodyClientRuntime::new(
            Arc::clone(&primary_client),
            Arc::clone(&backend) as Arc<dyn lody_core::LodyControlBackend>,
            Arc::new(crate::MobileHostBridgeAdapter::new(
                Arc::new(MockAuthBridge {
                    token: Some("tok".to_string()),
                }),
                None,
                None,
            )),
            stub_e2ee,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        client.tokio_runtime.block_on(async {
            custom_rt
                .start(lody_client::ClientStartConfig {
                    server_profile: plan.profile.clone(),
                    base_data_dir: dir.clone(),
                    initial_workspace_id: Some(ws.clone()),
                    read_only_offline: false,
                })
                .await
                .expect("start custom runtime");
            custom_rt
                .set_active(Some(ws.clone()))
                .await
                .expect("attach encrypted workspace");
        });
        *client.client_runtime.write().expect("rt lock") = Some(Arc::clone(&custom_rt));

        // 1. Before ReceiveHalted, cached token is returned cleanly.
        assert_eq!(
            client
                .e2ee_attachment_token(ws.0.clone())
                .expect("cached token readable while healthy"),
            "cached-secret-tok"
        );

        // 2. Peer holds receiving -> primary `KeyringReleaseReceiving` fans out ReceiveHalted
        //    onto `custom_rt`'s live `AttachedWorkspace.ns`.
        client.tokio_runtime.block_on(async {
            peer_client
                .raw_call(ClientRequest::KeyringHoldReceiving {
                    namespace: ws.0.clone(),
                    writer: None,
                })
                .await
                .expect("peer hold");
            primary_client
                .raw_call(ClientRequest::KeyringReleaseReceiving {
                    namespace: ws.0.clone(),
                    writer: None,
                })
                .await
                .expect("primary release while peer holds");
        });

        // 3. `e2ee_attachment_token` MUST fail closed with `e2ee_upgrade_required` AND evict the
        //    cached attachment token from `mobile_backend`!
        let err = client
            .e2ee_attachment_token(ws.0.clone())
            .expect_err("ReceiveHalted must block e2ee_attachment_token");
        assert!(
            matches!(
                err,
                MobileClientError::Failed { ref code, ref message }
                    if code == "forbidden" && message == "e2ee_upgrade_required"
            ),
            "expected forbidden(e2ee_upgrade_required), got {err:?}"
        );
        assert!(
            backend
                .cached_attachment_token(&ws)
                .expect("read cache")
                .is_none(),
            "ReceiveHalted failure must evict cached attachment token"
        );

        client.tokio_runtime.block_on(async {
            drop(
                peer_client
                    .raw_call(ClientRequest::KeyringReleaseReceiving {
                        namespace: ws.0.clone(),
                        writer: None,
                    })
                    .await,
            );
            drop(custom_rt.stop().await);
            drop(peer_client.close().await);
            drop(primary_client.close().await);
        });
        client.stop().expect("stop");
        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn start_does_not_hold_lifecycle_lock_across_auth_callback_and_preempts() {
        let dir = unique_temp_dir("start-unlocked-auth-callback");
        let ws = "ws-start-preempt";
        let mut cfg = production_test_config(&dir, Some(ws));
        cfg.read_only_offline = false;
        cfg.streams_sync_url = Some("https://127.0.0.1:9".to_string());
        let client = open_mobile_lody_client_production(cfg).expect("open production client");

        // Pre-pin `ws` as Plaintext so `LodyClientRuntime::start` runs `attach_workspace` ->
        // `configure_workspace_remote` -> `MobileAuthBridge::current_auth_token`.
        let profile = client.production_plan.profile.clone();
        let scoped_dir = profile.scoped_data_dir(&dir);
        std::fs::create_dir_all(&scoped_dir).expect("create scoped dir");
        std::fs::write(
            scoped_dir.join("workspace_mode_pins.json"),
            serde_json::to_vec_pretty(&json!({
                "v": 1,
                "server_id": profile.server_id.as_str(),
                "pins": { ws: serde_json::to_value(WorkspaceSecurityMode::Plaintext).expect("ser") }
            }))
            .expect("ser pins"),
        )
        .expect("write pins");

        // Part A: Re-entrant `client.stop()` called synchronously INSIDE `current_auth_token`
        // must NOT deadlock on `lifecycle_op_lock`, must transition to Stopped, and must cause
        // `start()` to fail closed with Conflict while allowing a clean subsequent `start()`.
        struct ReentrantStopAuthBridge {
            client: std::sync::Weak<MobileLodyClient>,
            stopped: AtomicBool,
        }
        impl MobileAuthBridge for ReentrantStopAuthBridge {
            fn current_auth_token(
                &self,
                _server_id: String,
            ) -> Result<Option<String>, MobileClientError> {
                if !self.stopped.swap(true, Ordering::AcqRel)
                    && let Some(c) = self.client.upgrade()
                {
                    c.stop()?;
                }
                Ok(None)
            }
        }
        let reentrant_err = client
            .start(
                Box::new(ReentrantStopAuthBridge {
                    client: Arc::downgrade(&client),
                    stopped: AtomicBool::new(false),
                }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect_err("re-entrant stop() during start must abort start with conflict");
        assert!(
            matches!(
                reentrant_err,
                MobileClientError::Failed { ref code, .. } if code == "conflict"
            ),
            "expected conflict on stopped-during-start, got {reentrant_err:?}"
        );
        assert_eq!(client.status(), MobileClientStatus::Stopped);

        // Part B: Concurrent `suspend()` from another thread while `current_auth_token` is
        // blocked on an explicit channel must complete immediately (not wait on `start()`),
        // preserve `Suspended` when `start()` finishes, and recover cleanly on `resume()`.
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        struct BlockingAuthBridge {
            entered: StdMutex<Option<std::sync::mpsc::Sender<()>>>,
            release: StdMutex<Option<std::sync::mpsc::Receiver<()>>>,
        }
        impl MobileAuthBridge for BlockingAuthBridge {
            fn current_auth_token(
                &self,
                _server_id: String,
            ) -> Result<Option<String>, MobileClientError> {
                if let Some(tx) = self.entered.lock().expect("entered lock").take() {
                    tx.send(()).expect("signal entered auth callback");
                }
                if let Some(rx) = self.release.lock().expect("release lock").take() {
                    rx.recv().expect("wait release auth callback");
                }
                Ok(None)
            }
        }
        let client_for_start = Arc::clone(&client);
        let start_thread = std::thread::spawn(move || {
            client_for_start.start(
                Box::new(BlockingAuthBridge {
                    entered: StdMutex::new(Some(entered_tx)),
                    release: StdMutex::new(Some(release_rx)),
                }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
        });
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("start must reach current_auth_token");

        // `suspend()` must acquire `lifecycle_op_lock` and complete immediately while `start()` is
        // still blocked inside `current_auth_token`!
        client
            .suspend(200)
            .expect("suspend during in-flight start must succeed without blocking");
        assert_eq!(client.status(), MobileClientStatus::Suspended);

        release_tx.send(()).expect("release auth callback");
        let start_outcome = start_thread.join().expect("join start thread");
        // Depending on whether `configure_workspace_remote` hits suspended storage or skips
        // cleanly (since `current_auth_token` returned `None`), either:
        // - `start()` succeeded while preserving `Suspended` -> `resume()` reaches `Ready`, OR
        // - `start()` observed `RepoError::Suspended` and rolled back cleanly to `Stopped` ->
        //   next `start()` reaches `Ready`.
        match start_outcome {
            Ok(()) => {
                assert_eq!(
                    client.status(),
                    MobileClientStatus::Suspended,
                    "start() finishing while suspended must preserve Suspended status"
                );
                client.resume().expect("resume after start-while-suspended");
                assert_eq!(
                    client.status(),
                    MobileClientStatus::Ready {
                        active_workspace: Some(ws.to_string()),
                    }
                );
            }
            Err(_) => {
                assert_eq!(client.status(), MobileClientStatus::Stopped);
                client
                    .start(
                        Box::new(MockAuthBridge { token: None }),
                        None,
                        None,
                        Box::new(MockEventListener::default()),
                    )
                    .expect("clean restart after suspended-start rollback");
            }
        }

        client.stop().expect("final stop");
        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn production_status_sequences_match_lifecycle_contract() {
        struct ArcListener(Arc<MockEventListener>);
        impl MobileEventListener for ArcListener {
            fn on_client_event(&self, event: MobileClientEvent) {
                self.0.on_client_event(event);
            }
        }

        struct BlockingAuthBridge {
            entered: StdMutex<Option<std::sync::mpsc::Sender<()>>>,
            release: StdMutex<Option<std::sync::mpsc::Receiver<()>>>,
        }
        impl MobileAuthBridge for BlockingAuthBridge {
            fn current_auth_token(
                &self,
                _server_id: String,
            ) -> Result<Option<String>, MobileClientError> {
                if let Some(tx) = self.entered.lock().expect("entered lock").take() {
                    tx.send(()).expect("signal entered auth callback");
                }
                if let Some(rx) = self.release.lock().expect("release lock").take() {
                    rx.recv().expect("wait release auth callback");
                }
                Ok(None)
            }
        }

        fn status_tags(listener: &MockEventListener) -> Vec<&'static str> {
            listener
                .events
                .lock()
                .expect("events")
                .iter()
                .filter_map(|e| match &e.kind {
                    MobileClientEventKind::Status { status } => Some(match status {
                        MobileClientStatus::Stopped => "Stopped",
                        MobileClientStatus::Starting => "Starting",
                        MobileClientStatus::Ready { .. } => "Ready",
                        MobileClientStatus::Suspended => "Suspended",
                        MobileClientStatus::Degraded { .. } => "Degraded",
                    }),
                    _ => None,
                })
                .collect()
        }

        fn open_pinned_client(label: &str, ws: &str) -> (PathBuf, Arc<MobileLodyClient>) {
            let dir = unique_temp_dir(label);
            let mut cfg = production_test_config(&dir, Some(ws));
            cfg.read_only_offline = false;
            cfg.streams_sync_url = Some("https://127.0.0.1:9".to_string());
            let client = open_mobile_lody_client_production(cfg).expect("open production client");
            let profile = &client.production_plan.profile;
            let scoped_dir = profile.scoped_data_dir(&dir);
            std::fs::create_dir_all(&scoped_dir).expect("create scoped dir");
            std::fs::write(
                scoped_dir.join("workspace_mode_pins.json"),
                serde_json::to_vec_pretty(&json!({
                    "v": 1,
                    "server_id": profile.server_id.as_str(),
                    "pins": { ws: serde_json::to_value(WorkspaceSecurityMode::Plaintext).expect("ser") }
                }))
                .expect("ser pins"),
            )
            .expect("write pins");
            (dir, client)
        }

        // 1. Normal start => [Ready]
        {
            let (dir, client) = open_pinned_client("seq-normal", "ws-seq-1");
            let events = Arc::new(MockEventListener::default());
            client
                .start(
                    Box::new(MockAuthBridge { token: None }),
                    None,
                    None,
                    Box::new(ArcListener(Arc::clone(&events))),
                )
                .expect("normal start");
            assert_eq!(status_tags(&events), vec!["Ready"]);
            client.stop().expect("stop");
            assert_eq!(status_tags(&events), vec!["Ready", "Stopped"]);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 2. Suspend + resume during start => [Suspended, Degraded, Ready]
        {
            let (dir, client) = open_pinned_client("seq-suspend-resume-during", "ws-seq-2");
            let events = Arc::new(MockEventListener::default());
            let (entered_tx, entered_rx) = std::sync::mpsc::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let c = Arc::clone(&client);
            let ev = Arc::clone(&events);
            let handle = std::thread::spawn(move || {
                c.start(
                    Box::new(BlockingAuthBridge {
                        entered: StdMutex::new(Some(entered_tx)),
                        release: StdMutex::new(Some(release_rx)),
                    }),
                    None,
                    None,
                    Box::new(ArcListener(ev)),
                )
            });
            entered_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("reach auth callback");
            client.suspend(200).expect("suspend during start");
            client.resume().expect("resume during start");
            assert!(matches!(
                client.status(),
                MobileClientStatus::Degraded { .. }
            ));
            release_tx.send(()).expect("release auth callback");
            handle.join().expect("join").expect("start finishes");
            assert_eq!(status_tags(&events), vec!["Suspended", "Degraded", "Ready"]);
            client.stop().expect("stop");
            drop(std::fs::remove_dir_all(&dir));
        }

        // 3. Resume alone during start => [Degraded, Ready]
        {
            let (dir, client) = open_pinned_client("seq-resume-during", "ws-seq-3");
            let events = Arc::new(MockEventListener::default());
            let (entered_tx, entered_rx) = std::sync::mpsc::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let c = Arc::clone(&client);
            let ev = Arc::clone(&events);
            let handle = std::thread::spawn(move || {
                c.start(
                    Box::new(BlockingAuthBridge {
                        entered: StdMutex::new(Some(entered_tx)),
                        release: StdMutex::new(Some(release_rx)),
                    }),
                    None,
                    None,
                    Box::new(ArcListener(ev)),
                )
            });
            entered_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("reach auth callback");
            client.resume().expect("resume during start");
            assert!(matches!(
                client.status(),
                MobileClientStatus::Degraded { .. }
            ));
            release_tx.send(()).expect("release auth callback");
            handle.join().expect("join").expect("start finishes");
            assert_eq!(status_tags(&events), vec!["Degraded", "Ready"]);
            client.stop().expect("stop");
            drop(std::fs::remove_dir_all(&dir));
        }

        // 4. Suspend during start: if start completes while suspended, Phase 3 preserves Suspended
        //    and resume afterwards emits Ready ([Suspended, Ready]); if RepoEngine::Suspended aborts
        //    start, rollback returns to Stopped with [Suspended] emitted.
        {
            let (dir, client) = open_pinned_client("seq-suspend-then-resume", "ws-seq-4");
            let events = Arc::new(MockEventListener::default());
            let (entered_tx, entered_rx) = std::sync::mpsc::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let c = Arc::clone(&client);
            let ev = Arc::clone(&events);
            let handle = std::thread::spawn(move || {
                c.start(
                    Box::new(BlockingAuthBridge {
                        entered: StdMutex::new(Some(entered_tx)),
                        release: StdMutex::new(Some(release_rx)),
                    }),
                    None,
                    None,
                    Box::new(ArcListener(ev)),
                )
            });
            entered_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("reach auth callback");
            client.suspend(200).expect("suspend during start");
            release_tx.send(()).expect("release auth callback");
            match handle.join().expect("join") {
                Ok(()) => {
                    assert_eq!(client.status(), MobileClientStatus::Suspended);
                    assert_eq!(status_tags(&events), vec!["Suspended"]);
                    client.resume().expect("resume after start");
                    assert_eq!(status_tags(&events), vec!["Suspended", "Ready"]);
                }
                Err(_) => {
                    assert_eq!(client.status(), MobileClientStatus::Stopped);
                    assert_eq!(status_tags(&events), vec!["Suspended"]);
                }
            }
            client.stop().expect("stop");
            drop(std::fs::remove_dir_all(&dir));
        }
    }
}
