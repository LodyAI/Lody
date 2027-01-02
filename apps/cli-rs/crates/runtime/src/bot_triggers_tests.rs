#![forbid(unsafe_code)]

use super::*;
use crate::bot_catalog::write_verified_workspace_bot;
use crate::bot_trigger_github::{GithubFetchFuture, GithubFetchOutcome};
use crate::test_support::noop_deps;
use lody_engine::LoroEngineHub;
use lody_ports::{
    BotKind, BotVisibility, ClockPort, EpochMs, MachineId, MonotonicMs, UserId,
    derive_primary_bot_id,
};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

struct ManualClock(AtomicI64);
impl ManualClock {
    fn new(ms: i64) -> Self {
        Self(AtomicI64::new(ms))
    }
    fn set(&self, ms: i64) {
        self.0.store(ms, Ordering::SeqCst);
    }
}
impl ClockPort for ManualClock {
    fn now_epoch_ms(&self) -> EpochMs {
        EpochMs(u64::try_from(self.0.load(Ordering::SeqCst).max(0)).unwrap_or(0))
    }
    fn now_monotonic_ms(&self) -> MonotonicMs {
        MonotonicMs(u64::try_from(self.0.load(Ordering::SeqCst).max(0)).unwrap_or(0))
    }
    fn now_iso_utc(&self) -> String {
        format_iso_utc_millis_u64(u64::try_from(self.0.load(Ordering::SeqCst).max(0)).unwrap_or(0))
    }
}

#[derive(Default)]
struct InMemoryBotTriggerStore {
    triggers: Mutex<HashMap<String, StoredBotTriggerRow>>,
    turns: Mutex<HashMap<String, StoredBotTriggerTurnRow>>,
    contexts: Mutex<HashMap<(String, String), StoredBotTriggerContextRow>>,
}

