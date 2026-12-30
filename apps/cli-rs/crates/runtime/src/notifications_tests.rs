use super::*;
use crate::test_support::NoopProjects;
use lody_ports::{
    AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
    CloudNotificationPort, ControlPlanePort, DataPlanePushSink, DataPlaneRoom, MachineAccessCheck,
    MachineAccessDecision, PortResult, ProfileId, StreamsSyncToken, WellKnownDiscoveryDocument,
};
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};

#[test]
fn bot_previews_only_include_explicit_replies() {
    let bot = serde_json::Map::from_iter([("bot".into(), json!({"version": 1}))]);
    let preview = |meta, entry| {
        build_notification_presentation(meta, "turn", None, Some(entry), None).reply_preview
    };
    let silent = json!({"role":"assistant","items":[{"type":"text","text":"Private notes"}]});
    assert_eq!(preview(&bot, &silent), None);

    let mixed = json!({"role":"assistant","items":[
        {"type":"bot_message","id":"first","body":"Checking"},
        {"type":"bot_message","id":"last","body":"Ready\nfor review"},
        {"type":"bot_message","id":"  ","body":"Invalid bubble"},
        {"type":"text","text":"Ordinary assistant text"}
    ]});
    assert_eq!(preview(&bot, &mixed).as_deref(), Some("Ready for review"));
    assert_eq!(
        preview(&serde_json::Map::new(), &mixed).as_deref(),
        Some("Ordinary assistant text")
    );
}

#[derive(Default)]
struct RecordingNotifications {
    completed: Mutex<Vec<TurnOutcomeNotificationRequest>>,
    perm_recorded: Mutex<Vec<PermissionNotificationRequest>>,
    perm_notified: Mutex<Vec<PermissionNotificationRequest>>,
    perm_resolved: Mutex<Vec<PermissionResolutionRequest>>,
    live_activity: Mutex<Vec<lody_ports::LiveActivitySummaryRequest>>,
    order: Mutex<Vec<String>>,
    record_gate: Mutex<Option<std::sync::Arc<std::sync::Barrier>>>,
}

impl CloudNotificationPort for RecordingNotifications {
    fn notify_session_completed(&self, request: &TurnOutcomeNotificationRequest) -> PortResult<()> {
        self.order.lock().push("completed".to_string());
        self.completed.lock().push(request.clone());
        Ok(())
    }
    fn notify_permission_requested(
        &self,
        request: &PermissionNotificationRequest,
    ) -> PortResult<()> {
        self.order.lock().push("perm_notify".to_string());
        self.perm_notified.lock().push(request.clone());
        Ok(())
    }
    fn record_permission_requested(
        &self,
        request: &PermissionNotificationRequest,
    ) -> PortResult<()> {
        self.order.lock().push("perm_record".to_string());
        self.perm_recorded.lock().push(request.clone());
        let gate = self.record_gate.lock().clone();
        if let Some(barrier) = gate {
            barrier.wait();
        }
        Ok(())
    }
    fn resolve_permission_requested(
        &self,
        request: &PermissionResolutionRequest,
    ) -> PortResult<()> {
        self.order.lock().push("perm_resolve".to_string());
        self.perm_resolved.lock().push(request.clone());
        Ok(())
    }
    fn sync_live_activity_summary(
        &self,
        request: &lody_ports::LiveActivitySummaryRequest,
    ) -> PortResult<lody_ports::LiveActivitySyncResult> {
        self.order.lock().push("live_activity".to_string());
        self.live_activity.lock().push(request.clone());
        Ok(lody_ports::LiveActivitySyncResult::sent(false))
    }
}

#[derive(Default)]
struct StubInbox {
    active_ops: Mutex<Vec<lody_ports::StoredOperationRecord>>,
    pending_receipts: Mutex<Vec<lody_ports::StoredOperationRecord>>,
}

impl InboxStorePort for StubInbox {
    fn admit_turn(
        &self,
        _: &lody_ports::AdmittedTurnInput,
    ) -> PortResult<lody_ports::AdmissionVerdict> {
        Ok(lody_ports::AdmissionVerdict::Admitted)
    }
    fn update_submission_stage(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
        _: &lody_ports::TurnId,
        _: lody_ports::SubmissionStage,
    ) -> PortResult<()> {
        Ok(())
    }
    fn claim_next_runnable(
        &self,
        _: &WorkspaceId,
        _: &SessionId,
    ) -> PortResult<Option<lody_ports::AdmittedTurnInput>> {
        Ok(None)
    }
    fn record_delegated_result(&self, _: &lody_ports::DelegatedResultRecord) -> PortResult<bool> {
        Ok(true)
    }
    fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
        Ok(())
    }
    fn list_active_operations(&self) -> PortResult<Vec<lody_ports::StoredOperationRecord>> {
        Ok(self.active_ops.lock().clone())
    }
    fn pending_operation_receipts(
        &self,
        workspace_id: &WorkspaceId,
        owner_machine_id: &str,
    ) -> PortResult<Vec<lody_ports::StoredOperationRecord>> {
        Ok(self
            .pending_receipts
            .lock()
            .iter()
            .filter(|op| {
                op.workspace_id == workspace_id.0 && op.owner_machine_id == owner_machine_id
            })
            .cloned()
            .collect())
    }
}

