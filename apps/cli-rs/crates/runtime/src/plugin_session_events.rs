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
use std::path::Path;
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
        if !self.is_worker_alive() && !has_plugin_catalog_file(&plugin_root) {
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

#[allow(clippy::too_many_arguments)]
pub(crate) fn dispatch_interaction_resolved_event(
    worker: &Arc<PluginWorkerSupervisor>,
    ctx: &PluginLaunchContext,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    e2ee_gateway: &Arc<crate::e2ee_gateway::E2eeRemoteRpcGateway>,
    encrypted_root_resolver: &Arc<RwLock<Option<Arc<dyn EncryptedPluginRootResolver>>>>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    session_id: &str,
    turn_id: Option<&str>,
    request_id: &str,
    options: &[Value],
    selected_option_id: Option<&str>,
    cancelled: bool,
) {
    let Ok(Some(meta)) = data_plane.read_session_meta_entry(workspace_id, session_id) else {
        return;
    };
    if meta.machine_id != machine_id || meta.is_archived || meta.is_deleted {
        return;
    }
    let is_encrypted = matches!(
        e2ee_gateway.workspace_security_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Encrypted { .. })
    );
    let encrypted_root = if is_encrypted {
        if meta.parent_session_id.is_some() {
            return;
        }
        let resolver = encrypted_root_resolver.read().clone();
        match resolver.and_then(|r| r.encrypted_plugin_root(workspace_id).ok().flatten()) {
            Some(root) => Some(root),
            None => return,
        }
    } else {
        None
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
    let user_id = meta.owner_user_id.as_deref().unwrap_or("local-host");
    if let Err(err) = worker.publish_session_event(
        ctx,
        workspace_id,
        machine_id,
        user_id,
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
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn builds_interaction_resolved_frame_matching_ts_contract() {
        let selected = build_interaction_resolved_frame(
            "ws-1",
            "m-1",
            Some("proj-1"),
            "sess-1",
            Some("turn-1"),
            "req-1",
            InteractionKind::Permission,
            Some("allow_once"),
            false,
        );
        assert_eq!(selected["type"], "event");
        assert_eq!(selected["eventType"], "session.interaction.resolved");
        assert_eq!(
            selected["eventId"],
            r#"["session.interaction.resolved","sess-1","turn-1","req-1"]"#
        );
        assert_eq!(selected["payload"]["kind"], "permission");
        assert_eq!(
            selected["payload"]["outcome"],
            json!({ "outcome": "selected", "optionId": "allow_once" })
        );
        assert_eq!(selected["payload"]["project"]["projectId"], "proj-1");
        assert_eq!(selected["payload"]["session"]["projectId"], "proj-1");
        assert_eq!(selected["payload"]["session"]["sessionId"], "sess-1");

        let cancelled = build_interaction_resolved_frame(
            "ws-1",
            "m-1",
            None,
            "sess-2",
            None,
            "req-2",
            InteractionKind::Elicitation,
            Some("opt-a"),
            true,
        );
        assert_eq!(cancelled["payload"]["kind"], "elicitation");
        assert_eq!(
            cancelled["payload"]["outcome"],
            json!({ "outcome": "cancelled" })
        );
        assert!(cancelled["payload"].get("project").is_none());
        assert!(cancelled["payload"].get("turnId").is_none());
    }

    #[test]
    fn publish_session_event_delivers_over_worker_and_skips_when_no_catalog() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let log_file = dir.path().join("events.ndjson");
        let script = dir.path().join("mock-event-worker.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ appendFileSync }} from 'node:fs';
import {{ createInterface }} from 'node:readline';
const rl = createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on('line', (line) => {{
  const msg = JSON.parse(line);
  if (msg.kind === 'session-event') {{
    appendFileSync({log_path}, JSON.stringify(msg) + '\n');
    process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ delivered: true }} }}) + '\n');
  }} else if (msg.kind === 'shutdown') {{
    process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ stopped: true }} }}) + '\n');
    process.exit(0);
  }}
}});
"#,
                log_path = serde_json::to_string(&log_file.to_string_lossy().to_string()).unwrap()
            ),
        )
        .expect("write mock worker");

        let supervisor = PluginWorkerSupervisor::default();
        supervisor.set_script_override_for_test(std::path::PathBuf::from("node"), script);
        let ctx = PluginLaunchContext {
            project_catalog_data_dir: Some(data_dir.clone()),
            artifact_source: lody_ports::ManagedArtifactSource::Disabled,
            data_plane_slot: Arc::new(RwLock::new(None)),
            data_plane: None,
        };
        let ws = WorkspaceId("ws-evt".to_string());
        let frame = build_interaction_resolved_frame(
            "ws-evt",
            "m-1",
            None,
            "sess-1",
            Some("turn-1"),
            "req-1",
            InteractionKind::Permission,
            Some("allow_once"),
            false,
        );

        // No catalog.json and worker not alive -> skips without spawning Node.
        assert!(
            !supervisor
                .publish_session_event(&ctx, &ws, "m-1", "u-1", None, frame.clone())
                .expect("skip without catalog")
        );
        assert!(!supervisor.is_worker_alive());

        // Create catalog.json -> spawns worker and delivers session.interaction.resolved.
        let plugin_dir = data_dir.join("plugins").join("ws-evt");
        fs::create_dir_all(&plugin_dir).expect("mkdir plugins");
        fs::write(plugin_dir.join("catalog.json"), "{}").expect("write catalog");

        assert!(
            supervisor
                .publish_session_event(&ctx, &ws, "m-1", "u-1", None, frame)
                .expect("deliver event")
        );
        let logged = fs::read_to_string(&log_file).expect("read logged event");
        let parsed: Value = serde_json::from_str(logged.trim()).expect("parse logged json");
        assert_eq!(parsed["kind"], "session-event");
        assert_eq!(parsed["frame"]["eventType"], "session.interaction.resolved");
        assert_eq!(parsed["frame"]["payload"]["requestId"], "req-1");
        assert_eq!(
            parsed["frame"]["payload"]["outcome"],
            json!({ "outcome": "selected", "optionId": "allow_once" })
        );
        supervisor.shutdown();
    }
}