impl BotTriggerStorePort for InMemoryBotTriggerStore {
    fn list_triggers(&self, _: &BotTriggerStoreScope) -> PortResult<Vec<StoredBotTriggerRow>> {
        let mut rows: Vec<_> = self.triggers.lock().values().cloned().collect();
        rows.sort_by_key(|r| r.created_at);
        Ok(rows)
    }
    fn get_trigger(
        &self,
        _: &BotTriggerStoreScope,
        id: &str,
    ) -> PortResult<Option<StoredBotTriggerRow>> {
        Ok(self.triggers.lock().get(id).cloned())
    }
    fn upsert_trigger(
        &self,
        _: &BotTriggerStoreScope,
        row: &StoredBotTriggerRow,
    ) -> PortResult<()> {
        self.triggers.lock().insert(row.id.clone(), row.clone());
        Ok(())
    }
    fn delete_trigger(&self, _: &BotTriggerStoreScope, id: &str) -> PortResult<Vec<String>> {
        self.triggers.lock().remove(id);
        self.turns.lock().retain(|_, v| v.trigger_id != id);
        let mut ctxs = self.contexts.lock();
        let removed: Vec<String> = ctxs
            .iter()
            .filter(|((tid, _), _)| tid == id)
            .map(|(_, v)| v.context_session_id.clone())
            .collect();
        ctxs.retain(|(tid, _), _| tid != id);
        Ok(removed)
    }
    fn list_due_poll_triggers(
        &self,
        _: &BotTriggerStoreScope,
        now_ms: i64,
    ) -> PortResult<Vec<StoredBotTriggerRow>> {
        Ok(self
            .triggers
            .lock()
            .values()
            .filter(|r| r.enabled && r.next_poll_at > 0 && r.next_poll_at <= now_ms)
            .cloned()
            .collect())
    }
    fn list_due_coalesce_triggers(
        &self,
        _: &BotTriggerStoreScope,
        now_ms: i64,
    ) -> PortResult<Vec<StoredBotTriggerRow>> {
        Ok(self
            .triggers
            .lock()
            .values()
            .filter(|r| r.enabled && r.coalesce_due_at > 0 && r.coalesce_due_at <= now_ms)
            .cloned()
            .collect())
    }
    fn next_due_deadline_ms(&self, _: &BotTriggerStoreScope) -> PortResult<Option<i64>> {
        let guard = self.triggers.lock();
        Ok(guard
            .values()
            .filter(|r| r.enabled)
            .flat_map(|r| [r.next_poll_at, r.coalesce_due_at])
            .filter(|v| *v > 0)
            .min())
    }
    fn active_subject_keys(
        &self,
        _: &BotTriggerStoreScope,
        trigger_id: &str,
        default_key: &str,
    ) -> PortResult<Vec<String>> {
        Ok(self
            .turns
            .lock()
            .values()
            .filter(|t| t.trigger_id == trigger_id && t.settled_at.is_none())
            .map(|t| {
                t.subject_key
                    .clone()
                    .unwrap_or_else(|| default_key.to_string())
            })
            .collect())
    }
    fn get_trigger_context(
        &self,
        _: &BotTriggerStoreScope,
        trigger_id: &str,
        subject_key: &str,
    ) -> PortResult<Option<StoredBotTriggerContextRow>> {
        Ok(self
            .contexts
            .lock()
            .get(&(trigger_id.to_string(), subject_key.to_string()))
            .cloned())
    }
    fn upsert_trigger_context(
        &self,
        _: &BotTriggerStoreScope,
        row: &StoredBotTriggerContextRow,
    ) -> PortResult<()> {
        self.contexts.lock().insert(
            (row.trigger_id.clone(), row.subject_key.clone()),
            row.clone(),
        );
        Ok(())
    }
    fn increment_trigger_context_turn(
        &self,
        _: &BotTriggerStoreScope,
        trigger_id: &str,
        subject_key: &str,
        now_ms: i64,
    ) -> PortResult<()> {
        if let Some(c) = self
            .contexts
            .lock()
            .get_mut(&(trigger_id.to_string(), subject_key.to_string()))
        {
            c.turn_count += 1;
            c.last_used_at = now_ms;
        }
        Ok(())
    }
    fn prune_excess_idle_contexts(
        &self,
        _: &BotTriggerStoreScope,
        _: &str,
        _: &str,
        _: usize,
    ) -> PortResult<Vec<String>> {
        Ok(Vec::new())
    }
    fn insert_trigger_turn(
        &self,
        _: &BotTriggerStoreScope,
        row: &StoredBotTriggerTurnRow,
    ) -> PortResult<()> {
        self.turns
            .lock()
            .insert(row.user_turn_id.clone(), row.clone());
        Ok(())
    }
    fn delete_trigger_turn(&self, _: &BotTriggerStoreScope, tid: &str) -> PortResult<()> {
        self.turns.lock().remove(tid);
        Ok(())
    }
    fn get_trigger_turn(
        &self,
        _: &BotTriggerStoreScope,
        tid: &str,
        sid: &str,
    ) -> PortResult<Option<StoredBotTriggerTurnRow>> {
        Ok(self
            .turns
            .lock()
            .get(tid)
            .filter(|r| r.bot_session_id == sid)
            .cloned())
    }
    fn claim_turn_settlement(
        &self,
        _: &BotTriggerStoreScope,
        tid: &str,
        sid: &str,
        now_ms: i64,
    ) -> PortResult<Option<StoredBotTriggerTurnRow>> {
        let mut guard = self.turns.lock();
        let Some(row) = guard.get_mut(tid) else {
            return Ok(None);
        };
        if row.bot_session_id != sid || row.settled_at.is_some() || row.primary_session_id.is_none()
        {
            return Ok(None);
        }
        row.settled_at = Some(now_ms);
        Ok(Some(row.clone()))
    }
    fn try_reserve_delegation_budget(
        &self,
        _: &BotTriggerStoreScope,
        tid: &str,
        sid: &str,
        requested: i64,
        max_children: i64,
    ) -> PortResult<(bool, i64)> {
        let mut guard = self.turns.lock();
        let Some(row) = guard.get_mut(tid).filter(|r| r.bot_session_id == sid) else {
            return Ok((requested <= max_children, 0));
        };
        let prev = row.dispatched_children;
        if prev + requested > max_children {
            return Ok((false, prev));
        }
        row.dispatched_children += requested;
        Ok((true, prev))
    }
    fn erase_workspace_store(&self, _: &BotTriggerStoreScope) -> PortResult<()> {
        self.triggers.lock().clear();
        self.turns.lock().clear();
        self.contexts.lock().clear();
        Ok(())
    }
}