struct FixedClock(u64);
impl ClockPort for FixedClock {
    fn now_epoch_ms(&self) -> lody_ports::EpochMs {
        lody_ports::EpochMs(self.0)
    }
    fn now_monotonic_ms(&self) -> lody_ports::MonotonicMs {
        lody_ports::MonotonicMs(self.0)
    }
    fn now_iso_utc(&self) -> String {
        "2026-12-23T00:00:00.000Z".to_string()
    }
}

struct StubBackend {
    profile: BackendProfile,
    owner_user_id: Option<UserId>,
    notifications: Arc<RecordingNotifications>,
}

impl ControlPlanePort for StubBackend {
    fn register_machine(&self, _: &WorkspaceId, _: &lody_ports::MachineId) -> PortResult<()> {
        Ok(())
    }
    fn verify_machine_access(&self, _: &MachineAccessCheck) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(lody_ports::PortError::capability_unavailable("streams"))
    }
    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &lody_ports::MachineId,
        _: &SessionId,
        _: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }
    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(self.owner_user_id.clone())
    }
}

impl BackendPort for StubBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        self
    }
    fn notifications(&self) -> Option<&dyn CloudNotificationPort> {
        Some(self.notifications.as_ref())
    }
}

struct StubRemoteSync {
    desktop_open: AtomicBool,
}

impl DataPlanePushSink for StubRemoteSync {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
}

impl RemoteSyncHandle for StubRemoteSync {
    fn shutdown(&self) {}
    fn is_recipient_desktop_open(&self, _user_id: &str) -> bool {
        self.desktop_open.load(Ordering::SeqCst)
    }
}

struct StubEngine {
    inner: lody_engine::RepoEngineClient,
    encrypted_workspaces: Mutex<std::collections::BTreeSet<String>>,
}

