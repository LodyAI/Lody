#[cfg(test)]
mod tests {
    use crate::test_support::{
        NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
    };
    use crate::{DaemonDependencies, DaemonRuntime, SystemClock, SystemIdGenerator};
    use lody_app::{SessionInboxDeliverOutcome, SessionInboxDeliverRequest};
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ControlPlanePort, DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult,
        EnginePort, LoroMetaSessionInfo, MachineAccessCheck, MachineAccessDecision, MachineId,
        ManagedArtifactSource, PortError, PortErrorKind, PortResult, ProfileId, SessionId,
        StaticMachineIdentity, StorageLeaseMode, StreamsSyncToken, TurnId,
        UnavailableAutomationSandbox, UnavailableAutomationStore, UnavailableGithubPollerClient,
        UnavailablePrPollerStore, UnavailablePtyPort, UnavailableScheduleLedger,
        UnavailableScheduleRepo, UserId, WellKnownDiscoveryDocument, WorkspaceId,
        WorkspaceSecurityMode,
    };
    use serde_json::{Map, Value, json};
    use std::collections::BTreeMap;
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;

    enum MockAccess {
        Allowed,
        Denied,
        Unavailable,
    }

    struct MockControlPlane {
        access: MockAccess,
    }

    impl ControlPlanePort for MockControlPlane {
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            match self.access {
                MockAccess::Allowed => Ok(MachineAccessDecision::Allowed),
                MockAccess::Denied => Ok(MachineAccessDecision::Denied {
                    reason: "not allowed".to_string(),
                }),
                MockAccess::Unavailable => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "network unreachable",
                )),
            }
        }
        fn verify_delegated_machine_access(
            &self,
            check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            self.verify_machine_access(check)
        }
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn has_authenticated_session(&self) -> Option<bool> {
            Some(true)
        }
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("u-owner".to_string())))
        }
    }

    struct MockBackend {
        profile: BackendProfile,
        cp: MockControlPlane,
    }

    impl MockBackend {
        fn new(access: MockAccess) -> Arc<Self> {
            Arc::new(Self {
                profile: BackendProfile {
                    profile_id: ProfileId("cloud".to_string()),
                    server_origin: "https://example.invalid".to_string(),
                    discovery: WellKnownDiscoveryDocument {
                        schema_version: 1,
                        instance_id: "inst-inbox-test".to_string(),
                        control_api_url: "https://example.invalid/api".to_string(),
                        auth_issuer_url: "https://example.invalid/auth".to_string(),
                        site_origin: None,
                        auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                        streams_sync_url: None,
                        blob_service_url: None,
                        artifact_mirror_url: None,
                        preview_tunnel_url: None,
                        iroh_relays: None,
                        capabilities: CapabilitySet::default(),
                    },
                    network: BackendNetworkPolicy::default(),
                },
                cp: MockControlPlane { access },
            })
        }
    }

    impl BackendPort for MockBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.cp
        }
    }

    struct FailingMetaReadDataPlane;
    impl DataPlaneSyncPort for FailingMetaReadDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn read_session_meta_entry(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<LoroMetaSessionInfo>> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated meta read failure",
            ))
        }
        fn list_workspace_session_meta_fields(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<Vec<(String, Map<String, Value>)>> {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated meta fields failure",
            ))
        }
    }

    fn build_runtime(
        temp: &Path,
        mid: &MachineId,
        hub: Arc<LoroEngineHub>,
        data_plane: Arc<dyn DataPlaneSyncPort>,
        backend: Option<Arc<dyn BackendPort>>,
    ) -> DaemonRuntime {
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        let mut rt = DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                machine_id: mid.clone(),
                identity: Arc::new(StaticMachineIdentity(mid.clone())),
                default_cwd: temp.to_path_buf(),
                shell_command: ("/bin/sh".to_string(), Vec::new()),
                agent_env_builder: Arc::new(|_| BTreeMap::new()),
                terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                storage_lease_mode: StorageLeaseMode::OnlineHost,
                storage_lease: None,
                engine: engine as Arc<dyn EnginePort>,
                history: Arc::new(NoopHistory),
                inbox: Arc::new(NoopInbox),
                projects: Arc::new(NoopProjects),
                schedule_repo: Arc::new(UnavailableScheduleRepo),
                schedule_ledger: Arc::new(UnavailableScheduleLedger),
                automation_store: Arc::new(UnavailableAutomationStore),
                automation_sandbox: Arc::new(UnavailableAutomationSandbox),
                pr_poller_store: Arc::new(UnavailablePrPollerStore),
                github_poller: Arc::new(UnavailableGithubPollerClient),
                diff_store: Arc::new(NoopDiff),
                artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
                acp: Arc::new(NoopAcp),
                pty: Arc::new(UnavailablePtyPort),
                worktree: Arc::new(NoopWorktree),
                backend,
                clock: Arc::new(SystemClock::new()),
                ids: Arc::new(SystemIdGenerator::new()),
            },
            Duration::from_millis(50),
        );
        rt.project_catalog_data_dir = Some(temp.to_path_buf());
        rt.loro_runner = Some(rt.build_loro_runner(data_plane));
        rt
    }

    fn sample_req(session_id: &str) -> SessionInboxDeliverRequest {
        SessionInboxDeliverRequest {
            source: "ryugi".to_string(),
            session_id: SessionId(session_id.to_string()),
            message: "hello inbox".to_string(),
            dedupe_key: Some("evt-1".to_string()),
            metadata: None,
        }
    }

    #[test]
    fn unknown_session_retries_while_workspace_is_attaching_and_unsubscribes_after() {
        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("mach-1".to_string());
        let hub = LoroEngineHub::in_memory(mid.clone());
        let rt = build_runtime(
            temp.path(),
            &mid,
            Arc::clone(&hub),
            Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
            None,
        );

        // Active cloud workspace in catalog not yet attached => startup still attaching.
        std::fs::write(
        temp.path().join("workspace-catalog.json"),
        json!({
            "version": 1,
            "workspaces": [
                {"workspaceId": "ws-cloud-1", "name": "Cloud", "state": "active", "contentMode": "plaintext"}
            ]
        })
        .to_string(),
    )
    .unwrap();
        let res = rt
            .deliver_session_inbox_blocking("u-owner", sample_req("missing-sess"))
            .unwrap();
        assert_eq!(
            res,
            SessionInboxDeliverOutcome::Retry {
                reason: "workspace_syncing".to_string(),
            }
        );

        // Once no unattached cloud workspace remains, unknown session unsubscribes.
        std::fs::remove_file(temp.path().join("workspace-catalog.json")).unwrap();
        let res = rt
            .deliver_session_inbox_blocking("u-owner", sample_req("missing-sess"))
            .unwrap();
        assert_eq!(
            res,
            SessionInboxDeliverOutcome::Unsubscribe {
                reason: "session_not_found".to_string(),
            }
        );
    }

    #[test]
    fn meta_read_failure_returns_retry_instead_of_unsubscribe() {
        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("mach-1".to_string());
        let hub = LoroEngineHub::in_memory(mid.clone());
        let rt = build_runtime(
            temp.path(),
            &mid,
            hub,
            Arc::new(FailingMetaReadDataPlane),
            None,
        );

        let res = rt
            .deliver_session_inbox_blocking("u-owner", sample_req("any-sess"))
            .unwrap();
        assert_eq!(
            res,
            SessionInboxDeliverOutcome::Retry {
                reason: "session_inbox_deliver_failed".to_string(),
            }
        );
    }

    #[test]
    fn cloud_edit_access_denied_unsubscribes_unknown_retries_and_allowed_queues_expected_fields() {
        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("mach-1".to_string());
        let ws = WorkspaceId("ws-cloud-1".to_string());
        let sid = SessionId("sess-cloud-1".to_string());
        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine = RepoEngineClient::new(Arc::clone(&hub));
        engine
            .upsert_session_meta(&lody_ports::SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                root_session_id: sid.clone(),
                owner_user_id: UserId("u-owner".to_string()),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: Some("Cloud Session".to_string()),
                status: lody_ports::SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: None,
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: Vec::new(),
            })
            .unwrap();
        let project = json!({
            "type": "local",
            "localProjectId": "proj-1",
            "name": "demo"
        });
        let mut fields = BTreeMap::new();
        fields.insert("machineId".to_string(), json!(mid.0));
        fields.insert("userId".to_string(), json!("u-owner"));
        fields.insert("cliType".to_string(), json!("builtin"));
        fields.insert("agentType".to_string(), json!("codex"));
        fields.insert("project".to_string(), project.clone());
        DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &sid.0, &fields).unwrap();

        let cancel = tokio_util::sync::CancellationToken::new();
        // 1. Denied => unsubscribe: permission_denied
        let rt_denied = build_runtime(
            temp.path(),
            &mid,
            Arc::clone(&hub),
            Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
            Some(MockBackend::new(MockAccess::Denied)),
        );
        rt_denied
            .workspaces
            .write()
            .attach(&ws, WorkspaceSecurityMode::Plaintext, &cancel)
            .unwrap();
        assert_eq!(
            rt_denied
                .deliver_session_inbox_blocking("u-owner", sample_req(&sid.0))
                .unwrap(),
            SessionInboxDeliverOutcome::Unsubscribe {
                reason: "permission_denied".to_string(),
            }
        );

        // 2. Unknown / transient error => retry: permission_unconfirmed
        let rt_unknown = build_runtime(
            temp.path(),
            &mid,
            Arc::clone(&hub),
            Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
            Some(MockBackend::new(MockAccess::Unavailable)),
        );
        rt_unknown
            .workspaces
            .write()
            .attach(&ws, WorkspaceSecurityMode::Plaintext, &cancel)
            .unwrap();
        assert_eq!(
            rt_unknown
                .deliver_session_inbox_blocking("u-owner", sample_req(&sid.0))
                .unwrap(),
            SessionInboxDeliverOutcome::Retry {
                reason: "permission_unconfirmed".to_string(),
            }
        );

        // 3. Allowed => queued with project, ISO timestamp, and isEditing: false
        let rt_allowed = build_runtime(
            temp.path(),
            &mid,
            Arc::clone(&hub),
            Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
            Some(MockBackend::new(MockAccess::Allowed)),
        );
        rt_allowed
            .workspaces
            .write()
            .attach(&ws, WorkspaceSecurityMode::Plaintext, &cancel)
            .unwrap();
        let outcome = rt_allowed
            .deliver_session_inbox_blocking("u-owner", sample_req(&sid.0))
            .unwrap();
        let SessionInboxDeliverOutcome::Queued {
            session_id,
            user_turn_id,
            deduplicated,
        } = outcome
        else {
            panic!("expected Queued, got {outcome:?}");
        };
        assert_eq!(session_id, sid.0);
        assert_eq!(deduplicated, None);

        let snap = DataPlaneSyncPort::read_loro_session_control(&*hub, &ws, &sid.0).unwrap();
        assert_eq!(snap.queued_count, 1);
        assert!(
            rt_allowed
                .deps
                .engine
                .probe_session_doc_automation_turn(&ws, &sid, "ryugi:unused", &TurnId(user_turn_id))
                .unwrap()
                .is_some_and(|p| p.in_message_queue)
        );
    }

    /// An external message in an encrypted workspace must carry this machine's signature, or the
    /// turn gate would refuse it. While the signing key is locked the sender is told to retry.
    #[test]
    fn encrypted_workspace_waits_for_the_signing_key_then_queues_a_signed_message() {
        use crate::e2ee_gateway::{
            E2eeLedgerDeviceRecord, E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState,
            InMemoryE2eeWorkspaceTrust,
        };
        use loro_e2ee_core::ProtocolProfile;
        use loro_e2ee_core::pq_sig::derive_device_p384_key;

        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("mach-enc".to_string());
        let ws = WorkspaceId("ws-enc".to_string());
        let sid = "sess-enc";
        let genesis = [0x42u8; 32];
        let device_id = [0x11u8; 32];
        let ledger_head = [0x33u8; 32];
        let owner_membership = hex::encode([0x22u8; 16]);
        let key = derive_device_p384_key(&[0x55u8; 32], &ProtocolProfile::lody_v1());

        let hub = LoroEngineHub::in_memory(mid.clone());
        hub.configure_workspace_e2ee(&ws, genesis, [0x88u8; 32], &[])
            .unwrap();
        let room_id = format!("session-{sid}");
        DataPlaneSyncPort::flock_put_batch(
            &*hub,
            &ws,
            &lody_ports::DataPlaneRoom::Meta,
            &[(&["e", &room_id], &json!(true))],
        )
        .unwrap();
        DataPlaneSyncPort::update_loro_session_meta_fields(
            &*hub,
            &ws,
            sid,
            &BTreeMap::from([
                ("machineId".to_string(), json!(mid.0)),
                ("userId".to_string(), json!("u-owner")),
                ("cliType".to_string(), json!("builtin")),
                ("agentType".to_string(), json!("codex")),
            ]),
        )
        .unwrap();

        let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: ws.clone(),
            genesis,
            owner_membership_id: owner_membership.clone(),
            generation: hex::encode([0x77u8; 32]),
            protocol_profile: ProtocolProfile::lody_v1(),
        });
        trust.set_local_machine_device_id(ws.clone(), device_id);
        trust.insert_ledger_head(ws.clone(), 1, ledger_head);
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id,
                membership_id: owner_membership,
                user_id: UserId("u-owner".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: key.public_key().to_vec(),
            },
        );

        let rt = build_runtime(
            temp.path(),
            &mid,
            Arc::clone(&hub),
            Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
            Some(MockBackend::new(MockAccess::Allowed)),
        );
        rt.e2ee_gateway()
            .set_trust_port(Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>);
        let genesis_hash = hex::encode(genesis);
        rt.workspaces
            .write()
            .attach(
                &ws,
                WorkspaceSecurityMode::Encrypted { genesis_hash },
                &tokio_util::sync::CancellationToken::new(),
            )
            .unwrap();

        assert_eq!(
            rt.deliver_session_inbox_blocking("u-owner", sample_req(sid))
                .unwrap(),
            SessionInboxDeliverOutcome::Retry {
                reason: "encrypted_signing_unavailable".to_string(),
            }
        );
        assert!(
            hub.read_loro_session_mq_entries(&ws, sid)
                .unwrap()
                .is_empty()
        );

        trust.set_local_machine_signing_key(ws.clone(), *key.private_scalar(), 1, ledger_head);
        let outcome = rt
            .deliver_session_inbox_blocking("u-owner", sample_req(sid))
            .unwrap();
        let SessionInboxDeliverOutcome::Queued { user_turn_id, .. } = outcome else {
            panic!("expected Queued, got {outcome:?}");
        };
        let queued = hub.read_loro_session_mq_entries(&ws, sid).unwrap();
        assert_eq!(queued.len(), 1);
        let turn = json!({
            "inputConfig": queued[0]["acpSessionConfig"],
            "e2eeIntent": queued[0]["e2eeIntent"],
        });
        assert!(
            crate::machine_input_intent::verify_stored_turn_intent(
                trust.as_ref(),
                &ws,
                genesis,
                &mid,
                sid,
                &user_turn_id,
                &turn,
                false,
            )
            .unwrap()
            .is_some()
        );
    }
}