struct StubGithubFetcher {
    calls: AtomicUsize,
    payload: Value,
}
impl BotTriggerGithubFetcher for StubGithubFetcher {
    fn fetch_json(
        &self,
        _token: &str,
        _path: &str,
        etag: Option<&str>,
        _now_ms: i64,
    ) -> GithubFetchFuture {
        let n = self.calls.fetch_add(1, Ordering::SeqCst);
        let payload = self.payload.clone();
        let is_etag_match = etag == Some("W/\"v1\"");
        Box::pin(async move {
            if is_etag_match && n > 0 {
                return Ok(GithubFetchOutcome::NotModified);
            }
            Ok(GithubFetchOutcome::Data {
                data: payload,
                etag: Some("W/\"v1\"".to_string()),
            })
        })
    }
}

fn seed_primary_bot(
    hub: &Arc<LoroEngineHub>,
    ws: &WorkspaceId,
    mid: &str,
    owner: &str,
    sid: &str,
) -> String {
    let bot_id = derive_primary_bot_id(&ws.0, owner);
    let bot = WorkspaceBot {
        v: 1,
        id: bot_id.clone(),
        kind: BotKind::Primary,
        owner_user_id: owner.to_string(),
        visibility: BotVisibility::Workspace,
        name: "Alice Bot".to_string(),
        description: None,
        avatar_rev: None,
        active_session_id: sid.to_string(),
        machine_id: mid.to_string(),
        agent_config_id: Some("sorbet-1".to_string()),
        run_config: None,
        memory: None,
        mcp_server_ids: None,
        skill_names: None,
        is_archived: None,
        created_at: 1000,
        updated_at: 1000,
        revision: 1,
    };
    write_verified_workspace_bot(hub.as_ref(), ws, &bot).expect("write bot");
    let mut meta = BTreeMap::new();
    meta.insert("id".to_string(), json!(sid));
    meta.insert("machineId".to_string(), json!(mid));
    meta.insert("userId".to_string(), json!(owner));
    meta.insert("cliType".to_string(), json!("builtin"));
    meta.insert("agentType".to_string(), json!("sorbet"));
    meta.insert("historyBackend".to_string(), json!("roost"));
    meta.insert(
        "bot".to_string(),
        create_session_bot_marker(Some(&bot_id), None, None, None, None),
    );
    hub.create_loro_session_meta_if_absent(ws, sid, &meta)
        .expect("create meta");
    bot_id
}

