//! Bounded local automation adapter for Desktop Next (`nextAutomation`).
//!
//! Exposes only SQLite-paginated run history (`AutomationActivities`), sanitized
//! wait inspection, per-session settings, toggling the two safe boolean policy
//! flags (`recoverCapacity`, `archiveAfterMerge`), and cancellation of an
//! inspected wait or its unsubmitted continuation by the verified local plaintext
//! owner.

use super::{Host, Owner, parse, wire};
use lody_app::{AppQuery, AppResponse, VerifiedPrincipal, local_roost};
use lody_app_protocol::next::{Error, SessionId};
use lody_ports::{
    AutomationActivityCursor, AutomationWaitState, PortError, PortErrorKind, is_local_workspace_id,
};
use lody_runtime::{DaemonRuntime, LocalWaitCancellation};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const DEFAULT_ACTIVITY_LIMIT: usize = 20;
const MAX_ACTIVITY_LIMIT: usize = 50;
const MAX_ITEM_ID_BYTES: usize = 128;
const MAX_JS_SAFE_INT: u64 = 9_007_199_254_740_991;

const SAFE_WAIT_KEYS: &[&str] = &[
    "id",
    "sessionId",
    "workspaceId",
    "ownerUserId",
    "ownerMachineId",
    "key",
    "reason",
    "intervalMs",
    "expiresAt",
    "createdAt",
    "updatedAt",
    "nextCheckAt",
    "checks",
    "consecutiveErrors",
    "state",
    "lastError",
    "invocationId",
];

/// Optional request fields may be omitted, never sent as `null`.
fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum AutomationFlagKey {
    RecoverCapacity,
    ArchiveAfterMerge,
}