impl EnginePort for StubEngine {
    fn is_connected(&self) -> bool {
        self.inner.is_connected()
    }
    fn read_workspace_security_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceSecurityMode> {
        if self.encrypted_workspaces.lock().contains(&workspace_id.0) {
            Ok(WorkspaceSecurityMode::Encrypted {
                genesis_hash: "07".repeat(32),
            })
        } else {
            self.inner.read_workspace_security_mode(workspace_id)
        }
    }
    fn read_session_meta(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Option<lody_ports::SessionMetaSnapshot>> {
        self.inner.read_session_meta(ws, sid)
    }
    fn upsert_session_meta(&self, meta: &lody_ports::SessionMetaSnapshot) -> PortResult<()> {
        self.inner.upsert_session_meta(meta)
    }
    fn set_message_queue_paused(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        paused: bool,
    ) -> PortResult<()> {
        self.inner.set_message_queue_paused(ws, sid, paused)
    }
}

struct TestDispatcherHarness {
    dispatcher: Arc<NotificationDispatcher>,
    hub: Arc<lody_engine::LoroEngineHub>,
    stub_engine: Arc<StubEngine>,
    inbox: Arc<StubInbox>,
    recorded: Arc<RecordingNotifications>,
    remote_sync: Arc<StubRemoteSync>,
}

fn make_test_dispatcher(owner_user_id: Option<&str>, desktop_open: bool) -> TestDispatcherHarness {
    let hub = lody_engine::LoroEngineHub::in_memory(lody_ports::MachineId("m-1".into()));
    let stub_engine = Arc::new(StubEngine {
        inner: lody_engine::RepoEngineClient::new(Arc::clone(&hub)),
        encrypted_workspaces: Mutex::new(std::collections::BTreeSet::new()),
    });
    let engine: Arc<dyn EnginePort> = Arc::clone(&stub_engine) as Arc<dyn EnginePort>;
    let data_plane: Arc<dyn DataPlaneSyncPort> = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
    let inbox = Arc::new(StubInbox::default());
    let notifications = Arc::new(RecordingNotifications::default());
    let profile = BackendProfile {
        profile_id: ProfileId("test".into()),
        server_origin: "http://127.0.0.1:1".into(),
        discovery: WellKnownDiscoveryDocument {
            schema_version: 1,
            instance_id: "test".into(),
            control_api_url: "http://127.0.0.1:1".into(),
            auth_issuer_url: "http://127.0.0.1:1".into(),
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
    };
    let backend: Arc<dyn BackendPort> = Arc::new(StubBackend {
        profile,
        owner_user_id: owner_user_id.map(|u| UserId(u.to_string())),
        notifications: Arc::clone(&notifications),
    });
    let remote_sync = Arc::new(StubRemoteSync {
        desktop_open: AtomicBool::new(desktop_open),
    });
    let dispatcher = Arc::new(NotificationDispatcher::new(
        engine,
        Arc::new(NoopProjects),
        Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
        MachineId("m-1".into()),
        Arc::new(FixedClock(1_700_000_000_000)),
        Some(backend),
        data_plane,
        Arc::new(RwLock::new(None)),
        Arc::new(RwLock::new(Some(
            Arc::clone(&remote_sync) as Arc<dyn RemoteSyncHandle>
        ))),
        None,
    ));
    TestDispatcherHarness {
        dispatcher,
        hub,
        stub_engine,
        inbox,
        recorded: notifications,
        remote_sync,
    }
}

#[test]
fn turn_outcome_suppression_rules_match_ts() {
    let human = json!({ "id": "t1", "role": "user", "userId": "u1" });
    // Missing input history entry -> unknown audience -> never notifies.
    assert_eq!(
        evaluate_turn_notification_outcome("t1", None, TurnOutcome::Completed, false, false, false),
        None
    );
    // Cancelled turn never notifies.
    assert_eq!(
        evaluate_turn_notification_outcome(
            "t1",
            Some(&human),
            TurnOutcome::Canceled,
            false,
            false,
            false
        ),
        None
    );
    // Deleted/archived session never notifies.
    assert_eq!(
        evaluate_turn_notification_outcome(
            "t1",
            Some(&human),
            TurnOutcome::Completed,
            false,
            true,
            false
        ),
        None
    );
    // Interrupted turn maps to Unknown.
    assert_eq!(
        evaluate_turn_notification_outcome(
            "t1",
            Some(&human),
            TurnOutcome::Completed,
            true,
            false,
            false
        ),
        Some(NotificationOutcome::Unknown)
    );
    // Automation turn suppressed by prefix or inputConfig.
    assert_eq!(
        evaluate_turn_notification_outcome(
            "automation:run-1",
            Some(&human),
            TurnOutcome::Completed,
            false,
            false,
            false
        ),
        None
    );
    assert_eq!(
        evaluate_turn_notification_outcome(
            "t2",
            Some(&json!({ "inputConfig": { "_lodyAutomation": { "id": "a1" } } })),
            TurnOutcome::Completed,
            false,
            false,
            false
        ),
        None
    );
    // Child/delegated session (author.kind == "agent") suppressed unless _lodyStandaloneCreate.
    assert_eq!(
        evaluate_turn_notification_outcome(
            "t3",
            Some(&json!({ "author": { "kind": "agent", "sessionId": "parent" } })),
            TurnOutcome::Completed,
            false,
            false,
            false
        ),
        None
    );
    assert_eq!(
        evaluate_turn_notification_outcome(
            "t4",
            Some(&json!({
                "author": { "kind": "agent", "sessionId": "parent" },
                "inputConfig": { "_lodyStandaloneCreate": true }
            })),
            TurnOutcome::Completed,
            false,
            false,
            false
        ),
        Some(NotificationOutcome::Succeeded)
    );
    // Scheduled turn with human/no author notifies normally.
    assert_eq!(
        evaluate_turn_notification_outcome(
            "schedule:s1:r1",
            Some(
                &json!({ "scheduleRun": { "scheduleId": "s1", "turnId": "schedule:s1:r1", "title": "Nightly" } })
            ),
            TurnOutcome::Failed,
            false,
            false,
            false
        ),
        Some(NotificationOutcome::Failed)
    );
}

#[tokio::test]
async fn desktop_foreground_skips_mobile_push_but_still_records_and_resolves_permission() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        remote_sync,
        ..
    } = make_test_dispatcher(Some("user-1"), true);
    let ws = WorkspaceId("ws-plain".into());
    let sid = "sess-1";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
            ("title".into(), json!("Refactor auth")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-1".into(),
            user_id: "user-1".into(),
            author: None,
            status: "handled".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "please fix".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-1".into(),
            user_turn_id: "turn-1".into(),
            timestamp: "2026-12-23T00:00:01Z".into(),
            started_at: 1000,
            model_info: None,
        },
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-1".into(),
            text: "Done fixing auth.".into(),
        },
    )
    .unwrap();

    // Desktop is open -> completion push skipped, permission inbox recorded, permission push skipped,
    // while silent Live Activity summary still syncs.
    dispatcher
        .deliver_turn_outcome(&ws, sid, "turn-1", "asst-1", TurnOutcome::Completed, false)
        .await;
    assert!(recorded.completed.lock().is_empty());
    assert!(
        !recorded.live_activity.lock().is_empty(),
        "Live Activity summary must still sync when desktop is open"
    );

    deliver_perm_for_test(
        &dispatcher,
        &ws,
        sid,
        "turn-1",
        "asst-1",
        "req-1",
        "tc-1",
        Some("AskUserQuestion"),
    )
    .await;
    assert_eq!(recorded.perm_recorded.lock().len(), 1);
    assert_eq!(
        recorded.perm_recorded.lock()[0].request_kind.as_deref(),
        Some("ask_user_question")
    );
    assert!(recorded.perm_notified.lock().is_empty());

    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-1", "tc-1")
        .await;
    assert_eq!(recorded.perm_resolved.lock().len(), 1);

    // Desktop closes -> completion push and permission push are both delivered with presentation.
    remote_sync.desktop_open.store(false, Ordering::SeqCst);
    dispatcher
        .deliver_turn_outcome(&ws, sid, "turn-1", "asst-1", TurnOutcome::Completed, false)
        .await;
    let completed = recorded.completed.lock();
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].outcome, NotificationOutcome::Succeeded);
    let pres = completed[0].presentation.as_ref().expect("presentation");
    assert_eq!(pres.conversation_title.as_deref(), Some("Refactor auth"));
    assert_eq!(pres.reply_preview.as_deref(), Some("Done fixing auth."));
}