#[tokio::test]
async fn schedule_trigger_dedup_settlement_receipt_budget_and_propose_isolation() {
    let clock = Arc::new(ManualClock::new(1_767_312_000_000)); // 2026-01-02T00:00:00.000Z
    let mid = MachineId("m-trig".to_string());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let ws = WorkspaceId("ws-trig".to_string());
    let primary_sid = SessionId("s-primary".to_string());
    seed_primary_bot(&hub, &ws, &mid.0, "alice", &primary_sid.0);

    let store = Arc::new(InMemoryBotTriggerStore::default());
    let mut deps = noop_deps(mid.clone());
    deps.clock = Arc::clone(&clock) as Arc<dyn ClockPort>;
    let runtime = DaemonRuntime::new(deps)
        .with_bot_trigger_store(Arc::clone(&store) as Arc<dyn BotTriggerStorePort>)
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    let owner_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: primary_sid.clone(),
        machine_id: mid.clone(),
        account_id: Some(UserId("alice".to_string())),
    };
    let stranger_caller = VerifiedPrincipal::ConnectedMember {
        profile_id: lody_ports::ProfileId("p-bob".to_string()),
        user_id: UserId("bob".to_string()),
    };

    // 1. Non-owner rejected by machine/bot-triggers
    let denied = runtime
        .handle_bot_triggers_control_async(
            &stranger_caller,
            &ws,
            json!({ "sessionId": primary_sid.0, "action": { "kind": "status" } }),
        )
        .await
        .expect("control response");
    assert_eq!(denied["ok"], json!(false));
    assert!(denied["error"].as_str().unwrap_or("").contains("owner"));

    // 2. Open an assistant turn so lody_bot_trigger(propose) emits a card and writes 0 store rows
    hub.mutate_loro_session_doc(
        &ws,
        &primary_sid.0,
        true,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "a-prop".to_string(),
            user_turn_id: "u-prop".to_string(),
            timestamp: "2026-01-02T00:00:00.000Z".to_string(),
            started_at: 1_767_312_000_000,
            model_info: None,
        },
    )
    .expect("open assistant");
    let proposed = runtime
        .handle_bot_trigger_tool(
            &owner_caller,
            &ws,
            &primary_sid,
            &json!({
                "action": "propose",
                "title": "Hourly Check",
                "instruction": "Check open PRs",
                "config": {
                    "pluginId": "schedule",
                    "trigger": {
                        "kind": "interval",
                        "everyMs": 60000,
                        "anchorAt": "2026-01-02T00:00:00.000Z"
                    }
                }
            }),
        )
        .await
        .expect("propose trigger");
    assert_eq!(proposed["ok"], json!(true));
    let proposed_id = proposed["proposedTriggerId"]
        .as_str()
        .expect("id")
        .to_string();
    assert!(
        store
            .list_triggers(&runtime.bot_trigger_scope(&ws))
            .expect("list")
            .is_empty(),
        "propose must write ZERO rows until confirmed"
    );

    // 3. Owner confirms via machine/bot-triggers(upsert)
    let upserted = runtime
        .handle_bot_triggers_control_async(
            &owner_caller,
            &ws,
            json!({
                "sessionId": primary_sid.0,
                "action": {
                    "kind": "upsert",
                    "payload": {
                        "triggerId": proposed_id,
                        "title": "Hourly Check",
                        "enabled": true,
                        "config": {
                            "pluginId": "schedule",
                            "trigger": {
                                "kind": "interval",
                                "everyMs": 60000,
                                "anchorAt": "2026-01-02T00:00:00.000Z"
                            }
                        },
                        "instruction": "Check open PRs",
                        "policy": { "mode": "summarize_and_notify", "maxChildrenPerRun": 2 }
                    }
                }
            }),
        )
        .await
        .expect("upsert");
    assert_eq!(upserted["ok"], json!(true));

    // 4. Advance clock by 60s and tick TWICE at the same slot -> fires strictly ONCE
    let slot_1 = 1_767_312_060_000;
    clock.set(slot_1);
    tick_workspace_bot_triggers(&runtime, &ws, slot_1)
        .await
        .expect("tick 1");
    tick_workspace_bot_triggers(&runtime, &ws, slot_1 + 100)
        .await
        .expect("tick 2 duplicate");
    let turns: Vec<_> = store.turns.lock().values().cloned().collect();
    assert_eq!(
        turns.len(),
        1,
        "duplicate poll at same slot must fire strictly once"
    );
    let turn_row = &turns[0];
    let ctx_sid = SessionId(turn_row.bot_session_id.clone());

    // 5. Delegation from summarize_and_notify trigger turn is blocked with TRIGGER_NOTIFY_ONLY
    let del_err = runtime
        .assert_bot_trigger_delegation_allowed(&ws, &ctx_sid, Some(&turn_row.user_turn_id), 1, &[])
        .expect_err("notify-only must reject delegation");
    assert!(del_err.message().contains("TRIGGER_NOTIFY_ONLY"));

    // 6. Context session writes a bot_message with a decision card, then settles ->
    // deterministic bot_trigger_receipt posted to primary Bot, pendingDecisionTitle patched,
    // and ephemeral context session archived!
    hub.mutate_loro_session_doc(
        &ws,
        &ctx_sid.0,
        true,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "a-ctx-1".to_string(),
            user_turn_id: turn_row.user_turn_id.clone(),
            timestamp: "2026-01-02T00:01:00.000Z".to_string(),
            started_at: slot_1 as u64,
            model_info: None,
        },
    )
    .expect("ctx assistant");
    hub.mutate_loro_session_doc(
        &ws,
        &ctx_sid.0,
        true,
        &LoroSessionDocMutation::ApplyBotOutput {
            assistant_id: Some("a-ctx-1".to_string()),
            output: json!({
                "kind": "message",
                "id": "bm-1",
                "body": "2 PRs need review.",
                "card": {
                    "kind": "decision",
                    "title": "Approve deploy?",
                    "actions": [{
                        "id": "act-1",
                        "label": "Approve",
                        "source": "agent",
                        "intent": { "kind": "bot_prompt", "prompt": "approve" }
                    }]
                },
                "createdAt": slot_1
            }),
        },
    )
    .expect("bot output");

    let settlement = LoroTurnSettlement {
        workspace_id: ws.clone(),
        session_id: ctx_sid.0.clone(),
        turn_ids: vec![turn_row.user_turn_id.clone()],
        assistant_id: "a-ctx-1".to_string(),
        succeeded: true,
        cancelled: false,
        user_stop: false,
        error_message: None,
        latest_usage: None,
    };
    let dp_arc: Arc<dyn DataPlaneSyncPort> = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
    on_bot_trigger_turn_settled(
        &runtime.deps,
        &runtime.bot_trigger_store,
        &dp_arc,
        &Arc::downgrade(&runtime.roost_history),
        &runtime.push_sink_slot,
        &|_| {},
        &settlement,
    );
    // Second settlement invocation must be a no-op (atomic claim)
    on_bot_trigger_turn_settled(
        &runtime.deps,
        &runtime.bot_trigger_store,
        &dp_arc,
        &Arc::downgrade(&runtime.roost_history),
        &runtime.push_sink_slot,
        &|_| {},
        &settlement,
    );

    let primary_entries = hub
        .read_history_entries(&ws, &primary_sid.0, true)
        .expect("read primary");
    let receipts: Vec<&Value> = primary_entries
        .iter()
        .filter(|e| {
            e.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| id.starts_with("trigger-receipt:"))
        })
        .collect();
    assert_eq!(receipts.len(), 1);
    assert_eq!(
        receipts[0]["items"][0]["meta"]["outcome"],
        json!("needs_decision")
    );
    let p_meta = hub
        .read_session_meta_fields_map(&ws, &primary_sid.0)
        .expect("read meta")
        .expect("meta");
    assert_eq!(
        p_meta["bot"]["pendingDecisionTitle"],
        json!("Approve deploy?")
    );
    let ctx_meta_after = hub
        .read_session_meta_fields_map(&ws, &ctx_sid.0)
        .expect("ctx meta")
        .expect("meta");
    assert_eq!(ctx_meta_after["isArchived"], json!(true));
}

