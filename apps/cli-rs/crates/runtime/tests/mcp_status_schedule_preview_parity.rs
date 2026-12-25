mod support;

use crate::support::DisabledInbox;
use crate::support::UnresolvedArtifacts;
use lody_app::{
    AppQuery, AppResponse, ApplicationService, MAX_MCP_SESSION_HISTORY_CHARS,
    MAX_MCP_SESSION_HISTORY_TOKENS, McpSessionHistoryQuery, McpSessionReadOutcome,
};
use lody_engine::{FlockProjectStore, LoroEngineHub, RepoEngineClient, RoostHistoryStore};
use lody_ports::{
    DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, MachineId, RemoteMachinePresence,
    RemoteSyncHandle, SequentialIdGenerator, SessionId, UserId, VerifiedPrincipal, VirtualClock,
    WorkspaceId,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path, sync::Arc};

struct PresenceSnapshot;

impl DataPlanePushSink for PresenceSnapshot {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
}

impl RemoteSyncHandle for PresenceSnapshot {
    fn shutdown(&self) {}

    fn machine_presence(&self, workspace: &str, machine: &str) -> RemoteMachinePresence {
        match (workspace, machine) {
            ("workspace-parity", "remote-awake") => RemoteMachinePresence::Online,
            ("workspace-parity", "remote-asleep") => RemoteMachinePresence::Offline,
            _ => RemoteMachinePresence::Unknown,
        }
    }
}

fn fixture(
    path: &Path,
) -> (
    DaemonRuntime,
    Arc<LoroEngineHub>,
    WorkspaceId,
    VerifiedPrincipal,
) {
    let machine = MachineId("here".into());
    let hub = LoroEngineHub::in_memory(machine.clone());
    let workspace = WorkspaceId("workspace-parity".into());
    let runtime = DaemonRuntime::new(DaemonDependencies {
        default_cwd: path.to_path_buf(),
        shell_command: ("unused".into(), vec![]),
        engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
        history: Arc::new(RoostHistoryStore::new(Arc::clone(&hub))),
        inbox: Arc::new(DisabledInbox),
        projects: Arc::new(FlockProjectStore::new(Arc::clone(&hub), workspace.clone())),
        diff_store: Arc::new(LocalTurnDiffStore::new(path)),
        artifacts: Arc::new(UnresolvedArtifacts(
            lody_ports::ManagedArtifactSource::Disabled,
        )),
        worktree: Arc::new(GitWorktreeManager::new(path)),
        clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
        ids: Arc::new(SequentialIdGenerator::default()),
        ..crate::support::noop_deps(machine.clone())
    })
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("owner".into())),
    };
    (runtime, hub, workspace, caller)
}

fn seed_session(
    hub: &LoroEngineHub,
    workspace: &WorkspaceId,
    id: &str,
    machine: &str,
    archived: bool,
) {
    hub.flock_put_batch(
        workspace,
        &DataPlaneRoom::Meta,
        &[(&["e", &format!("session-{id}")], &json!(true))],
    )
    .unwrap();
    hub.update_loro_session_meta_fields(
        workspace,
        id,
        &BTreeMap::from([
            ("machineId".into(), json!(machine)),
            ("userId".into(), json!("owner")),
            ("historyBackend".into(), json!("roost")),
            ("isArchived".into(), json!(archived)),
        ]),
    )
    .unwrap();
}

fn payload(response: AppResponse) -> Value {
    let AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload }) = response else {
        panic!("expected MCP JSON response, got {response:?}");
    };
    payload
}