#[tokio::test]
async fn encrypted_workspace_gates_on_owner_and_omits_plaintext_titles_and_previews() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        stub_engine,
        recorded,
        ..
    } = make_test_dispatcher(Some("owner-1"), false);
    let ws = WorkspaceId("ws-e2ee".into());
    stub_engine.encrypted_workspaces.lock().insert(ws.0.clone());
    let sid = "sess-secret";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("other-user")),
            ("title".into(), json!("TOP SECRET TITLE")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t-other".into(),
            user_id: "other-user".into(),
            author: None,
            status: "handled".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "secret prompt".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();

    // Non-owner recipient in encrypted workspace: nothing sent.
    dispatcher
        .deliver_turn_outcome(&ws, sid, "t-other", "", TurnOutcome::Completed, false)
        .await;
    deliver_perm_for_test(
        &dispatcher,
        &ws,
        sid,
        "t-other",
        "",
        "req-other",
        "tc-1",
        Some("/secret/file.rs"),
    )
    .await;
    assert!(recorded.completed.lock().is_empty());
    assert!(recorded.perm_recorded.lock().is_empty());
    assert!(recorded.perm_notified.lock().is_empty());

    // Owner recipient in encrypted workspace: sent, but ZERO plaintext titles/previews/file names.
    let sid_own = "sess-owner";
    hub.create_loro_session_meta(
        &ws,
        sid_own,
        &BTreeMap::from([
            ("id".into(), json!(sid_own)),
            ("userId".into(), json!("owner-1")),
            ("title".into(), json!("TOP SECRET TITLE")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid_own,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t-own".into(),
            user_id: "owner-1".into(),
            author: None,
            status: "handled".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "owner secret prompt".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid_own,
        false,
        &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-secret".into(),
            user_turn_id: "t-own".into(),
            timestamp: "2026-12-23T00:00:01Z".into(),
            started_at: 1000,
            model_info: None,
        },
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid_own,
        false,
        &lody_ports::LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-secret".into(),
            text: "SECRET REPLY BODY".into(),
        },
    )
    .unwrap();

    dispatcher
        .deliver_turn_outcome(
            &ws,
            sid_own,
            "t-own",
            "asst-secret",
            TurnOutcome::Completed,
            false,
        )
        .await;
    {
        let completed = recorded.completed.lock();
        assert_eq!(completed.len(), 1);
        assert!(
            completed[0].presentation.is_none(),
            "encrypted workspace must never send plaintext presentation/replyPreview/title"
        );
    }

    deliver_perm_for_test(
        &dispatcher,
        &ws,
        sid_own,
        "t-own",
        "asst-secret",
        "req-own",
        "tc-secret",
        Some("/secret/password.txt"),
    )
    .await;
    let rec = &recorded.perm_recorded.lock()[0];
    assert!(rec.session_title.is_none());
    assert!(rec.tool_title.is_none());
    assert!(rec.presentation.is_none());
    let notif = &recorded.perm_notified.lock()[0];
    assert!(notif.session_title.is_none());
    assert!(notif.tool_title.is_none());
    assert!(notif.presentation.is_none());
}

#[tokio::test]
async fn roost_session_reads_roost_history_and_missing_input_is_unknown_audience() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        ..
    } = make_test_dispatcher(Some("user-1"), false);
    let ws = WorkspaceId("ws-roost-notif".into());
    let sid = "sess-roost";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
            ("title".into(), json!("Roost task")),
            ("historyBackend".into(), json!("roost")),
        ]),
    )
    .unwrap();

    // 1. Missing user entry -> unknown audience -> must NOT notify.
    dispatcher
        .deliver_turn_outcome(&ws, sid, "missing-turn", "", TurnOutcome::Completed, false)
        .await;
    assert!(
        recorded.completed.lock().is_empty(),
        "missing user entry must be treated as unknown audience and not notify"
    );

    // 2. Child-agent turn in Roost history -> must NOT notify.
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "roost-agent-turn",
            "role": "user",
            "userId": "user-1",
            "author": { "kind": "agent", "sessionId": "parent-sess" },
            "items": [{ "type": "text", "text": "delegated" }]
        }),
    )
    .unwrap();
    dispatcher
        .deliver_turn_outcome(
            &ws,
            sid,
            "roost-agent-turn",
            "",
            TurnOutcome::Completed,
            false,
        )
        .await;
    assert!(
        recorded.completed.lock().is_empty(),
        "child-agent turn in Roost history must not notify"
    );

    // 3. Human turn + assistant reply in Roost history -> notifies WITH replyPreview.
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "roost-human-turn",
            "role": "user",
            "userId": "user-1",
            "items": [{ "type": "text", "text": "hi" }]
        }),
    )
    .unwrap();
    hub.roost_upsert_raw_entry(
        &ws,
        sid,
        &json!({
            "id": "roost-asst-1",
            "role": "assistant",
            "items": [{ "type": "text", "text": "Roost reply excerpt" }]
        }),
    )
    .unwrap();
    dispatcher
        .deliver_turn_outcome(
            &ws,
            sid,
            "roost-human-turn",
            "roost-asst-1",
            TurnOutcome::Completed,
            false,
        )
        .await;
    let completed = recorded.completed.lock();
    assert_eq!(completed.len(), 1);
    assert_eq!(
        completed[0]
            .presentation
            .as_ref()
            .and_then(|p| p.reply_preview.as_deref()),
        Some("Roost reply excerpt")
    );
}

