use super::{
    DaemonRuntime, DataPlaneSyncPort, OperationItemStatus, OperationState, RemoteOpTargetContext,
    StoredOperationRecord, WorkspaceId, parse_iso_ms, remote_machine_capabilities,
};
use lody_ports::{
    LocalProjectId, MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind,
    PortResult, UserId,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::Value;
use std::{collections::BTreeMap, sync::Arc};

/// Only the first admission has this observation. Recovery can deliver the
/// input again, but must never infer a cancellation target from later history.
pub(crate) struct RemoteInterrupt {
    session_id: String,
    machine_id: String,
    project_id: Option<String>,
    agent_config_id: Option<String>,
    assistant_id: String,
    previous_request_id: Option<String>,
    previous_marker: Option<String>,
}

fn active_assistant(entries: &[Value]) -> Option<&str> {
    let latest = entries
        .iter()
        .rev()
        .find(|entry| entry["role"] == "assistant")?;
    if super::assistant_entry_is_terminal(latest) {
        return None;
    }
    latest
        .get("id")?
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

impl RemoteInterrupt {
    pub(super) fn observe(
        dp: &Arc<dyn DataPlaneSyncPort>,
        ws: &WorkspaceId,
        meta: &super::NormalizedSessionMeta,
        entries: &[Value],
    ) -> Option<Self> {
        let assistant_id = active_assistant(entries)?.to_owned();
        let Ok(Some(binding)) = dp.read_session_meta_entry(ws, &meta.id) else {
            return None;
        };
        let Ok(ctrl) = dp.read_loro_session_control(ws, &meta.id) else {
            return None;
        };
        Some(Self {
            session_id: meta.id.clone(),
            machine_id: meta.machine_id.clone(),
            project_id: super::extract_local_project_id_from_meta(meta),
            agent_config_id: meta.agent_config_id.clone(),
            assistant_id,
            previous_request_id: ctrl.cancel_request_id,
            previous_marker: binding.last_canceled_turn,
        })
    }
}

impl DaemonRuntime {
    /// The first push already admitted this input. Failure here keeps it queued.
    pub(crate) async fn interrupt_remote_chat(
        &self,
        target: &RemoteInterrupt,
        op: &StoredOperationRecord,
        user_turn_id: &str,
    ) -> bool {
        match self
            .publish_remote_interrupt(target, op, user_turn_id)
            .await
        {
            Ok(sent) => sent,
            Err(err) => {
                Err::<(), _>(err).log_warn_if_err("mcp_remote_dispatch.interrupt");
                false
            }
        }
    }

    async fn publish_remote_interrupt(
        &self,
        target: &RemoteInterrupt,
        op: &StoredOperationRecord,
        user_turn_id: &str,
    ) -> PortResult<bool> {
        let Some(dp) = &self.data_plane else {
            return Ok(false);
        };
        let ws = WorkspaceId(op.workspace_id.clone());
        let sid = &target.session_id;
        let Some(deadline) = parse_iso_ms(&op.deadline_at) else {
            return Ok(false);
        };
        let Some(item) = op.items.iter().find(|item| {
            item.input_durable
                && item.status == OperationItemStatus::Accepted
                && item.target_session_id.as_ref() == Some(sid)
                && item.user_turn_id.as_deref() == Some(user_turn_id)
        }) else {
            return Ok(false);
        };
        if op.state != OperationState::Active
            || op.requester_session_id == *sid
            || self.deps.clock.now_epoch_ms().as_i64() >= deadline
            || self.root_cancel.is_cancelled()
        {
            return Ok(false);
        }
        let ctx = RemoteOpTargetContext {
            target_sid: sid.clone(),
            user_turn_id: user_turn_id.to_owned(),
            item_index: item.index,
            standalone: item.standalone,
            input_durable: item.input_durable,
            expected_machine_id: target.machine_id.clone(),
            cmd_local_project_id: target.project_id.clone(),
            cmd_agent_config_id: target.agent_config_id.clone(),
        };
        if self
            .revalidate_active_remote_operation_before_push(dp, &ws, op, &ctx)
            .await
            .is_err()
        {
            return Ok(false);
        }
        // A concurrent Stop or promotion on the other machine takes precedence.
        let Some(handle) = self.remote_sync_handle_cloned() else {
            return Ok(false);
        };
        if self
            .sync_remote_session_doc(&handle, &ws, sid)
            .await
            .is_err()
        {
            return Ok(false);
        }
        let (entries, _) = self
            .read_session_raw_history_entries(
                &ws,
                sid,
                super::read_session_history_backend(dp, &ws, sid).as_deref(),
            )
            .await?;
        if active_assistant(&entries) != Some(target.assistant_id.as_str()) {
            return Ok(false);
        }

        // The target or the operation may have changed during the network reads.
        let deps = Arc::clone(&self.deps);
        let requester = op.requester_session_id.clone();
        let operation = op.operation_id.clone();
        // Chat delegation alone does not grant the session_cancel permission.
        let check = MachineAccessCheck {
            workspace_id: ws.clone(),
            requester_user_id: UserId(op.requester_user_id.clone()),
            machine_id: Some(MachineId(target.machine_id.clone())),
            local_project_id: target.project_id.clone().map(LocalProjectId),
        };
        let fresh = tokio::task::spawn_blocking(move || {
            let Some(backend) = &deps.backend else {
                return Ok(None);
            };
            if !matches!(
                backend.control_plane().verify_machine_access(&check)?,
                MachineAccessDecision::Allowed
            ) {
                return Ok(None);
            }
            deps.inbox
                .get_operation_for_requester(&requester, &operation)
        })
        .await
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))??;
        if !fresh.is_some_and(|fresh| {
            fresh.state == OperationState::Active
                && fresh.requester_user_id == op.requester_user_id
                && fresh.items.contains(item)
        }) || self.root_cancel.is_cancelled()
            || self.deps.clock.now_epoch_ms().as_i64() >= deadline
            || self
                .verify_remote_workspace_security_mode(&ws, "Remote session interrupt")
                .is_err()
        {
            return Ok(false);
        }
        // A legacy raw lastCanceledTurn may pause the very input we just saved.
        let supports_policy = remote_machine_capabilities(dp, &ws, &target.machine_id)
            .and_then(|caps| caps.get("sessionCancelPolicy")?.as_u64())
            .is_some_and(|version| version >= 1);
        let Some(meta) = dp.read_session_meta_entry(&ws, sid)? else {
            return Ok(false);
        };
        if !supports_policy
            || meta.is_archived
            || meta.is_deleted
            || meta.machine_id != target.machine_id
            || meta.owner_user_id.as_ref() != Some(&op.requester_user_id)
            || meta.processing_user_msg_id.as_deref() == Some(user_turn_id)
            || meta.last_handled_user_msg_id.as_deref() == Some(user_turn_id)
            || meta.last_canceled_turn != target.previous_marker
        {
            return Ok(false);
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        if !dp.interrupt_queued_turn(
            &ws,
            sid,
            user_turn_id,
            &target.assistant_id,
            target.previous_request_id.as_deref(),
            &request_id,
        )? {
            return Ok(false);
        }
        let marker = Value::String(format!("cancel-request:{request_id}"));
        dp.update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([("lastCanceledTurn".to_owned(), marker)]),
        )?;
        self.dispatch_remote_session_write_with_fence(&ws, sid, Some(deadline))
            .await?;
        Ok(true)
    }
}
