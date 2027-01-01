#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]

//! Server-side dispatch helpers for the Phase 5.2a final 14 Spec §§3.4–3.6
//! protocol methods: `doc/{open,read,edit,close}`, `plugin/invoke`,
//! `machine/{ping,sample,restart,upgrade}`, `surface/update`,
//! `push/{register,unregister}`, and `share/{intake,publish}`.
//!
//! Zero fabricated success:
//! - `doc/{open,read,edit,close}` delegate directly to `Host::doc`.
//! - `machine/ping` performs a real local roundtrip when targeting the active
//!   local machine runtime and returns `NextError::Unsupported` otherwise.
//! - `surface/update` tracks bounded per-connection ephemeral visibility with
//!   server-assigned expiry (cleared on empty list, expiry, or disconnect).
//! - Unbacked remote/plugin/push/share operations validate strictly and return
//!   honest `NextError::Unsupported`.

use lody_app_protocol::ext_commands::{
    DocCloseParams, DocEditParams, DocOpenParams, DocReadParams, MachinePingParams,
    MachinePingResult, MachineRestartParams, MachineSampleParams, MachineUpgradeParams,
    PluginInvokeParams, PushRegisterParams, PushUnregisterParams, SURFACE_VISIBILITY_TTL_MS,
    ShareIntakeParams, SharePublishParams, SurfaceUpdateParams, SurfaceUpdateResult,
};
use lody_app_protocol::next::{Error as NextError, SessionId, WorkspaceId};
use lody_app_protocol::{
    METHOD_DOC_CLOSE, METHOD_DOC_EDIT, METHOD_DOC_OPEN, METHOD_DOC_READ, METHOD_MACHINE_PING,
    METHOD_MACHINE_RESTART, METHOD_MACHINE_SAMPLE, METHOD_MACHINE_UPGRADE, METHOD_PLUGIN_INVOKE,
    METHOD_PUSH_REGISTER, METHOD_PUSH_UNREGISTER, METHOD_SHARE_INTAKE, METHOD_SHARE_PUBLISH,
    METHOD_SURFACE_UPDATE,
};
use parking_lot::Mutex;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

const MAX_SURFACE_WINDOWS: usize = 16;

#[derive(Debug, Clone)]
#[cfg_attr(not(test), allow(dead_code))]
struct SurfaceEntry {
    workspace_id: WorkspaceId,
    session_ids: Vec<SessionId>,
    app_open: Option<bool>,
    system_awake: Option<bool>,
    system_unlocked: Option<bool>,
    updated_at_ms: i64,
    expires_at_ms: i64,
}

/// Bounded per-connection ephemeral visibility tracker cleared on disconnect (`Spec §12.1`).
#[derive(Debug, Default)]
pub(crate) struct SurfaceVisibilityState {
    windows: BTreeMap<String, SurfaceEntry>,
}

impl SurfaceVisibilityState {
    pub(crate) fn clear(&mut self) {
        self.windows.clear();
    }

    fn apply(
        &mut self,
        workspace_id: WorkspaceId,
        parsed: SurfaceUpdateParams,
        now_ms: i64,
    ) -> Result<SurfaceUpdateResult, NextError> {
        self.windows.retain(|_, entry| entry.expires_at_ms > now_ms);
        let ttl_ms = i64::try_from(SURFACE_VISIBILITY_TTL_MS).unwrap_or(60_000);
        let expires_at_ms = now_ms.saturating_add(ttl_ms);

        let mut seen = HashSet::with_capacity(parsed.session_ids.len());
        let mut session_ids = Vec::with_capacity(parsed.session_ids.len());
        for sid in parsed.session_ids {
            if seen.insert(sid.0.clone()) {
                session_ids.push(sid);
            }
        }

        if session_ids.is_empty() {
            self.windows.remove(&parsed.window_id);
            return Ok(SurfaceUpdateResult {
                window_id: parsed.window_id,
                visible_count: 0,
                expires_at_ms: now_ms,
                cleared: true,
            });
        }

        if !self.windows.contains_key(&parsed.window_id)
            && self.windows.len() >= MAX_SURFACE_WINDOWS
        {
            return Err(NextError::Busy);
        }

        let visible_count = session_ids.len();
        self.windows.insert(
            parsed.window_id.clone(),
            SurfaceEntry {
                workspace_id,
                session_ids,
                app_open: parsed.app_open,
                system_awake: parsed.system_awake,
                system_unlocked: parsed.system_unlocked,
                updated_at_ms: now_ms,
                expires_at_ms,
            },
        );
        Ok(SurfaceUpdateResult {
            window_id: parsed.window_id,
            visible_count,
            expires_at_ms,
            cleared: false,
        })
    }