#[tokio::test]
async fn desktop_terminal_notification_publishes_meta_notification_id_when_desktop_open() {
    let hub = lody_engine::LoroEngineHub::in_memory(MachineId("m-1".into()));
    let stub_engine = Arc::new(StubEngine {
        inner: lody_engine::RepoEngineClient::new(Arc::clone(&hub)),
        encrypted_workspaces: Mutex::new(std::collections::BTreeSet::new()),
    });
    let remote_sync = Arc::new(StubRemoteSync {
        desktop_open: AtomicBool::new(true),
    });
    // Run with backend = None (offline / local-only) AND desktop_open = true.
    let dispatcher = Arc::new(NotificationDispatcher::new(
        Arc::clone(&stub_engine) as Arc<dyn EnginePort>,
        Arc::new(NoopProjects),
        Arc::new(StubInbox::default()),
        MachineId("m-1".into()),
        Arc::new(FixedClock(1_700_000_000_000)),
        None,
        Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>,
        Arc::new(RwLock::new(None)),
        Arc::new(RwLock::new(Some(
            Arc::clone(&remote_sync) as Arc<dyn RemoteSyncHandle>
        ))),
        None,
    ));
    let ws = WorkspaceId("ws-desktop-notif".into());
    let sid = "sess-desktop";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
            ("title".into(), json!("Desktop task")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t-desk".into(),
            user_id: "user-1".into(),
            author: None,
            status: "handled".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "go".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "asst-desk".into(),
            user_turn_id: "t-desk".into(),
            timestamp: "2026-12-23T00:00:01Z".into(),
            started_at: 1000,
            model_info: None,
        },
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "asst-desk".into(),
            text: "Sensitive reply text must not appear in desktop projection".into(),
        },
    )
    .unwrap();

    dispatcher
        .deliver_turn_outcome(
            &ws,
            sid,
            "t-desk",
            "asst-desk",
            TurnOutcome::Completed,
            false,
        )
        .await;

    let notif = hub
        .read_terminal_notification(&ws, sid)
        .unwrap()
        .expect("control doc notification map");
    let notif_id = notif
        .get("id")
        .and_then(Value::as_str)
        .expect("notification id");
    assert!(
        uuid::Uuid::parse_str(notif_id).is_ok(),
        "terminal notification id must be a UUID"
    );
    assert_eq!(
        notif.get("recipientId").and_then(Value::as_str),
        Some("user-1")
    );
    assert_eq!(notif.get("turnId").and_then(Value::as_str), Some("t-desk"));
    assert_eq!(
        notif.get("outcome").and_then(Value::as_str),
        Some("succeeded")
    );
    assert_eq!(
        notif.get("createdAt").and_then(Value::as_u64),
        Some(1_700_000_000_000)
    );
    let pres = notif
        .get("presentation")
        .and_then(Value::as_object)
        .expect("presentation");
    assert_eq!(
        pres.get("conversationTitle").and_then(Value::as_str),
        Some("Desktop task")
    );
    assert!(
        !pres.contains_key("replyPreview"),
        "desktop terminal notification projection must omit replyPreview"
    );

    let meta = hub
        .read_session_meta_fields_map(&ws, sid)
        .unwrap()
        .expect("meta");
    assert_eq!(
        meta.get("notificationId").and_then(Value::as_str),
        Some(notif_id),
        "SessionMeta.notificationId must match the control doc notification id"
    );
}

#[tokio::test]
async fn permission_resolution_uses_request_recipient_when_different_from_session_owner() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        ..
    } = make_test_dispatcher(Some("owner-1"), false);
    let ws = WorkspaceId("ws-member-perm".into());
    let sid = "sess-shared";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("owner-1")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t-member".into(),
            user_id: "member-2".into(),
            author: None,
            status: "processing".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "run cmd".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();
    deliver_perm_for_test(
        &dispatcher,
        &ws,
        sid,
        "t-member",
        "",
        "req-member",
        "tc-1",
        Some("Shell"),
    )
    .await;
    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "t-member", "req-member", "tc-1")
        .await;
    assert_eq!(recorded.perm_recorded.lock()[0].user_id.0, "member-2");
    assert_eq!(
        recorded.perm_resolved.lock()[0].user_id.0,
        "member-2",
        "resolvePermissionRequested must target the recipient used for the request"
    );
}

fn sample_operation(ws: &str, sid: &str, op_id: &str) -> lody_ports::StoredOperationRecord {
    lody_ports::StoredOperationRecord {
        workspace_id: ws.to_string(),
        owner_machine_id: "m-1".to_string(),
        requester_session_id: sid.to_string(),
        requester_user_id: "user-1".to_string(),
        operation_id: op_id.to_string(),
        kind: lody_ports::OperationKind::SessionCreate,
        fingerprint: "fp-1".to_string(),
        canonical_command_json: "{}".to_string(),
        frozen_config_json: "{}".to_string(),
        initiator_chain_depth: 0,
        created_at: "2026-12-23T00:00:00Z".to_string(),
        deadline_at: "2026-12-23T12:00:00Z".to_string(),
        state: lody_ports::OperationState::Active,
        items: Vec::new(),
        completion_json: None,
        finished_at: None,
    }
}