#[tokio::test]
async fn status_many_reports_machine_presence_and_respects_archive() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, hub, workspace, caller) = fixture(dir.path());
    runtime.set_remote_sync_handle(Arc::new(PresenceSnapshot));
    let cases = [
        ("local-session", "here", false, "online", "allowed"),
        ("awake-session", "remote-awake", false, "online", "allowed"),
        (
            "asleep-session",
            "remote-asleep",
            false,
            "offline",
            "temporarily_blocked",
        ),
        (
            "unknown-session",
            "remote-unobserved",
            false,
            "unknown",
            "allowed",
        ),
        (
            "archived-session",
            "remote-asleep",
            true,
            "offline",
            "forbidden",
        ),
    ];
    for (id, machine, archived, ..) in cases {
        seed_session(&hub, &workspace, id, machine, archived);
    }
    let result = payload(
        runtime
            .query_async(
                &caller,
                AppQuery::McpGetSessionStatuses {
                    workspace_id: workspace,
                    session_ids: cases.iter().map(|(id, ..)| (*id).into()).collect(),
                },
            )
            .await
            .unwrap(),
    );
    let items = result["items"].as_array().unwrap();
    assert_eq!(items.len(), cases.len());
    for (item, (id, _, _, state, action)) in items.iter().zip(cases) {
        assert_eq!(item["sessionId"], id);
        assert_eq!(item["ok"], true, "{item}");
        assert_eq!(item["value"]["machine"]["state"], state);
        assert_eq!(item["value"]["actions"]["chat"], action);
    }
    assert_eq!(
        items[2]["value"]["actions"]["reason"]["code"],
        "MACHINE_OFFLINE"
    );
    assert_eq!(items[2]["value"]["actions"]["reason"]["retryable"], true);
    assert_eq!(
        items[4]["value"]["actions"]["reason"]["code"],
        "SESSION_ARCHIVED"
    );
}

#[tokio::test]
async fn history_validates_budgets_and_preserves_verbose_authors() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, hub, workspace, caller) = fixture(dir.path());
    let id = "history-session";
    seed_session(&hub, &workspace, id, "here", false);
    let author = json!({
        "kind": "agent", "name": "Reviewer", "userId": "owner", "machineId": "here",
        "role": { "id": "review", "name": "Review" },
        "model": { "id": "model-id", "name": null },
        "sessionId": "source-session", "turnId": "source-turn"
    });
    hub.roost_append_raw_entry(
        &workspace,
        id,
        &json!({
            "id": "user-turn", "role": "user", "status": "completed",
            "timestamp": "2025-10-09T08:53:20.000Z", "author": author,
            "inputConfig": { "prompt": "✅abc" }
        }),
    )
    .unwrap();
    let query = |params: McpSessionHistoryQuery| {
        let runtime = &runtime;
        let caller = &caller;
        let workspace_id = workspace.clone();
        async move {
            runtime
                .query_async(
                    caller,
                    AppQuery::McpGetSessionHistory {
                        workspace_id,
                        params: McpSessionHistoryQuery {
                            session_id: Some(id.into()),
                            ..params
                        },
                    },
                )
                .await
                .unwrap()
        }
    };

    for (max_chars, max_tokens, field) in [
        (Some(0), None, "maxChars"),
        (Some(MAX_MCP_SESSION_HISTORY_CHARS + 1), None, "maxChars"),
        (None, Some(0), "maxTokens"),
        (None, Some(MAX_MCP_SESSION_HISTORY_TOKENS + 1), "maxTokens"),
    ] {
        let response = query(McpSessionHistoryQuery {
            max_chars,
            max_tokens,
            ..Default::default()
        })
        .await;
        let AppResponse::McpSessionRead(McpSessionReadOutcome::Error { error }) = response else {
            panic!("expected invalid history budget");
        };
        assert_eq!(error.code, "INVALID_INPUT");
        assert!(error.message.starts_with(field));
    }

    let compact_author = json!({
        "kind": "agent", "name": "Reviewer", "role": "Review", "model": "model-id",
        "sessionId": "source-session", "turnId": "source-turn"
    });
    for verbose in [false, true] {
        let expected = if verbose { &author } else { &compact_author };
        let page = payload(
            query(McpSessionHistoryQuery {
                verbose: Some(verbose),
                max_chars: Some(1),
                max_tokens: Some(MAX_MCP_SESSION_HISTORY_TOKENS),
                ..Default::default()
            })
            .await,
        );
        assert_eq!(&page["items"][0]["author"], expected);
        assert_eq!(page["items"][0]["text"], "✅");
        let turn = payload(
            query(McpSessionHistoryQuery {
                turn_id: Some("user-turn".into()),
                verbose: Some(verbose),
                max_chars: Some(1),
                max_tokens: Some(1),
                ..Default::default()
            })
            .await,
        );
        assert_eq!(&turn["item"]["author"], expected);
        assert_eq!(turn["item"]["text"], "✅");
        assert_eq!(turn["item"]["nextOffset"], 1);
    }
}

