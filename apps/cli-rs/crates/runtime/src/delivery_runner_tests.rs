use crate::DaemonDependencies;
use lody_app::{MachineId, WorkspaceId};
use lody_ports::{DataPlaneSyncPort, EnginePort, SessionId, SessionMetaSnapshot};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delivery_on_child_tab_uses_owner_pr_instead_of_creating_one() {
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_kernel::{delivery_checkpoint_id, pull_request_checkpoint_id};
    use lody_ports::{AutomationStorePort, SessionPullRequestLink};
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_child_delivery".to_string());
    let ws = WorkspaceId("ws_child_delivery".to_string());
    let owner = SessionId("owner-delivery".to_string());
    let child = SessionId("child-delivery".to_string());
    let uid = lody_ports::UserId("u_child_delivery".to_string());
    let pr_url = "https://github.com/org/repo/pull/7".to_string();
    let head = "a".repeat(40);

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let snapshot = |session_id: &SessionId, linked_pull_requests: Vec<SessionPullRequestLink>| {
        SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: session_id.clone(),
            root_session_id: session_id.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: lody_ports::SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests,
        }
    };
    engine
        .upsert_session_meta(&snapshot(&child, Vec::new()))
        .unwrap();
    let mut parent_patch = BTreeMap::new();
    parent_patch.insert("parentSessionId".to_string(), json!(owner.0));
    DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &child.0, &parent_patch)
        .unwrap();

    let store = Arc::new(SqliteAutomationStore::new(
        SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
    ));
    let scope = lody_ports::AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .configure_session_settings(
            &scope,
            &child,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true } }),
            1_000,
        )
        .unwrap();
    store
        .write_source_checkpoint(
            &scope,
            &pull_request_checkpoint_id(&child.0, &pr_url),
            &json!({
                "v": 1,
                "revision": "rev_failed",
                "observedAt": 1_000,
                "data": {
                    "provider": "github",
                    "prUrl": pr_url,
                    "repoFullName": "org/repo",
                    "prNumber": 7,
                    "status": "open",
                    "headSha": head,
                    "checks": "failed",
                    "mergeability": "clean"
                }
            }),
        )
        .unwrap();

    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            automation_store: Arc::clone(&store) as Arc<dyn AutomationStorePort>,
            ..crate::test_support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    );

    // A missing owner linkage read is not proof that no PR exists; defer without create_pr.
    let deferred = crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_000)
        .await
        .unwrap();
    assert_eq!(deferred, Some(2_000 + 15_000));
    assert!(
        store
            .read_source_checkpoint(&scope, &delivery_checkpoint_id(&child.0))
            .unwrap()
            .is_none()
    );

    engine
        .upsert_session_meta(&snapshot(
            &owner,
            vec![SessionPullRequestLink {
                url: pr_url.clone(),
                status: "open".to_string(),
            }],
        ))
        .unwrap();
    let next = crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_100)
        .await
        .unwrap();
    assert_eq!(next, Some(2_100 + 15_000));
    let progress = store
        .read_source_checkpoint(&scope, &delivery_checkpoint_id(&child.0))
        .unwrap()
        .expect("delivery progress");
    assert_eq!(progress["data"]["lastStep"]["step"], "fix_ci");
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inherited_child_poll_writes_member_checkpoints_but_only_owner_lifecycle_meta() {
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_kernel::pull_request_checkpoint_id;
    use lody_ports::{
        AutomationStorePort, GithubPollError, GithubPollerClientPort, GithubPullRequestSnapshot,
        GithubWorkflowRunsSnapshot, PrPollerStorePort, SessionPullRequestLink,
    };
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout, SqlitePrPollerStore};

    struct StaticPoller;
    impl GithubPollerClientPort for StaticPoller {
        fn fetch_pull_request(
            &self,
            repository: &str,
            pr_number: u64,
            _token: Option<&str>,
        ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
            Ok(GithubPullRequestSnapshot {
                url: format!("https://github.com/{repository}/pull/{pr_number}"),
                repository: repository.to_string(),
                pr_number,
                state: "open".to_string(),
                draft: false,
                merged: false,
                head_sha: "c".repeat(40),
                branch: Some("feature".to_string()),
                head_repository: Some(repository.to_string()),
                updated_at_ms: 1_500,
                ci_state: Some("s".to_string()),
                ci_state_unknown: false,
                head_ci_state: None,
                merge_state: Some("c".to_string()),
                merge_queue_enabled: false,
                queued_for_merge: false,
                merge_queue_failure: None,
            })
        }

        fn fetch_workflow_runs(
            &self,
            repository: &str,
            head_sha: &str,
            _token: Option<&str>,
        ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
            Ok(GithubWorkflowRunsSnapshot {
                repository: repository.to_string(),
                head_sha: head_sha.to_string(),
                revision: "wf-rev".to_string(),
                gap: None,
                runs: Vec::new(),
                observed_at_ms: 1_500,
            })
        }
    }

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_child_poll".to_string());
    let ws = WorkspaceId("ws_child_poll".to_string());
    let owner = SessionId("owner-poll".to_string());
    let child = SessionId("child-poll".to_string());
    let uid = lody_ports::UserId("u_child_poll".to_string());
    let pr_url = "https://github.com/org/repo/pull/11".to_string();
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let snapshot = |session_id: &SessionId, linked_pull_requests: Vec<SessionPullRequestLink>| {
        SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: session_id.clone(),
            root_session_id: session_id.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: lody_ports::SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests,
        }
    };
    engine
        .upsert_session_meta(&snapshot(
            &owner,
            vec![SessionPullRequestLink {
                url: pr_url.clone(),
                status: "open".to_string(),
            }],
        ))
        .unwrap();
    engine
        .upsert_session_meta(&snapshot(&child, Vec::new()))
        .unwrap();
    let mut parent_patch = BTreeMap::new();
    parent_patch.insert("parentSessionId".to_string(), json!(owner.0));
    DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &child.0, &parent_patch)
        .unwrap();

    let store = Arc::new(SqliteAutomationStore::new(
        SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
    ));
    let poller_store =
        Arc::new(SqlitePrPollerStore::open(temp.path().join("pr-poller.sqlite")).unwrap());
    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            automation_store: Arc::clone(&store) as Arc<dyn AutomationStorePort>,
            pr_poller_store: Arc::clone(&poller_store) as Arc<dyn PrPollerStorePort>,
            github_poller: Arc::new(StaticPoller),
            ..crate::test_support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    let now_mono = runtime.deps.clock.now_monotonic_ms().as_u64();
    *runtime.gh_token_cache.lock() = Some((now_mono, Some("synthetic-gh-token".to_string())));

    let targets = crate::collect_workspace_pr_poll_targets(&runtime, &ws).await;
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].session_id, owner);
    assert_eq!(
        targets[0].checkpoint_session_ids,
        vec![owner.clone(), child.clone()]
    );
    let summary = crate::pr_poller_runner::poll_github_targets(&runtime, &targets, 2_000)
        .await
        .unwrap();
    assert_eq!(summary.polled, 1);

    let scope = lody_ports::AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    for session_id in [&owner, &child] {
        let checkpoint = store
            .read_source_checkpoint(&scope, &pull_request_checkpoint_id(&session_id.0, &pr_url))
            .unwrap()
            .expect("member PR checkpoint");
        assert_eq!(checkpoint["data"]["status"], "open");
    }
    let child_fields = DataPlaneSyncPort::read_session_meta_fields_map(&*hub, &ws, &child.0)
        .unwrap()
        .expect("child fields");
    assert!(
        !child_fields
            .keys()
            .any(|field| field.starts_with("prLifecycle:"))
    );
    assert_eq!(child_fields.get("pullRequests"), Some(&json!([])));
    let owner_fields = DataPlaneSyncPort::read_session_meta_fields_map(&*hub, &ws, &owner.0)
        .unwrap()
        .expect("owner fields");
    assert!(
        owner_fields
            .keys()
            .any(|field| field.starts_with("prLifecycle:machine:"))
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn legacy_waiting_guard_keeps_stale_merge_blocked_across_retries() {
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_kernel::{
        DeliveryGuardOutcome, DeliveryGuardUnknownReason, delivery_checkpoint_id,
        pull_request_checkpoint_id,
    };
    use lody_ports::{AutomationReceiptPatch, AutomationReceiptState, AutomationStorePort};
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_legacy_retry".to_string());
    let ws = WorkspaceId("ws_legacy_retry".to_string());
    let sid = SessionId("legacy-retry".to_string());
    let uid = lody_ports::UserId("u_legacy_retry".to_string());
    let pr_url = "https://github.com/org/repo/pull/9".to_string();
    let head = "b".repeat(40);
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: lody_ports::SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![lody_ports::SessionPullRequestLink {
                url: pr_url.clone(),
                status: "open".to_string(),
            }],
        })
        .unwrap();
    let store = Arc::new(SqliteAutomationStore::new(
        SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
    ));
    let scope = lody_ports::AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .configure_session_settings(
            &scope,
            &sid,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true } }),
            1_000,
        )
        .unwrap();
    let rule = store
        .list_enabled_policy_rules(&scope, "auto-deliver")
        .unwrap()
        .into_iter()
        .next()
        .expect("auto-deliver rule");
    let pr_cp_id = pull_request_checkpoint_id(&sid.0, &pr_url);
    let write_pr_snapshot = |observed_at: i64| {
        store
            .write_source_checkpoint(
                &scope,
                &pr_cp_id,
                &json!({
                    "v": 1,
                    "revision": "rev_passed",
                    "observedAt": observed_at,
                    "data": {
                        "provider": "github",
                        "prUrl": pr_url,
                        "repoFullName": "org/repo",
                        "prNumber": 9,
                        "status": "open",
                        "headSha": head,
                        "checks": "passed",
                        "mergeability": "clean"
                    }
                }),
            )
            .unwrap();
    };
    write_pr_snapshot(100);
    store
        .write_source_checkpoint(
            &scope,
            &delivery_checkpoint_id(&sid.0),
            &json!({
                "v": 1,
                "revision": "legacy_merge",
                "observedAt": 101,
                "data": {
                    "epoch": 1,
                    "prUrl": pr_url,
                    "prUrls": [pr_url],
                    "mergeHeads": [head],
                    "lastStep": {
                        "eventId": "ev-legacy",
                        "step": "merge",
                        "prUrl": pr_url,
                        "headSha": head,
                        "mergeMethod": "auto"
                    }
                }
            }),
        )
        .unwrap();
    let event = json!({
        "id": "ev-legacy",
        "source": lody_kernel::DELIVERY_EVENT_SOURCE,
        "type": lody_kernel::DELIVERY_EVENT_TYPE,
        "version": 1,
        "subject": format!("session/{}", sid.0),
        "observedAt": 102,
        "scope": { "workspaceId": ws.0, "sessionId": sid.0 },
        "data": { "step": "merge" },
        "provenance": "command",
        "completeness": "observed",
        "correlationId": format!("auto-delivery/{}/1", sid.0),
        "depth": 0
    });
    let receipt = store
        .publish_delivery_step_receipt(&scope, &rule, &event, "merge", 102)
        .unwrap()
        .expect("delivery receipt");
    let update_receipt = |state: AutomationReceiptState, reason: &str, updated_at: i64| {
        store
            .update_receipt(
                &scope,
                &receipt.id,
                &AutomationReceiptPatch {
                    state,
                    reason: Some(reason.to_string()),
                    turn_id: receipt.turn_id.clone(),
                    attempts: receipt.attempts,
                    retry_at: Some(20_000),
                    now_ms: updated_at,
                },
            )
            .unwrap();
        store
            .get_receipt(&scope, &receipt.id)
            .unwrap()
            .expect("updated receipt")
    };

    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            automation_store: Arc::clone(&store) as Arc<dyn AutomationStorePort>,
            ..crate::test_support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    );
    let guard = |receipt: &lody_ports::AutomationReceiptRecord| {
        crate::delivery_runner::check_delivery_step_guard(&runtime, &scope, receipt)
            .unwrap()
            .unwrap()
    };
    let persisted_timestamp = || {
        store
            .read_source_checkpoint(&scope, &delivery_checkpoint_id(&sid.0))
            .unwrap()
            .expect("progress")
            .pointer("/data/lastStep/workspacePendingAt")
            .and_then(Value::as_i64)
    };

    let legacy_receipt = update_receipt(
        AutomationReceiptState::Waiting,
        lody_kernel::DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON,
        105,
    );
    assert_eq!(
        guard(&legacy_receipt),
        DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
    );
    assert_eq!(persisted_timestamp(), Some(105));

    // A newer legacy Waiting receipt timestamp wins over the older persisted progress timestamp.
    let newer_legacy_receipt = update_receipt(
        AutomationReceiptState::Waiting,
        lody_kernel::DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON,
        110,
    );
    assert_eq!(
        guard(&newer_legacy_receipt),
        DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
    );
    assert_eq!(persisted_timestamp(), Some(110));

    // Once dispatch replaces the receipt reason, the persisted timestamp still blocks a stale observation.
    let retried_receipt = update_receipt(
        AutomationReceiptState::Waiting,
        "guard:delivery_ci_pending",
        111,
    );
    write_pr_snapshot(106);
    assert_eq!(
        guard(&retried_receipt),
        DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
    );
    write_pr_snapshot(110);
    assert_eq!(
        guard(&retried_receipt),
        DeliveryGuardOutcome::Retry(DeliveryGuardUnknownReason::CiPending)
    );
    write_pr_snapshot(111);
    assert_eq!(guard(&retried_receipt), DeliveryGuardOutcome::Current);
    runtime.shutdown().await;
}