#[tokio::test]
async fn delegated_work_holds_back_success_until_final_inbox_turn_while_failure_alerts_immediately()
{
    let TestDispatcherHarness {
        dispatcher,
        hub,
        inbox,
        recorded,
        ..
    } = make_test_dispatcher(Some("user-1"), false);
    let ws = WorkspaceId("ws-delegated".into());
    let sid = "sess-parent";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
            ("title".into(), json!("Parent task")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t-human-1".into(),
            user_id: "user-1".into(),
            author: None,
            status: "handled".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "delegate this".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();

    // Active delegated operation -> success must be held back.
    inbox
        .active_ops
        .lock()
        .push(sample_operation(&ws.0, sid, "op-1"));
    dispatcher
        .deliver_turn_outcome(&ws, sid, "t-human-1", "", TurnOutcome::Completed, false)
        .await;
    assert!(
        recorded.completed.lock().is_empty(),
        "success must be held back while delegated operation is active"
    );

    // Failure still alerts immediately even with active delegated operation.
    dispatcher
        .deliver_turn_outcome(&ws, sid, "t-human-1", "", TurnOutcome::Failed, false)
        .await;
    assert_eq!(recorded.completed.lock().len(), 1);
    assert_eq!(
        recorded.completed.lock()[0].outcome,
        NotificationOutcome::Failed
    );
    recorded.completed.lock().clear();

    // Operation finishes, receipt is delivered as `inbox-...` turn with author.kind == "system".
    inbox.active_ops.lock().clear();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "inbox-op-1".into(),
            user_id: "user-1".into(),
            author: Some(json!({ "v": 1, "kind": "system" })),
            status: "handled".into(),
            timestamp: "2026-12-23T00:01:00Z".into(),
            text: "delegated result".into(),
            items: None,
            input_config: json!({ "chainDepth": 0 }),
        },
    )
    .unwrap();
    dispatcher
        .deliver_turn_outcome(&ws, sid, "inbox-op-1", "", TurnOutcome::Completed, false)
        .await;
    assert_eq!(
        recorded.completed.lock().len(),
        1,
        "final inbox continuation turn must notify for the original human request"
    );
    assert_eq!(
        recorded.completed.lock()[0].outcome,
        NotificationOutcome::Succeeded
    );
}

#[tokio::test]
async fn answered_permission_before_notify_skips_mobile_push() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        ..
    } = make_test_dispatcher(Some("user-1"), false);
    let ws = WorkspaceId("ws-answered-perm".into());
    let sid = "sess-perm";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t-perm".into(),
            user_id: "user-1".into(),
            author: None,
            status: "processing".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "run".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();

    let barrier = Arc::new(std::sync::Barrier::new(2));
    *recorded.record_gate.lock() = Some(Arc::clone(&barrier));
    dispatcher.spawn_permission_requested(
        ws.clone(),
        sid.to_string(),
        "t-perm".into(),
        String::new(),
        "req-fast".into(),
        "tc-1".into(),
        Some("Shell".into()),
    );
    // Wait until record_permission_requested has started, then answer immediately before notify runs.
    for _ in 0..100 {
        if !recorded.perm_recorded.lock().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    dispatcher.spawn_permission_resolved_for_turn(
        ws.clone(),
        sid.to_string(),
        "t-perm".into(),
        "req-fast".into(),
        "tc-1".into(),
    );
    // Unblock record_permission_requested now that the user already answered.
    tokio::task::spawn_blocking(move || barrier.wait())
        .await
        .unwrap();
    for _ in 0..100 {
        if !recorded.perm_resolved.lock().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    assert!(
        recorded.perm_notified.lock().is_empty(),
        "answered permission must not send mobile push after record completes"
    );
}

#[tokio::test]
async fn uses_workspace_slug_from_catalog_and_falls_back_to_workspace_id() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        ..
    } = make_test_dispatcher(Some("user-1"), false);
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("workspace-catalog.json"),
        json!({
            "workspaces": [
                { "workspaceId": "ws-with-slug", "slug": "my-team-slug" }
            ]
        })
        .to_string(),
    )
    .unwrap();
    dispatcher.set_data_dir(Some(dir.path().to_path_buf()));

    let ws_slug = WorkspaceId("ws-with-slug".into());
    let sid = "sess-slug";
    hub.create_loro_session_meta(
        &ws_slug,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws_slug,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t-slug".into(),
            user_id: "user-1".into(),
            author: None,
            status: "handled".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "go".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();

    dispatcher
        .deliver_turn_outcome(&ws_slug, sid, "t-slug", "", TurnOutcome::Completed, false)
        .await;
    assert_eq!(
        recorded.completed.lock()[0].workspace_slug,
        "my-team-slug",
        "workspaceSlug must come from workspace-catalog.json when available"
    );

    let ws_fallback = WorkspaceId("ws-no-slug".into());
    hub.create_loro_session_meta(
        &ws_fallback,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws_fallback,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t-fb".into(),
            user_id: "user-1".into(),
            author: None,
            status: "handled".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "go".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();
    dispatcher
        .deliver_turn_outcome(&ws_fallback, sid, "t-fb", "", TurnOutcome::Completed, false)
        .await;
    assert_eq!(
        recorded.completed.lock()[1].workspace_slug,
        "ws-no-slug",
        "workspaceSlug must fall back to workspaceId when absent from catalog"
    );
}

#[tokio::test]
async fn same_request_id_across_sessions_and_workspaces_stays_isolated() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        ..
    } = make_test_dispatcher(Some("user-a"), false);
    let ws_a = WorkspaceId("ws-a".into());
    let ws_b = WorkspaceId("ws-b".into());
    for (ws, sid, uid, tid) in [
        (&ws_a, "sess-1", "user-a", "t-1"),
        (&ws_a, "sess-2", "user-b", "t-2"),
        (&ws_b, "sess-1", "user-c", "t-3"),
    ] {
        hub.create_loro_session_meta(
            ws,
            sid,
            &BTreeMap::from([("id".into(), json!(sid)), ("userId".into(), json!(uid))]),
        )
        .unwrap();
        hub.mutate_loro_session_doc(
            ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: tid.into(),
                user_id: uid.into(),
                author: None,
                status: "processing".into(),
                timestamp: "2026-12-23T00:00:00Z".into(),
                text: "run".into(),
                items: None,
                input_config: json!({}),
            },
        )
        .unwrap();
    }
    for (ws, sid, tid, tcid) in [
        (&ws_a, "sess-1", "t-1", "tc-1"),
        (&ws_a, "sess-2", "t-2", "tc-2"),
        (&ws_b, "sess-1", "t-3", "tc-3"),
    ] {
        deliver_perm_for_test(
            &dispatcher,
            ws,
            sid,
            tid,
            "",
            "req-dup",
            tcid,
            Some("Shell"),
        )
        .await;
    }

    dispatcher
        .deliver_permission_resolved_for_turn(&ws_a, "sess-1", "t-1", "req-dup", "tc-1")
        .await;
    dispatcher
        .deliver_permission_resolved_for_turn(&ws_a, "sess-2", "t-2", "req-dup", "tc-2")
        .await;
    dispatcher
        .deliver_permission_resolved_for_turn(&ws_b, "sess-1", "t-3", "req-dup", "tc-3")
        .await;

    let resolved: Vec<(String, String, String)> = recorded
        .perm_resolved
        .lock()
        .iter()
        .map(|r| {
            (
                r.workspace_id.0.clone(),
                r.session_id.0.clone(),
                r.user_id.0.clone(),
            )
        })
        .collect();
    assert_eq!(
        resolved,
        vec![
            ("ws-a".into(), "sess-1".into(), "user-a".into()),
            ("ws-a".into(), "sess-2".into(), "user-b".into()),
            ("ws-b".into(), "sess-1".into(), "user-c".into()),
        ]
    );
}