impl AutomationFlagKey {
    const fn as_str(self) -> &'static str {
        match self {
            Self::RecoverCapacity => "recoverCapacity",
            Self::ArchiveAfterMerge => "archiveAfterMerge",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum AutomationRequest {
    #[serde(rename_all = "camelCase")]
    Activities {
        #[serde(default, deserialize_with = "present_non_null")]
        session_id: Option<SessionId>,
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        before: Option<AutomationActivityCursor>,
    },
    #[serde(rename_all = "camelCase")]
    Show { item_id: String },
    #[serde(rename_all = "camelCase")]
    Settings { session_id: SessionId },
    #[serde(rename_all = "camelCase")]
    Configure {
        session_id: SessionId,
        key: AutomationFlagKey,
        expected: bool,
        enabled: bool,
        expected_revision: u64,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        item_id: String,
        session_id: SessionId,
        expected_state: AutomationWaitState,
        expected_updated_at: i64,
        #[serde(default, deserialize_with = "present_non_null")]
        expected_invocation_id: Option<String>,
    },
}

fn is_valid_token(raw: &str, max_bytes: usize) -> bool {
    !raw.is_empty()
        && raw.len() <= max_bytes
        && raw == raw.trim()
        && !raw.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn validate_request(req: &AutomationRequest) -> Result<(), Error> {
    match req {
        AutomationRequest::Activities {
            session_id,
            limit,
            before,
        } => {
            if session_id
                .as_ref()
                .is_some_and(|s| !is_valid_token(&s.0, MAX_ITEM_ID_BYTES))
            {
                return Err(Error::InvalidRequest);
            }
            if limit.is_some_and(|n| n == 0 || n > MAX_ACTIVITY_LIMIT) {
                return Err(Error::InvalidRequest);
            }
            if let Some(cur) = before
                && (cur.updated_at < 0 || !is_valid_token(&cur.id, MAX_ITEM_ID_BYTES))
            {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
        AutomationRequest::Show { item_id } => {
            if !is_valid_token(item_id, MAX_ITEM_ID_BYTES) {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
        AutomationRequest::Settings { session_id } => {
            if !is_valid_token(&session_id.0, MAX_ITEM_ID_BYTES) {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
        AutomationRequest::Configure {
            session_id,
            expected,
            enabled,
            expected_revision,
            ..
        } => {
            if !is_valid_token(&session_id.0, MAX_ITEM_ID_BYTES)
                || expected == enabled
                || *expected_revision > MAX_JS_SAFE_INT
            {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
        AutomationRequest::Cancel {
            item_id,
            session_id,
            expected_state,
            expected_updated_at,
            expected_invocation_id,
        } => {
            let eligible = match (expected_state, expected_invocation_id) {
                (AutomationWaitState::Waiting | AutomationWaitState::Checking, None) => true,
                (AutomationWaitState::Matched | AutomationWaitState::Failed, Some(id)) => {
                    is_valid_token(id, MAX_ITEM_ID_BYTES)
                }
                _ => false,
            };
            if !eligible
                || !is_valid_token(item_id, MAX_ITEM_ID_BYTES)
                || !is_valid_token(&session_id.0, MAX_ITEM_ID_BYTES)
                || !(0..=MAX_JS_SAFE_INT as i64).contains(expected_updated_at)
            {
                return Err(Error::InvalidRequest);
            }
            Ok(())
        }
    }
}

fn check_configure_target(
    session_id: &SessionId,
    meta: &Map<String, Value>,
    owner: &Owner,
) -> Result<(), Error> {
    if !local_roost::visible(&session_id.0, meta, &owner.user.0, &owner.machine.0) {
        return Err(Error::Unauthorized);
    }
    if local_roost::archived(meta) {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn read_safe_revision(obj: &Map<String, Value>, key: &str) -> Result<u64, Error> {
    obj.get(key)
        .and_then(Value::as_u64)
        .filter(|&rev| rev <= MAX_JS_SAFE_INT)
        .ok_or(Error::Unconfirmed)
}

fn project_settings_response(
    session_id: &SessionId,
    mut payload: Value,
) -> Result<(Value, u64, u64), Error> {
    let obj = payload.as_object_mut().ok_or(Error::Unconfirmed)?;
    let rev_val = obj.remove("revisions").ok_or(Error::Unconfirmed)?;
    let rev_obj = rev_val.as_object().ok_or(Error::Unconfirmed)?;
    if rev_obj.len() != 2 {
        return Err(Error::Unconfirmed);
    }
    let recover_rev = read_safe_revision(rev_obj, AutomationFlagKey::RecoverCapacity.as_str())?;
    let archive_rev = read_safe_revision(rev_obj, AutomationFlagKey::ArchiveAfterMerge.as_str())?;
    let out = json!({
        "op": "settings",
        "sessionId": session_id,
        "settings": payload,
        "revisions": {
            "recoverCapacity": recover_rev,
            "archiveAfterMerge": archive_rev,
        },
    });
    Ok((out, recover_rev, archive_rev))
}

fn project_configured_settings(
    session_id: &SessionId,
    key: AutomationFlagKey,
    enabled: bool,
    expected_revision: u64,
    payload: Value,
) -> Result<Value, Error> {
    if payload
        .as_object()
        .and_then(|obj| obj.get(key.as_str()))
        .and_then(Value::as_bool)
        != Some(enabled)
    {
        return Err(Error::Unconfirmed);
    }
    let (out, recover_rev, archive_rev) = project_settings_response(session_id, payload)?;
    let updated_rev = match key {
        AutomationFlagKey::RecoverCapacity => recover_rev,
        AutomationFlagKey::ArchiveAfterMerge => archive_rev,
    };
    if updated_rev <= expected_revision {
        return Err(Error::Unconfirmed);
    }
    Ok(out)
}

fn map_automation_read_error(err: PortError) -> Error {
    use crate::router_helpers::next_wire::{
        DomainConflictPolicy::StaleOnNotFound, OpAccess::Read, port_op,
    };
    port_op("automation.read", Read, StaleOnNotFound, err)
}
fn map_automation_write_error(err: PortError) -> Error {
    use crate::router_helpers::next_wire::{
        DomainConflictPolicy::StaleOnNotFound, OpAccess::Write, port_op,
    };
    port_op("automation.write", Write, StaleOnNotFound, err)
}
#[cfg(test)]
fn map_automation_error(err: PortError) -> Error {
    map_automation_read_error(err)
}

/// Drops executable `program`/`run` specs, `causal`, `result`, `reads`, `evidence`,
/// and flattened `extra` keys before returning a wait record to the renderer.
fn project_wait_public(raw: &Value, owner: &Owner) -> Result<Value, Error> {
    let Some(obj) = raw.as_object() else {
        return Err(Error::Unconfirmed);
    };
    if obj.get("workspaceId").and_then(Value::as_str) != Some(owner.ws.0.as_str())
        || obj.get("ownerUserId").and_then(Value::as_str) != Some(owner.user.0.as_str())
        || obj.get("ownerMachineId").and_then(Value::as_str) != Some(owner.machine.0.as_str())
    {
        return Err(Error::Unauthorized);
    }
    let mut out = Map::new();
    for key in SAFE_WAIT_KEYS {
        if let Some(val) = obj.get(*key) {
            out.insert((*key).to_owned(), val.clone());
        }
    }
    if let Some(continuation) = obj.get("continuation") {
        let id = continuation
            .get("id")
            .and_then(Value::as_str)
            .ok_or(Error::Unconfirmed)?;
        let state = continuation
            .get("state")
            .and_then(Value::as_str)
            .ok_or(Error::Unconfirmed)?;
        if obj.get("invocationId").and_then(Value::as_str) != Some(id) {
            return Err(Error::Unconfirmed);
        }
        out.insert(
            "continuation".to_owned(),
            json!({ "id": id, "state": state }),
        );
    }
    Ok(Value::Object(out))
}

/// Activities are receipts. Preserve their identity for pagination and link
/// to a wait only when the rule, event and condition identify the same wait.
/// In particular, intent.action.parameters can contain the whole next prompt.
pub(super) fn activity_summary(raw: &Value) -> Value {
    let mut out = Map::new();
    for key in [
        "id",
        "kind",
        "state",
        "sessionId",
        "turnId",
        "reason",
        "ruleId",
        "ruleRevision",
        "attempts",
        "createdAt",
        "updatedAt",
        "retryAt",
    ] {
        if let Some(value @ (Value::String(_) | Value::Number(_))) = raw.get(key) {
            out.insert(key.to_owned(), value.clone());
        }
    }
    for (key, pointer) in [
        ("event", "/event/type"),
        ("intent", "/intent/action/kind"),
        ("scope", "/scope/kind"),
    ] {
        if let Some(kind) = raw.pointer(pointer).and_then(Value::as_str) {
            out.insert(key.to_owned(), json!(kind));
        }
    }
    if let Some(id) = raw
        .pointer("/intent/condition/parameters/waitId")
        .and_then(Value::as_str)
        && is_valid_token(id, MAX_ITEM_ID_BYTES)
        && raw
            .pointer("/intent/condition/kind")
            .and_then(Value::as_str)
            == Some("automation.wait.ready")
        && raw.get("ruleId").and_then(Value::as_str) == Some(id)
        && raw.pointer("/event/id").and_then(Value::as_str) == Some(id)
        && raw
            .pointer("/scope/sessionId")
            .and_then(Value::as_str)
            .is_some_and(|sid| {
                is_valid_token(sid, MAX_ITEM_ID_BYTES)
                    && raw.get("sessionId").and_then(Value::as_str) == Some(sid)
            })
    {
        out.insert("waitId".to_owned(), json!(id));
    }
    Value::Object(out)
}

async fn execute_automation(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    owner: &Owner,
    req: AutomationRequest,
) -> Result<Value, Error> {
    match req {
        AutomationRequest::Activities {
            session_id,
            limit,
            before,
        } => {
            let page_limit = limit.unwrap_or(DEFAULT_ACTIVITY_LIMIT);
            let resp = runtime
                .query_async(
                    caller,
                    AppQuery::AutomationActivities {
                        workspace_id: owner.ws.clone(),
                        invoking_session_id: None,
                        target_session_id: session_id,
                        limit: page_limit,
                        before,
                    },
                )
                .await
                .map_err(map_automation_read_error)?;
            let AppResponse::AutomationResult { payload } = resp else {
                return Err(Error::Unconfirmed);
            };
            let items: Vec<_> = payload
                .get("items")
                .and_then(Value::as_array)
                .ok_or(Error::Unconfirmed)?
                .iter()
                .take(page_limit)
                .map(activity_summary)
                .collect();
            let mut out = json!({ "op": "activities", "items": items });
            if let Some(next_cursor) = payload.get("nextCursor")
                && let Some(obj) = out.as_object_mut()
            {
                obj.insert("nextCursor".to_owned(), next_cursor.clone());
            }
            Ok(out)
        }
        AutomationRequest::Show { item_id } => {
            let resp = runtime
                .query_async(
                    caller,
                    AppQuery::AutomationShow {
                        workspace_id: owner.ws.clone(),
                        invoking_session_id: None,
                        item_id: item_id.clone(),
                    },
                )
                .await
                .map_err(map_automation_read_error)?;
            let AppResponse::AutomationResult { payload } = resp else {
                return Err(Error::Unconfirmed);
            };
            let item = project_wait_public(&payload, owner)?;
            if item.get("id").and_then(Value::as_str) != Some(item_id.as_str()) {
                return Err(Error::Stale);
            }
            Ok(json!({ "op": "show", "item": item }))
        }
        AutomationRequest::Settings { session_id } => {
            let payload = runtime
                .local_automation_settings(caller, &owner.machine, &owner.ws, &session_id)
                .await
                .map_err(map_automation_read_error)?;
            project_settings_response(&session_id, payload).map(|(out, _, _)| out)
        }
        AutomationRequest::Configure {
            session_id,
            key,
            expected,
            enabled,
            expected_revision,
        } => {
            let payload = runtime
                .configure_local_automation_flag(
                    caller,
                    &owner.machine,
                    &owner.ws,
                    &session_id,
                    key.as_str(),
                    expected,
                    expected_revision,
                )
                .await
                .map_err(map_automation_write_error)?;
            project_configured_settings(&session_id, key, enabled, expected_revision, payload)
        }
        AutomationRequest::Cancel {
            item_id,
            session_id,
            expected_state,
            expected_updated_at,
            expected_invocation_id,
        } => {
            let payload = runtime
                .cancel_local_automation_wait(
                    caller,
                    &owner.machine,
                    &owner.ws,
                    LocalWaitCancellation {
                        wait_id: item_id.clone(),
                        session_id: session_id.clone(),
                        state: expected_state,
                        updated_at: expected_updated_at,
                        invocation_id: expected_invocation_id,
                    },
                )
                .await
                .map_err(map_automation_write_error)?;
            let item = project_wait_public(&payload, owner)?;
            if item.get("id").and_then(Value::as_str) != Some(item_id.as_str())
                || item.get("sessionId").and_then(Value::as_str) != Some(session_id.0.as_str())
            {
                return Err(Error::Stale);
            }
            Ok(json!({ "op": "cancel", "item": item }))
        }
    }
}

impl Host {
    /// Keep the selected Session visible before a write and before returning any detail.
    pub(super) async fn automation(&self, data: Value) -> Result<Value, Error> {
        let req: AutomationRequest = parse(data)?;
        validate_request(&req)?;
        if !is_local_workspace_id(&self.owner.ws.0) {
            return Err(Error::Unauthorized);
        }
        let runtime = self.server.agent_subsystem.active_runtime();
        self.verify().await?;
        let runtime = runtime.ok_or(Error::Busy)?;
        let is_configure = matches!(req, AutomationRequest::Configure { .. });
        let is_write = is_configure || matches!(req, AutomationRequest::Cancel { .. });
        let scoped_session = match &req {
            AutomationRequest::Activities {
                session_id: Some(sid),
                ..
            }
            | AutomationRequest::Settings { session_id: sid }
            | AutomationRequest::Configure {
                session_id: sid, ..
            }
            | AutomationRequest::Cancel {
                session_id: sid, ..
            } => Some(sid.clone()),
            AutomationRequest::Activities {
                session_id: None, ..
            }
            | AutomationRequest::Show { .. } => None,
        };
        if let Some(ref sid) = scoped_session {
            let meta = self.session(sid)?;
            if is_configure {
                check_configure_target(sid, &meta, &self.owner)?;
            }
        }
        if is_write {
            let active = self.server.agent_subsystem.active_runtime();
            if self.cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            if !active.is_some_and(|current| Arc::ptr_eq(&current, &runtime)) {
                return Err(Error::Unauthorized);
            }
        }
        let caller = self.caller();
        let value = execute_automation(&runtime, &caller, &self.owner, req).await?;
        self.verify().await?;
        if let Some(ref sid) = scoped_session {
            let meta = self.session(sid)?;
            if is_configure && local_roost::archived(&meta) {
                return Err(Error::Stale);
            }
        } else if let Some(item) = value.get("item") {
            let id = item
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or(Error::Unconfirmed)?;
            self.session(&SessionId(id.to_owned()))?;
        }
        wire(value)
    }
}

#[cfg(test)]
#[path = "automation_tests.rs"]
mod tests;