#[test]
fn current_workflow_links_require_an_open_or_draft_current_pr_per_repository() {
    use crate::automation_runner::current_workflow_pull_requests;
    use lody_ports::SessionPullRequestLink;

    let link = |url: &str, status: &str| SessionPullRequestLink {
        url: url.to_string(),
        status: status.to_string(),
    };
    let links = vec![
        link("https://github.com/org/repo/pull/1", "merged"),
        link("https://github.com/org/repo/pull/2", "open"),
        link("https://github.com/org/other/pull/3", "closed"),
    ];
    let current: Vec<_> = current_workflow_pull_requests(&links)
        .into_iter()
        .map(|link| link.url.as_str())
        .collect();
    assert_eq!(current, vec!["https://github.com/org/repo/pull/2"]);

    let terminal_current = vec![
        link("https://github.com/org/repo/pull/2", "open"),
        link("https://github.com/org/repo/pull/1", "merged"),
    ];
    assert!(
        current_workflow_pull_requests(&terminal_current).is_empty(),
        "a terminal replacement for the same repository supersedes old open associations"
    );

    let multi_host = vec![
        link("https://ghe.example.com/org/repo/pull/1", "open"),
        link("https://ghe.example.com/org/repo/pull/2", "merged"),
        link(
            "https://gitlab.example.com/org/repo/-/merge_requests/3",
            "open",
        ),
        link("https://github.com/org/repo/pull/4", "open"),
    ];
    let multi_current: Vec<_> = current_workflow_pull_requests(&multi_host)
        .into_iter()
        .map(|link| link.url.as_str())
        .collect();
    assert_eq!(
        multi_current,
        vec![
            "https://gitlab.example.com/org/repo/-/merge_requests/3",
            "https://github.com/org/repo/pull/4",
        ]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disabling_auto_deliver_withdraws_queued_message_via_cancelling() {
    use lody_app::TurnId;
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_kernel::delivery_checkpoint_id;
    use lody_ports::{
        AutomationReceiptPatch, AutomationReceiptState, AutomationStorePort, LoroSessionDocMutation,
    };
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_disable_withdraw".to_string());
    let ws = WorkspaceId("ws_disable_withdraw".to_string());
    let sid = SessionId("disable-withdraw".to_string());
    let uid = lody_ports::UserId("u_disable_withdraw".to_string());
    let turn_id = TurnId("u-delivery-queued-1".to_string());

    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: lody_ports::SessionRunStatus::Running,
            queue_paused: false,
            queued_count: 1,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();

    let store = Arc::new(SqliteAutomationStore::new(
        SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
    ));
    let scope = lody_ports::AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .configure_session_settings(
            &scope,
            &sid,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true } }),
            1_000,
        )
        .unwrap();
    let rule = store
        .list_enabled_policy_rules(&scope, "auto-deliver")
        .unwrap()
        .into_iter()
        .next()
        .expect("auto-deliver rule");
    let event_id = "ev-queued-delivery";
    store
        .write_source_checkpoint(
            &scope,
            &delivery_checkpoint_id(&sid.0),
            &json!({
                "v": 1,
                "revision": "rev_queued",
                "observedAt": 1_000,
                "data": {
                    "epoch": 1,
                    "lastStep": {
                        "eventId": event_id,
                        "step": "fix_ci",
                    }
                }
            }),
        )
        .unwrap();
    let event = json!({
        "id": event_id,
        "source": lody_kernel::DELIVERY_EVENT_SOURCE,
        "type": lody_kernel::DELIVERY_EVENT_TYPE,
        "version": 1,
        "subject": format!("session/{}", sid.0),
        "observedAt": 1_000,
        "scope": { "workspaceId": ws.0, "sessionId": sid.0 },
        "data": { "step": "fix_ci" },
        "provenance": "command",
        "completeness": "observed",
        "correlationId": format!("auto-delivery/{}/1", sid.0),
        "depth": 0
    });
    let receipt = store
        .publish_delivery_step_receipt(&scope, &rule, &event, "fix ci", 1_000)
        .unwrap()
        .expect("delivery receipt");
    store
        .update_receipt(
            &scope,
            &receipt.id,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Queued,
                reason: Some("queued_in_session".to_string()),
                turn_id: Some(turn_id.clone()),
                attempts: 1,
                retry_at: Some(20_000),
                now_ms: 1_100,
            },
        )
        .unwrap();

    DataPlaneSyncPort::mutate_loro_session_doc(
        &*hub,
        &ws,
        &sid.0,
        false,
        &LoroSessionDocMutation::EnqueueMqMessage {
            item: json!({
                "userTurnId": turn_id.0,
                "operationId": receipt.id,
                "task": "fix ci",
                "userId": uid.0,
            }),
        },
    )
    .unwrap()
    .expect("enqueue mq message");

    let probe_before = engine
        .probe_session_doc_automation_turn(&ws, &sid, &receipt.id, &turn_id)
        .unwrap()
        .expect("probe before");
    assert!(probe_before.in_message_queue);

    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            automation_store: Arc::clone(&store) as Arc<dyn AutomationStorePort>,
            ..crate::test_support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    crate::delivery_runner::configure_session_settings_with_delivery(
        &runtime,
        scope.clone(),
        sid.clone(),
        uid.clone(),
        json!({ "autoDeliver": false }),
        2_000,
    )
    .await
    .unwrap();

    let after_disable = store
        .get_receipt(&scope, &receipt.id)
        .unwrap()
        .expect("receipt after disable");
    assert_eq!(
        after_disable.state,
        AutomationReceiptState::Cancelling,
        "queued receipt must enter Cancelling so drive_cancelling_receipt withdraws the MQ item"
    );
    assert_eq!(after_disable.retry_at, Some(2_000));

    crate::automation_dispatch::dispatch_actionable_receipts(&runtime, &scope, 2_000)
        .await
        .unwrap();

    let after_dispatch = store
        .get_receipt(&scope, &receipt.id)
        .unwrap()
        .expect("receipt after dispatch");
    assert_eq!(after_dispatch.state, AutomationReceiptState::Cancelled);

    let probe_after = engine
        .probe_session_doc_automation_turn(&ws, &sid, &receipt.id, &turn_id)
        .unwrap()
        .expect("probe after");
    assert!(
        !probe_after.in_message_queue,
        "queued delivery message must be withdrawn from the session MQ"
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gitlab_create_pr_resolves_provider_and_retune_cancels_disallowed_unsent_step() {
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_kernel::{delivery_checkpoint_id, pull_request_checkpoint_id};
    use lody_ports::{AutomationReceiptState, AutomationStorePort, SessionPullRequestLink};
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_gl_delivery".to_string());
    let ws = WorkspaceId("ws_gl_delivery".to_string());
    let sid = SessionId("gl-delivery".to_string());
    let uid = lody_ports::UserId("u_gl_delivery".to_string());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            root_session_id: sid.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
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
    let mut patch = BTreeMap::new();
    patch.insert(
        "project".to_string(),
        json!({
            "kind": "gitlab",
            "branch": "main",
            "remoteRepo": {
                "provider": "gitlab",
                "baseUrl": "https://gitlab.com",
                "repoPath": "team/app"
            }
        }),
    );
    DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &sid.0, &patch).unwrap();

    let store = Arc::new(SqliteAutomationStore::new(
        SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
    ));
    let scope = lody_ports::AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    store
        .configure_session_settings(
            &scope,
            &sid,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true } }),
            1_000,
        )
        .unwrap();
    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            automation_store: Arc::clone(&store) as Arc<dyn AutomationStorePort>,
            ..crate::test_support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_000)
        .await
        .unwrap();
    let receipts = store.actionable_receipts(&scope, i64::MAX, 16).unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].event["data"]["provider"], "gitlab");
    let prompt = receipts[0].intent["action"]["parameters"]["input"]["resumeText"]
        .as_str()
        .unwrap_or("");
    assert!(prompt.contains("for this merge request."));
    assert!(prompt.contains("After the MR exists"));

    // Retune: turning off fixCi cancels an unsent fix_ci step and rolls back fixHeads.
    let sid2 = SessionId("gl-retune".to_string());
    let mr_url = "https://gitlab.com/team/app/-/merge_requests/11".to_string();
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: sid2.clone(),
            root_session_id: sid2.clone(),
            owner_user_id: uid.clone(),
            owner_machine_id: mid.clone(),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: lody_ports::SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: vec![SessionPullRequestLink {
                url: mr_url.clone(),
                status: "open".to_string(),
            }],
        })
        .unwrap();
    store
        .configure_session_settings(
            &scope,
            &sid2,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true } }),
            1_000,
        )
        .unwrap();
    store
        .write_source_checkpoint(
            &scope,
            &pull_request_checkpoint_id(&sid2.0, &mr_url),
            &json!({
                "revision": "rev1",
                "observedAt": 1_500,
                "data": {
                    "provider": "gitlab",
                    "prUrl": mr_url,
                    "repoFullName": "team/app",
                    "prNumber": 11,
                    "status": "open",
                    "headSha": "a".repeat(40),
                    "checks": "failed",
                    "mergeability": "clean"
                }
            }),
        )
        .unwrap();
    crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_100)
        .await
        .unwrap();
    let fix_receipt = store
        .actionable_receipts(&scope, i64::MAX, 16)
        .unwrap()
        .into_iter()
        .find(|r| r.session_id.as_ref() == Some(&sid2))
        .expect("fix_ci receipt");
    crate::delivery_runner::configure_session_settings_with_delivery(
        &runtime,
        scope.clone(),
        sid2.clone(),
        uid,
        json!({ "autoDeliver": { "fixCi": false, "resolveConflicts": true, "merge": true } }),
        2_200,
    )
    .await
    .unwrap();
    let after = store.get_receipt(&scope, &fix_receipt.id).unwrap().unwrap();
    assert_eq!(after.state, AutomationReceiptState::Cancelled);
    let progress = store
        .read_source_checkpoint(&scope, &delivery_checkpoint_id(&sid2.0))
        .unwrap()
        .expect("progress");
    assert!(progress["data"].get("lastStep").is_none());
    assert_eq!(progress["data"]["fixHeads"], json!([]));
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn project_group_create_pr_uses_members_and_queued_retune_waits_for_confirmed_cancel() {
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_kernel::{delivery_checkpoint_id, pull_request_checkpoint_id};
    use lody_ports::{
        AutomationReceiptPatch, AutomationReceiptState, AutomationStorePort, SessionPullRequestLink,
    };
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};

    let temp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_pg_retune".to_string());
    let ws = WorkspaceId("ws_pg_retune".to_string());
    let uid = lody_ports::UserId("u_pg_retune".to_string());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let store = Arc::new(SqliteAutomationStore::new(
        SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
    ));
    let scope = lody_ports::AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    let make_meta = |sid: &SessionId, links: Vec<SessionPullRequestLink>| SessionMetaSnapshot {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        root_session_id: sid.clone(),
        owner_user_id: uid.clone(),
        owner_machine_id: mid.clone(),
        deleted: false,
        local_project_id: None,
        base_branch: None,
        title: None,
        status: lody_ports::SessionRunStatus::Idle,
        queue_paused: false,
        queued_count: 0,
        agent_config_id: None,
        agent_config_fingerprint: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        linked_pull_requests: links,
    };
    let history_turns: Arc<
        parking_lot::Mutex<BTreeMap<SessionId, Vec<lody_ports::HistoryTurnRecord>>>,
    > = Arc::new(parking_lot::Mutex::new(BTreeMap::new()));
    struct MapHistory(
        Arc<parking_lot::Mutex<BTreeMap<SessionId, Vec<lody_ports::HistoryTurnRecord>>>>,
    );
    impl lody_ports::HistoryPort for MapHistory {
        fn backend_name(&self) -> &'static str {
            "map"
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
            rec: &lody_ports::HistoryTurnRecord,
        ) -> lody_app::PortResult<()> {
            self.0
                .lock()
                .entry(sid.clone())
                .or_default()
                .push(rec.clone());
            Ok(())
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
        ) -> lody_app::PortResult<Vec<lody_ports::HistoryTurnRecord>> {
            Ok(self.0.lock().get(sid).cloned().unwrap_or_default())
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &lody_ports::TurnId,
        ) -> lody_app::PortResult<bool> {
            Ok(true)
        }
    }
    let runtime = crate::DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            default_cwd: temp.path().to_path_buf(),
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::new(MapHistory(Arc::clone(&history_turns))),
            automation_store: Arc::clone(&store) as Arc<dyn AutomationStorePort>,
            ..crate::test_support::noop_deps(mid.clone())
        },
        Duration::from_millis(50),
    )
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    // 1. All-GitLab project group with compatibility `project.kind = "local"`.
    let sid_gl = SessionId("pg-gl".to_string());
    engine
        .upsert_session_meta(&make_meta(&sid_gl, Vec::new()))
        .unwrap();
    DataPlaneSyncPort::update_loro_session_meta_fields(
        &*hub,
        &ws,
        &sid_gl.0,
        &BTreeMap::from([
            ("project".to_string(), json!({ "kind": "local", "localProjectId": "svc" })),
            (
                "projectRun".to_string(),
                json!({
                    "members": {
                        "svc": {
                            "o": 0,
                            "access": "worktree",
                            "src": { "kind": "local", "localProjectId": "svc" },
                            "remoteRepo": { "provider": "gitlab", "baseUrl": "https://gitlab.example.com", "repoPath": "team/svc" }
                        }
                    }
                }),
            ),
        ]),
    )
    .unwrap();
    store
        .configure_session_settings(
            &scope,
            &sid_gl,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true } }),
            1_000,
        )
        .unwrap();

    // 2. Mixed GitHub + GitLab project group resolves to "other" (no `gh`).
    let sid_mix = SessionId("pg-mix".to_string());
    engine
        .upsert_session_meta(&make_meta(&sid_mix, Vec::new()))
        .unwrap();
    DataPlaneSyncPort::update_loro_session_meta_fields(
        &*hub,
        &ws,
        &sid_mix.0,
        &BTreeMap::from([
            ("project".to_string(), json!({ "kind": "github", "repoFullName": "acme/web" })),
            (
                "projectRun".to_string(),
                json!({
                    "members": {
                        "web": { "o": 0, "access": "worktree", "src": { "kind": "github", "repoFullName": "acme/web" } },
                        "svc": {
                            "o": 1,
                            "access": "worktree",
                            "src": { "kind": "local", "localProjectId": "svc" },
                            "remoteRepo": { "provider": "gitlab", "baseUrl": "https://gitlab.example.com", "repoPath": "team/svc" }
                        }
                    }
                }),
            ),
        ]),
    )
    .unwrap();
    store
        .configure_session_settings(
            &scope,
            &sid_mix,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true } }),
            1_000,
        )
        .unwrap();

    // 3. Retuning a Queued merge step waits for confirmed withdrawal before rolling back mergeHeads.
    let sid_q = SessionId("q-retune".to_string());
    let pr_url = "https://github.com/acme/web/pull/55".to_string();
    let head = "c".repeat(40);
    engine
        .upsert_session_meta(&make_meta(
            &sid_q,
            vec![SessionPullRequestLink {
                url: pr_url.clone(),
                status: "open".to_string(),
            }],
        ))
        .unwrap();
    store
        .configure_session_settings(
            &scope,
            &sid_q,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true, "mergeMethod": "squash" } }),
            1_000,
        )
        .unwrap();
    store
        .write_source_checkpoint(
            &scope,
            &pull_request_checkpoint_id(&sid_q.0, &pr_url),
            &json!({
                "revision": "rev1",
                "observedAt": 1_500,
                "data": {
                    "provider": "github",
                    "prUrl": pr_url,
                    "repoFullName": "acme/web",
                    "prNumber": 55,
                    "status": "open",
                    "headSha": head,
                    "checks": "passed",
                    "mergeability": "clean"
                }
            }),
        )
        .unwrap();

    crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_000)
        .await
        .unwrap();
    let receipts = store.actionable_receipts(&scope, i64::MAX, 16).unwrap();
    let gl_r = receipts
        .iter()
        .find(|r| r.session_id.as_ref() == Some(&sid_gl))
        .expect("gl receipt");
    assert_eq!(gl_r.event["data"]["provider"], "gitlab");
    assert!(
        gl_r.intent["action"]["parameters"]["input"]["resumeText"]
            .as_str()
            .unwrap_or("")
            .contains("for this merge request.")
    );
    let mix_r = receipts
        .iter()
        .find(|r| r.session_id.as_ref() == Some(&sid_mix))
        .expect("mix receipt");
    assert_eq!(mix_r.event["data"]["provider"], "other");
    assert!(
        !mix_r.intent["action"]["parameters"]["input"]["resumeText"]
            .as_str()
            .unwrap_or("")
            .contains("`gh`")
    );

    let q_r = receipts
        .iter()
        .find(|r| r.session_id.as_ref() == Some(&sid_q))
        .expect("queued merge receipt");
    store
        .update_receipt_if_state(
            &scope,
            &q_r.id,
            q_r.state,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Queued,
                reason: None,
                turn_id: None,
                attempts: q_r.attempts,
                retry_at: None,
                now_ms: 2_050,
            },
        )
        .unwrap();
    crate::delivery_runner::configure_session_settings_with_delivery(
        &runtime,
        scope.clone(),
        sid_q.clone(),
        uid.clone(),
        json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true, "mergeMethod": "rebase" } }),
        2_100,
    )
    .await
    .unwrap();
    let cancelling = store.get_receipt(&scope, &q_r.id).unwrap().unwrap();
    assert_eq!(cancelling.state, AutomationReceiptState::Cancelling);
    let progress_waiting = store
        .read_source_checkpoint(&scope, &delivery_checkpoint_id(&sid_q.0))
        .unwrap()
        .expect("progress waiting");
    assert!(progress_waiting["data"].get("lastStep").is_some());
    assert_eq!(
        progress_waiting["data"]["prAttempts"][&pr_url]["mergeHeads"],
        json!([head])
    );

    // Drive the real cancellation driver for a Queued receipt with no turn_id (confirmed pre-execution withdrawal).
    crate::automation_dispatch::drive_cancelling_receipt(
        &runtime,
        &scope,
        &cancelling,
        &sid_q,
        2_150,
    )
    .await
    .unwrap();
    let withdrawn = store.get_receipt(&scope, &q_r.id).unwrap().unwrap();
    assert_eq!(withdrawn.state, AutomationReceiptState::Cancelled);
    assert_eq!(
        withdrawn.reason.as_deref(),
        Some(crate::delivery_runner::DELIVERY_RETUNE_WITHDRAWN_REASON)
    );
    crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_200)
        .await
        .unwrap();
    let progress_after = store
        .read_source_checkpoint(&scope, &delivery_checkpoint_id(&sid_q.0))
        .unwrap()
        .expect("progress after");
    assert_eq!(progress_after["data"]["retuneSeq"], json!(1));
    assert_eq!(
        progress_after["data"]["lastStep"]["mergeMethod"],
        json!("rebase")
    );
    assert_eq!(
        progress_after["data"]["prAttempts"][&pr_url]["mergeHeads"],
        json!([head])
    );

    // 4. If a Queued merge step already executed and settled during retune, no duplicate is issued.
    let sid_qs = SessionId("q-retune-settled".to_string());
    let pr_url_s = "https://github.com/acme/web/pull/56".to_string();
    engine
        .upsert_session_meta(&make_meta(
            &sid_qs,
            vec![SessionPullRequestLink {
                url: pr_url_s.clone(),
                status: "open".to_string(),
            }],
        ))
        .unwrap();
    store
        .configure_session_settings(
            &scope,
            &sid_qs,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true, "mergeMethod": "squash" } }),
            1_000,
        )
        .unwrap();
    store
        .write_source_checkpoint(
            &scope,
            &pull_request_checkpoint_id(&sid_qs.0, &pr_url_s),
            &json!({
                "revision": "rev1",
                "observedAt": 1_500,
                "data": {
                    "provider": "github",
                    "prUrl": pr_url_s,
                    "repoFullName": "acme/web",
                    "prNumber": 56,
                    "status": "open",
                    "headSha": head,
                    "checks": "passed",
                    "mergeability": "clean"
                }
            }),
        )
        .unwrap();
    crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_300)
        .await
        .unwrap();
    let qs_r = store
        .actionable_receipts(&scope, i64::MAX, 16)
        .unwrap()
        .into_iter()
        .find(|r| r.session_id.as_ref() == Some(&sid_qs))
        .expect("qs receipt");
    store
        .update_receipt_if_state(
            &scope,
            &qs_r.id,
            qs_r.state,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Queued,
                reason: None,
                turn_id: None,
                attempts: qs_r.attempts,
                retry_at: None,
                now_ms: 2_350,
            },
        )
        .unwrap();
    crate::delivery_runner::configure_session_settings_with_delivery(
        &runtime,
        scope.clone(),
        sid_qs.clone(),
        uid.clone(),
        json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true, "mergeMethod": "rebase" } }),
        2_400,
    )
    .await
    .unwrap();
    store
        .update_receipt_if_state(
            &scope,
            &qs_r.id,
            AutomationReceiptState::Cancelling,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Settled,
                reason: None,
                turn_id: None,
                attempts: qs_r.attempts,
                retry_at: None,
                now_ms: 2_450,
            },
        )
        .unwrap();
    store
        .write_source_checkpoint(
            &scope,
            &pull_request_checkpoint_id(&sid_qs.0, &pr_url_s),
            &json!({
                "revision": "rev2",
                "observedAt": 2_500,
                "data": {
                    "provider": "github",
                    "prUrl": pr_url_s,
                    "repoFullName": "acme/web",
                    "prNumber": 56,
                    "status": "open",
                    "headSha": head,
                    "checks": "passed",
                    "mergeability": "clean"
                }
            }),
        )
        .unwrap();
    crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_550)
        .await
        .unwrap();
    let qs_progress = store
        .read_source_checkpoint(&scope, &delivery_checkpoint_id(&sid_qs.0))
        .unwrap()
        .expect("qs progress");
    assert_eq!(
        qs_progress["data"]["lastStep"]["eventId"],
        json!(qs_r.event["id"])
    );
    assert_eq!(
        qs_progress["data"]["prAttempts"][&pr_url_s]["mergeHeads"],
        json!([head])
    );

    // 5. If an executing turn started and was canceled mid-flight during retune, do NOT roll back mergeHeads.
    let sid_qc = SessionId("q-retune-canceled".to_string());
    let pr_url_c = "https://github.com/acme/web/pull/57".to_string();
    let canceled_turn_id = lody_ports::TurnId("turn-canceled-1".to_string());
    engine
        .upsert_session_meta(&make_meta(
            &sid_qc,
            vec![SessionPullRequestLink {
                url: pr_url_c.clone(),
                status: "open".to_string(),
            }],
        ))
        .unwrap();
    store
        .configure_session_settings(
            &scope,
            &sid_qc,
            &uid,
            &json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true, "mergeMethod": "squash" } }),
            1_000,
        )
        .unwrap();
    store
        .write_source_checkpoint(
            &scope,
            &pull_request_checkpoint_id(&sid_qc.0, &pr_url_c),
            &json!({
                "revision": "rev1",
                "observedAt": 1_500,
                "data": {
                    "provider": "github",
                    "prUrl": pr_url_c,
                    "repoFullName": "acme/web",
                    "prNumber": 57,
                    "status": "open",
                    "headSha": head,
                    "checks": "passed",
                    "mergeability": "clean"
                }
            }),
        )
        .unwrap();
    crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_600)
        .await
        .unwrap();
    let qc_r = store
        .actionable_receipts(&scope, i64::MAX, 16)
        .unwrap()
        .into_iter()
        .find(|r| r.session_id.as_ref() == Some(&sid_qc))
        .expect("qc receipt");
    history_turns.lock().insert(
        sid_qc.clone(),
        vec![lody_ports::HistoryTurnRecord {
            turn_id: canceled_turn_id.clone(),
            author_user_id: Some(uid.clone()),
            user_prompt: "merge".to_string(),
            assistant_blocks: Vec::new(),
            outcome: Some(lody_ports::TurnTerminalOutcome::Canceled),
        }],
    );
    store
        .update_receipt_if_state(
            &scope,
            &qc_r.id,
            qc_r.state,
            &AutomationReceiptPatch {
                state: AutomationReceiptState::Queued,
                reason: None,
                turn_id: Some(canceled_turn_id),
                attempts: qc_r.attempts,
                retry_at: None,
                now_ms: 2_650,
            },
        )
        .unwrap();
    let uid_c = uid;
    crate::delivery_runner::configure_session_settings_with_delivery(
        &runtime,
        scope.clone(),
        sid_qc.clone(),
        uid_c,
        json!({ "autoDeliver": { "fixCi": true, "resolveConflicts": true, "merge": true, "mergeMethod": "rebase" } }),
        2_700,
    )
    .await
    .unwrap();
    let qc_cancelling = store.get_receipt(&scope, &qc_r.id).unwrap().unwrap();
    assert_eq!(qc_cancelling.state, AutomationReceiptState::Cancelling);
    crate::automation_dispatch::drive_cancelling_receipt(
        &runtime,
        &scope,
        &qc_cancelling,
        &sid_qc,
        2_750,
    )
    .await
    .unwrap();
    let qc_after = store.get_receipt(&scope, &qc_r.id).unwrap().unwrap();
    assert_eq!(qc_after.state, AutomationReceiptState::Cancelled);
    assert_eq!(
        qc_after.reason.as_deref(),
        Some(crate::delivery_runner::DELIVERY_RETUNE_PENDING_CANCEL_REASON)
    );
    crate::delivery_runner::advance_workspace_delivery(&runtime, &ws, 2_800)
        .await
        .unwrap();
    let qc_progress = store
        .read_source_checkpoint(&scope, &delivery_checkpoint_id(&sid_qc.0))
        .unwrap()
        .expect("qc progress");
    assert_eq!(
        qc_progress["data"]["lastStep"]["eventId"],
        json!(qc_r.event["id"])
    );
    assert!(qc_progress["data"].get("retuneSeq").is_none());
    assert_eq!(
        qc_progress["data"]["prAttempts"][&pr_url_c]["mergeHeads"],
        json!([head])
    );
    runtime.shutdown().await;
}
