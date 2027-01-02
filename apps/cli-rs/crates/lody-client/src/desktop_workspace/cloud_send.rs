//! One direct human input on an observed, owned Roost conversation.
//! Only a server-minted fresh input reaches admission. Receipt lookup never
//! enters the send path, publishes Meta, advances a queue or wakes a machine.

use super::{DesktopWindow, NextCloudHistory, SessionAccess, denied, stale};
use crate::desktop_workspace::{
    CloudReceiptContext, PlaintextCloudReceipt, resolve_cloud_input_receipt,
};
use crate::host_bridge::{EncryptedTurnAction, EncryptedTurnTarget};
use crate::rooms::{session_doc, session_roost_id};
use crate::rpc::{
    best_effort_feature_rpc, load_session_meta_fields_cas, now_epoch_ms, now_iso,
    preflight_cloud_text, read_session_doc_root,
    roost_access::{assert_roost_write_allowed, is_roost_session},
    roost_write::{
        EncryptedSubmission, RoostSendTurnContext, RoostUserEntryInput,
        build_lody_message_envelope, build_roost_user_entry, load_roost_writer_identity,
        meta_fields_mark_turn_retired, meta_indicates_session_busy, read_recorded_once_turn_id,
        roost_binding_key_b64, send_bound_roost_turn, send_roost_direct_turn,
    },
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync_roost::fetch_roost_turns_batch;
use lody_mobile_projection::{RawRoostTurn, SendTurnResult, validate_uuid_like};
use lody_ports::{EntitlementStatus, PlatformCapability, PortError, PortErrorKind, PortResult};
use loro_repo_client::ReadMode;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    sync::{Arc, OnceLock, Weak},
};

type Fields = BTreeMap<String, Value>;

fn report_input_failure(stage: &'static str) -> impl FnOnce(&PortError) {
    move |error| {
        lody_telemetry::tracing::warn!(stage, kind=?error.kind, code=?error.code, "Next cloud input check failed");
    }
}

fn entitlement_allows_send(status: EntitlementStatus) -> bool {
    matches!(
        status,
        EntitlementStatus::Active
            | EntitlementStatus::GracePeriod {
                remaining_secs: 1..,
                ..
            }
    )
}

fn unavailable() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "cloud input unavailable")
}

fn digest(value: &impl Serialize) -> PortResult<[u8; 32]> {
    Ok(Sha256::digest(serde_json::to_vec(value).map_err(|_| unavailable())?).into())
}

fn active(fields: &Fields) -> Option<&str> {
    ["processingUserMsgId", "processingOwnedInputId"]
        .into_iter()
        .find_map(|key| {
            fields.get(key)?.as_str().filter(|id| {
                !id.is_empty()
                    && id.len() <= 256
                    && id.trim() == *id
                    && *id != "cancel-active"
                    && !id.chars().any(char::is_control)
                    && !meta_fields_mark_turn_retired(fields, id)
            })
        })
}

fn eligible(fields: &Fields, machine: &str, user: &str) -> bool {
    is_roost_session(fields)
        && fields.get("machineId").and_then(Value::as_str) == Some(machine)
        && fields.get("userId").and_then(Value::as_str) == Some(user)
        && fields.get("parentSessionId").is_none_or(Value::is_null)
        && fields.get("isArchived").is_none_or(|v| v == false)
        && fields.get("isDeleted").is_none_or(|v| v == false)
}

/// Serialize submissions to this target across windows, not receipts or stops.
struct Submission(String);

fn active_submissions() -> &'static Mutex<HashSet<String>> {
    static ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    ACTIVE.get_or_init(Mutex::default)
}

impl Submission {
    fn begin(target: String) -> PortResult<Self> {
        if !active_submissions().lock().insert(target.clone()) {
            return Err(unavailable());
        }
        Ok(Self(target))
    }
}

impl Drop for Submission {
    fn drop(&mut self) {
        active_submissions().lock().remove(&self.0);
    }
}

/// The existing once index identifies an immutable, sealed physical turn.
/// It contains no original route, so a small process-local binding is also
/// required. Losing it on restart or eviction means unknown, never replay.
#[derive(Clone)]
struct Evidence {
    runtime: Weak<LodyClientRuntime>,
    target: String,
    id: String,
    writer: String,
    envelope: [u8; 32],
}

