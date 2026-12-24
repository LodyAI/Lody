//! Publishes session lifecycle/interaction events to the Node.js plugin worker,
//! matching `apps/cli/src/plugins/session-turn-events.ts`.

use crate::plugin_worker::{
    EncryptedPluginRootResolver, PluginLaunchContext, PluginWorkerSupervisor,
    resolve_worker_host_env, validate_encrypted_plugin_root,
};
use lody_ports::{
    DataPlaneSyncPort, PortResult, WorkspaceId, WorkspaceSecurityMode, encode_uri_component,
};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const SESSION_EVENT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InteractionKind {
    Permission,
    Elicitation,
}

impl InteractionKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Permission => "permission",
            Self::Elicitation => "elicitation",
        }
    }
}

/// Detects whether a permission request's options carry AskUserQuestion / elicitation metadata,
/// matching TS `isAskUserQuestionPermissionRequest`.
pub(crate) fn is_elicitation_permission_options(options: &[Value]) -> bool {
    options.iter().any(|opt| {
        opt.get("askUserQuestion").is_some()
            || opt.pointer("/_meta/askUserQuestion").is_some()
            || opt.get("kind").and_then(Value::as_str) == Some("elicitation")
    })
}

/// Builds the exact `InternalMachineInput` event frame for `session.interaction.resolved`,
/// matching `apps/cli/src/plugins/session-turn-events.ts`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_interaction_resolved_frame(
    workspace_id: &str,
    machine_id: &str,
    project_id: Option<&str>,
    session_id: &str,
    turn_id: Option<&str>,
    request_id: &str,
    kind: InteractionKind,
    selected_option_id: Option<&str>,
    cancelled: bool,
) -> Value {
    let workspace = json!({ "workspaceId": workspace_id });
    let machine = json!({ "workspaceId": workspace_id, "machineId": machine_id });
    let project = project_id.map(|pid| {
        json!({
            "workspaceId": workspace_id,
            "machineId": machine_id,
            "projectId": pid,
        })
    });
    let session = match project_id {
        Some(pid) => json!({
            "workspaceId": workspace_id,
            "machineId": machine_id,
            "projectId": pid,
            "sessionId": session_id,
        }),
        None => json!({
            "workspaceId": workspace_id,
            "machineId": machine_id,
            "sessionId": session_id,
        }),
    };
    let outcome = match (selected_option_id, cancelled) {
        (Some(option_id), false) if !option_id.is_empty() => {
            json!({ "outcome": "selected", "optionId": option_id })
        }
        _ => json!({ "outcome": "cancelled" }),
    };
    let event_id = serde_json::to_string(&json!([
        "session.interaction.resolved",
        session_id,
        turn_id,
        request_id,
    ]))
    .unwrap_or_default();

    let mut payload = serde_json::Map::new();
    payload.insert("workspace".to_string(), workspace);
    payload.insert("machine".to_string(), machine);
    payload.insert("session".to_string(), session);
    if let Some(proj) = project {
        payload.insert("project".to_string(), proj);
    }
    if let Some(tid) = turn_id.filter(|s| !s.is_empty()) {
        payload.insert("turnId".to_string(), Value::String(tid.to_string()));
    }
    payload.insert(
        "requestId".to_string(),
        Value::String(request_id.to_string()),
    );
    payload.insert("kind".to_string(), Value::String(kind.as_str().to_string()));
    payload.insert("outcome".to_string(), outcome);

    json!({
        "type": "event",
        "eventType": "session.interaction.resolved",
        "eventId": event_id,
        "payload": Value::Object(payload),
    })
}

fn has_plugin_catalog_file(plugin_root: &Path) -> bool {
    plugin_root.join("catalog.json").is_file()
}

impl PluginWorkerSupervisor {
    /// Returns true if the worker is already alive or a `catalog.json` exists under the
    /// target workspace's plugin root (allowing lazy startup after a daemon restart).
    pub(crate) fn can_deliver_session_event(
        &self,
        ctx: &PluginLaunchContext,
        workspace_id: &WorkspaceId,
        encrypted_root: Option<&Path>,
    ) -> bool {
        if self.is_alive() {
            return true;
        }
        let Ok(host) = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref()) else {
            return false;
        };
        let plugin_root = match encrypted_root {
            Some(root) => match validate_encrypted_plugin_root(&host.data_dir, root) {
                Ok(valid) => valid,
                Err(_) => return false,
            },
            None => host
                .data_dir
                .join("plugins")
                .join(encode_uri_component(&workspace_id.0)),
        };
        has_plugin_catalog_file(&plugin_root)
    }

    /// Delivers a `session-event` frame to the Node.js plugin worker.
    ///
    /// To avoid spawning a Node worker on machines with no installed plugins, returns
    /// `Ok(false)` immediately when the worker is not running and no `catalog.json` exists
    /// under the target workspace's plugin root.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn publish_session_event(
        &self,
        ctx: &PluginLaunchContext,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        user_id: &str,
        encrypted_root: Option<&Path>,
        event_frame: Value,
    ) -> PortResult<bool> {
        let host = resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())?;
        let (encrypted, validated_root, plugin_root) = match encrypted_root {
            Some(root) => {
                let valid = validate_encrypted_plugin_root(&host.data_dir, root)?;
                (true, Some(valid.clone()), valid)
            }
            None => (
                false,
                None,
                host.data_dir
                    .join("plugins")
                    .join(encode_uri_component(&workspace_id.0)),
            ),
        };
        if !self.is_alive() && !has_plugin_catalog_file(&plugin_root) {
            return Ok(false);
        }
        let mut frame = json!({
            "kind": "session-event",
            "workspaceId": workspace_id.0,
            "machineId": machine_id,
            "frame": event_frame,
        });
        if encrypted
            && let Some(root) = validated_root
            && let Some(obj) = frame.as_object_mut()
        {
            obj.insert("encrypted".to_string(), Value::Bool(true));
            obj.insert(
                "encryptedRoot".to_string(),
                Value::String(root.to_string_lossy().to_string()),
            );
        }
        let res = self.send_and_wait(ctx, user_id, frame, SESSION_EVENT_TIMEOUT)?;
        Ok(res
            .get("delivered")
            .and_then(Value::as_bool)
            .unwrap_or(false))
    }
}