#[tokio::test]
async fn stale_turn_or_tool_call_resolve_does_not_clear_newer_permission() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        ..
    } = make_test_dispatcher(Some("user-1"), false);
    let ws = WorkspaceId("ws-turn-bind".into());
    let sid = "sess-1";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-2".into(),
            user_id: "user-1".into(),
            author: None,
            status: "processing".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "run".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();

    deliver_perm_for_test(
        &dispatcher,
        &ws,
        sid,
        "turn-2",
        "",
        "req-1",
        "tc-2",
        Some("Shell"),
    )
    .await;

    // Wrong turn or wrong tool_call_id must NOT clear the active permission.
    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-1", "tc-2")
        .await;
    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-2", "req-1", "tc-1")
        .await;
    assert!(recorded.perm_resolved.lock().is_empty());

    // Matching identity clears it cleanly.
    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-2", "req-1", "tc-2")
        .await;
    assert_eq!(recorded.perm_resolved.lock().len(), 1);
    assert_eq!(recorded.perm_resolved.lock()[0].tool_call_id, "tc-2");
    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-2", "req-1", "tc-2")
        .await;
    assert_eq!(recorded.perm_resolved.lock().len(), 1);
}

#[tokio::test]
async fn two_permissions_in_same_session_keep_live_activity_permission_until_both_resolved() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        ..
    } = make_test_dispatcher(Some("user-1"), false);
    let ws = WorkspaceId("ws-two-perms".into());
    let sid = "sess-1";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
            ("status".into(), json!({ "type": "running" })),
            ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
        ]),
    )
    .unwrap();
    hub.mutate_loro_session_doc(
        &ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "turn-1".into(),
            user_id: "user-1".into(),
            author: None,
            status: "processing".into(),
            timestamp: "2026-12-23T00:00:00Z".into(),
            text: "run".into(),
            items: None,
            input_config: json!({}),
        },
    )
    .unwrap();

    for (req_id, tcid) in [("req-1", "tc-1"), ("req-2", "tc-2")] {
        deliver_perm_for_test(
            &dispatcher,
            &ws,
            sid,
            "turn-1",
            "",
            req_id,
            tcid,
            Some("Shell"),
        )
        .await;
    }
    assert_eq!(
        recorded
            .live_activity
            .lock()
            .last()
            .unwrap()
            .status_counts
            .permission,
        1
    );

    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-1", "tc-1")
        .await;
    assert_eq!(
        recorded
            .live_activity
            .lock()
            .last()
            .unwrap()
            .status_counts
            .permission,
        1,
        "resolving one approval must not clear another pending approval in the same session"
    );

    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-2", "tc-2")
        .await;
    assert_eq!(
        recorded
            .live_activity
            .lock()
            .last()
            .unwrap()
            .status_counts
            .permission,
        0
    );
}

