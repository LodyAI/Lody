//! In-crate tests for `MobileLodyClient` E2EE custody and role entry gates that need a
//! controllable `ClientE2eeEngine` inside a production-constructed `MobileLodyClient`.

#[cfg(test)]
mod tests {
    use super::super::*;
    use async_trait::async_trait;
    use axum::extract::{Path as AxumPath, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use lody_client::ClientReply;
    use lody_client::e2ee::ListedDeviceEntry;
    use lody_core::today::seal_today_asset;
    use lody_ports::{PortError, PortErrorKind, PortResult, StreamsSyncToken, VirtualClock};
    use std::collections::BTreeMap;
    use std::sync::atomic::AtomicUsize;

    static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    fn make_temp_dir(label: &str) -> PathBuf {
        let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!("lody-entry-gates-{label}-{pid}-{seq}"));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn assert_forbidden_msg(err: MobileClientError, expected_msg: &str, ctx: &str) {
        assert!(
            matches!(
                err,
                MobileClientError::Failed { ref code, ref message }
                    if code == "forbidden" && message == expected_msg
            ),
            "{ctx}: expected forbidden('{expected_msg}'), got {err:?}"
        );
    }

    struct MockAuthBridge;

    impl MobileAuthBridge for MockAuthBridge {
        fn current_auth_token(
            &self,
            _server_id: String,
        ) -> Result<Option<String>, MobileClientError> {
            Ok(Some("test-token".to_string()))
        }
    }

    struct NoopEventListener;

    impl MobileEventListener for NoopEventListener {
        fn on_client_event(&self, _event: MobileClientEvent) {}
    }

    struct MockKekCustody;

    impl MobileKekCustodyBridge for MockKekCustody {
        fn wrap_kek(
            &self,
            _: String,
            _: String,
            kek: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            Ok([&[0xA5][..], &kek].concat())
        }
        fn unwrap_kek(
            &self,
            _: String,
            _: String,
            w: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            match w.split_first() {
                Some((0xA5, kek)) => Ok(kek.to_vec()),
                _ => Err(MobileClientError::invalid_input("bad kek frame")),
            }
        }
        fn delete_kek(&self, _: String, _: String) -> Result<(), MobileClientError> {
            Ok(())
        }
    }

    struct RecordingE2eeEngine {
        modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
        states: Mutex<BTreeMap<WorkspaceId, E2eeStateV2>>,
        state_errors: Mutex<BTreeMap<WorkspaceId, PortError>>,
        write_device_note_calls: AtomicUsize,
        rpc_secret_send_calls: AtomicUsize,
        agent_config_rpc_calls: AtomicUsize,
        execute_write_calls: AtomicUsize,
        content_grant_calls: AtomicUsize,
        refresh_calls: AtomicUsize,
        refresh_handler: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
    }

    impl RecordingE2eeEngine {
        fn new() -> Self {
            Self {
                modes: Mutex::new(BTreeMap::new()),
                states: Mutex::new(BTreeMap::new()),
                state_errors: Mutex::new(BTreeMap::new()),
                write_device_note_calls: AtomicUsize::new(0),
                rpc_secret_send_calls: AtomicUsize::new(0),
                agent_config_rpc_calls: AtomicUsize::new(0),
                execute_write_calls: AtomicUsize::new(0),
                content_grant_calls: AtomicUsize::new(0),
                refresh_calls: AtomicUsize::new(0),
                refresh_handler: Mutex::new(None),
            }
        }

        fn set_mode(&self, ws: &WorkspaceId, mode: WorkspaceSecurityMode) {
            self.modes
                .lock()
                .expect("lock modes")
                .insert(ws.clone(), mode);
        }

        fn set_state(&self, ws: &WorkspaceId, state: E2eeStateV2) {
            self.state_errors
                .lock()
                .expect("lock state_errors")
                .remove(ws);
            self.states
                .lock()
                .expect("lock states")
                .insert(ws.clone(), state);
        }

        fn set_state_error(&self, ws: &WorkspaceId, err: PortError) {
            self.state_errors
                .lock()
                .expect("lock state_errors")
                .insert(ws.clone(), err);
        }

        fn clear_mode(&self, ws: &WorkspaceId) {
            self.modes.lock().expect("lock modes").remove(ws);
            self.states.lock().expect("lock states").remove(ws);
            self.state_errors
                .lock()
                .expect("lock state_errors")
                .remove(ws);
        }

        fn content_grant_calls(&self) -> usize {
            self.content_grant_calls.load(Ordering::SeqCst)
        }

        fn total_write_calls(&self) -> usize {
            self.write_device_note_calls.load(Ordering::SeqCst)
                + self.rpc_secret_send_calls.load(Ordering::SeqCst)
                + self.agent_config_rpc_calls.load(Ordering::SeqCst)
                + self.execute_write_calls.load(Ordering::SeqCst)
        }
    }

    #[async_trait]
    impl ClientE2eeEngine for RecordingE2eeEngine {
        fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            self.modes
                .lock()
                .expect("lock modes")
                .get(workspace_id)
                .cloned()
        }

        fn verify_and_pin_mode(
            &self,
            workspace_id: &WorkspaceId,
            next_mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            self.set_mode(workspace_id, next_mode.clone());
            Ok(())
        }

        async fn seal_outbound_bytes(
            &self,
            workspace_id: &WorkspaceId,
            plaintext: &[u8],
        ) -> PortResult<Vec<u8>> {
            if let Some(E2eeStateV2::SealingHeld { .. }) =
                self.states.lock().expect("lock").get(workspace_id)
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_sealing_held:epoch=1",
                ));
            }
            Ok(plaintext.to_vec())
        }

        async fn open_inbound_bytes(
            &self,
            workspace_id: &WorkspaceId,
            payload: &[u8],
        ) -> PortResult<Vec<u8>> {
            match self.workspace_security_mode(workspace_id) {
                WorkspaceSecurityMode::Plaintext => Ok(payload.to_vec()),
                WorkspaceSecurityMode::Unknown => Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_locked",
                )),
                WorkspaceSecurityMode::Encrypted { .. } => {
                    match self.states.lock().expect("lock").get(workspace_id) {
                        Some(E2eeStateV2::Unlocked { .. } | E2eeStateV2::SealingHeld { .. }) => {
                            Ok(payload.to_vec())
                        }
                        _ => Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "e2ee_workspace_locked",
                        )),
                    }
                }
            }
        }

        async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            if let Some(err) = self
                .state_errors
                .lock()
                .expect("lock state_errors")
                .get(workspace_id)
                .cloned()
            {
                return Err(err);
            }
            Ok(self
                .states
                .lock()
                .expect("lock states")
                .get(workspace_id)
                .cloned())
        }

        async fn content_grant(
            &self,
            workspace: &WorkspaceId,
            _genesis: &str,
        ) -> PortResult<StreamsSyncToken> {
            self.content_grant_calls.fetch_add(1, Ordering::SeqCst);
            Ok(StreamsSyncToken {
                token: format!("grant-{}", workspace.0),
                sync_url: "http://127.0.0.1:9/streams".to_string(),
                shard_host_suffix: None,
                route_candidates: Vec::new(),
                expires_at_epoch_ms: 4_102_444_800_000,
            })
        }

        async fn list_devices_typed(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<Vec<ListedDeviceEntry>> {
            Ok(Vec::new())
        }

        async fn write_device_note_typed(
            &self,
            _workspace_id: &WorkspaceId,
            _target_device_id: &str,
            _label: &str,
            _by: Option<&str>,
        ) -> PortResult<bool> {
            self.write_device_note_calls.fetch_add(1, Ordering::SeqCst);
            Ok(true)
        }

        async fn rpc_secret_send_typed(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &str,
            _method: &str,
            _secret: &str,
            _payload: Value,
        ) -> PortResult<Value> {
            self.rpc_secret_send_calls.fetch_add(1, Ordering::SeqCst);
            Ok(json!({ "ok": true }))
        }

        async fn agent_config_rpc_typed(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &str,
            _operation: &str,
            _payload: Value,
        ) -> PortResult<Value> {
            self.agent_config_rpc_calls.fetch_add(1, Ordering::SeqCst);
            Ok(json!({ "ok": true }))
        }

        async fn execute_e2ee_command(
            &self,
            workspace_id: &WorkspaceId,
            action: &str,
            _payload: Value,
        ) -> PortResult<ClientReply> {
            if matches!(
                action,
                "write_device_note" | "rpc_secret_send" | "agent_config"
            ) {
                self.execute_write_calls.fetch_add(1, Ordering::SeqCst);
            }
            Ok(ClientReply::Json {
                schema_version: 1,
                data: json!({ "workspaceId": workspace_id.0, "action": action }),
            })
        }

        async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
            if method == "e2eeRefresh" {
                self.refresh_calls.fetch_add(1, Ordering::SeqCst);
                if let Some(ref handler) = *self.refresh_handler.lock().expect("lock refresh") {
                    handler();
                }
                return Ok(json!({ "ok": true }));
            }
            Err(PortError::capability_unavailable("e2ee_engine"))
        }
    }

    /// Replaces the started production client's `LodyClientRuntime` with one backed by `e2ee`
    /// while keeping the production `RepoEngine`, `mobile_backend`, and `today` state intact.
    fn install_recording_runtime(
        client: &MobileLodyClient,
        read_only_offline: bool,
        e2ee: Arc<RecordingE2eeEngine>,
        rebind_today: bool,
    ) -> Arc<LodyClientRuntime> {
        let repo_client = client
            .production_plan
            .repo_client
            .read()
            .expect("repo client lock")
            .as_ref()
            .expect("started production client has repo_client")
            .clone();
        let backend = client
            .mobile_backend
            .read()
            .expect("mobile backend lock")
            .as_ref()
            .expect("started production client has mobile_backend")
            .clone();
        let host_bridge = client
            .host_bridge_adapter()
            .expect("host bridge lock")
            .expect("started production client has host bridge");
        let e2ee_dyn: Arc<dyn ClientE2eeEngine> = e2ee;
        let runtime = Arc::new(LodyClientRuntime::new(
            Arc::clone(&repo_client),
            backend as Arc<dyn LodyControlBackend>,
            host_bridge,
            Arc::clone(&e2ee_dyn),
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        client
            .tokio_runtime
            .block_on(runtime.start(ClientStartConfig {
                server_profile: client.production_plan.profile.clone(),
                base_data_dir: client.base_data_dir.clone(),
                initial_workspace_id: None,
                read_only_offline,
            }))
            .expect("start recording runtime");
        if rebind_today {
            client
                .today
                .attach_runtime(repo_client, Some(e2ee_dyn), None, &runtime);
        }
        *client.client_runtime.write().expect("rt lock") = Some(Arc::clone(&runtime));
        runtime
    }

    fn open_and_start_with_recording_e2ee(
        dir: &std::path::Path,
        read_only_offline: bool,
        e2ee: Arc<RecordingE2eeEngine>,
    ) -> (Arc<MobileLodyClient>, Arc<LodyClientRuntime>) {
        let client = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "selfhost-gates".to_string(),
            base_data_dir: dir.to_string_lossy().into_owned(),
            instance_id: "inst-gates".to_string(),
            control_api_url: "http://127.0.0.1:9/api".to_string(),
            auth_issuer_url: "http://127.0.0.1:9/auth".to_string(),
            streams_sync_url: None,
            user_id: Some("u-gates".to_string()),
            initial_workspace_id: None,
            read_only_offline,
        })
        .expect("open production client");
        client
            .start(
                Box::new(MockAuthBridge),
                None,
                None,
                Box::new(NoopEventListener),
            )
            .expect("start production client");
        let runtime = install_recording_runtime(&client, read_only_offline, e2ee, true);
        (client, runtime)
    }

    #[test]
    fn p0_1_today_custody_sealing_held_trim_and_precedence() {
        let dir = make_temp_dir("today-custody");
        let e2ee = Arc::new(RecordingE2eeEngine::new());
        let (client, _rt) = open_and_start_with_recording_e2ee(&dir, false, Arc::clone(&e2ee));

        let ws_enc = WorkspaceId("ws-enc-today".to_string());
        let genesis = "ab".repeat(32);
        e2ee.set_mode(
            &ws_enc,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis.clone(),
            },
        );
        // 1. SealingHeld + ReadWrite -> reads allowed, writes fail closed BEFORE mutating TodayManager!
        e2ee.set_state(
            &ws_enc,
            E2eeStateV2::SealingHeld {
                workspace_id: ws_enc.clone(),
                epoch: Some(1),
            },
        );
        let page_sh = client
            .today_open_page(
                ws_enc.0.clone(),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                None,
            )
            .expect("today_open_page allowed under SealingHeld");
        assert!(page_sh.is_empty);

        let cmd_sh = client
            .today_command(
                ws_enc.0.clone(),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                MobileTodayCommand::InsertFirst {
                    text: Some("must not mutate in SealingHeld".to_string()),
                    parent_id: None,
                },
            )
            .expect_err("today_command must reject SealingHeld before mutating");
        assert_forbidden_msg(
            cmd_sh,
            "e2ee_workspace_locked",
            "SealingHeld ReadWrite today_command",
        );

        let append_sh = client
            .today_append_session(
                ws_enc.0.clone(),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                "sess-sh".to_string(),
                None,
            )
            .expect_err("today_append_session must reject SealingHeld before mutating");
        assert_forbidden_msg(
            append_sh,
            "e2ee_workspace_locked",
            "SealingHeld ReadWrite today_append_session",
        );
        let after_sh = client
            .today_open_page(
                ws_enc.0.clone(),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                None,
            )
            .expect("reopen after SealingHeld rejection");
        assert!(
            after_sh.is_empty,
            "SealingHeld rejection must happen BEFORE TodayManager CRDT mutation"
        );

        // 2. SealingHeld + ReadOnlyRole (unlocked encrypted Guest) -> workspace_read_only on writes,
        //    AND untrimmed workspace_id (`"  ws-enc-today  "`) MUST match trimmed `set_workspace_read_only_for`!
        client
            .set_workspace_read_only_for(ws_enc.0.clone(), true)
            .expect("mark read-only");
        let untrimmed = format!("  {}  ", ws_enc.0);
        let guest_sh_cmd = client
            .today_command(
                untrimmed.clone(),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                MobileTodayCommand::InsertFirst {
                    text: Some("guest trim bypass".to_string()),
                    parent_id: None,
                },
            )
            .expect_err("Guest untrimmed workspace_id must reject with workspace_read_only");
        assert_forbidden_msg(
            guest_sh_cmd,
            "workspace_read_only",
            "Guest SealingHeld untrimmed today_command",
        );
        let guest_sh_append = client
            .today_append_session(
                untrimmed,
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                "sess-trim".to_string(),
                None,
            )
            .expect_err("Guest untrimmed today_append_session must reject");
        assert_forbidden_msg(
            guest_sh_append,
            "workspace_read_only",
            "Guest SealingHeld untrimmed today_append_session",
        );

        // 3. Custody precedence while ReadOnlyRole is ALSO true:
        //    UpgradeRequired > PendingWipe > Locked > workspace_read_only on BOTH writes AND reads!
        for (label, state, expected_reason) in [
            (
                "UpgradeRequired",
                E2eeStateV2::UpgradeRequired {
                    workspace_id: ws_enc.clone(),
                    upgrade_required: "v99".to_string(),
                },
                "e2ee_upgrade_required",
            ),
            (
                "PendingWipe",
                E2eeStateV2::PendingWipe {
                    workspace_id: ws_enc.clone(),
                    wiped_reason: "revoked".to_string(),
                },
                "e2ee_device_revoked",
            ),
            (
                "Locked",
                E2eeStateV2::Locked {
                    workspace_id: ws_enc.clone(),
                    genesis_hash: Some(genesis.clone()),
                },
                "e2ee_workspace_locked",
            ),
        ] {
            e2ee.set_state(&ws_enc, state);
            let write_err = client
                .today_command(
                    ws_enc.0.clone(),
                    "u-gates".to_string(),
                    "2026-12-19".to_string(),
                    MobileTodayCommand::InsertFirst {
                        text: Some("precedence".to_string()),
                        parent_id: None,
                    },
                )
                .expect_err("custody write err");
            assert_forbidden_msg(
                write_err,
                expected_reason,
                &format!("{label} today_command"),
            );

            let append_err = client
                .today_append_session(
                    ws_enc.0.clone(),
                    "u-gates".to_string(),
                    "2026-12-19".to_string(),
                    "sess-prec".to_string(),
                    None,
                )
                .expect_err("custody append err");
            assert_forbidden_msg(
                append_err,
                expected_reason,
                &format!("{label} today_append_session"),
            );

            let open_err = client
                .today_open_page(
                    ws_enc.0.clone(),
                    "u-gates".to_string(),
                    "2026-12-19".to_string(),
                    None,
                )
                .expect_err("custody read err");
            assert_forbidden_msg(
                open_err,
                expected_reason,
                &format!("{label} today_open_page"),
            );

            let img_err = client
                .today_resolve_image(
                    ws_enc.0.clone(),
                    "u-gates".to_string(),
                    "2026-12-19".to_string(),
                    "1@1".to_string(),
                )
                .expect_err("custody today_resolve_image err");
            assert_forbidden_msg(
                img_err,
                expected_reason,
                &format!("{label} today_resolve_image"),
            );
        }

        // 4. Plaintext untrimmed workspace_id under ReadOnlyRole also fails closed!
        let ws_plain = WorkspaceId("ws-plain-trim".to_string());
        e2ee.set_mode(&ws_plain, WorkspaceSecurityMode::Plaintext);
        client
            .set_workspace_read_only_for(ws_plain.0.clone(), true)
            .expect("set plain read-only");
        drop(
            client
                .today_open_page(
                    ws_plain.0.clone(),
                    "u-gates".to_string(),
                    "2026-12-19".to_string(),
                    None,
                )
                .expect("open plain page"),
        );
        let plain_trim_err = client
            .today_command(
                format!("  {}  ", ws_plain.0),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                MobileTodayCommand::InsertFirst {
                    text: Some("trim bypass".to_string()),
                    parent_id: None,
                },
            )
            .expect_err("untrimmed plain workspace_id must reject");
        assert_forbidden_msg(
            plain_trim_err,
            "workspace_read_only",
            "Plaintext Guest untrimmed today_command",
        );

        client.stop().expect("stop client");
        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn p0_2_e2ee_write_uniffi_methods_and_client_command_e2ee_enforce_guest_offline_and_custody_gates()
     {
        let device_hex = "11".repeat(32);

        // --- Part A: read_only_offline = true (Plaintext + unlocked Encrypted) ---
        let dir_off = make_temp_dir("e2ee-writes-offline");
        let e2ee_off = Arc::new(RecordingE2eeEngine::new());
        let (client_off, rt_off) =
            open_and_start_with_recording_e2ee(&dir_off, true, Arc::clone(&e2ee_off));
        let ws_plain = WorkspaceId("ws-e2ee-plain".to_string());
        let ws_enc = WorkspaceId("ws-e2ee-enc".to_string());
        let genesis = "cd".repeat(32);
        e2ee_off.set_mode(&ws_plain, WorkspaceSecurityMode::Plaintext);
        e2ee_off.set_mode(
            &ws_enc,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis.clone(),
            },
        );
        e2ee_off.set_state(
            &ws_enc,
            E2eeStateV2::Unlocked {
                workspace_id: ws_enc.clone(),
                genesis_hash: genesis.clone(),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            },
        );

        let tok_rt = tokio::runtime::Runtime::new().expect("tokio rt");
        for ws in [&ws_plain, &ws_enc] {
            let note_err = client_off
                .write_device_note(
                    ws.0.clone(),
                    device_hex.clone(),
                    "My iPhone".to_string(),
                    None,
                )
                .expect_err("write_device_note offline must fail");
            assert_forbidden_msg(note_err, "workspace_read_only", "offline write_device_note");

            let secret_err = client_off
                .rpc_secret_send(
                    ws.0.clone(),
                    "m-1".to_string(),
                    "machine/agent-config".to_string(),
                    "sk-secret".to_string(),
                    "{}".to_string(),
                )
                .expect_err("rpc_secret_send offline must fail");
            assert_forbidden_msg(secret_err, "workspace_read_only", "offline rpc_secret_send");

            let cfg_err = client_off
                .agent_config_rpc(
                    ws.0.clone(),
                    "m-1".to_string(),
                    "save".to_string(),
                    "{}".to_string(),
                )
                .expect_err("agent_config_rpc offline must fail");
            assert_forbidden_msg(cfg_err, "workspace_read_only", "offline agent_config_rpc");

            for action in [
                "write_device_note",
                "rpc_secret_send",
                "agent_config",
                "unknown_future_e2ee_write",
            ] {
                let cmd_err = tok_rt
                    .block_on(rt_off.execute(ClientCommand::E2ee {
                        action: action.to_string(),
                        workspace_id: ws.clone(),
                        payload: json!({}),
                    }))
                    .expect_err("offline ClientCommand::E2ee write must fail");
                assert_eq!(cmd_err.kind, PortErrorKind::Forbidden);
                assert_eq!(
                    cmd_err.message, "workspace_read_only",
                    "offline ClientCommand::E2ee({action}) must fail with workspace_read_only"
                );
            }
        }
        assert_eq!(
            e2ee_off.total_write_calls(),
            0,
            "offline gates must block BEFORE reaching e2ee_engine"
        );
        client_off.stop().expect("stop offline client");
        drop(std::fs::remove_dir_all(&dir_off));

        // --- Part B: Online Guest (`ReadOnlyRole`), untrimmed workspace_id, custody precedence, and allowlist ---
        let dir = make_temp_dir("e2ee-writes-guest");
        let e2ee = Arc::new(RecordingE2eeEngine::new());
        let (client, rt) = open_and_start_with_recording_e2ee(&dir, false, Arc::clone(&e2ee));
        e2ee.set_mode(&ws_plain, WorkspaceSecurityMode::Plaintext);
        e2ee.set_mode(
            &ws_enc,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis.clone(),
            },
        );
        e2ee.set_state(
            &ws_enc,
            E2eeStateV2::SealingHeld {
                workspace_id: ws_enc.clone(),
                epoch: Some(1),
            },
        );
        client
            .set_workspace_read_only_for(ws_plain.0.clone(), true)
            .expect("set plain guest");
        client
            .set_workspace_read_only_for(ws_enc.0.clone(), true)
            .expect("set enc guest");

        for ws in [&ws_plain, &ws_enc] {
            let untrimmed = format!("  {}  ", ws.0);
            let note_err = client
                .write_device_note(
                    untrimmed.clone(),
                    device_hex.clone(),
                    "Guest".to_string(),
                    None,
                )
                .expect_err("Guest write_device_note must fail");
            assert_forbidden_msg(note_err, "workspace_read_only", "Guest write_device_note");

            let secret_err = client
                .rpc_secret_send(
                    untrimmed.clone(),
                    "m-1".to_string(),
                    "machine/agent-config".to_string(),
                    "sk-guest".to_string(),
                    "{}".to_string(),
                )
                .expect_err("Guest rpc_secret_send must fail");
            assert_forbidden_msg(secret_err, "workspace_read_only", "Guest rpc_secret_send");

            let cfg_err = client
                .agent_config_rpc(
                    untrimmed.clone(),
                    "m-1".to_string(),
                    "save".to_string(),
                    "{}".to_string(),
                )
                .expect_err("Guest agent_config_rpc must fail");
            assert_forbidden_msg(cfg_err, "workspace_read_only", "Guest agent_config_rpc");

            for action in [
                "write_device_note",
                "rpc_secret_send",
                "agent_config",
                "unknown_future_e2ee_write",
            ] {
                let cmd_err = tok_rt
                    .block_on(rt.execute(ClientCommand::E2ee {
                        action: action.to_string(),
                        workspace_id: WorkspaceId(untrimmed.clone()),
                        payload: json!({}),
                    }))
                    .expect_err("Guest ClientCommand::E2ee write must fail");
                assert_eq!(cmd_err.kind, PortErrorKind::Forbidden);
                assert_eq!(
                    cmd_err.message, "workspace_read_only",
                    "Guest ClientCommand::E2ee({action}) must fail with workspace_read_only"
                );
            }

            for allowed in ["status", "list_devices", "pair_list_pending"] {
                tok_rt
                    .block_on(rt.execute(ClientCommand::E2ee {
                        action: allowed.to_string(),
                        workspace_id: ws.clone(),
                        payload: json!({}),
                    }))
                    .expect("allowlisted E2EE read/control action must remain callable for Guest");
            }
        }

        for (state, expected) in [
            (
                E2eeStateV2::UpgradeRequired {
                    workspace_id: ws_enc.clone(),
                    upgrade_required: "v99".to_string(),
                },
                "e2ee_upgrade_required",
            ),
            (
                E2eeStateV2::PendingWipe {
                    workspace_id: ws_enc.clone(),
                    wiped_reason: "revoked".to_string(),
                },
                "e2ee_device_revoked",
            ),
            (
                E2eeStateV2::Locked {
                    workspace_id: ws_enc.clone(),
                    genesis_hash: Some(genesis.clone()),
                },
                "e2ee_workspace_locked",
            ),
        ] {
            e2ee.set_state(&ws_enc, state);
            let note_err = client
                .write_device_note(
                    ws_enc.0.clone(),
                    device_hex.clone(),
                    "Label".to_string(),
                    None,
                )
                .expect_err("custody write_device_note");
            assert_forbidden_msg(note_err, expected, "custody write_device_note");

            let cmd_err = tok_rt
                .block_on(rt.execute(ClientCommand::E2ee {
                    action: "agent_config".to_string(),
                    workspace_id: ws_enc.clone(),
                    payload: json!({}),
                }))
                .expect_err("custody ClientCommand::E2ee(agent_config)");
            assert_eq!(cmd_err.kind, PortErrorKind::Forbidden);
            assert_eq!(cmd_err.message, expected);
        }

        e2ee.clear_mode(&ws_enc);
        let unknown_err = client
            .rpc_secret_send(
                ws_enc.0.clone(),
                "m-1".to_string(),
                "machine/agent-config".to_string(),
                "sk-x".to_string(),
                "{}".to_string(),
            )
            .expect_err("Unknown workspace rpc_secret_send");
        assert_forbidden_msg(
            unknown_err,
            "e2ee_workspace_locked",
            "Unknown rpc_secret_send",
        );

        assert_eq!(
            e2ee.total_write_calls(),
            0,
            "NONE of the blocked UniFFI or ClientCommand::E2ee calls may reach e2ee_engine"
        );

        client.stop().expect("stop client");
        drop(std::fs::remove_dir_all(&dir));
    }

    #[derive(Default)]
    struct MockAttachmentCloudInner {
        ws_seq: usize,
        reject_new_mints: bool,
        workspaces: BTreeMap<String, MockAttachmentWs>,
        chunks: BTreeMap<(String, String, u32), (String, Vec<u8>)>,
    }

    struct MockAttachmentWs {
        genesis_hash: String,
        records: Vec<Vec<u8>>,
        record_hashes: Vec<String>,
    }

    #[derive(Clone)]
    struct MockAttachmentCloud {
        origin: String,
        jwt: String,
        inner: Arc<Mutex<MockAttachmentCloudInner>>,
    }

    fn mock_convex_ok(value: Value) -> (StatusCode, Json<Value>) {
        (
            StatusCode::OK,
            Json(json!({ "status": "success", "value": value })),
        )
    }

    async fn handle_mock_convex_token(State(cloud): State<MockAttachmentCloud>) -> Json<Value> {
        Json(json!({ "token": cloud.jwt }))
    }

    async fn handle_mock_convex_rpc(
        State(cloud): State<MockAttachmentCloud>,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        let path = body
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
        let mut guard = cloud.inner.lock().expect("lock mock attachment cloud");
        match path.as_str() {
            "e2eeWorkspaces:create" => {
                let genesis_hex = args
                    .get("genesisRecordHex")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let genesis_bytes = hex::decode(genesis_hex).expect("decode genesis hex");
                let hash_bytes = loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(
                    &genesis_bytes,
                    &loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1,
                )
                .expect("hash genesis");
                let hash = hex::encode(hash_bytes);
                guard.ws_seq += 1;
                let ws_id = format!("ws-att-{}", guard.ws_seq);
                guard.workspaces.insert(
                    ws_id.clone(),
                    MockAttachmentWs {
                        genesis_hash: hash.clone(),
                        records: vec![genesis_bytes],
                        record_hashes: vec![hash.clone()],
                    },
                );
                mock_convex_ok(json!({
                    "workspaceId": ws_id,
                    "contentMode": "e2ee",
                    "contentModeVersion": 1,
                    "cryptoOrgId": hash,
                    "genesisHash": hash,
                    "activation": "control-only",
                    "name": args.get("name").and_then(Value::as_str).unwrap_or("ws"),
                    "slug": args.get("slug").and_then(Value::as_str).unwrap_or("ws"),
                }))
            }
            "e2eeWorkspaces:appendRecord" => {
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let rec_hex = args.get("recordHex").and_then(Value::as_str).unwrap_or("");
                let rec_bytes = hex::decode(rec_hex).expect("decode record hex");
                let rec_hash_bytes =
                    loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(
                        &rec_bytes,
                        &loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1,
                    )
                    .expect("hash record");
                let rec_hash = hex::encode(rec_hash_bytes);
                let ws = guard.workspaces.get_mut(&ws_id).expect("ws exists");
                ws.records.push(rec_bytes);
                ws.record_hashes.push(rec_hash.clone());
                mock_convex_ok(json!({
                    "status": "committed",
                    "recordHash": rec_hash,
                    "historyPage": {
                        "workspaceId": ws_id,
                        "genesisHash": ws.genesis_hash,
                        "checkpoint": {
                            "headHash": ws.record_hashes.last().cloned().unwrap_or_default(),
                            "length": ws.records.len(),
                        },
                        "startIndex": ws.records.len().saturating_sub(1),
                        "recordsHex": [rec_hex],
                        "position": format!("p1:{ws_id}:{}", ws.records.len()),
                        "nextCursor": null,
                    }
                }))
            }
            "e2eeWorkspaces:describe" => {
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let ws = guard.workspaces.get(ws_id).expect("ws exists");
                mock_convex_ok(json!({
                    "workspaceId": ws_id,
                    "contentMode": "e2ee",
                    "contentModeVersion": 1,
                    "cryptoOrgId": ws.genesis_hash,
                    "genesisHash": ws.genesis_hash,
                    "activation": "control-only",
                }))
            }
            "e2eeWorkspaces:ledgerHead" => {
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let ws = guard.workspaces.get(ws_id).expect("ws exists");
                mock_convex_ok(json!({
                    "workspaceId": ws_id,
                    "genesisHash": ws.genesis_hash,
                    "checkpoint": {
                        "headHash": ws.record_hashes.last().cloned().unwrap_or_default(),
                        "length": ws.records.len(),
                    },
                }))
            }
            "e2eeWorkspaces:history" => {
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let ws = guard.workspaces.get(ws_id).expect("ws exists");
                let start = args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
                let total = ws.records.len();
                let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
                let records_hex: Vec<String> = if start >= total {
                    Vec::new()
                } else {
                    ws.records[start..].iter().map(hex::encode).collect()
                };
                mock_convex_ok(json!({
                    "workspaceId": ws_id,
                    "genesisHash": ws.genesis_hash,
                    "checkpoint": { "headHash": head_hash, "length": total },
                    "startIndex": start,
                    "recordsHex": records_hex,
                    "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                    "nextCursor": null,
                }))
            }
            "e2eeContent:contentStreamsToken" => {
                if guard.reject_new_mints {
                    return (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(
                            json!({ "status": "error", "errorMessage": "minting frozen for phase 2" }),
                        ),
                    );
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                mock_convex_ok(json!({
                    "bucketId": "lody-ec",
                    "token": format!("streams-tok-{ws_id}"),
                    "gatewayBaseUrl": format!("{}/streams", cloud.origin),
                    "expiresIn": 3600,
                    "attachmentToken": format!("att-tok-{ws_id}"),
                }))
            }
            other => (
                StatusCode::NOT_FOUND,
                Json(json!({ "status": "error", "errorMessage": format!("unknown rpc {other}") })),
            ),
        }
    }

    async fn handle_mock_today_chunk(
        State(cloud): State<MockAttachmentCloud>,
        AxumPath((ws_id, asset_id, idx)): AxumPath<(String, String, u32)>,
        headers: HeaderMap,
    ) -> (StatusCode, Vec<u8>) {
        let bearer = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .unwrap_or("");
        let guard = cloud.inner.lock().expect("lock mock attachment cloud");
        match guard.chunks.get(&(ws_id, asset_id, idx)) {
            Some((expected_tok, bytes)) if bearer == expected_tok => {
                (StatusCode::OK, bytes.clone())
            }
            Some(_) => (StatusCode::UNAUTHORIZED, Vec::new()),
            None => (StatusCode::NOT_FOUND, Vec::new()),
        }
    }

    fn sample_png_bytes(seed: u32) -> Vec<u8> {
        let pixels = image::RgbaImage::from_fn(16, 16, |x, y| {
            let v = x.wrapping_mul(31) ^ y.wrapping_mul(97) ^ seed;
            image::Rgba([v as u8, (v >> 8) as u8, 128, 255])
        });
        let mut out = std::io::Cursor::new(Vec::new());
        pixels
            .write_to(&mut out, image::ImageFormat::Png)
            .expect("encode png");
        out.into_inner()
    }

    fn sample_asset_id(n: u32) -> String {
        const ALPHABET: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
        let mut seed = u64::from(std::process::id()) << 20 | u64::from(n);
        let tail: String = (0..26)
            .map(|_| {
                let c = ALPHABET[(seed % 32) as usize] as char;
                seed = seed / 32 + 0x9E37_79B9;
                c
            })
            .collect();
        format!("ta_{tail}")
    }

    fn make_test_convex_jwt(sub: &str) -> String {
        let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"none","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"sub":"{sub}","exp":4102444800}}"#));
        format!("{header}.{payload}.sig")
    }

    #[test]
    fn p1_attachment_token_and_today_resolve_image_enforce_canonical_read_pregate_and_eviction() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("tokio rt");
        let dir = make_temp_dir("att-token-pregate");

        let listener = rt
            .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let origin = format!("http://{addr}");
        let cloud = MockAttachmentCloud {
            origin: origin.clone(),
            jwt: make_test_convex_jwt("u-gates"),
            inner: Arc::new(Mutex::new(MockAttachmentCloudInner::default())),
        };
        let app = Router::new()
            .route("/api/auth/convex/token", get(handle_mock_convex_token))
            .route("/api/action", post(handle_mock_convex_rpc))
            .route("/api/mutation", post(handle_mock_convex_rpc))
            .route("/api/query", post(handle_mock_convex_rpc))
            .route(
                "/api/workspaces/{ws}/today-assets/{asset}/chunks/{idx}",
                get(handle_mock_today_chunk),
            )
            .with_state(cloud.clone());
        let server_task = rt.spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        // 1. Open real production `MobileLodyClient` backed by `MobileConvexControlBackend`.
        let client = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "selfhost-gates".to_string(),
            base_data_dir: dir.to_string_lossy().into_owned(),
            instance_id: "inst-att".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin.clone(),
            streams_sync_url: Some(format!("{origin}/streams")),
            user_id: Some("u-gates".to_string()),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .expect("open production client");
        client
            .start(
                Box::new(MockAuthBridge),
                Some(Box::new(MockKekCustody)),
                None,
                Box::new(NoopEventListener),
            )
            .expect("start production client");

        // 2. Create 6 real encrypted workspaces, mint & cache real attachment tokens in
        //    `client.mobile_backend`, and paste one uncached encrypted Today image per workspace.
        let date = "2026-12-19";
        let mut seeded = Vec::new();
        for idx in 1..=6u32 {
            let created_json = client
                .runtime_call(
                    "e2eeCreateWorkspace".to_string(),
                    json!({ "name": format!("Vault {idx}") }).to_string(),
                )
                .expect("e2eeCreateWorkspace");
            let created: Value = serde_json::from_str(&created_json).expect("decode created ws");
            let ws_id = WorkspaceId(
                created["workspaceId"]
                    .as_str()
                    .expect("workspaceId")
                    .to_string(),
            );
            let genesis = created["genesisHash"]
                .as_str()
                .expect("genesisHash")
                .to_string();
            let token = client
                .e2ee_attachment_token(ws_id.0.clone())
                .expect("mint initial cached attachment token");
            assert_eq!(token, format!("att-tok-{}", ws_id.0));

            let png_bytes = sample_png_bytes(idx);
            let asset = sample_asset_id(idx);
            let sealed = seal_today_asset(&ws_id.0, &asset, "image/png", &png_bytes)
                .expect("seal today image");
            {
                let mut guard = cloud.inner.lock().expect("lock cloud");
                for (chunk_idx, bytes) in sealed.chunks.iter().enumerate() {
                    guard.chunks.insert(
                        (ws_id.0.clone(), asset.clone(), chunk_idx as u32),
                        (token.clone(), bytes.clone()),
                    );
                }
            }
            client
                .today_open_page(
                    ws_id.0.clone(),
                    "u-gates".to_string(),
                    date.to_string(),
                    None,
                )
                .expect("open today page");
            let pasted = client
                .today_command(
                    ws_id.0.clone(),
                    "u-gates".to_string(),
                    date.to_string(),
                    MobileTodayCommand::PasteFragments {
                        position_kind: MobileTodayPasteKind::PageEnd,
                        node_id: None,
                        offset: None,
                        fragments_json: json!([{
                            "text": format!("secret image {idx}"),
                            "image": {
                                "assetId": asset,
                                "transport": "cloud",
                                "mime": "image/png",
                                "bytes": png_bytes.len(),
                                "width": 16,
                                "height": 16,
                                "encryption": sealed.encryption,
                            },
                            "children": [],
                        }])
                        .to_string(),
                    },
                )
                .expect("paste encrypted today image");
            let node_id = pasted
                .page
                .visible
                .iter()
                .find(|row| row.image.as_ref().is_some_and(|img| img.encrypted))
                .expect("pasted encrypted image row")
                .id
                .clone();
            seeded.push((ws_id, genesis, token, node_id, png_bytes));
        }

        // 3. Freeze background minting on the loopback cloud, then swap in a controlled
        //    `RecordingE2eeEngine` runtime while keeping `client.mobile_backend` (with all 6
        //    cached attachment tokens), `client.today`, and `client.production_plan` intact.
        cloud.inner.lock().expect("lock cloud").reject_new_mints = true;
        let e2ee = Arc::new(RecordingE2eeEngine::new());
        let _overlay_rt = install_recording_runtime(&client, false, Arc::clone(&e2ee), false);

        let (ws_sealing, g_sealing, tok_sealing, node_sealing, png_sealing) = &seeded[0];
        let (ws_upgrade, g_upgrade, _tok_upgrade, node_upgrade, _) = &seeded[1];
        let (ws_wipe, g_wipe, _tok_wipe, node_wipe, _) = &seeded[2];
        let (ws_locked, g_locked, _tok_locked, node_locked, _) = &seeded[3];
        let (ws_unknown, g_unknown, _tok_unknown, node_unknown, _) = &seeded[4];
        let (ws_corrupt, g_corrupt, _tok_corrupt, node_corrupt, _) = &seeded[5];

        // Case 1: `SealingHeld` unlocked Guest reader MUST SUCCEED on both `e2ee_attachment_token`
        // (cached + force-refresh) AND `today_resolve_image`.
        e2ee.set_mode(
            ws_sealing,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: g_sealing.clone(),
            },
        );
        e2ee.set_state(
            ws_sealing,
            E2eeStateV2::SealingHeld {
                workspace_id: ws_sealing.clone(),
                epoch: Some(1),
            },
        );
        client
            .set_workspace_read_only_for(ws_sealing.0.clone(), true)
            .expect("mark sealing_held ws as Guest");

        let untrimmed_sealing = format!("  {}  ", ws_sealing.0);
        let sealing_tok = client
            .e2ee_attachment_token(untrimmed_sealing.clone())
            .expect("SealingHeld Guest must be allowed to read cached e2ee_attachment_token");
        assert_eq!(sealing_tok, *tok_sealing);
        assert_eq!(e2ee.content_grant_calls(), 0);

        let resolved_path = client
            .today_resolve_image(
                untrimmed_sealing,
                "u-gates".to_string(),
                date.to_string(),
                node_sealing.clone(),
            )
            .expect("SealingHeld Guest must be allowed to resolve & decrypt Today image");
        assert_eq!(
            std::fs::read(&resolved_path).expect("read decrypted today image"),
            *png_sealing,
            "today_resolve_image under SealingHeld must decrypt exact PNG bytes"
        );

        let grants_before = e2ee.content_grant_calls();
        let force_err = client
            .refresh_e2ee_attachment_token(ws_sealing.0.clone(), true)
            .expect_err("RecordingE2eeEngine content_grant does not populate mobile_backend cache");
        assert!(
            matches!(
                force_err,
                MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"
            ),
            "SealingHeld force-refresh must pass canonical read pre-gate and reach post-grant cache check, got {force_err:?}"
        );
        assert_eq!(
            e2ee.content_grant_calls(),
            grants_before + 1,
            "SealingHeld force-refresh must pass canonical read pre-gate and call content_grant"
        );

        // Cases 2..6: Terminal / blocked custody states MUST return exact canonical error AND
        // evict the cached attachment token from `mobile_backend`.
        let blocked_cases: Vec<(&str, &WorkspaceId, &str, &str, &str)> = vec![
            (
                "UpgradeRequired",
                ws_upgrade,
                g_upgrade.as_str(),
                node_upgrade.as_str(),
                "e2ee_upgrade_required",
            ),
            (
                "PendingWipe",
                ws_wipe,
                g_wipe.as_str(),
                node_wipe.as_str(),
                "e2ee_device_revoked",
            ),
            (
                "Locked",
                ws_locked,
                g_locked.as_str(),
                node_locked.as_str(),
                "e2ee_workspace_locked",
            ),
            (
                "Unknown",
                ws_unknown,
                g_unknown.as_str(),
                node_unknown.as_str(),
                "e2ee_workspace_locked",
            ),
            (
                "CorruptCustody",
                ws_corrupt,
                g_corrupt.as_str(),
                node_corrupt.as_str(),
                "e2ee_workspace_locked",
            ),
        ];

        e2ee.set_mode(
            ws_upgrade,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: g_upgrade.clone(),
            },
        );
        e2ee.set_state(
            ws_upgrade,
            E2eeStateV2::UpgradeRequired {
                workspace_id: ws_upgrade.clone(),
                upgrade_required: "v99".to_string(),
            },
        );

        e2ee.set_mode(
            ws_wipe,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: g_wipe.clone(),
            },
        );
        e2ee.set_state(
            ws_wipe,
            E2eeStateV2::PendingWipe {
                workspace_id: ws_wipe.clone(),
                wiped_reason: "revoked".to_string(),
            },
        );

        e2ee.set_mode(
            ws_locked,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: g_locked.clone(),
            },
        );
        e2ee.set_state(
            ws_locked,
            E2eeStateV2::Locked {
                workspace_id: ws_locked.clone(),
                genesis_hash: Some(g_locked.clone()),
            },
        );

        e2ee.clear_mode(ws_unknown);

        e2ee.set_mode(
            ws_corrupt,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: g_corrupt.clone(),
            },
        );
        e2ee.set_state_error(
            ws_corrupt,
            PortError::new(PortErrorKind::Internal, "corrupt custody store"),
        );

        for (label, ws, genesis, node_id, expected_msg) in blocked_cases {
            let grants_pre = e2ee.content_grant_calls();
            let tok_err = client
                .e2ee_attachment_token(format!("  {}  ", ws.0))
                .expect_err("blocked state e2ee_attachment_token must fail");
            assert_forbidden_msg(
                tok_err,
                expected_msg,
                &format!("{label} e2ee_attachment_token"),
            );

            let refresh_err = client
                .refresh_e2ee_attachment_token(ws.0.clone(), true)
                .expect_err("blocked state refresh_e2ee_attachment_token must fail");
            assert_forbidden_msg(
                refresh_err,
                expected_msg,
                &format!("{label} refresh_e2ee_attachment_token"),
            );

            let img_err = client
                .today_resolve_image(
                    ws.0.clone(),
                    "u-gates".to_string(),
                    date.to_string(),
                    node_id.to_string(),
                )
                .expect_err("blocked state today_resolve_image must fail");
            assert_forbidden_msg(
                img_err,
                expected_msg,
                &format!("{label} today_resolve_image"),
            );
            assert_eq!(
                e2ee.content_grant_calls(),
                grants_pre,
                "{label}: blocked state must fail BEFORE invoking content_grant"
            );

            e2ee.set_mode(
                ws,
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: genesis.to_string(),
                },
            );
            e2ee.set_state(
                ws,
                E2eeStateV2::Unlocked {
                    workspace_id: ws.clone(),
                    genesis_hash: genesis.to_string(),
                    epoch: Some(1),
                    can_seal_writes: true,
                    installed_epochs: vec![1],
                    write_grace_deadline_ms: None,
                },
            );
            let post_evict_err = client.e2ee_attachment_token(ws.0.clone()).expect_err(
                "evicted token must miss cache and call RecordingE2eeEngine::content_grant",
            );
            assert!(
                matches!(
                    post_evict_err,
                    MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"
                ),
                "{label}: expected cache miss -> content_grant -> upstream_unavailable, got {post_evict_err:?}"
            );
            assert_eq!(
                e2ee.content_grant_calls(),
                grants_pre + 1,
                "{label}: cached attachment token MUST have been evicted on failure"
            );
        }

        // Case 7: Plaintext workspace still returns InvalidInput and evicts any stale token.
        let ws_plain = WorkspaceId("ws-att-plain".to_string());
        e2ee.set_mode(&ws_plain, WorkspaceSecurityMode::Plaintext);
        let plain_err = client
            .e2ee_attachment_token(ws_plain.0.clone())
            .expect_err("plaintext e2ee_attachment_token must fail with invalid_input");
        assert!(
            matches!(
                plain_err,
                MobileClientError::Failed { ref code, .. } if code == "invalid_input"
            ),
            "plaintext e2ee_attachment_token expected invalid_input, got {plain_err:?}"
        );

        server_task.abort();
        client.stop().expect("stop client");
        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn today_open_page_auto_advances_epoch_without_manual_e2ee_refresh() {
        use base64::Engine as _;
        use base64::engine::general_purpose::STANDARD as B64_STD;
        use lody_client::today::{TodayCommand, TodayManager, get_today_doc_id, parse_today_date};
        use loro_repo_client::loro_repo_types::{
            BlockedDirection, BlockedRoomStatus, ClientEnvelope, ClientRequest, ProtectFailureKind,
            RemoteHealthState, RemoteStatus, RoomKey, RpcResult, ServerMessage, TxId, UpdateOrigin,
            decode_json_body, encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
        use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

        let dir = make_temp_dir("k2b-today-auto-epoch");
        let ws = WorkspaceId("ws-k2b-mob".to_string());
        let genesis = "b".repeat(64);
        let (uid, date) = ("u-dave", "2026-12-26");
        let doc_id = get_today_doc_id(uid, &parse_today_date(date).expect("date")).expect("doc");

        let (ep0, ep1) = {
            let mgr = TodayManager::new(Arc::new(VirtualClock::new(1_760_000_000_000)));
            mgr.open_page(&ws.0, uid, date, None).expect("seed open");
            let first = mgr
                .run_command(
                    &ws.0,
                    uid,
                    date,
                    TodayCommand::InsertFirst {
                        text: Some("CANARY_K2B_EP0".to_string()),
                        parent_id: None,
                    },
                )
                .expect("seed ep0");
            let ep0 = mgr
                .export_all_updates_bytes(&ws.0, uid, date)
                .expect("export ep0");
            let row0 = first.page.visible.last().expect("row0");
            let split = mgr
                .run_command(
                    &ws.0,
                    uid,
                    date,
                    TodayCommand::Split {
                        node_id: row0.id.clone(),
                        offset: row0.text.len(),
                        into_children: Some(false),
                    },
                )
                .expect("split ep1");
            let row1_id = split.page.visible.last().expect("row1").id.clone();
            mgr.run_command(
                &ws.0,
                uid,
                date,
                TodayCommand::EditText {
                    node_id: row1_id,
                    text: "CANARY_K2B_EP1".to_string(),
                    mentions: Vec::new(),
                    caret_offset: None,
                },
            )
            .expect("edit ep1");
            let ep1 = mgr
                .export_all_updates_bytes(&ws.0, uid, date)
                .expect("export ep1");
            (ep0, ep1)
        };

        let e2ee = Arc::new(RecordingE2eeEngine::new());
        e2ee.set_mode(
            &ws,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis.clone(),
            },
        );
        e2ee.set_state(
            &ws,
            E2eeStateV2::Unlocked {
                workspace_id: ws.clone(),
                genesis_hash: genesis.clone(),
                epoch: Some(0),
                can_seal_writes: true,
                installed_epochs: vec![0],
                write_grace_deadline_ms: None,
            },
        );
        let unblocked = Arc::new(AtomicBool::new(false));
        let unblocked_cb = Arc::clone(&unblocked);
        let e2ee_cb = Arc::clone(&e2ee);
        let ws_cb = ws.clone();
        let genesis_cb = genesis.clone();
        *e2ee.refresh_handler.lock().expect("lock refresh handler") = Some(Box::new(move || {
            unblocked_cb.store(true, Ordering::SeqCst);
            e2ee_cb.set_state(
                &ws_cb,
                E2eeStateV2::Unlocked {
                    workspace_id: ws_cb.clone(),
                    genesis_hash: genesis_cb.clone(),
                    epoch: Some(1),
                    can_seal_writes: true,
                    installed_epochs: vec![0, 1],
                    write_grace_deadline_ms: None,
                },
            );
        }));

        let client = open_mobile_lody_client_production(MobileProductionConfig {
            server_id: "selfhost-gates".to_string(),
            base_data_dir: dir.to_string_lossy().into_owned(),
            instance_id: "inst-gates".to_string(),
            control_api_url: "http://127.0.0.1:9/api".to_string(),
            auth_issuer_url: "http://127.0.0.1:9/auth".to_string(),
            streams_sync_url: Some("http://127.0.0.1:9/streams".to_string()),
            user_id: Some(uid.to_string()),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .expect("open production client");
        client
            .start(
                Box::new(MockAuthBridge),
                Some(Box::new(MockKekCustody)),
                None,
                Box::new(NoopEventListener),
            )
            .expect("start client");

        let (client_io, server_io) = duplex(256 * 1024);
        let unblocked_srv = Arc::clone(&unblocked);
        let ws_srv = ws.0.clone();
        let doc_srv = doc_id.clone();
        let server_task = client.tokio_runtime.spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let (mut tx_seq, mut rtx, mut pushed_ep1) = (2u64, 1u64, false);
            let mut next_sub = 1u64;
            let mut today_sub_id: Option<u64> = None;
            let mut len_buf = [0u8; 4];
            let status_for = |blocked: bool| RemoteStatus {
                namespace: ws_srv.clone(),
                remote_id: "default".to_string(),
                health: if blocked {
                    RemoteHealthState::ProtectionBlocked
                } else {
                    RemoteHealthState::Current
                },
                paused: false,
                pending_outbox: 0,
                unsealed_outbox: 0,
                sealed_outbox: 0,
                blocked_rooms: if blocked {
                    vec![BlockedRoomStatus {
                        room: RoomKey::doc(&doc_srv),
                        direction: BlockedDirection::Open,
                        writer: None,
                        kind: ProtectFailureKind::UnknownKey,
                        message: "missing epoch 1".to_string(),
                        open_failures: 1,
                    }]
                } else {
                    Vec::new()
                },
                last_error: None,
                upload_failures: Vec::new(),
            };
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let mut body = vec![0u8; u32::from_be_bytes(len_buf) as usize];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let data = match env.request {
                    ClientRequest::DocSubscribeUpdates { room, .. } => {
                        let sub_id = next_sub;
                        next_sub += 1;
                        if room == RoomKey::doc(&doc_srv) {
                            today_sub_id = Some(sub_id);
                        }
                        RpcResult::Subscribed {
                            sub_id,
                            tx_id: TxId(1),
                            room_tx_id: TxId(rtx),
                            snapshot: serde_json::from_value(json!(null)).expect("null"),
                        }
                    }
                    ClientRequest::FlockSubscribeChanges { .. }
                    | ClientRequest::DocSubscribe { .. } => {
                        let sub_id = next_sub;
                        next_sub += 1;
                        RpcResult::Subscribed {
                            sub_id,
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            snapshot: serde_json::from_value(json!(null)).expect("null"),
                        }
                    }
                    ClientRequest::EphemeralSubscribe { .. } => {
                        let sub_id = next_sub;
                        next_sub += 1;
                        RpcResult::EphemeralSubscribed {
                            sub_id,
                            entries: Vec::new(),
                        }
                    }
                    ClientRequest::EphemeralRead { .. } => RpcResult::EphemeralSnapshot {
                        entries: Vec::new(),
                    },
                    ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        entries: Vec::new(),
                    },
                    ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: loro_repo_client::loro_repo_types::FlockReadPage {
                            examined_rows: 0,
                            examined_bytes: 0,
                            entries: Vec::new(),
                            cursor: None,
                            eof: true,
                        },
                    },
                    ClientRequest::DocRead { .. } | ClientRequest::RoostRead { .. } => {
                        RpcResult::DocSnapshot {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            value: serde_json::from_value(json!(null)).expect("null"),
                        }
                    }
                    ClientRequest::LoroExportRaw { room, .. } => RpcResult::RawBytes {
                        tx_id: TxId(1),
                        room_tx_id: TxId(rtx),
                        bytes_b64: if room == RoomKey::doc(&doc_srv) {
                            B64_STD.encode(&ep0)
                        } else {
                            String::new()
                        },
                    },
                    ClientRequest::SubscribeRemoteStatus { .. } => {
                        let sub_id = next_sub;
                        next_sub += 1;
                        RpcResult::RemoteStatusSubscribed {
                            sub_id,
                            statuses: vec![status_for(!unblocked_srv.load(Ordering::SeqCst))],
                        }
                    }
                    ClientRequest::GetRemoteStatus { .. } => RpcResult::RemoteStatusSnapshot {
                        statuses: vec![status_for(!unblocked_srv.load(Ordering::SeqCst))],
                    },
                    ClientRequest::SyncRooms { rooms, .. } => {
                        let targets_today =
                            rooms.is_empty() || rooms.contains(&RoomKey::doc(&doc_srv));
                        if !targets_today {
                            RpcResult::SyncReport {
                                tx_id: TxId(tx_seq),
                                pushed_frames: 0,
                                pulled_frames: 0,
                                blocked_rooms: 0,
                                receiving_held: false,
                            }
                        } else if !unblocked_srv.load(Ordering::SeqCst) {
                            RpcResult::SyncReport {
                                tx_id: TxId(tx_seq),
                                pushed_frames: 0,
                                pulled_frames: 0,
                                blocked_rooms: 1,
                                receiving_held: false,
                            }
                        } else if !pushed_ep1 && let Some(sub_id) = today_sub_id {
                            pushed_ep1 = true;
                            let from = rtx;
                            rtx += 1;
                            tx_seq += 1;
                            let patch = ServerMessage::FlockChanges {
                                sub_id,
                                from_room_tx_id: TxId(from),
                                tx_id: TxId(tx_seq),
                                room_tx_id: TxId(rtx),
                                changes: serde_json::from_value(
                                    json!([{ "update": B64_STD.encode(&ep1) }]),
                                )
                                .expect("changes"),
                                gap: false,
                                origin: UpdateOrigin::Remote,
                            };
                            if let Ok(frame) = encode_length_prefixed(&patch) {
                                drop(writer.write_all(&frame).await);
                            }
                            RpcResult::SyncReport {
                                tx_id: TxId(tx_seq),
                                pushed_frames: 0,
                                pulled_frames: 1,
                                blocked_rooms: 0,
                                receiving_held: false,
                            }
                        } else {
                            RpcResult::SyncReport {
                                tx_id: TxId(tx_seq),
                                pushed_frames: 0,
                                pulled_frames: 0,
                                blocked_rooms: 0,
                                receiving_held: false,
                            }
                        }
                    }
                    _ => RpcResult::ack(TxId(tx_seq), TxId(rtx)),
                };
                tx_seq += 1;
                if let Ok(frame) = encode_length_prefixed(&ServerMessage::Ok {
                    req_id: env.req_id,
                    data,
                }) {
                    drop(writer.write_all(&frame).await);
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let backend = client
            .mobile_backend
            .read()
            .expect("mobile backend lock")
            .as_ref()
            .expect("started production client has mobile_backend")
            .clone();
        let host_bridge = client
            .host_bridge_adapter()
            .expect("host bridge lock")
            .expect("started production client has host bridge");
        let e2ee_dyn: Arc<dyn ClientE2eeEngine> = e2ee.clone();
        let runtime = Arc::new(LodyClientRuntime::new(
            Arc::clone(&repo_client),
            backend as Arc<dyn LodyControlBackend>,
            host_bridge,
            Arc::clone(&e2ee_dyn),
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        client
            .tokio_runtime
            .block_on(runtime.start(ClientStartConfig {
                server_profile: client.production_plan.profile.clone(),
                base_data_dir: client.base_data_dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            }))
            .expect("start recording runtime");
        client.today.attach_runtime(
            Arc::clone(&repo_client),
            Some(e2ee_dyn),
            Some("default".to_string()),
            &runtime,
        );
        *client.client_runtime.write().expect("rt lock") = Some(Arc::clone(&runtime));

        let page = client
            .today_open_page(ws.0.clone(), uid.to_string(), date.to_string(), None)
            .expect("today_open_page must auto-advance epoch and decrypt ep1");
        let texts: Vec<&str> = page.visible.iter().map(|r| r.text.as_str()).collect();
        assert_eq!(texts, vec!["CANARY_K2B_EP0", "CANARY_K2B_EP1"]);
        assert_eq!(page.sync_state, MobileTodaySyncState::Live);
        assert_eq!(e2ee.refresh_calls.load(Ordering::SeqCst), 1);
        let state_after = client
            .tokio_runtime
            .block_on(e2ee.state_v2(&ws))
            .expect("state_v2 ok");
        assert!(matches!(
            state_after,
            Some(E2eeStateV2::Unlocked { epoch: Some(1), .. })
        ));

        server_task.abort();
        client.stop().expect("stop client");
        drop(std::fs::remove_dir_all(&dir));
    }
}