/// Verifies that the session belongs to the daemon's own verified account (matching TS
/// `session-turn-events.ts:51,108`: `m.userId === this.userId`), returning the daemon's own
/// account ID to pass to the plugin worker. Returns `None` on mismatch or unknown account.
pub(crate) fn resolve_session_event_owner<'a>(
    workspace_id: &WorkspaceId,
    meta_owner_user_id: Option<&str>,
    daemon_account_id: Option<&'a str>,
) -> Option<&'a str> {
    let known = daemon_account_id.filter(|s| !s.is_empty());
    if workspace_id.0 == "local" {
        let daemon_user = known.unwrap_or("local-host");
        return meta_owner_user_id
            .filter(|s| !s.is_empty())
            .is_none_or(|owner| owner == "local-host" || owner == daemon_user)
            .then_some(daemon_user);
    }
    let daemon_user = known?;
    (meta_owner_user_id == Some(daemon_user)).then_some(daemon_user)
}

/// Resolves workspace security mode fail-closed for session event delivery.
/// Only `Ok(Plaintext)` may use the plaintext plugin root; `Unknown`, `Err(_)`, or a
/// missing gateway returns `None`.
pub(crate) fn resolve_session_event_security(
    e2ee_gateway: Option<&Arc<crate::e2ee_gateway::E2eeRemoteRpcGateway>>,
    encrypted_root_resolver: &Arc<RwLock<Option<Arc<dyn EncryptedPluginRootResolver>>>>,
    workspace_id: &WorkspaceId,
) -> Option<(bool, Option<PathBuf>)> {
    let gw = e2ee_gateway?;
    match gw.workspace_security_mode(workspace_id) {
        Ok(WorkspaceSecurityMode::Plaintext) => Some((false, None)),
        Ok(WorkspaceSecurityMode::Encrypted { .. }) => {
            let resolver = encrypted_root_resolver.read().clone()?;
            let root = resolver
                .encrypted_plugin_root(workspace_id)
                .ok()
                .flatten()?;
            Some((true, Some(root)))
        }
        Ok(WorkspaceSecurityMode::Unknown) | Err(_) => None,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn dispatch_interaction_resolved_event(
    worker: &Arc<PluginWorkerSupervisor>,
    ctx: &PluginLaunchContext,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    e2ee_gateway: Option<&Arc<crate::e2ee_gateway::E2eeRemoteRpcGateway>>,
    encrypted_root_resolver: &Arc<RwLock<Option<Arc<dyn EncryptedPluginRootResolver>>>>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    daemon_account_id: Option<&str>,
    session_id: &str,
    turn_id: Option<&str>,
    request_id: &str,
    options: &[Value],
    selected_option_id: Option<&str>,
    cancelled: bool,
) {
    let Some((is_encrypted, encrypted_root)) =
        resolve_session_event_security(e2ee_gateway, encrypted_root_resolver, workspace_id)
    else {
        return;
    };
    let Ok(Some(meta)) = data_plane.read_session_meta_entry(workspace_id, session_id) else {
        return;
    };
    if meta.machine_id != machine_id || meta.is_archived || meta.is_deleted {
        return;
    }
    if is_encrypted && meta.parent_session_id.is_some() {
        return;
    }
    let Some(daemon_user) = resolve_session_event_owner(
        workspace_id,
        meta.owner_user_id.as_deref(),
        daemon_account_id,
    ) else {
        return;
    };

    let kind = if is_elicitation_permission_options(options) {
        InteractionKind::Elicitation
    } else {
        InteractionKind::Permission
    };
    let event_frame = build_interaction_resolved_frame(
        &workspace_id.0,
        machine_id,
        meta.local_project_id.as_deref(),
        session_id,
        turn_id,
        request_id,
        kind,
        selected_option_id,
        cancelled,
    );
    if let Err(err) = worker.publish_session_event(
        ctx,
        workspace_id,
        machine_id,
        daemon_user,
        encrypted_root.as_deref(),
        event_frame,
    ) {
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            session_id = %session_id,
            request_id = %request_id,
            error = %err,
            "failed to publish session.interaction.resolved plugin event"
        );
    }
}

#[cfg(test)]
#[path = "plugin_session_events_tests.rs"]
mod tests;