fn bindings() -> &'static Mutex<VecDeque<Evidence>> {
    static PENDING: OnceLock<Mutex<VecDeque<Evidence>>> = OnceLock::new();
    PENDING.get_or_init(Mutex::default)
}

impl Evidence {
    fn remember(&self) -> PortResult<()> {
        let mut all = bindings().lock();
        all.retain(|item| item.runtime.strong_count() != 0);
        if all.iter().any(|item| item.id == self.id) {
            return Err(stale());
        }
        if all.len() >= 512 {
            all.pop_front();
        }
        all.push_back(self.clone());
        Ok(())
    }

    fn find(runtime: &Arc<LodyClientRuntime>, target: &str, id: &str) -> Option<Self> {
        let source = Arc::downgrade(runtime);
        bindings()
            .lock()
            .iter()
            .find(|item| item.runtime.ptr_eq(&source) && item.target == target && item.id == id)
            .cloned()
    }

    fn matches(&self, turn: &RawRoostTurn, physical: &str) -> PortResult<bool> {
        if turn.turn_id != physical
            || !turn.sealed
            || !turn.body_verified
            || !turn.hash_verified
            || turn.sealed_hash.is_none()
        {
            return Ok(false);
        }
        if turn.owner_hex != self.writer || digest(&turn.content)? != self.envelope {
            return Err(stale());
        }
        Ok(true)
    }
}

impl NextCloudHistory {
    /// The server compares this native mode to the scope before consuming a
    /// ticket. Neither a caller-supplied flag nor a failed key lookup can
    /// choose the ordinary path.
    pub fn encrypted_input(&self) -> bool {
        self.reader.encrypted.is_some()
    }