#[tokio::test]
async fn roost_status_does_not_requeue_settled_inputs() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, hub, workspace, caller) = fixture(dir.path());
    let id = "roost-queue";
    seed_session(&hub, &workspace, id, "here", false);
    let status = async || {
        let result = payload(
            runtime
                .query_async(
                    &caller,
                    AppQuery::McpGetSessionStatuses {
                        workspace_id: workspace.clone(),
                        session_ids: vec![id.into()],
                    },
                )
                .await
                .unwrap(),
        );
        result["items"][0]["value"]["execution"].clone()
    };
    let append = |row: Value| hub.roost_append_raw_entry(&workspace, id, &row).unwrap();
    let activate = |latest: &str, handled: &str| {
        hub.update_loro_session_meta_fields(
            &workspace,
            id,
            &BTreeMap::from([
                ("latestUserMsgId".into(), json!(latest)),
                ("lastHandledUserMsgId".into(), json!(handled)),
            ]),
        )
        .unwrap()
    };

    append(json!({"role":"user","id":"a","status":"seen"}));
    append(json!({"role":"assistant","id":"assistant-a","userTurnId":"a"}));
    let mutate = |mutation| {
        hub.mutate_loro_session_doc(&workspace, id, true, &mutation)
            .unwrap()
    };
    mutate(lody_ports::LoroSessionDocMutation::EnqueueMqMessage {
        item: json!({"userTurnId":"b","operationId":"op-b","task":"follow up","userId":"owner"}),
    });
    assert_eq!(status().await["queuedTurnCount"], 1);
    let withdrawal = mutate(lody_ports::LoroSessionDocMutation::WithdrawMqMessage {
        operation_id: "op-b".into(),
        turn_id: "b".into(),
    });
    assert_eq!(withdrawal.as_deref(), Some("withdrawn"));
    let running = status().await;
    assert_eq!(running["activeTurnId"], "assistant-a");
    assert_eq!(running["queuedTurnCount"], 0);

    hub.roost_upsert_raw_entry(
        &workspace,
        id,
        &json!({
            "role":"assistant","id":"assistant-a","userTurnId":"a","endedAt":1760000000000_i64
        }),
    )
    .unwrap();
    let assert_idle = async || {
        let snapshot = status().await;
        assert_eq!(snapshot["queuedTurnCount"], 0, "{snapshot}");
        assert_eq!(snapshot["executionState"], "idle");
        assert!(snapshot["activeTurnId"].is_null());
    };
    assert_idle().await;
    append(json!({"role":"user","id":"withdrawn","status":"canceled"}));
    activate("withdrawn", "a");
    assert_idle().await;
    append(json!({"role":"user","id":"c","status":"pending"}));
    append(json!({"role":"assistant","id":"reply","userTurnId":"c","finished":true}));
    activate("c", "a");
    assert_idle().await;

    hub.update_loro_session_meta_fields(
        &workspace,
        id,
        &BTreeMap::from([
            ("settledActivationUserMsgId".into(), json!("settled")),
            ("missingHistoryUserMsgIds".into(), json!({"missing":true})),
            ("lastMissingHistoryUserMsgId".into(), json!("legacy")),
            (
                "queuePromotionLedger".into(),
                json!({"queue:d":{"userTurnId":"d","state":"queue_consumed"}}),
            ),
        ]),
    )
    .unwrap();
    for latest in ["settled", "missing", "legacy"] {
        activate(latest, "c");
        assert_idle().await;
    }

    // Consuming the draft during promotion does not finish its newly published turn.
    activate("d", "c");
    assert_eq!(status().await["queuedTurnCount"], 1);
    append(json!({"role":"user","id":"d","status":"pending"}));
    assert_eq!(status().await["queuedTurnCount"], 1);
    let queue = payload(
        runtime
            .query_async(
                &caller,
                AppQuery::McpListSessionQueue {
                    workspace_id: workspace.clone(),
                    invoking_session_id: SessionId(id.into()),
                    session_id: id.into(),
                },
            )
            .await
            .unwrap(),
    );
    assert_eq!(queue["items"].as_array().unwrap().len(), 1);
    assert_eq!(queue["items"][0]["userTurnId"], "d");
}