    #[cfg(test)]
    fn active_entry(&self, window_id: &str, now_ms: i64) -> Option<&SurfaceEntry> {
        self.windows
            .get(window_id)
            .filter(|entry| entry.expires_at_ms > now_ms)
    }
}

fn parse_params<T: DeserializeOwned>(params: Value) -> Result<T, NextError> {
    serde_json::from_value(params).map_err(|_| NextError::InvalidRequest)
}

fn to_value<T: Serialize>(value: &T) -> Result<Value, NextError> {
    serde_json::to_value(value).map_err(|_| NextError::Unconfirmed)
}

fn require_attached_host(
    next: &crate::next::Connection,
    workspace_id: &WorkspaceId,
) -> Result<std::sync::Arc<crate::next::Host>, NextError> {
    let host = next.current_host().ok_or(NextError::Unauthorized)?;
    if host.is_cloud() {
        return Err(NextError::Unsupported);
    }
    if host.owner.ws != *workspace_id {
        return Err(NextError::Unauthorized);
    }
    Ok(host)
}

/// Validates and dispatches one Phase 5.2a `UiClient` method.
pub(crate) async fn run_ext_ui_command(
    next: &crate::next::Connection,
    surface: &Mutex<SurfaceVisibilityState>,
    method: &str,
    params: Value,
) -> Result<Value, NextError> {
    match method {
        METHOD_DOC_OPEN => {
            let parsed: DocOpenParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            let req = json!({
                "op": "open",
                "binding": parsed.binding,
                "date": parsed.date,
            });
            let result = host.dispatch_doc(req).await?;
            host.verify().await?;
            Ok(result)
        }
        METHOD_DOC_READ => {
            let parsed: DocReadParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            let req = json!({
                "op": "read",
                "handle": parsed.handle,
                "after": parsed.after,
                "anchor": parsed.anchor,
                "limit": parsed.limit,
                "version": parsed.version,
                "operationIds": parsed.operation_ids,
            });
            let result = host.dispatch_doc(req).await?;
            host.verify().await?;
            Ok(result)
        }
        METHOD_DOC_EDIT => {
            let parsed: DocEditParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            let req = json!({
                "op": "edit",
                "handle": parsed.handle,
                "version": parsed.version,
                "operationId": parsed.operation_id,
                "change": parsed.change,
            });
            let result = host.dispatch_doc(req).await?;
            host.verify().await?;
            Ok(result)
        }
        METHOD_DOC_CLOSE => {
            let parsed: DocCloseParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            let req = json!({
                "op": "close",
                "handle": parsed.handle,
            });
            host.dispatch_doc(req).await
        }
        METHOD_PLUGIN_INVOKE => {
            let parsed: PluginInvokeParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            Err(NextError::Unsupported)
        }
        METHOD_MACHINE_PING => {
            let parsed: MachinePingParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            let start_ms = host.server.ports.clock.now_epoch_ms().as_i64();
            let active_matches = parsed.machine_id == host.owner.machine
                && host.server.agent_subsystem.active_machine_id().as_deref()
                    == Some(parsed.machine_id.0.as_str())
                && host.server.agent_subsystem.active_runtime().is_some();
            if !active_matches {
                return Err(NextError::Unsupported);
            }
            let end_ms = host.server.ports.clock.now_epoch_ms().as_i64();
            let round_trip_ms = u64::try_from(end_ms.saturating_sub(start_ms).max(0)).unwrap_or(0);
            to_value(&MachinePingResult {
                machine_id: parsed.machine_id,
                reachable: true,
                round_trip_ms,
                observed_at_ms: end_ms,
                server_version: host.server.server_version.clone(),
            })
        }
        METHOD_MACHINE_SAMPLE => {
            let parsed: MachineSampleParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            Err(NextError::Unsupported)
        }
        METHOD_MACHINE_RESTART => {
            let parsed: MachineRestartParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            Err(NextError::Unsupported)
        }
        METHOD_MACHINE_UPGRADE => {
            let parsed: MachineUpgradeParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            Err(NextError::Unsupported)
        }
        METHOD_SURFACE_UPDATE => {
            let parsed: SurfaceUpdateParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            let now_ms = host.server.ports.clock.now_epoch_ms().as_i64();
            let ws = parsed.workspace_id.clone();
            let result = surface.lock().apply(ws, parsed, now_ms)?;
            to_value(&result)
        }
        METHOD_SHARE_PUBLISH => {
            let parsed: SharePublishParams = parse_params(params)?;
            parsed.validate()?;
            let host = require_attached_host(next, &parsed.workspace_id)?;
            host.verify().await?;
            Err(NextError::Unsupported)
        }
        _ => Err(NextError::Unsupported),
    }
}

