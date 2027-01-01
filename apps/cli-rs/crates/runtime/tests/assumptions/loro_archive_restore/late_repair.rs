use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_duplicate_notifications_rpc_during_prep_and_late_crdt_no_rerun() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("m_rust_dedup".to_string());
    let ws = WorkspaceId("lw_dedup".to_string());
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: None,
    };
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox = Arc::new(MemoryInbox::default());
    let (runtime, hub, _repo, push_sink) = build_real_loro_runtime(
        dir.path(),
        &mid,
        Arc::clone(&acp_state),
        Arc::clone(&history),
        inbox,
    );

    let sid = SessionId("s_dedup".to_string());
    seed_loro_session_with_agent(&hub, &ws, &mid, &sid.0, false);

    // 1. Duplicate RPC offer while launching + duplicate Meta/Doc notifications.
    let (gate_tx, gate_rx) = std::sync::mpsc::channel();
    *acp_state.launch_gate.lock().expect("gate lock") = Some(gate_rx);
    let entered = acp_state.launch_entered.subscribe_next();
    let prompt_1 = acp_state.prompt_notify.subscribe_next();
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_d1", "dedup 1")
            )
            .expect("first offer t_d1"),
        "accepted"
    );
    tokio::time::timeout(Duration::from_secs(2), entered)
        .await
        .expect("t_d1 entered launch gate");
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_d1", "dedup 1")
            )
            .expect("duplicate offer t_d1 while active"),
        "duplicate"
    );
    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("session-{}", sid.0),
    };
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    runtime.notify_data_plane_room_changed(&ws, &doc_room);
    gate_tx.send(()).expect("release launch gate");

    let sink_1 = wait_for_acp_sink(&acp_state).await;
    tokio::time::timeout(Duration::from_secs(2), prompt_1)
        .await
        .expect("t_d1 prompt sent");
    sink_1.on_acp_event(AcpInboundEvent::MessageChunk {
        text: "reply:t_d1".to_string(),
    });
    sink_1.on_acp_event(AcpInboundEvent::PromptFinished {
        stop_reason: "end_turn".to_string(),
    });
    wait_until_loro_handled(&hub, &ws, &sid.0, "t_d1", &push_sink).await;
    assert_eq!(
        runtime
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid,
                make_loro_pending_turn("t_d1", "dedup 1")
            )
            .expect("duplicate offer t_d1 after settlement"),
        "already-terminal"
    );

    let probe_ctx = ProbeCtx {
        runtime: &runtime,
        hub: &hub,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink,
    };
    // 2. Run t_d2 then t_d3 so lastHandledUserMsgId advances to t_d3.
    for (tid, prompt) in [("t_d2", "rpc 2"), ("t_d3", "rpc 3")] {
        run_probe_turn_inner(&probe_ctx, &sid, tid, prompt, Some(&sink_1)).await;
    }

    // 3. Simulate late CRDT reconnect syncing a `pending` user row for earlier RPC-settled `t_d2`: must repair to `handled`, never re-run.
    hub.mutate_loro_session_doc(
        &ws,
        &sid.0,
        false,
        &lody_ports::LoroSessionDocMutation::AppendUserTurn {
            turn_id: "t_d2".to_string(),
            user_id: "u_host".to_string(),
            author: None,
            status: "pending".to_string(),
            text: "rpc 2".to_string(),
            items: None,
            input_config: json!({
                "prompt": "rpc 2",
                "cliType": "custom",
                "agentType": "ok",
                "agentConfigId": "cfg-1",
            }),
            timestamp: "2026-12-12T10:02:00.000Z".to_string(),
        },
    )
    .expect("simulate late CRDT pending user row for settled t_d2");
    runtime.notify_data_plane_room_changed(&ws, &doc_room);
    runtime.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);

    run_probe_turn_inner(&probe_ctx, &sid, "t_d4", "rpc 4", Some(&sink_1)).await;

    // The t_d4 receipt and repair of the late t_d2 row are independent.
    // Observe the Session Doc before checking both the repair and Agent calls.
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut changes = push_sink.doc_notify.subscribe();
        loop {
            let entry = hub
                .read_loro_session_history_entry(&ws, &sid.0, "t_d2")
                .expect("read late user row")
                .expect("late user row retained");
            match entry.get("status").and_then(Value::as_str) {
                Some("pending") => changes.changed().await.expect("Session Doc closed"),
                status => {
                    assert_eq!(status, Some("handled"));
                    break;
                }
            }
        }
    })
    .await
    .expect("late t_d2 row was not repaired");

    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts,
        vec![
            "send_prompt:dedup 1",
            "send_prompt:rpc 2",
            "send_prompt:rpc 3",
            "send_prompt:rpc 4",
        ]
    );

    runtime.shutdown().await;
}

struct ReadHistoryGate {
    session_id: String,
    entered_tx: tokio::sync::oneshot::Sender<()>,
    release_rx: tokio::sync::oneshot::Receiver<()>,
}

struct MetaTakeoverWatch {
    session_id: String,
    expected_machine_id: String,
    seen_tx: tokio::sync::oneshot::Sender<()>,
}

struct PendingReadWatch {
    session_id: String,
    seen_tx: tokio::sync::oneshot::Sender<()>,
}

struct RepairAttemptWatch {
    session_id: String,
    seen_tx: tokio::sync::oneshot::Sender<lody_ports::LoroUserTurnRepairOutcome>,
}

struct BlockingReadHistoryDataPlane {
    inner: Arc<lody_engine::LoroEngineHub>,
    history_gate: Mutex<Option<ReadHistoryGate>>,
    pending_gate: Mutex<Option<ReadHistoryGate>>,
    meta_watch: Mutex<Option<MetaTakeoverWatch>>,
    pending_watch: Mutex<Option<PendingReadWatch>>,
    repair_watch: Mutex<Option<RepairAttemptWatch>>,
    doc_mutations: Arc<Mutex<Vec<(String, String)>>>,
}