#[tokio::test]
async fn github_trigger_polls_coalesces_dedups_and_enforces_auto_delegate_budget() {
    let clock = Arc::new(ManualClock::new(1_767_312_000_000));
    let mid = MachineId("m-gh".to_string());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let ws = WorkspaceId("ws-gh".to_string());
    let primary_sid = SessionId("s-primary".to_string());
    seed_primary_bot(&hub, &ws, &mid.0, "alice", &primary_sid.0);

    let store = Arc::new(InMemoryBotTriggerStore::default());
    let mut deps = noop_deps(mid.clone());
    deps.clock = Arc::clone(&clock) as Arc<dyn ClockPort>;
    let fetcher = Arc::new(StubGithubFetcher {
        calls: AtomicUsize::new(0),
        payload: json!([
            {
                "number": 42,
                "title": "Fix crash",
                "body": "<!-- hidden -->Crash details",
                "html_url": "https://github.com/acme/app/issues/42",
                "created_at": "2026-01-02T00:00:30.000Z",
                "user": { "login": "dave", "type": "User" },
                "labels": [{ "name": "bug" }]
            },
            {
                "number": 43,
                "title": "Bot noise",
                "created_at": "2026-01-02T00:00:35.000Z",
                "user": { "login": "dependabot[bot]", "type": "Bot" },
                "labels": [{ "name": "bug" }]
            }
        ]),
    });
    let runtime = DaemonRuntime::new(deps)
        .with_bot_trigger_store(Arc::clone(&store) as Arc<dyn BotTriggerStorePort>)
        .with_bot_trigger_github_fetcher(fetcher)
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    *runtime.ambient_github_token_override.write() =
        Some(Arc::new(|| Some("ghp_test_token".to_string())));

    let owner_caller = VerifiedPrincipal::AgentSession {
        workspace_id: ws.clone(),
        session_id: primary_sid.clone(),
        machine_id: mid.clone(),
        account_id: Some(UserId("alice".to_string())),
    };
    let up = runtime
        .handle_bot_triggers_control_async(
            &owner_caller,
            &ws,
            json!({
                "sessionId": primary_sid.0,
                "action": {
                    "kind": "upsert",
                    "payload": {
                        "triggerId": "trg_gh1",
                        "title": "Bug Triage",
                        "enabled": true,
                        "config": {
                            "pluginId": "github",
                            "repoFullNames": ["acme/app"],
                            "events": ["issue.opened"],
                            "labels": ["bug"],
                            "excludeBots": true,
                            "pollIntervalSec": 60
                        },
                        "instruction": "Triage incoming bugs",
                        "policy": {
                            "mode": "auto_delegate",
                            "allowedRoleIds": ["role-triage"],
                            "maxChildrenPerRun": 1
                        }
                    }
                }
            }),
        )
        .await
        .expect("upsert gh");
    assert_eq!(up["ok"], json!(true));

    // Poll at +60s -> captures issue #42 (filters out dependabot #43), arms 10s coalesce
    let t_poll = 1_767_312_060_000;
    clock.set(t_poll);
    tick_workspace_bot_triggers(&runtime, &ws, t_poll)
        .await
        .expect("poll");
    assert_eq!(
        store.turns.lock().len(),
        0,
        "must wait for 10s coalesce window"
    );

    // Flush at +70s -> dispatches 1 turn into subject context gh:acme/app#42
    let t_flush = t_poll + COALESCE_WINDOW_MS;
    clock.set(t_flush);
    tick_workspace_bot_triggers(&runtime, &ws, t_flush)
        .await
        .expect("flush");
    let turns: Vec<_> = store.turns.lock().values().cloned().collect();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].subject_key.as_deref(), Some("gh:acme/app#42"));

    // Enforce role allowlist & maxChildrenPerRun = 1
    let ctx_sid = SessionId(turns[0].bot_session_id.clone());
    let bad_role = runtime
        .assert_bot_trigger_delegation_allowed(
            &ws,
            &ctx_sid,
            Some(&turns[0].user_turn_id),
            1,
            &["role-other".to_string()],
        )
        .expect_err("wrong role denied");
    assert!(bad_role.message().contains("TRIGGER_ROLE_NOT_ALLOWED"));

    runtime
        .assert_bot_trigger_delegation_allowed(
            &ws,
            &ctx_sid,
            Some(&turns[0].user_turn_id),
            1,
            &["role-triage".to_string()],
        )
        .expect("first child within budget");

    let over_budget = runtime
        .assert_bot_trigger_delegation_allowed(
            &ws,
            &ctx_sid,
            Some(&turns[0].user_turn_id),
            1,
            &["role-triage".to_string()],
        )
        .expect_err("second child exceeds maxChildrenPerRun=1");
    assert!(over_budget.message().contains("TRIGGER_BUDGET_EXCEEDED"));
}