/// Validates and dispatches one Phase 5.2a trusted `DesktopHost`-only method.
pub(crate) fn run_ext_host_command(method: &str, params: Value) -> Result<Value, NextError> {
    match method {
        METHOD_PUSH_REGISTER => {
            let parsed: PushRegisterParams = parse_params(params)?;
            parsed.validate()?;
            Err(NextError::Unsupported)
        }
        METHOD_PUSH_UNREGISTER => {
            let parsed: PushUnregisterParams = parse_params(params)?;
            parsed.validate()?;
            Err(NextError::Unsupported)
        }
        METHOD_SHARE_INTAKE => {
            let parsed: ShareIntakeParams = parse_params(params)?;
            parsed.validate()?;
            Err(NextError::Unsupported)
        }
        _ => Err(NextError::Unsupported),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn surface_visibility_deduplicates_expires_and_clears() {
        let mut state = SurfaceVisibilityState::default();
        let ws = WorkspaceId("lw_test".to_owned());
        let first = state
            .apply(
                ws.clone(),
                SurfaceUpdateParams {
                    workspace_id: ws.clone(),
                    window_id: "win-1".to_owned(),
                    session_ids: vec![
                        SessionId("s1".to_owned()),
                        SessionId("s1".to_owned()),
                        SessionId("s2".to_owned()),
                    ],
                    app_open: Some(true),
                    system_awake: Some(true),
                    system_unlocked: Some(true),
                },
                1_000,
            )
            .expect("apply");
        assert_eq!(first.visible_count, 2);
        assert_eq!(first.expires_at_ms, 61_000);
        assert!(!first.cleared);
        let entry = state.active_entry("win-1", 2_000).expect("active");
        assert_eq!(entry.workspace_id, ws);
        assert_eq!(entry.session_ids.len(), 2);
        assert_eq!(entry.updated_at_ms, 1_000);
        assert_eq!(entry.app_open, Some(true));
        assert_eq!(entry.system_awake, Some(true));
        assert_eq!(entry.system_unlocked, Some(true));
        assert!(state.active_entry("win-1", 61_000).is_none());

        let cleared = state
            .apply(
                ws.clone(),
                SurfaceUpdateParams {
                    workspace_id: ws,
                    window_id: "win-1".to_owned(),
                    session_ids: vec![],
                    app_open: Some(false),
                    system_awake: None,
                    system_unlocked: None,
                },
                2_000,
            )
            .expect("clear");
        assert!(cleared.cleared);
        assert_eq!(cleared.visible_count, 0);
        assert!(state.active_entry("win-1", 2_000).is_none());
    }
}