impl BlockingReadHistoryDataPlane {
    fn new(inner: Arc<lody_engine::LoroEngineHub>) -> Self {
        Self {
            inner,
            history_gate: Mutex::new(None),
            pending_gate: Mutex::new(None),
            meta_watch: Mutex::new(None),
            pending_watch: Mutex::new(None),
            repair_watch: Mutex::new(None),
            doc_mutations: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn arm_history_gate(
        &self,
        session_id: &str,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *self.history_gate.lock().expect("history_gate") = Some(ReadHistoryGate {
            session_id: session_id.to_string(),
            entered_tx,
            release_rx,
        });
        (entered_rx, release_tx)
    }

    fn arm_pending_turns_gate(
        &self,
        session_id: &str,
    ) -> (
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *self.pending_gate.lock().expect("pending_gate") = Some(ReadHistoryGate {
            session_id: session_id.to_string(),
            entered_tx,
            release_rx,
        });
        (entered_rx, release_tx)
    }

    fn arm_meta_takeover_watch(
        &self,
        session_id: &str,
        expected_machine_id: &str,
    ) -> tokio::sync::oneshot::Receiver<()> {
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        *self.meta_watch.lock().expect("meta_watch") = Some(MetaTakeoverWatch {
            session_id: session_id.to_string(),
            expected_machine_id: expected_machine_id.to_string(),
            seen_tx,
        });
        seen_rx
    }

    fn arm_pending_turns_watch(&self, session_id: &str) -> tokio::sync::oneshot::Receiver<()> {
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        *self.pending_watch.lock().expect("pending_watch") = Some(PendingReadWatch {
            session_id: session_id.to_string(),
            seen_tx,
        });
        seen_rx
    }

    fn arm_repair_attempt_watch(
        &self,
        session_id: &str,
    ) -> tokio::sync::oneshot::Receiver<lody_ports::LoroUserTurnRepairOutcome> {
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        *self.repair_watch.lock().expect("repair_watch") = Some(RepairAttemptWatch {
            session_id: session_id.to_string(),
            seen_tx,
        });
        seen_rx
    }

    fn clear_mutations(&self) {
        self.doc_mutations.lock().expect("doc_mutations").clear();
    }

    fn mutations_for_session(&self, session_id: &str) -> Vec<String> {
        self.doc_mutations
            .lock()
            .expect("doc_mutations")
            .iter()
            .filter(|(sid, _)| sid == session_id)
            .map(|(_, desc)| desc.clone())
            .collect()
    }

    /// The session's writes, without the drain loop's promotion attempt (a no-op with nothing
    /// queued), which can land before or after a test observes the repair.
    fn repair_mutations_for_session(&self, session_id: &str) -> Vec<String> {
        let mut mutations = self.mutations_for_session(session_id);
        mutations.retain(|desc| !desc.starts_with("PromoteFirstQueuedMessage"));
        mutations
    }

    fn maybe_wait_history_gate(&self, session_id: &str) {
        let gate = {
            let mut guard = self.history_gate.lock().expect("history_gate");
            if guard
                .as_ref()
                .is_some_and(|gate| gate.session_id == session_id)
            {
                guard.take()
            } else {
                None
            }
        };
        if let Some(gate) = gate {
            gate.entered_tx
                .send(())
                .expect("history gate entered receiver dropped");
            gate.release_rx
                .blocking_recv()
                .expect("history gate release sender dropped");
        }
    }
}

impl DataPlaneSyncPort for BlockingReadHistoryDataPlane {
    fn session_doc_writer(
        self: Arc<Self>,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<Arc<lody_ports::LoroSessionWriter>> {
        let writer = Arc::clone(&self.inner).session_doc_writer(workspace_id, session_id)?;
        let mutations = Arc::clone(&self.doc_mutations);
        let sid = session_id.to_string();
        Some(Arc::new(move |mutation| {
            mutations
                .lock()
                .expect("doc_mutations")
                .push((sid.clone(), format!("{mutation:?}")));
            writer(mutation)
        }))
    }

    fn export_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
    ) -> lody_ports::PortResult<lody_ports::DataPlaneSyncResult> {
        self.inner
            .export_room_delta(workspace_id, room, have_version)
    }

    fn import_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        payload: lody_ports::DataPlaneDelta,
    ) -> lody_ports::PortResult<Option<String>> {
        self.inner.import_room_delta(workspace_id, room, payload)
    }

    fn flock_get_value(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner.flock_get_value(workspace_id, room, key)
    }

    fn flock_put_batch(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        entries: &[(&[&str], &Value)],
    ) -> lody_ports::PortResult<()> {
        self.inner.flock_put_batch(workspace_id, room, entries)
    }

    fn flock_scan_prefix(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        prefix: &[&str],
    ) -> lody_ports::PortResult<Vec<(Vec<String>, Value)>> {
        DataPlaneSyncPort::flock_scan_prefix(self.inner.as_ref(), workspace_id, room, prefix)
    }

    fn flock_delete_key(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> lody_ports::PortResult<()> {
        self.inner.flock_delete_key(workspace_id, room, key)
    }

    fn mark_remote_room_sync_pending(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> lody_ports::PortResult<()> {
        self.inner.mark_remote_room_sync_pending(workspace_id, room)
    }

    fn mark_remote_room_bootstrapped(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> lody_ports::PortResult<()> {
        self.inner.mark_remote_room_bootstrapped(workspace_id, room)
    }

    fn clear_remote_workspace_bootstrap(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<()> {
        self.inner.clear_remote_workspace_bootstrap(workspace_id)
    }

    fn inspect_workspace_catalog_baseline(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<lody_ports::WorkspaceCatalogBaselineStatus> {
        self.inner.inspect_workspace_catalog_baseline(workspace_id)
    }

    fn register_local_machine(
        &self,
        workspace_id: &WorkspaceId,
        registration: &lody_ports::LocalMachineRegistration,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .register_local_machine(workspace_id, registration)
    }

    fn encode_cloud_machine_presence(
        &self,
        mid: &str,
        instance: &str,
        now: u64,
        resources: Option<&Value>,
    ) -> lody_ports::PortResult<Option<String>> {
        self.inner
            .encode_cloud_machine_presence(mid, instance, now, resources)
    }

    fn encode_local_machine_presence(
        &self,
        machine_id: &str,
        instance_id: &str,
        now_ms: u64,
    ) -> lody_ports::PortResult<Option<String>> {
        self.inner
            .encode_local_machine_presence(machine_id, instance_id, now_ms)
    }

    fn control_machine_agents(
        &self,
        workspace_id: &WorkspaceId,
        operation: Value,
    ) -> lody_ports::PortResult<Value> {
        self.inner.control_machine_agents(workspace_id, operation)
    }

    fn control_machine_agents_with_capabilities(
        &self,
        workspace_id: &WorkspaceId,
        operation: Value,
        published_capabilities: &[&str],
    ) -> lody_ports::PortResult<Value> {
        self.inner.control_machine_agents_with_capabilities(
            workspace_id,
            operation,
            published_capabilities,
        )
    }

    fn read_provider_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        id: &str,
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner.read_provider_config(ws, mid, id)
    }

    fn read_agent_config(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner
            .read_agent_config(workspace_id, machine_id, config_id)
    }

    fn read_private_machine_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Option<Vec<Value>>> {
        self.inner
            .read_private_machine_agent_configs(workspace_id, machine_id)
    }

    fn read_unmigrated_private_machine_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        self.inner
            .read_unmigrated_private_machine_agent_configs(workspace_id, machine_id)
    }

    fn write_acp_capabilities(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        entry: &Value,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .write_acp_capabilities(workspace_id, machine_id, config_id, entry)
    }

    fn write_acp_auth_methods(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        auth_methods: &Value,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .write_acp_auth_methods(workspace_id, machine_id, config_id, auth_methods)
    }

    fn write_acp_model_config_options(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        source_version: &str,
        per_model: &BTreeMap<String, Value>,
    ) -> lody_ports::PortResult<()> {
        self.inner.write_acp_model_config_options(
            workspace_id,
            machine_id,
            config_id,
            source_version,
            per_model,
        )
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
        self.inner
            .list_machine_sessions_needing_dispatch(workspace_id, machine_id)
    }

    fn scan_machine_session_lifecycle(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<lody_ports::MachineSessionLifecycleScan> {
        self.inner
            .scan_machine_session_lifecycle(workspace_id, machine_id)
    }

    fn read_local_project_root(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        local_project_id: &str,
    ) -> lody_ports::PortResult<Option<PathBuf>> {
        self.inner
            .read_local_project_root(workspace_id, machine_id, local_project_id)
    }

    fn read_pending_loro_session_turns(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Vec<LoroPendingUserTurn>> {
        let res = self
            .inner
            .read_pending_loro_session_turns(workspace_id, session_id);
        let gate = {
            let mut guard = self.pending_gate.lock().expect("pending_gate");
            if guard
                .as_ref()
                .is_some_and(|gate| gate.session_id == session_id)
            {
                guard.take()
            } else {
                None
            }
        };
        if let Some(gate) = gate {
            gate.entered_tx
                .send(())
                .expect("pending gate entered receiver dropped");
            gate.release_rx
                .blocking_recv()
                .expect("pending gate release sender dropped");
        }
        let mut guard = self.pending_watch.lock().expect("pending_watch");
        if guard
            .as_ref()
            .is_some_and(|watch| watch.session_id == session_id)
            && let Some(watch) = guard.take()
        {
            watch
                .seen_tx
                .send(())
                .expect("pending watch receiver dropped");
        }
        res
    }

    fn rpc_turn_state(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> lody_ports::PortResult<lody_ports::RpcTurnState> {
        self.inner.rpc_turn_state(workspace_id, session_id, turn_id)
    }

    fn read_loro_session_control(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<lody_ports::LoroSessionControlSnapshot> {
        self.inner
            .read_loro_session_control(workspace_id, session_id)
    }

    fn update_loro_session_meta_fields(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fields: &BTreeMap<String, Value>,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .update_loro_session_meta_fields(workspace_id, session_id, fields)
    }

    fn mutate_loro_session_doc(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        mutation: &lody_ports::LoroSessionDocMutation,
    ) -> lody_ports::PortResult<Option<String>> {
        self.doc_mutations
            .lock()
            .expect("doc_mutations")
            .push((session_id.to_string(), format!("{mutation:?}")));
        self.inner
            .mutate_loro_session_doc(workspace_id, session_id, is_roost, mutation)
    }

    fn discard_legacy_machine_flock_session_commands(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<usize> {
        self.inner
            .discard_legacy_machine_flock_session_commands(workspace_id, machine_id)
    }

    fn encode_session_presence(
        &self,
        machine_id: &str,
        instance_id: &str,
        session_id: &str,
        status: Option<&Value>,
        now_ms: u64,
    ) -> lody_ports::PortResult<Option<String>> {
        self.inner
            .encode_session_presence(machine_id, instance_id, session_id, status, now_ms)
    }

    fn read_session_meta_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        let res = self.inner.read_session_meta_entry(workspace_id, session_id);
        if let Ok(Some(ref info)) = res {
            let mut guard = self.meta_watch.lock().expect("meta_watch");
            if guard.as_ref().is_some_and(|watch| {
                watch.session_id == session_id && info.machine_id == watch.expected_machine_id
            }) && let Some(watch) = guard.take()
            {
                watch
                    .seen_tx
                    .send(())
                    .expect("meta takeover watch receiver dropped");
            }
        }
        res
    }

    fn read_loro_session_history_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        let snapshot = self
            .inner
            .read_loro_session_history_entries(workspace_id, session_id);
        self.maybe_wait_history_gate(session_id);
        snapshot
    }

    fn read_loro_session_history_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner
            .read_loro_session_history_entry(workspace_id, session_id, turn_id)
    }

    fn list_workspace_session_meta_fields(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
        self.inner.list_workspace_session_meta_fields(workspace_id)
    }

    fn read_session_meta_fields_map(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Option<serde_json::Map<String, Value>>> {
        self.inner
            .read_session_meta_fields_map(workspace_id, session_id)
    }

    fn read_session_doc_snapshot_fields(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Option<lody_ports::SessionDocReadSnapshot>> {
        self.inner
            .read_session_doc_snapshot_fields(workspace_id, session_id)
    }

    fn roost_read_raw_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        let snapshot = self.inner.roost_read_raw_entries(workspace_id, session_id);
        self.maybe_wait_history_gate(session_id);
        snapshot
    }

    fn roost_read_raw_entry_records(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<Vec<lody_ports::RoostRawEntryRecord>> {
        self.inner
            .roost_read_raw_entry_records(workspace_id, session_id)
    }

    fn roost_append_raw_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: &Value,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .roost_append_raw_entry(workspace_id, session_id, entry)
    }

    fn roost_upsert_raw_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: &Value,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .roost_upsert_raw_entry(workspace_id, session_id, entry)
    }

    fn roost_replace_raw_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entries: &[Value],
    ) -> lody_ports::PortResult<()> {
        self.inner
            .roost_replace_raw_entries(workspace_id, session_id, entries)
    }

    fn workspace_bundle_security_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<lody_ports::WorkspaceSecurityMode> {
        self.inner.workspace_bundle_security_mode(workspace_id)
    }

    fn export_workspace_bundle_rooms(
        &self,
        workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<lody_ports::WorkspaceBundleEngineExport> {
        self.inner.export_workspace_bundle_rooms(workspace_id)
    }

    fn plan_workspace_bundle_import(
        &self,
        workspace_id: &WorkspaceId,
        request: &lody_ports::WorkspaceBundleImportPlanRequest,
    ) -> lody_ports::PortResult<lody_ports::WorkspaceBundleImportPlanResult> {
        self.inner
            .plan_workspace_bundle_import(workspace_id, request)
    }

    fn apply_workspace_bundle_room(
        &self,
        workspace_id: &WorkspaceId,
        request: &lody_ports::WorkspaceBundleApplyRoomRequest<'_>,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .apply_workspace_bundle_room(workspace_id, request)
    }

    fn write_workspace_bundle_receipt(
        &self,
        workspace_id: &WorkspaceId,
        source_workspace_id: &str,
        digest: &str,
        actor_user_id: &str,
        imported_at: &str,
    ) -> lody_ports::PortResult<()> {
        self.inner.write_workspace_bundle_receipt(
            workspace_id,
            source_workspace_id,
            digest,
            actor_user_id,
            imported_at,
        )
    }

    fn create_loro_session_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fields: &BTreeMap<String, Value>,
    ) -> lody_ports::PortResult<()> {
        self.inner
            .create_loro_session_meta(workspace_id, session_id, fields)
    }

    fn list_machine_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        self.inner
            .list_machine_agent_configs(workspace_id, machine_id)
    }

    fn read_local_project_entry(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        project_id: &str,
    ) -> lody_ports::PortResult<Option<Value>> {
        self.inner
            .read_local_project_entry(workspace_id, machine_id, project_id)
    }

    fn list_machine_mcp_servers(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> lody_ports::PortResult<Vec<Value>> {
        self.inner
            .list_machine_mcp_servers(workspace_id, machine_id)
    }

    fn has_ready_loro_mq_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> lody_ports::PortResult<bool> {
        self.inner.has_ready_loro_mq_entry(workspace_id, session_id)
    }

    fn repair_user_turn_status_if_matches(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        request: &lody_ports::LoroUserTurnStatusRepair,
    ) -> lody_ports::PortResult<lody_ports::LoroUserTurnRepairOutcome> {
        let outcome =
            self.inner
                .repair_user_turn_status_if_matches(workspace_id, session_id, request)?;
        if outcome.applied {
            self.doc_mutations.lock().expect("doc_mutations").push((
                session_id.to_string(),
                format!(
                    "ConditionalRepair({}:{}:{})",
                    request.turn_id, request.target_status, outcome.is_roost
                ),
            ));
        }
        let mut guard = self.repair_watch.lock().expect("repair_watch");
        if guard
            .as_ref()
            .is_some_and(|watch| watch.session_id == session_id)
            && let Some(watch) = guard.take()
        {
            watch
                .seen_tx
                .send(outcome)
                .expect("repair attempt watch receiver dropped");
        }
        Ok(outcome)
    }
}

fn seed_finished_assistant_without_ended_at(
    hub: &lody_engine::LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    assistant_id: &str,
    user_turn_id: &str,
    started_at: u64,
) {
    hub.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: assistant_id.to_string(),
            user_turn_id: user_turn_id.to_string(),
            timestamp: "2026-01-01T00:00:05.000Z".to_string(),
            started_at,
            model_info: None,
        },
    )
    .expect("ensure assistant turn");
    let room = DataPlaneRoom::Doc {
        doc_id: format!("session-{sid}"),
    };
    let doc = loro::LoroDoc::new();
    let exported = hub
        .export_room_delta(ws, &room, None)
        .expect("export doc for unended finished assistant");
    if let Some(lody_ports::DataPlaneDelta::DocUpdate { data_base64 }) = exported.payload {
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data_base64)
            .expect("decode doc delta");
        doc.import(&bytes).expect("import doc delta");
    }
    let before_vv = doc.oplog_vv();
    let history = doc.get_list("history");
    let mut marked = false;
    for idx in (0..history.len()).rev() {
        if let Some(loro::ValueOrContainer::Container(container)) = history.get(idx)
            && let Ok(map) = container.into_map()
            && let Some(loro::ValueOrContainer::Value(loro::LoroValue::String(id))) = map.get("id")
            && id.as_str() == assistant_id
        {
            map.insert("finished", true).expect("set finished: true");
            marked = true;
            break;
        }
    }
    assert!(
        marked,
        "assistant turn {assistant_id} must exist in history"
    );
    doc.commit();
    let delta = doc
        .export(loro::ExportMode::updates(&before_vv))
        .expect("export finished-without-endedAt delta");
    hub.import_room_delta(
        ws,
        &room,
        lody_ports::DataPlaneDelta::DocUpdate {
            data_base64: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, delta),
        },
    )
    .expect("import finished-without-endedAt delta");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_late_repair_blocked_history_read_rechecks_ownership_and_status_zero_writes() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let dir_ts = tempfile::tempdir().expect("dir_ts");
    let ws = WorkspaceId("ws-late-repair-race".to_string());
    let rust_mid = MachineId("m-rust-late-race".to_string());
    let ts_mid = MachineId("m-ts-late-race".to_string());

    let hub_ts =
        lody_engine::LoroEngineHub::open_dir(dir_ts.path(), ts_mid.clone()).expect("open ts hub");
    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    let dp_wrap = Arc::new(BlockingReadHistoryDataPlane::new(Arc::clone(&hub_rust)));

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&dp_wrap) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_host".to_string())),
    };

    // Case 1: TS cancels the turn and takes Meta ownership while Rust is blocked reading history,
    // firing `room_sync`'s `ownership_lost` path before the history read unblocks.
    let sid_cancel = "s-late-race-cancel";
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid_cancel, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &ts_mid, sid_cancel, false);
    set_loro_session_machine_and_status(
        &hub_rust,
        &ws,
        sid_cancel,
        &rust_mid.0,
        json!("idle"),
        None,
    );
    append_doc_pending_user_turn(
        hub_rust.as_ref(),
        &ws,
        sid_cancel,
        "t_race_cancel",
        "pending turn canceled during takeover",
    );
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid_cancel,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_race_cancel".to_string(),
                user_turn_id: "t_race_cancel".to_string(),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                started_at: 1000,
                model_info: None,
            },
        )
        .expect("ensure cancel assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid_cancel,
            false,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_race_cancel".to_string(),
                ended_at: 1100,
                error_text: None,
            },
        )
        .expect("finish cancel assistant");
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_rust,
        &hub_ts,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_cancel}"),
        },
    );

    dp_wrap.clear_mutations();
    let (entered_cancel, release_cancel) = dp_wrap.arm_history_gate(sid_cancel);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_cancel}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_cancel)
        .await
        .expect("history read did not block for cancel race")
        .expect("entered_cancel channel closed");

    set_loro_session_machine_and_status(&hub_ts, &ws, sid_cancel, &ts_mid.0, json!("idle"), None);
    hub_ts
        .mutate_loro_session_doc(
            &ws,
            sid_cancel,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_race_cancel".to_string(),
                status: "canceled".to_string(),
                mark_read: true,
            },
        )
        .expect("ts write canceled");
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_ts,
        &hub_rust,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_cancel}"),
        },
    );
    let meta_seen_cancel = dp_wrap.arm_meta_takeover_watch(sid_cancel, &ts_mid.0);
    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    tokio::time::timeout(Duration::from_secs(3), meta_seen_cancel)
        .await
        .expect("room_sync did not inspect new TS meta owner")
        .expect("meta_seen_cancel channel closed");
    tokio::task::yield_now().await;

    release_cancel.send(()).expect("release cancel gate");
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &SessionId(sid_cancel.to_string()),
        "unknown",
        &push_sink_rust,
    )
    .await;

    assert!(
        dp_wrap.mutations_for_session(sid_cancel).is_empty(),
        "old machine must perform zero doc mutations after takeover during blocked history read: {:?}",
        dp_wrap.mutations_for_session(sid_cancel)
    );
    let cancel_entry = hub_rust
        .read_loro_session_history_entry(&ws, sid_cancel, "t_race_cancel")
        .expect("read t_race_cancel")
        .expect("t_race_cancel present");
    assert_eq!(
        cancel_entry.get("status").and_then(Value::as_str),
        Some("canceled"),
        "TS canceled status must not be overwritten: {cancel_entry:?}"
    );
    let cancel_meta = hub_rust
        .read_session_meta_entry(&ws, sid_cancel)
        .expect("read cancel meta")
        .expect("cancel meta present");
    assert_eq!(cancel_meta.machine_id, ts_mid.0);

    // Case 2: TS switches ownership and marks the turn `processing` + `processingUserMsgId`
    // while blocked, and the blocked read unblocks BEFORE `Meta` room notification arrives.
    let sid_proc = "s-late-race-processing";
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid_proc, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &ts_mid, sid_proc, false);
    set_loro_session_machine_and_status(&hub_rust, &ws, sid_proc, &rust_mid.0, json!("idle"), None);
    append_doc_pending_user_turn(
        hub_rust.as_ref(),
        &ws,
        sid_proc,
        "t_race_proc",
        "pending turn switched to TS processing",
    );
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid_proc,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_race_proc".to_string(),
                user_turn_id: "t_race_proc".to_string(),
                timestamp: "2026-01-01T00:00:02.000Z".to_string(),
                started_at: 2000,
                model_info: None,
            },
        )
        .expect("ensure proc assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid_proc,
            false,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_race_proc".to_string(),
                ended_at: 2100,
                error_text: None,
            },
        )
        .expect("finish proc assistant");
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_rust,
        &hub_ts,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_proc}"),
        },
    );

    dp_wrap.clear_mutations();
    let (entered_proc, release_proc) = dp_wrap.arm_history_gate(sid_proc);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_proc}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_proc)
        .await
        .expect("history read did not block for processing race")
        .expect("entered_proc channel closed");

    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        sid_proc,
        &ts_mid.0,
        json!("processing"),
        Some("t_race_proc"),
    );
    hub_ts
        .mutate_loro_session_doc(
            &ws,
            sid_proc,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_race_proc".to_string(),
                status: "processing".to_string(),
                mark_read: true,
            },
        )
        .expect("ts write processing");
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_ts,
        &hub_rust,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid_proc}"),
        },
    );

    let pending_watch_proc = dp_wrap.arm_pending_turns_watch(sid_proc);
    release_proc.send(()).expect("release proc gate");
    tokio::time::timeout(Duration::from_secs(3), pending_watch_proc)
        .await
        .expect("drain loop did not pass per-write recheck after gate release")
        .expect("pending_watch_proc channel closed");
    assert!(
        dp_wrap.mutations_for_session(sid_proc).is_empty(),
        "per-write recheck must make zero doc writes even before Meta room notification: {:?}",
        dp_wrap.mutations_for_session(sid_proc)
    );

    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &SessionId(sid_proc.to_string()),
        "unknown",
        &push_sink_rust,
    )
    .await;

    assert!(
        dp_wrap.mutations_for_session(sid_proc).is_empty(),
        "old machine must perform zero doc mutations for processing race: {:?}",
        dp_wrap.mutations_for_session(sid_proc)
    );
    let proc_entry = hub_rust
        .read_loro_session_history_entry(&ws, sid_proc, "t_race_proc")
        .expect("read t_race_proc")
        .expect("t_race_proc present");
    assert_eq!(
        proc_entry.get("status").and_then(Value::as_str),
        Some("processing"),
        "TS processing status must not be overwritten: {proc_entry:?}"
    );
    let proc_meta = hub_rust
        .read_session_meta_entry(&ws, sid_proc)
        .expect("read proc meta")
        .expect("proc meta present");
    assert_eq!(proc_meta.machine_id, ts_mid.0);
    assert_eq!(
        proc_meta.processing_user_msg_id.as_deref(),
        Some("t_race_proc")
    );
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a.starts_with("send_prompt:")),
        "no prompt may execute during blocked-read takeover"
    );

    // Case 3: Second read (`read_pending_loro_session_turns`) takes a stale `pending` snapshot
    // and blocks AFTER Read #1 (`reconcile_late_settled_doc_entries`). While blocked, TS takes
    // ownership and marks the turn `processing` + `processingUserMsgId` WITHOUT Meta room
    // notification so `ownership_lost` stays false when `repair_late_settled_turn` reaches the
    // storage-level conditional update.
    let sid_second = SessionId("s-late-race-second-read".to_string());
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, &sid_second.0, false);
    seed_loro_session_with_agent(&hub_ts, &ws, &ts_mid, &sid_second.0, false);
    set_loro_session_machine_and_status(
        &hub_rust,
        &ws,
        &sid_second.0,
        &rust_mid.0,
        json!("idle"),
        None,
    );
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);

    let (entered_first, release_first) = dp_wrap.arm_history_gate(&sid_second.0);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid_second.0),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_first)
        .await
        .expect("Read #1 did not enter blocked history gate")
        .expect("entered_first channel closed");

    assert_eq!(
        runtime_rust
            .dispatch_session_turn(
                &caller,
                &ws,
                &sid_second,
                make_loro_pending_turn("t_second_read", "second read race"),
            )
            .expect("dispatch t_second_read"),
        "accepted"
    );
    runtime_rust
        .execute_async(
            &caller,
            AppCommand::CancelSession {
                workspace_id: ws.clone(),
                session_id: sid_second.clone(),
                turn_id: Some(TurnId("t_second_read".to_string())),
                subagent_task_id: None,
                cancel_id: Some("rpc-cancel-second-read".to_string()),
                pause_inbox: false,
            },
        )
        .await
        .expect("cancel t_second_read before Read #2");
    append_doc_pending_user_turn(
        hub_rust.as_ref(),
        &ws,
        &sid_second.0,
        "t_second_read",
        "late pending arriving after Read #1",
    );
    sync_room_delta_between_hubs(
        &hub_rust,
        &hub_ts,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid_second.0),
        },
    );

    let (entered_second, release_second) = dp_wrap.arm_pending_turns_gate(&sid_second.0);
    release_first.send(()).expect("release Read #1 gate");
    tokio::time::timeout(Duration::from_secs(3), entered_second)
        .await
        .expect("Read #2 (read_pending_loro_session_turns) did not block on stale pending snapshot")
        .expect("entered_second channel closed");

    set_loro_session_machine_and_status(
        &hub_ts,
        &ws,
        &sid_second.0,
        &ts_mid.0,
        json!("processing"),
        Some("t_second_read"),
    );
    hub_ts
        .mutate_loro_session_doc(
            &ws,
            &sid_second.0,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_second_read".to_string(),
                status: "processing".to_string(),
                mark_read: true,
            },
        )
        .expect("ts write processing during Read #2 block");
    sync_room_delta_between_hubs(&hub_ts, &hub_rust, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_ts,
        &hub_rust,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{}", sid_second.0),
        },
    );

    dp_wrap.clear_mutations();
    let repair_watch_second = dp_wrap.arm_repair_attempt_watch(&sid_second.0);
    release_second.send(()).expect("release Read #2 gate");
    let repair_outcome = tokio::time::timeout(Duration::from_secs(3), repair_watch_second)
        .await
        .expect("repair_late_settled_turn did not invoke storage conditional repair")
        .expect("repair_watch channel closed");
    assert!(
        !repair_outcome.applied,
        "conditional storage repair must reject stale write when Meta/Doc changed after Read #2 without Meta notify"
    );
    assert!(
        dp_wrap.mutations_for_session(&sid_second.0).is_empty(),
        "old machine must apply zero doc writes on Read #2 race: {:?}",
        dp_wrap.mutations_for_session(&sid_second.0)
    );

    runtime_rust.notify_data_plane_room_changed(&ws, &DataPlaneRoom::Meta);
    wait_until_live_state(
        &runtime_rust,
        &caller,
        &ws,
        &sid_second,
        "unknown",
        &push_sink_rust,
    )
    .await;

    let second_entry = hub_rust
        .read_loro_session_history_entry(&ws, &sid_second.0, "t_second_read")
        .expect("read t_second_read")
        .expect("t_second_read present");
    assert_eq!(
        second_entry.get("status").and_then(Value::as_str),
        Some("processing"),
        "TS processing status must survive Read #2 race without ownership_lost notify: {second_entry:?}"
    );
    let second_meta = hub_rust
        .read_session_meta_entry(&ws, &sid_second.0)
        .expect("read second meta")
        .expect("second meta present");
    assert_eq!(second_meta.machine_id, ts_mid.0);
    assert_eq!(
        second_meta.processing_user_msg_id.as_deref(),
        Some("t_second_read")
    );
    assert!(
        !acp_state
            .actions
            .lock()
            .expect("actions")
            .iter()
            .any(|a| a.starts_with("send_prompt:")),
        "no prompt may execute during Read #2 takeover"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_restart_finished_without_ended_at_repairs_late_pending_to_failed_without_rerun() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let dir_ts = tempfile::tempdir().expect("dir_ts");
    let ws = WorkspaceId("ws-finished-no-ended-at".to_string());
    let rust_mid = MachineId("m-rust-finished-no-ended-at".to_string());
    let ts_mid = MachineId("m-ts-finished-no-ended-at".to_string());
    let sid = "s-finished-no-ended-at";

    // Seed pre-restart persisted state before creating DaemonRuntime so `terminal_turns` is empty:
    // `lastHandledUserMsgId = "t_fin"` + assistant row with `finished: true` and NO `endedAt`.
    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    let hub_ts =
        lody_engine::LoroEngineHub::open_dir(dir_ts.path(), ts_mid.clone()).expect("open ts hub");
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid, false);
    seed_finished_assistant_without_ended_at(&hub_rust, &ws, sid, "asst_fin", "t_fin", 1000);
    let asst_entry = hub_rust
        .read_loro_session_history_entry(&ws, sid, "asst_fin")
        .expect("read seeded assistant")
        .expect("seeded assistant present");
    assert_eq!(
        asst_entry.get("finished").and_then(Value::as_bool),
        Some(true)
    );
    assert!(
        asst_entry.get("endedAt").is_none(),
        "seeded assistant must omit numeric endedAt: {asst_entry:?}"
    );
    hub_rust
        .update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([("lastHandledUserMsgId".to_string(), json!("t_fin"))]),
        )
        .expect("set lastHandledUserMsgId");
    sync_room_delta_between_hubs(&hub_rust, &hub_ts, &ws, &DataPlaneRoom::Meta);
    sync_room_delta_between_hubs(
        &hub_rust,
        &hub_ts,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );

    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&hub_rust) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_host".to_string())),
    };

    append_doc_pending_user_turn(
        hub_ts.as_ref(),
        &ws,
        sid,
        "t_fin",
        "late pending user row for finished-without-endedAt turn",
    );
    sync_room_delta_between_hubs(
        &hub_ts,
        &hub_rust,
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );

    tokio::time::timeout(Duration::from_secs(3), async {
        let mut rx = push_sink_rust.doc_notify.subscribe();
        loop {
            if let Ok(Some(entry)) = hub_rust.read_loro_session_history_entry(&ws, sid, "t_fin")
                && entry.get("status").and_then(Value::as_str) != Some("pending")
            {
                return entry;
            }
            if rx.changed().await.is_err() {
                panic!("doc notify closed waiting for t_fin repair");
            }
        }
    })
    .await
    .expect("timed out waiting for late t_fin repair");

    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let _probe_sink = run_probe_turn_inner(
        &probe_ctx,
        &SessionId(sid.to_string()),
        "t_after_failed_repair",
        "confirm after failed repair",
        None,
    )
    .await;

    let repaired = hub_rust
        .read_loro_session_history_entry(&ws, sid, "t_fin")
        .expect("read repaired t_fin")
        .expect("t_fin present");
    assert_eq!(
        repaired.get("status").and_then(Value::as_str),
        Some("failed"),
        "assistant finished:true without numeric endedAt + lastHandledUserMsgId must repair late pending to failed, not handled: {repaired:?}"
    );
    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts.len(),
        1,
        "late t_fin with finished:true assistant must never re-run: {prompts:?}"
    );
    let body = prompts[0]
        .strip_prefix("send_prompt:")
        .expect("send_prompt prefix");
    let (prev_ctx, current_req) = body
        .split_once("\n\n=== End of Previous Context ===\n\n=== Current Request ===\n")
        .expect("cold-start context delimiter");
    assert!(
        prev_ctx.starts_with("=== Previous Conversation Context ===\n")
            && !prev_ctx.contains("=== Current Request ===")
            && !prev_ctx.contains("confirm after failed repair"),
        "expected cold-start context without current request leakage: {prompts:?}"
    );
    assert_eq!(
        current_req, "confirm after failed repair",
        "late t_fin with finished:true assistant must never re-run: {prompts:?}"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_late_repair_skips_import_fence_and_missing_history_turns_even_with_ended_assistant() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let ws = WorkspaceId("ws-late-fence-missing".to_string());
    let rust_mid = MachineId("m-rust-late-fence-missing".to_string());
    let sid = "s-late-fence-missing";

    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid, false);
    hub_rust
        .update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([
                (
                    "importFence".to_string(),
                    json!({
                        "workspaceId": ws.0,
                        "turnIds": ["t_fenced"],
                    }),
                ),
                (
                    "missingHistoryUserMsgIds".to_string(),
                    json!({ "t_missing_map": true }),
                ),
                (
                    "lastMissingHistoryUserMsgId".to_string(),
                    json!("t_missing_last"),
                ),
            ]),
        )
        .expect("seed importFence and missingHistory markers");

    for (idx, (tid, asst_id, ended_at)) in [
        ("t_fenced", "asst_fenced", 1100_u64),
        ("t_missing_map", "asst_missing_map", 1200_u64),
        ("t_missing_last", "asst_missing_last", 1300_u64),
        ("t_ordinary", "asst_ordinary", 1400_u64),
    ]
    .into_iter()
    .enumerate()
    {
        append_doc_pending_user_turn(hub_rust.as_ref(), &ws, sid, tid, tid);
        hub_rust
            .mutate_loro_session_doc(
                &ws,
                sid,
                false,
                &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                    assistant_id: asst_id.to_string(),
                    user_turn_id: tid.to_string(),
                    timestamp: format!("2026-01-01T00:00:0{idx}.000Z"),
                    started_at: ended_at - 100,
                    model_info: None,
                },
            )
            .expect("ensure linked assistant");
        hub_rust
            .mutate_loro_session_doc(
                &ws,
                sid,
                false,
                &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                    assistant_id: asst_id.to_string(),
                    ended_at,
                    error_text: None,
                },
            )
            .expect("finish linked assistant with endedAt");
    }

    let dp_wrap = Arc::new(BlockingReadHistoryDataPlane::new(Arc::clone(&hub_rust)));
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&dp_wrap) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_host".to_string())),
    };

    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );

    tokio::time::timeout(Duration::from_secs(3), async {
        let mut rx = push_sink_rust.doc_notify.subscribe();
        loop {
            if let Ok(Some(entry)) =
                hub_rust.read_loro_session_history_entry(&ws, sid, "t_ordinary")
                && entry.get("status").and_then(Value::as_str) == Some("handled")
            {
                return;
            }
            if rx.changed().await.is_err() {
                panic!("doc notify closed waiting for t_ordinary repair");
            }
        }
    })
    .await
    .expect("timed out waiting for ordinary turn repair");

    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let _probe_sink = run_probe_turn_inner(
        &probe_ctx,
        &SessionId(sid.to_string()),
        "t_after_fence_skip",
        "confirm normal turn after fenced skip",
        None,
    )
    .await;

    for untouched in ["t_fenced", "t_missing_map", "t_missing_last"] {
        let entry = hub_rust
            .read_loro_session_history_entry(&ws, sid, untouched)
            .expect("read excluded turn")
            .expect("excluded turn present");
        assert_eq!(
            entry.get("status").and_then(Value::as_str),
            Some("pending"),
            "{untouched} must remain pending instead of handled: {entry:?}"
        );
    }

    let mutations = dp_wrap.mutations_for_session(sid);
    for untouched in ["t_fenced", "t_missing_map", "t_missing_last"] {
        assert!(
            !mutations.iter().any(|m| m.contains(untouched)),
            "{untouched} must receive zero SetUserTurnStatus repair mutations: {mutations:?}"
        );
    }
    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts.len(),
        1,
        "excluded pending turns must not dispatch or repair: {prompts:?}"
    );
    let body = prompts[0]
        .strip_prefix("send_prompt:")
        .expect("send_prompt prefix");
    let (prev_ctx, current_req) = body
        .split_once("\n\n=== End of Previous Context ===\n\n=== Current Request ===\n")
        .expect("cold-start context delimiter");
    assert!(
        prev_ctx.starts_with("=== Previous Conversation Context ===\n")
            && !prev_ctx.contains("=== Current Request ===")
            && !prev_ctx.contains("confirm normal turn after fenced skip"),
        "expected cold-start context without current request leakage: {prompts:?}"
    );
    assert_eq!(
        current_req, "confirm normal turn after fenced skip",
        "excluded pending turns must not dispatch or repair: {prompts:?}"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loro_late_repair_same_owner_canceled_row_never_overwritten() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let ws = WorkspaceId("ws-same-owner-canceled".to_string());
    let rust_mid = MachineId("m-rust-same-owner-canceled".to_string());
    let sid = "s-same-owner-canceled";

    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid, false);
    append_doc_pending_user_turn(
        hub_rust.as_ref(),
        &ws,
        sid,
        "t_same_cancel",
        "canceled same owner",
    );
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_same_cancel".to_string(),
                user_turn_id: "t_same_cancel".to_string(),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
                started_at: 3000,
                model_info: None,
            },
        )
        .expect("ensure same-owner assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_same_cancel".to_string(),
                ended_at: 3100,
                error_text: None,
            },
        )
        .expect("finish same-owner assistant");

    let dp_wrap = Arc::new(BlockingReadHistoryDataPlane::new(Arc::clone(&hub_rust)));
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&dp_wrap) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(1),
        account_id: Some(UserId("u_host".to_string())),
    };

    let (entered_rx, release_tx) = dp_wrap.arm_history_gate(sid);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_rx)
        .await
        .expect("same-owner test did not block on history read")
        .expect("entered_rx channel closed");

    // Ownership remains on rust_mid (`ownership_lost == false`); only row status flips to canceled.
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_same_cancel".to_string(),
                status: "canceled".to_string(),
                mark_read: true,
            },
        )
        .expect("cancel row while same owner");

    dp_wrap.clear_mutations();
    let repair_watch = dp_wrap.arm_repair_attempt_watch(sid);
    let pending_after_same = dp_wrap.arm_pending_turns_watch(sid);
    let doc_signals_before = *push_sink_rust.doc_notify.subscribe().borrow();
    release_tx.send(()).expect("release same-owner gate");
    let outcome = tokio::time::timeout(Duration::from_secs(3), repair_watch)
        .await
        .expect("conditional repair not invoked")
        .expect("repair_watch channel closed");
    tokio::time::timeout(Duration::from_secs(3), pending_after_same)
        .await
        .expect("drain loop did not finish after same-owner canceled repair")
        .expect("pending_watch channel closed");
    assert!(
        !outcome.applied,
        "conditional repair must reject already-canceled row even when Meta ownership stayed on rust_mid"
    );
    assert!(
        dp_wrap.repair_mutations_for_session(sid).is_empty(),
        "must apply zero repair writes for canceled same-owner row: {:?}",
        dp_wrap.mutations_for_session(sid)
    );
    assert_eq!(
        *push_sink_rust.doc_notify.subscribe().borrow(),
        doc_signals_before,
        "unapplied repair must not emit Doc repair notifications"
    );

    let caller_entry = hub_rust
        .read_loro_session_history_entry(&ws, sid, "t_same_cancel")
        .expect("read t_same_cancel")
        .expect("t_same_cancel present");
    assert_eq!(
        caller_entry.get("status").and_then(Value::as_str),
        Some("canceled"),
        "same-owner canceled row must not be overwritten to handled: {caller_entry:?}"
    );

    let probe_ctx = ProbeCtx {
        runtime: &runtime_rust,
        hub: &hub_rust,
        caller: &caller,
        ws: &ws,
        acp_state: &acp_state,
        push_sink: &push_sink_rust,
    };
    let _probe_sink = run_probe_turn_inner(
        &probe_ctx,
        &SessionId(sid.to_string()),
        "t_after_same_owner_cancel",
        "confirm same-owner valid turn executes",
        None,
    )
    .await;
    let prompts: Vec<String> = acp_state
        .actions
        .lock()
        .expect("actions")
        .iter()
        .filter(|a| a.starts_with("send_prompt:"))
        .cloned()
        .collect();
    assert_eq!(
        prompts.len(),
        1,
        "only follow-up valid turn should execute: {prompts:?}"
    );
    let body = prompts[0]
        .strip_prefix("send_prompt:")
        .expect("send_prompt prefix");
    let (prev_ctx, current_req) = body
        .split_once("\n\n=== End of Previous Context ===\n\n=== Current Request ===\n")
        .expect("cold-start context delimiter");
    assert!(
        prev_ctx.starts_with("=== Previous Conversation Context ===\n")
            && !prev_ctx.contains("=== Current Request ===")
            && !prev_ctx.contains("confirm same-owner valid turn executes"),
        "expected cold-start context without current request leakage: {prompts:?}"
    );
    assert_eq!(
        current_req, "confirm same-owner valid turn executes",
        "only follow-up valid turn should execute: {prompts:?}"
    );

    runtime_rust.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn roost_late_repair_updates_visible_status_and_rejects_concurrent_cancel_without_notify() {
    let dir_rust = tempfile::tempdir().expect("dir_rust");
    let ws = WorkspaceId("ws-roost-late-repair".to_string());
    let rust_mid = MachineId("m-rust-roost-late-repair".to_string());
    let sid = "s-roost-late-repair";

    let hub_rust = lody_engine::LoroEngineHub::open_dir(dir_rust.path(), rust_mid.clone())
        .expect("open rust hub");
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, sid, false);
    hub_rust
        .update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([("historyBackend".to_string(), json!("roost"))]),
        )
        .expect("set roost historyBackend");

    // Seed unsealed pending user turn + ended assistant in Roost.
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            true,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t_roost_ok".to_string(),
                user_id: "u_host".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "roost turn settled".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "roost turn settled",
                    "cliType": "custom",
                    "agentType": "ok",
                    "agentConfigId": "cfg-1",
                }),
                timestamp: "2026-01-01T00:00:01.000Z".to_string(),
            },
        )
        .expect("append roost user turn");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            true,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_roost_ok".to_string(),
                user_turn_id: "t_roost_ok".to_string(),
                timestamp: "2026-01-01T00:00:01.100Z".to_string(),
                started_at: 1000,
                model_info: None,
            },
        )
        .expect("ensure roost assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            sid,
            true,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_roost_ok".to_string(),
                ended_at: 1100,
                error_text: None,
            },
        )
        .expect("finish roost assistant");

    let dp_wrap = Arc::new(BlockingReadHistoryDataPlane::new(Arc::clone(&hub_rust)));
    let acp_state = Arc::new(RecordingAcpState::default());
    let history = Arc::new(MemoryHistory::default());
    let inbox: Arc<dyn InboxStorePort> = Arc::new(MemoryInbox::default());
    let (runtime_rust, _repo_rust, push_sink_rust) = build_real_loro_runtime_with_hub_and_dp(
        dir_rust.path(),
        &rust_mid,
        Arc::clone(&hub_rust),
        Arc::clone(&dp_wrap) as Arc<dyn DataPlaneSyncPort>,
        Arc::clone(&acp_state),
        history,
        inbox,
    );

    let repair_ok_watch = dp_wrap.arm_repair_attempt_watch(sid);
    let pending_ok_watch = dp_wrap.arm_pending_turns_watch(sid);
    let doc_signals_before_ok = *push_sink_rust.doc_notify.subscribe().borrow();
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    let ok_outcome = tokio::time::timeout(Duration::from_secs(3), repair_ok_watch)
        .await
        .expect("roost repair not invoked")
        .expect("repair_watch channel closed");
    tokio::time::timeout(Duration::from_secs(3), pending_ok_watch)
        .await
        .expect("drain loop did not complete Phase 1")
        .expect("pending_ok_watch channel closed");
    assert!(ok_outcome.applied && ok_outcome.is_roost);
    assert!(
        *push_sink_rust.doc_notify.subscribe().borrow() > doc_signals_before_ok,
        "applied Roost repair must notify Doc listeners once"
    );
    let ok_entries = hub_rust
        .roost_read_raw_entries(&ws, sid)
        .expect("read roost entries");
    let repaired_ok = ok_entries
        .iter()
        .rev()
        .find(|e| e.get("id").and_then(Value::as_str) == Some("t_roost_ok"))
        .expect("t_roost_ok present");
    assert_eq!(
        repaired_ok.get("status").and_then(Value::as_str),
        Some("handled"),
        "visible Roost user row should repair to handled: {repaired_ok:?}"
    );
    assert_eq!(repaired_ok.get("read").and_then(Value::as_bool), Some(true));

    // Phase 2: concurrent cancel during blocked `roost_read_raw_entries` rejects write without
    // emitting repaired Doc notification or overwriting canceled row.
    // A second session: the first one's drain is still finishing, and could take the gated read.
    let race_sid = "s-roost-late-repair-race";
    seed_loro_session_with_agent(&hub_rust, &ws, &rust_mid, race_sid, false);
    hub_rust
        .update_loro_session_meta_fields(
            &ws,
            race_sid,
            &BTreeMap::from([("historyBackend".to_string(), json!("roost"))]),
        )
        .expect("set roost historyBackend");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            race_sid,
            true,
            &lody_ports::LoroSessionDocMutation::AppendUserTurn {
                turn_id: "t_roost_race".to_string(),
                user_id: "u_host".to_string(),
                author: None,
                status: "pending".to_string(),
                text: "roost turn race".to_string(),
                items: None,
                input_config: json!({
                    "prompt": "roost turn race",
                    "cliType": "custom",
                    "agentType": "ok",
                    "agentConfigId": "cfg-1",
                }),
                timestamp: "2026-01-01T00:00:02.000Z".to_string(),
            },
        )
        .expect("append second roost user turn");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            race_sid,
            true,
            &lody_ports::LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "asst_roost_race".to_string(),
                user_turn_id: "t_roost_race".to_string(),
                timestamp: "2026-01-01T00:00:02.100Z".to_string(),
                started_at: 2000,
                model_info: None,
            },
        )
        .expect("ensure second roost assistant");
    hub_rust
        .mutate_loro_session_doc(
            &ws,
            race_sid,
            true,
            &lody_ports::LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "asst_roost_race".to_string(),
                ended_at: 2100,
                error_text: None,
            },
        )
        .expect("finish second roost assistant");

    let (entered_roost, release_roost) = dp_wrap.arm_history_gate(race_sid);
    runtime_rust.notify_data_plane_room_changed(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{race_sid}"),
        },
    );
    tokio::time::timeout(Duration::from_secs(3), entered_roost)
        .await
        .expect("roost_read_raw_entries did not block")
        .expect("entered_roost channel closed");

    hub_rust
        .mutate_loro_session_doc(
            &ws,
            race_sid,
            true,
            &lody_ports::LoroSessionDocMutation::SetUserTurnStatus {
                turn_id: "t_roost_race".to_string(),
                status: "canceled".to_string(),
                mark_read: true,
            },
        )
        .expect("cancel roost row while blocked");

    dp_wrap.clear_mutations();
    let repair_race_watch = dp_wrap.arm_repair_attempt_watch(race_sid);
    let pending_after_race = dp_wrap.arm_pending_turns_watch(race_sid);
    let doc_signals_before_race = *push_sink_rust.doc_notify.subscribe().borrow();
    release_roost.send(()).expect("release roost gate");

    let race_outcome = tokio::time::timeout(Duration::from_secs(3), repair_race_watch)
        .await
        .expect("roost conditional repair not invoked")
        .expect("repair_watch channel closed");
    tokio::time::timeout(Duration::from_secs(3), pending_after_race)
        .await
        .expect("drain loop did not finish after rejected roost repair")
        .expect("pending_watch channel closed");
    assert!(
        !race_outcome.applied && race_outcome.is_roost,
        "canceled Roost row must not be repaired"
    );
    assert!(
        dp_wrap.repair_mutations_for_session(race_sid).is_empty(),
        "rejected Roost repair must record zero applied mutations: {:?}",
        dp_wrap.mutations_for_session(race_sid)
    );
    assert_eq!(
        *push_sink_rust.doc_notify.subscribe().borrow(),
        doc_signals_before_race,
        "rejected Roost repair must not fire repaired Doc notification"
    );
    let after_race_entries = hub_rust
        .roost_read_raw_entries(&ws, race_sid)
        .expect("re-read roost entries");
    let race_entry = after_race_entries
        .iter()
        .rev()
        .find(|e| e.get("id").and_then(Value::as_str) == Some("t_roost_race"))
        .expect("t_roost_race present");
    assert_eq!(
        race_entry.get("status").and_then(Value::as_str),
        Some("canceled"),
        "canceled Roost row must stay canceled: {race_entry:?}"
    );

    runtime_rust.shutdown().await;
}