#[allow(clippy::too_many_arguments)]
async fn deliver_perm_for_test(
    dispatcher: &NotificationDispatcher,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn_id: &str,
    assistant_id: &str,
    request_id: &str,
    tool_call_id: &str,
    title: Option<&str>,
) {
    let (tx, rx) = watch::channel(false);
    let resolved = Arc::new(AtomicBool::new(false));
    let key = PermissionKey::new(workspace_id, session_id, turn_id, request_id, tool_call_id);
    dispatcher.pending_permissions.lock().insert(
        key,
        PendingPermissionState {
            record_done_rx: rx,
            resolved: Arc::clone(&resolved),
        },
    );
    dispatcher
        .deliver_permission_requested(
            workspace_id,
            session_id,
            turn_id,
            assistant_id,
            request_id,
            tool_call_id,
            title,
            tx,
            resolved,
        )
        .await;
}

#[tokio::test]
async fn resolved_before_deliver_never_resurrects_recipient_or_live_activity() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        ..
    } = make_test_dispatcher(Some("user-1"), false);
    let ws = WorkspaceId("ws-race".into());
    let sid = "sess-1";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
            ("status".into(), json!({ "type": "running" })),
            ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
        ]),
    )
    .unwrap();
    let (tx, rx) = watch::channel(false);
    let resolved = Arc::new(AtomicBool::new(false));
    let key = PermissionKey::new(&ws, sid, "turn-1", "req-1", "tc-1");
    dispatcher.pending_permissions.lock().insert(
        key,
        PendingPermissionState {
            record_done_rx: rx,
            resolved: Arc::clone(&resolved),
        },
    );
    // Simulate resolve removing the pending entry before `deliver_permission_requested` runs,
    // even if the task's local `resolved` flag wasn't observed yet.
    dispatcher.pending_permissions.lock().clear();
    dispatcher
        .deliver_permission_requested(
            &ws,
            sid,
            "turn-1",
            "",
            "req-1",
            "tc-1",
            Some("Shell"),
            tx,
            resolved,
        )
        .await;

    assert!(dispatcher.permission_recipients.lock().is_empty());
    assert!(recorded.perm_recorded.lock().is_empty());
    assert!(recorded.perm_notified.lock().is_empty());
    assert!(recorded.live_activity.lock().is_empty());
}

#[tokio::test]
async fn same_turn_and_request_id_distinct_tool_calls_stay_isolated_and_empty_fails_closed() {
    let TestDispatcherHarness {
        dispatcher,
        hub,
        recorded,
        ..
    } = make_test_dispatcher(Some("user-1"), false);
    let ws = WorkspaceId("ws-tc-iso".into());
    let sid = "sess-1";
    hub.create_loro_session_meta(
        &ws,
        sid,
        &BTreeMap::from([
            ("id".into(), json!(sid)),
            ("userId".into(), json!("user-1")),
            ("status".into(), json!({ "type": "running" })),
            ("lastRunningSeen".into(), json!(1_700_000_000_000_i64)),
        ]),
    )
    .unwrap();

    deliver_perm_for_test(
        &dispatcher,
        &ws,
        sid,
        "turn-1",
        "",
        "req-1",
        "tc-1",
        Some("Shell"),
    )
    .await;
    deliver_perm_for_test(
        &dispatcher,
        &ws,
        sid,
        "turn-1",
        "",
        "req-1",
        "tc-2",
        Some("Shell"),
    )
    .await;

    // Ambiguous empty tool_call_id must not clear either entry.
    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-1", "")
        .await;
    assert!(recorded.perm_resolved.lock().is_empty());
    assert_eq!(
        recorded
            .live_activity
            .lock()
            .last()
            .unwrap()
            .status_counts
            .permission,
        1
    );

    // Resolving tc-1 clears only tc-1; tc-2 keeps permission active.
    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-1", "tc-1")
        .await;
    assert_eq!(recorded.perm_resolved.lock().len(), 1);
    assert_eq!(recorded.perm_resolved.lock()[0].tool_call_id, "tc-1");
    assert_eq!(
        recorded
            .live_activity
            .lock()
            .last()
            .unwrap()
            .status_counts
            .permission,
        1
    );

    // Resolving tc-2 clears the remaining entry and drops permission count to 0.
    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-1", "req-1", "tc-2")
        .await;
    assert_eq!(recorded.perm_resolved.lock().len(), 2);
    assert_eq!(recorded.perm_resolved.lock()[1].tool_call_id, "tc-2");
    assert_eq!(
        recorded
            .live_activity
            .lock()
            .last()
            .unwrap()
            .status_counts
            .permission,
        0
    );

    // Unique missing-metadata cleanup (empty tool_call_id) still works when unambiguous.
    deliver_perm_for_test(
        &dispatcher,
        &ws,
        sid,
        "turn-2",
        "",
        "req-9",
        "tc-9",
        Some("Shell"),
    )
    .await;
    dispatcher
        .deliver_permission_resolved_for_turn(&ws, sid, "turn-2", "req-9", "")
        .await;
    assert_eq!(recorded.perm_resolved.lock().len(), 3);
    assert_eq!(recorded.perm_resolved.lock()[2].tool_call_id, "tc-9");
}