    fn personal_target(&self) -> PortResult<Option<EncryptedTurnTarget<'_>>> {
        self.reader
            .encrypted
            .as_ref()
            .map(|access| access.turn_target(&self.session, &self.machine))
            .transpose()
    }

    /// The public marker discloses no deployment URL, principal or machine ID.
    pub fn cloud_target_id(&self) -> PortResult<String> {
        if let Some(target) = self.personal_target()? {
            let permit = target.permit;
            return Ok(hex::encode(digest(&(
                "encrypted-cloud-input-v1",
                &self.reader.server.0,
                target.account,
                &target.workspace.0,
                &target.session.0,
                target.machine,
                &permit.genesis,
                &permit.membership,
                &permit.device,
                &permit.ledger_head,
                permit.generation,
            ))?));
        }
        Ok(hex::encode(digest(&(
            "cloud-input-v1",
            &self.reader.server.0,
            &self.reader.user.0,
            &self.reader.workspace.0,
            &self.session.0,
            &self.machine,
        ))?))
    }

    /// Reuse history ownership, full workspace/session write ACLs and the
    /// pinned namespace. Never use cached visibility as the grant.
    async fn authorized_input(&self, write: bool) -> PortResult<Arc<DesktopWindow>> {
        if self.stop.is_cancelled() {
            return Err(denied());
        }
        let ws = &self.reader.workspace;
        let (window, _, _) = self
            .reader
            .authorize_history(&self.session, &self.machine)
            .await
            .inspect_err(report_input_failure("history"))?;
        if write {
            if window.runtime().workspace_read_only_for(ws)
                || window
                    .runtime()
                    .host_bridge_ref()
                    .remote_machine_rpc()
                    .is_none()
            {
                return Err(denied());
            }
            window
                .authorize_workspace_write(ws)
                .await
                .inspect_err(report_input_failure("workspace_write"))?;
            window
                .authorize_roost_session(ws.clone(), self.session.clone(), SessionAccess::Write)
                .await
                .inspect_err(report_input_failure("target_write"))?;
        }
        self.reader.ready()?;
        let mode_valid = match self.personal_target()? {
            Some(target) => target.current(window.runtime().e2ee_engine().as_ref()),
            None => window.runtime().verified_plain_workspace(ws),
        };
        if !mode_valid || !window.runtime().namespace_has_remote(ws) || self.stop.is_cancelled() {
            return Err(denied());
        }
        Ok(window)
    }

    async fn checked_target(&self) -> PortResult<(Arc<DesktopWindow>, Fields)> {
        if !self.current() {
            return Err(stale());
        }
        let window = self
            .authorized_input(true)
            .await
            .inspect_err(report_input_failure("authorized_input"))?;
        let runtime = window.runtime();
        let ws = &self.reader.workspace;
        let (_, observed) = self.reader.meta.session(&self.session.0)?;
        let observed = observed.ok_or_else(stale)?.into_iter().collect::<Fields>();
        if !eligible(&observed, &self.machine, &self.reader.user.0) {
            return Err(denied());
        }
        // Requires a live remote capability check, not a cached machine row.
        assert_roost_write_allowed(runtime, ws, &observed, None)
            .await
            .inspect_err(report_input_failure("write_allowed"))?;
        let (_, fields) = load_session_meta_fields_cas(runtime, ws, &self.session)
            .await
            .inspect_err(report_input_failure("read_owner"))?;
        if !self.current()
            || !eligible(&fields, &self.machine, &self.reader.user.0)
            || active(&observed) != active(&fields)
        {
            return Err(stale());
        }
        Ok((window, fields))
    }

    // The regular preflight checks entitlement only when a caller supplied it.
    // A renderer cannot be trusted to report a pending checkout. The control
    // backend represents it as a zero-length grace period.
    async fn entitled_to_send(&self, window: &DesktopWindow) -> PortResult<bool> {
        let backend = window.runtime().control_backend();
        if !backend.profile().supports(PlatformCapability::Billing) {
            return Ok(true);
        }
        window
            .next_cloud_identity(&self.reader.server, &self.reader.user)
            .await?;
        if !Arc::ptr_eq(&backend, &window.runtime().control_backend()) {
            return Err(stale());
        }
        let entitlement = backend.entitlement().ok_or_else(unavailable)?;
        let status = entitlement
            .workspace_entitlement(&self.reader.workspace)
            .await?;
        if !Arc::ptr_eq(&backend, &window.runtime().control_backend()) {
            return Err(stale());
        }
        window
            .next_cloud_identity(&self.reader.server, &self.reader.user)
            .await?;
        if !self.current() {
            return Err(stale());
        }
        Ok(entitlement_allows_send(status))
    }

    /// The execution target is the observed processing user turn. Do not
    /// substitute the latest input, an assistant guess or a cancel-active sentinel.
    pub async fn cloud_input_state(&self) -> PortResult<(bool, Option<String>)> {
        let (window, fields) = self.checked_target().await?;
        let turn = active(&fields).map(str::to_owned);
        let allowed = turn.is_none()
            && !meta_indicates_session_busy(&fields, "", &[])
            && !active_submissions()
                .lock()
                .contains(&self.cloud_target_id()?);
        let allowed = allowed
            && self
                .entitled_to_send(&window)
                .await
                .inspect_err(report_input_failure("plan"))?;
        if !self.current() {
            return Err(stale());
        }
        Ok((allowed, turn))
    }

    pub async fn cloud_stop(&self, expected: &str) -> PortResult<bool> {
        let (window, fields) = self.checked_target().await?;
        if active(&fields) != Some(expected) {
            return Err(stale());
        }
        if let Some(target) = self.personal_target()? {
            let rpc = window
                .runtime()
                .host_bridge_ref()
                .remote_machine_rpc()
                .ok_or_else(denied)?;
            let reply = rpc
                .send_encrypted_turn(&target, EncryptedTurnAction::Stop { id: expected })
                .await
                .map_err(|error| match error.kind {
                    PortErrorKind::Timeout => unavailable(),
                    _ => error,
                })?;
            let Some(reply) = reply else {
                return Ok(false);
            };
            self.reader
                .authorize_history(&self.session, &self.machine)
                .await
                .inspect_err(report_input_failure("history"))?;
            return Ok(reply.result["type"] == "session/cancel_response"
                && reply.result["sessionId"] == self.session.0
                && reply.result["success"] == true);
        }
        let request = json!({
            "sessionId": self.session.0,
            "turnId": expected,
            "cancelId": crate::util::random_uuid_v4()?,
            "pauseInbox": false,
        });
        let result = best_effort_feature_rpc(
            window.runtime(),
            &self.reader.workspace,
            &self.machine,
            "session/cancel",
            request,
        )
        .await;
        // No cancellation marker fallback. A transport failure or an old
        // reply lacking the exact response envelope cannot imply success.
        Ok(result.is_ok_and(|reply| {
            reply["type"] == "session/cancel_response"
                && reply["sessionId"] == self.session.0
                && reply["success"] == true
        }))
    }

    pub async fn cloud_submit(&self, id: &str, text: &str) -> PortResult<PlaintextCloudReceipt> {
        if !validate_uuid_like(id) || text.len() > 8192 || text.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid cloud text",
            ));
        }
        let target = self.cloud_target_id()?;
        let _submission = Submission::begin(target.clone())?;
        let (window, fields) = self.checked_target().await?;
        if active(&fields).is_some() {
            return Err(stale());
        }
        if !self
            .entitled_to_send(&window)
            .await
            .inspect_err(report_input_failure("plan"))?
        {
            return Err(denied());
        }
        let runtime = window.runtime();
        let ws = &self.reader.workspace;
        let (ns, catalog, sessions) = runtime
            .connected_write_context(ws, &self.reader.user.0)
            .await?;
        if !sessions.is_remote_configured() || sessions.is_workspace_receive_halted() {
            return Err(unavailable());
        }
        let doc = session_doc(&ns, &self.session);
        let now = now_epoch_ms(runtime);
        let timestamp = now_iso(now);
        let context = RoostSendTurnContext {
            runtime,
            ws,
            ns: &ns,
            sid: &self.session,
            doc: &doc,
            catalog_coord: &catalog,
            session_coord: &sessions,
            meta_fields: &fields,
            target_machine_id: &self.machine,
            turn_id: id.to_owned(),
            user_id: &self.reader.user.0,
            now_ms: now,
            iso: &timestamp,
            composed_text: text.trim(),
            input_config: &Value::Null,
            e2ee_intent: None,
            background_task_id: None,
        };
        let personal = self.personal_target()?;
        let (config, intent) = Box::pin(preflight_cloud_text(&context, personal.as_ref()))
            .await
            .inspect_err(report_input_failure("preflight"))?;
        let context = RoostSendTurnContext {
            input_config: &config,
            e2ee_intent: intent.as_deref(),
            ..context
        };
        let roost = ns.roost(session_roost_id(ws, &self.session));
        let key = roost_binding_key_b64("message", id, "primary");
        if read_recorded_once_turn_id(&roost, &key).await?.is_some() {
            return Err(stale());
        }
        let (_, writer) = load_roost_writer_identity(runtime).await?;
        let expected = build_roost_user_entry(RoostUserEntryInput {
            turn_id: id,
            user_id: context.user_id,
            timestamp: context.iso,
            input_config: &config,
            fallback_prompt: context.composed_text,
            author: None,
            user_name: None,
            e2ee_intent: context.e2ee_intent,
            derived_from: None,
            background_task_id: None,
            is_steer: false,
            meta_fields: &fields,
        });
        let proof = Evidence {
            runtime: Arc::downgrade(runtime),
            target,
            id: id.to_owned(),
            writer,
            envelope: digest(&build_lody_message_envelope(id, "primary", &expected))?,
        };
        // Recheck the complete binding after all asynchronous preparation.
        self.authorized_input(true)
            .await
            .inspect_err(report_input_failure("authorized_input"))?;
        if !self.current() {
            return Err(stale());
        }
        proof.remember()?;
        let result = if let Some(target) = personal {
            let mut started = false;
            let observed = || self.current();
            let submission = EncryptedSubmission {
                target: &target,
                writer: &proof.writer,
                observed: &observed,
                started: &mut started,
            };
            let outcome = Box::pin(send_bound_roost_turn(context, Some(submission))).await;
            if !started && let Err(error) = outcome {
                return Err(error);
            }
            outcome
        } else {
            Box::pin(send_roost_direct_turn(context))
                .await
                .inspect_err(report_input_failure("seal"))
        };
        if !matches!(result, Ok(SendTurnResult::Accepted { id: ref accepted, .. }) if accepted == id)
        {
            return Ok(PlaintextCloudReceipt::Unknown);
        }
        // Our own seal invalidates the read observation. Bind the response to
        // the same still-authorized owner, not to that old read generation.
        let current = match self
            .reader
            .authorize_history(&self.session, &self.machine)
            .await
            .inspect_err(report_input_failure("history"))
        {
            Ok((current, _, _)) => current,
            Err(error) if error.kind == PortErrorKind::Conflict => {
                return Ok(PlaintextCloudReceipt::Unknown);
            }
            Err(error) => return Err(error),
        };
        if !Arc::ptr_eq(&window, &current) {
            return Err(denied());
        }
        self.prove(&window, &proof).await
    }

    pub async fn cloud_receipt(&self, id: &str) -> PortResult<PlaintextCloudReceipt> {
        let target = self.cloud_target_id()?;
        let window = self.authorized_input(false).await?;
        let runtime = window.runtime();
        let Some(proof) = Evidence::find(runtime, &target, id) else {
            return Ok(PlaintextCloudReceipt::Unknown);
        };
        self.prove(&window, &proof).await
    }

    async fn prove(
        &self,
        window: &DesktopWindow,
        proof: &Evidence,
    ) -> PortResult<PlaintextCloudReceipt> {
        let runtime = window.runtime();
        let id = proof.id.as_str();
        let ws = &self.reader.workspace;
        let ns = runtime.open_namespace(ws).await?;
        let roost = ns.roost(session_roost_id(ws, &self.session));
        let key = roost_binding_key_b64("message", id, "primary");
        let Some(physical) = read_recorded_once_turn_id(&roost, &key).await? else {
            return Ok(PlaintextCloudReceipt::Unknown);
        };
        let turns = fetch_roost_turns_batch(&roost, vec![physical.clone()], ReadMode::LocalOnly)
            .await
            .map_err(|_| unavailable())?;
        let Some(turn) = turns.get(&physical) else {
            return Ok(PlaintextCloudReceipt::Unknown);
        };
        if !proof.matches(turn, &physical)? {
            return Ok(PlaintextCloudReceipt::Unknown);
        }
        let (_, root) =
            read_session_doc_root(&session_doc(&ns, &self.session), ReadMode::LocalOnly).await?;
        self.reader.ready()?;
        let encrypted = self.encrypted_input();
        if encrypted {
            self.reader
                .authorize_history(&self.session, &self.machine)
                .await
                .inspect_err(report_input_failure("history"))?;
            if self.cloud_target_id()? != proof.target {
                return Err(stale());
            }
        }
        let receipt_matches = root
            .get("humanInputReceipts")
            .and_then(|map| map.get(id))
            .and_then(|entry| entry.get("userId"))
            .and_then(Value::as_str)
            == Some(self.reader.user.0.as_str());
        if !receipt_matches {
            return Ok(PlaintextCloudReceipt::Unknown);
        }
        let meta_fields = load_session_meta_fields_cas(runtime, ws, &self.session)
            .await
            .ok()
            .map(|(_, fields)| fields);
        let remote_configured = runtime.workspace_remote_attached(ws);
        resolve_cloud_input_receipt(CloudReceiptContext {
            runtime,
            ns: &ns,
            ws,
            sid: &self.session,
            meta_fields: meta_fields.as_ref(),
            local_root: Some(&root),
            input_id: id,
            remote_configured,
            encrypted,
            pull_remote: remote_configured,
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::roost_write::normalize_roost_input_config;

    fn session() -> Fields {
        serde_json::from_value(json!({
            "historyBackend":"roost","machineId":"mine","userId":"alice",
            "cliType":"agent","agentType":"agent","modelId":"base"
        }))
        .unwrap()
    }

    #[test]
    fn cloud_receipt_needs_the_original_physical_turn_writer_and_complete_input() {
        let fields = session();
        let config = normalize_roost_input_config(
            &json!({"prompt":"same text","modelId":"base"}),
            "same text",
            &fields,
        );
        let id = "ee438e10-82b3-478f-88fe-20c6b65d5d6f";
        let user = build_roost_user_entry(RoostUserEntryInput {
            turn_id: id,
            user_id: "alice",
            timestamp: "2026-01-02T03:04:05.000Z",
            input_config: &config,
            fallback_prompt: "same text",
            author: None,
            user_name: None,
            e2ee_intent: None,
            derived_from: None,
            background_task_id: None,
            is_steer: false,
            meta_fields: &fields,
        });
        let body = build_lody_message_envelope(id, "primary", &user);
        let proof = Evidence {
            runtime: Weak::new(),
            target: "original-target".into(),
            id: id.into(),
            writer: "ab".repeat(16),
            envelope: digest(&body).unwrap(),
        };
        let physical = "34".repeat(16);
        let read = json!({"status":"found","turn":{
            "turn_id":physical,"owner":proof.writer,"content_json":body.to_string(),
            "sealed":true,"sealed_hash":"11".repeat(32),"hash_verified":true,
            "body_verified":true,"next_seq":1
        }});
        let turn = RawRoostTurn::from_roost_turns_item(&read).unwrap();
        assert!(proof.matches(&turn, &physical).unwrap());
        assert!(!proof.matches(&turn, &"78".repeat(16)).unwrap());
        for key in ["sealed", "body_verified", "hash_verified", "sealed_hash"] {
            let mut incomplete = read.clone();
            incomplete["turn"].as_object_mut().unwrap().remove(key);
            let incomplete = RawRoostTurn::from_roost_turns_item(&incomplete).unwrap();
            assert!(!proof.matches(&incomplete, &physical).unwrap());
        }
        let mut foreign = turn.clone();
        foreign.owner_hex = "77".repeat(16);
        assert_eq!(
            proof.matches(&foreign, &physical).unwrap_err().kind,
            PortErrorKind::Conflict
        );
        // Same author, prompt, writer, input and physical IDs are still
        // insufficient if the original signed member intent was replaced.
        let mut signed = turn.clone();
        signed.content["content"]["e2eeIntent"] = json!("original-intent");
        let signed_proof = Evidence {
            envelope: digest(&signed.content).unwrap(),
            ..proof.clone()
        };
        assert!(signed_proof.matches(&signed, &physical).unwrap());
        assert_eq!(
            signed_proof.matches(&turn, &physical).unwrap_err().kind,
            PortErrorKind::Conflict
        );
        signed.content["content"]["e2eeIntent"] = json!("replacement");
        assert_eq!(
            signed_proof.matches(&signed, &physical).unwrap_err().kind,
            PortErrorKind::Conflict
        );
        let mut other_config = turn;
        other_config.content["content"]["inputConfig"]["modelId"] = json!("other");
        assert_eq!(
            proof.matches(&other_config, &physical).unwrap_err().kind,
            PortErrorKind::Conflict,
        );
    }

    #[test]
    fn cloud_write_rejects_changed_author_machine_or_backend_and_never_targets_the_latest_input() {
        let mut fields = session();
        assert!(eligible(&fields, "mine", "alice"));
        for (key, value) in [
            ("isArchived", json!(true)),
            ("isDeleted", json!(true)),
            ("machineId", json!("other")),
            ("userId", json!("bob")),
            ("parentSessionId", json!("parent")),
            ("historyBackend", json!("loro")),
        ] {
            let mut changed = fields.clone();
            changed.insert(key.into(), value);
            assert!(!eligible(&changed, "mine", "alice"));
        }
        fields.insert("latestUserMsgId".into(), json!("latest"));
        assert!(active(&fields).is_none());
        fields.insert("processingUserMsgId".into(), json!("current"));
        assert_eq!(active(&fields), Some("current"));
        fields.insert("lastHandledUserMsgId".into(), json!("current"));
        assert!(active(&fields).is_none());
        fields.insert("processingUserMsgId".into(), json!("cancel-active"));
        assert!(active(&fields).is_none());
    }

    #[test]
    fn entitlement_blocks_pending_checkout_and_expired_read_only() {
        assert!(entitlement_allows_send(EntitlementStatus::Active));
        assert!(entitlement_allows_send(EntitlementStatus::GracePeriod {
            remaining_secs: 1,
            notice: "grace".into(),
        }));
        assert!(!entitlement_allows_send(EntitlementStatus::GracePeriod {
            remaining_secs: 0,
            notice: "workspace checkout pending".into(),
        }));
        assert!(!entitlement_allows_send(
            EntitlementStatus::ExpiredReadOnly {
                reason: "expired".into(),
            }
        ));
    }
}
