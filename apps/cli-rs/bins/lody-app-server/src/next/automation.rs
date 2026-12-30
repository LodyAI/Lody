//! Bounded read-only local automation adapter for Desktop Next (`nextAutomation`).
//!
//! Exposes only SQLite-paginated run history (`AutomationActivities`), sanitized
//! single-item lookup (`AutomationShow`), and per-session settings (`AutomationSettings`)
//! for the verified local plaintext owner. Refuses unpaginated `list_waits` full scans,
//! writes, execution, messaging, and script/path disclosure.
//!
//! Wiring in `next/mod.rs`:
//! - `mod automation;`
//! - `"nextAutomation" => self.automation(request).await,` (inside `Host::run`)

use super::{Host, Owner, parse, wire};
use lody_app::{AppQuery, AppResponse, VerifiedPrincipal};
use lody_app_protocol::next::{Error, SessionId};
use lody_ports::{AutomationActivityCursor, PortError, PortErrorKind, is_local_workspace_id};
use lody_runtime::DaemonRuntime;
use serde::Deserialize;
use serde_json::{Map, Value, json};

const DEFAULT_ACTIVITY_LIMIT: usize = 20;
const MAX_ACTIVITY_LIMIT: usize = 50;
const MAX_ITEM_ID_BYTES: usize = 128;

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
    "continuation",
];

/// Optional request fields may be omitted, never sent as `null`.
fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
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
    }
}

fn map_automation_error(err: PortError) -> Error {
    lody_telemetry::tracing::debug!(kind = ?err.kind, "Next local automation query failed");
    match err.kind {
        PortErrorKind::Forbidden => Error::Unauthorized,
        PortErrorKind::InvalidInput => Error::InvalidRequest,
        PortErrorKind::NotFound | PortErrorKind::Conflict => Error::Stale,
        PortErrorKind::Unavailable => Error::Busy,
        _ => Error::Unconfirmed,
    }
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
    Ok(Value::Object(out))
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
                .map_err(map_automation_error)?;
            let AppResponse::AutomationResult { payload } = resp else {
                return Err(Error::Unconfirmed);
            };
            let items = payload.get("items").cloned().ok_or(Error::Unconfirmed)?;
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
                        item_id,
                    },
                )
                .await
                .map_err(map_automation_error)?;
            let AppResponse::AutomationResult { payload } = resp else {
                return Err(Error::Unconfirmed);
            };
            let item = project_wait_public(&payload, owner)?;
            Ok(json!({ "op": "show", "item": item }))
        }
        AutomationRequest::Settings { session_id } => {
            let resp = runtime
                .query_async(
                    caller,
                    AppQuery::AutomationSettings {
                        workspace_id: owner.ws.clone(),
                        invoking_session_id: None,
                        target_session_id: Some(session_id.clone()),
                    },
                )
                .await
                .map_err(map_automation_error)?;
            let AppResponse::AutomationResult { payload } = resp else {
                return Err(Error::Unconfirmed);
            };
            Ok(json!({
                "op": "settings",
                "sessionId": session_id,
                "settings": payload,
            }))
        }
    }
}

impl Host {
    /// Handles read-only local automation queries (`nextAutomation`).
    pub(super) async fn automation(&self, data: Value) -> Result<Value, Error> {
        let req: AutomationRequest = parse(data)?;
        validate_request(&req)?;
        if !is_local_workspace_id(&self.owner.ws.0) {
            return Err(Error::Unauthorized);
        }
        self.verify().await?;
        let scoped_session = match &req {
            AutomationRequest::Activities {
                session_id: Some(sid),
                ..
            }
            | AutomationRequest::Settings { session_id: sid } => Some(sid.clone()),
            AutomationRequest::Activities {
                session_id: None, ..
            }
            | AutomationRequest::Show { .. } => None,
        };
        if let Some(ref sid) = scoped_session {
            self.session(sid)?;
        }
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let caller = self.caller();
        let value = execute_automation(&runtime, &caller, &self.owner, req).await?;
        self.verify().await?;
        if let Some(ref sid) = scoped_session {
            self.session(sid)?;
        }
        wire(value)
    }
}

#[cfg(test)]
#[path = "automation_tests.rs"]
mod tests;
