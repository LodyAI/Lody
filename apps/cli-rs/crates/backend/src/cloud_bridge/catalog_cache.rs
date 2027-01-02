use crate::e2ee_machine_controller::store::atomic_write_private_file;
use lody_ports::workspace_catalog::has_e2ee_catalog_evidence;
use lody_ports::{RemoteCatalogBootstrap, RemoteCatalogWorkspace};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;

/// Persists the refreshed plaintext workspace list to `<data_dir>/workspace-catalog.json`,
/// matching TS `local-workspace-catalog.ts` `cacheRemoteWorkspaces`:
/// - Updates `identity`, `machine`, and active workspace names/slugs/roles.
/// - Preserves existing `sessions`, `accessSnapshot`, and (when identity + machine match)
///   `memberAccessSnapshots`.
/// - Marks previously cached remote workspaces absent from `workspaces` as `remote_missing`.
/// - Never writes E2EE rows into `workspace-catalog.json`.
pub(super) fn persist_refreshed_workspace_catalog(
    data_dir: &Path,
    user_id: &str,
    machine_id: &str,
    machine_name: &str,
    workspaces: &[RemoteCatalogWorkspace],
    now_ms: u64,
) {
    let trimmed_uid = user_id.trim();
    let trimmed_mid = machine_id.trim();
    if trimmed_uid.is_empty() || trimmed_mid.is_empty() {
        return;
    }

    let catalog_path = data_dir.join("workspace-catalog.json");
    let existing = std::fs::read_to_string(&catalog_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());

    let prev_user_id = existing
        .as_ref()
        .and_then(|doc| doc.pointer("/identity/userId"))
        .and_then(Value::as_str);
    let prev_machine_id = existing
        .as_ref()
        .and_then(|doc| doc.pointer("/machine/machineId"))
        .and_then(Value::as_str);
    let keep_member_grants =
        prev_user_id == Some(trimmed_uid) && prev_machine_id == Some(trimmed_mid);

    let prev_sessions = existing
        .as_ref()
        .and_then(|doc| doc.get("sessions"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut previous_by_id: BTreeMap<String, Value> = BTreeMap::new();
    let mut previous_order: Vec<String> = Vec::new();
    if let Some(arr) = existing
        .as_ref()
        .and_then(|doc| doc.get("workspaces"))
        .and_then(Value::as_array)
    {
        for row in arr {
            if has_e2ee_catalog_evidence(row) {
                continue;
            }
            if let Some(ws_id) = row.get("workspaceId").and_then(Value::as_str)
                && !ws_id.trim().is_empty()
            {
                let key = ws_id.to_string();
                if !previous_by_id.contains_key(&key) {
                    previous_order.push(key.clone());
                }
                previous_by_id.insert(key, row.clone());
            }
        }
    }

    let remote_ids: BTreeSet<&str> = workspaces
        .iter()
        .map(|ws| ws.workspace_id.as_str())
        .collect();

    let machine_obj = json!({
        "machineId": trimmed_mid,
        "machineName": machine_name,
        "cachedAt": now_ms,
    });

    let mut next_workspaces: Vec<Value> =
        Vec::with_capacity(workspaces.len() + previous_order.len());
    for ws in workspaces {
        let mut entry = Map::new();
        entry.insert(
            "workspaceId".to_string(),
            Value::String(ws.workspace_id.clone()),
        );
        entry.insert("name".to_string(), Value::String(ws.name.clone()));
        entry.insert("slug".to_string(), Value::String(ws.slug.clone()));
        entry.insert("role".to_string(), Value::String(ws.role.clone()));
        entry.insert(
            "contentMode".to_string(),
            Value::String("plaintext".to_string()),
        );
        entry.insert("state".to_string(), Value::String("active".to_string()));
        entry.insert("cachedAt".to_string(), json!(now_ms));
        entry.insert("machine".to_string(), machine_obj.clone());
        if let Some(prev) = previous_by_id.get(&ws.workspace_id) {
            if let Some(access_snapshot) = prev.get("accessSnapshot") {
                entry.insert("accessSnapshot".to_string(), access_snapshot.clone());
            }
            if keep_member_grants && let Some(member_snapshots) = prev.get("memberAccessSnapshots")
            {
                entry.insert(
                    "memberAccessSnapshots".to_string(),
                    member_snapshots.clone(),
                );
            }
        }
        next_workspaces.push(Value::Object(entry));
    }

    for ws_id in previous_order {
        if remote_ids.contains(ws_id.as_str()) {
            continue;
        }
        let Some(mut prev) = previous_by_id.remove(&ws_id) else {
            continue;
        };
        if let Some(obj) = prev.as_object_mut() {
            if lody_ports::is_local_workspace_id(&ws_id)
                || ws_id == "local"
                || ws_id.starts_with("local:")
            {
                next_workspaces.push(prev);
                continue;
            }
            obj.insert(
                "state".to_string(),
                Value::String("remote_missing".to_string()),
            );
            if !obj.contains_key("remoteMissingAt") {
                obj.insert("remoteMissingAt".to_string(), json!(now_ms));
            }
        }
        next_workspaces.push(prev);
    }

    let doc = json!({
        "version": 1,
        "identity": { "userId": trimmed_uid },
        "machine": {
            "machineId": trimmed_mid,
            "machineName": machine_name,
        },
        "workspaces": next_workspaces,
        "sessions": prev_sessions,
    });

    match serde_json::to_vec_pretty(&doc) {
        Ok(encoded) => {
            atomic_write_private_file(&catalog_path, &encoded)
                .log_warn_if_err("cloud_bridge.persist_workspace_catalog");
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                error = %err,
                "failed to encode refreshed workspace-catalog.json"
            );
        }
    }
}

impl super::CloudCoordinator {
    pub(super) async fn reconcile_cloud_catalog(
        self: &Arc<Self>,
        bootstrap: RemoteCatalogBootstrap,
    ) -> bool {
        {
            let mut current_user = self.cloud_user_id.lock();
            let incoming_user = bootstrap.user_id.trim();
            if !incoming_user.is_empty() {
                if !current_user.trim().is_empty() && current_user.as_str() != incoming_user {
                    lody_telemetry::tracing::warn!(
                        expected_user_id = %*current_user,
                        incoming_user_id = %incoming_user,
                        "rejecting cloud catalog reconciliation for mismatched account"
                    );
                    return false;
                }
                *current_user = incoming_user.to_string();
                self.auth_revoked.store(false, Ordering::SeqCst);
            }
        }
        let current_user_id = self.cloud_user_id.lock().clone();
        let machine_name = bootstrap
            .machine_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.ctx.default_machine_name);
        persist_refreshed_workspace_catalog(
            &self.ctx.data_dir,
            &current_user_id,
            &self.ctx.machine_id,
            machine_name,
            &bootstrap.workspaces,
            self.ctx.clock.now_server_epoch_ms().as_u64(),
        );
        let mut desired: BTreeMap<String, String> = bootstrap
            .workspaces
            .into_iter()
            .map(|workspace| (workspace.workspace_id, workspace.role))
            .collect();
        let e2ee_roles = self.e2ee_workspace_roles.read().clone();
        for id in self.e2ee_unlocked_workspace_ids() {
            let role = e2ee_roles.get(&id).cloned().unwrap_or_default();
            desired.entry(id).or_insert(role);
        }
        let removed: Vec<String> = {
            let mut known = self.known_cloud_workspaces.lock();
            let removed = known
                .keys()
                .filter(|k| !desired.contains_key(*k))
                .cloned()
                .collect();
            *known = desired.clone();
            removed
        };
        for workspace_id in removed {
            self.remove_workspace(&workspace_id);
            self.registration.remove_workspace(&workspace_id);
            self.notify_workspace_access_revoked(&workspace_id);
        }
        for workspace_id in desired.into_keys() {
            let existing = self.workspace_link_for(&workspace_id);
            if existing
                .as_ref()
                .is_some_and(|link| link.cancel.is_cancelled() || link.auth.is_revoked())
            {
                self.remove_workspace(&workspace_id);
            }
            if self.workspace_link_for(&workspace_id).is_none()
                && let Some(guard) = self.reserve_workspace_bootstrap(&workspace_id)
            {
                let coord = Arc::clone(self);
                lody_task_scope::spawn_named("backend.bootstrap_workspace.catalog", async move {
                    coord.bootstrap_workspace_reserved(guard).await;
                });
            }
        }
        true
    }
}
