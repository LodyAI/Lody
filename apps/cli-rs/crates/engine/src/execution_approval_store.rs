//! Owner-approval persistence for shared execution surfaces (stdio MCP servers
//! and worktree scripts) in encrypted workspaces.

use crate::LoroEngineHub;
use crate::agent_store::{AgentStore, Receipt, invalid, unavailable};
use lody_ports::{PortResult, WorkspaceId, WorkspaceSecurityMode};
use serde_json::{Value, json};

const MAX_AWAITING: usize = 64;

fn valid_approval_item(item: &Value) -> Option<&str> {
    let hash = item.get("hash").and_then(Value::as_str)?;
    if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let kind = item.get("kind").and_then(Value::as_str)?;
    if !matches!(kind, "mcp-stdio" | "worktree-setup" | "worktree-cleanup") {
        return None;
    }
    item.get("id").and_then(Value::as_str)?;
    Some(hash)
}

impl LoroEngineHub {
    /// Checks whether `item` is approved for execution on this machine in `ws`.
    ///
    /// - Plaintext workspaces are not gated (`Ok(true)`).
    /// - Unknown workspace security mode fails closed (`Err(Unavailable)`).
    /// - Encrypted workspaces check the owner-only private store and, when not
    ///   yet approved, record `item` under `awaiting` (capped at 64 entries) so
    ///   the owner can approve it in Settings > Machines.
    pub(crate) fn check_execution_approval(
        &self,
        ws: &WorkspaceId,
        item: Value,
    ) -> PortResult<bool> {
        match self.workspace_security_mode(ws) {
            WorkspaceSecurityMode::Plaintext => return Ok(true),
            WorkspaceSecurityMode::Unknown => return Err(unavailable()),
            WorkspaceSecurityMode::Encrypted { .. } => {}
        }

        let hash = valid_approval_item(&item)
            .ok_or_else(unavailable)?
            .to_owned();
        let file = self.owner_path(ws)?;
        let mid = &self.machine_id().0;
        let mut stores = self.agents.lock();
        if !stores.contains_key(ws) {
            let store = AgentStore::load_encrypted(mid, &file)?;
            stores.insert(ws.clone(), store);
        }
        let store = stores.get_mut(ws).ok_or_else(unavailable)?;
        if store.approved.contains_key(&hash) {
            return Ok(true);
        }
        if store.awaiting.contains_key(&hash) {
            return Ok(false);
        }

        let mut next = store.clone();
        while next.awaiting.len() >= MAX_AWAITING {
            let Some(oldest) = next.awaiting.keys().next().cloned() else {
                break;
            };
            next.awaiting.remove(&oldest);
        }
        next.awaiting.insert(hash, item);
        if let Err(err) = next.persist(&file) {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws.0,
                reason = %err,
                "failed to persist awaiting execution approval item"
            );
            return Ok(false);
        }
        *store = next;
        Ok(false)
    }

    /// Serves `approvals`, `approve`, and `revoke` for an encrypted workspace's
    /// private owner store without touching shared Flock rows or Agent configs.
    pub(crate) fn control_encrypted_approvals(
        &self,
        ws: &WorkspaceId,
        op: Value,
    ) -> PortResult<Value> {
        if !matches!(
            self.workspace_security_mode(ws),
            WorkspaceSecurityMode::Encrypted { .. }
        ) {
            return Err(unavailable());
        }
        let mid = &self.machine_id().0;
        let file = self.owner_path(ws)?;
        let mut stores = self.agents.lock();
        if !stores.contains_key(ws) {
            let store = AgentStore::load_encrypted(mid, &file)?;
            stores.insert(ws.clone(), store);
        }
        let store = stores.get_mut(ws).ok_or_else(unavailable)?;
        let now = op["_now"].as_u64().unwrap_or(0);
        match op["action"].as_str() {
            Some("approvals") => {
                let approved: Vec<_> = store
                    .approved
                    .iter()
                    .map(|(hash, v)| {
                        json!({
                            "hash": hash,
                            "kind": v["kind"],
                            "id": v["id"],
                            "approvedAt": v["approvedAt"],
                        })
                    })
                    .collect();
                Ok(json!({
                    "ok": true,
                    "approvals": {
                        "awaiting": store.awaiting.values().collect::<Vec<_>>(),
                        "approved": approved,
                    }
                }))
            }
            Some("approve" | "revoke") => {
                let Some(id) = op["operationId"]
                    .as_str()
                    .filter(|v| v.len() == 36)
                    .map(str::to_owned)
                else {
                    return Ok(invalid());
                };
                if let Some(prev) = store.operations.iter().find(|r| r.id == id) {
                    return Ok(prev.result.clone());
                }
                let mut next = store.clone();
                let result = next.apply(op, mid, now);
                next.operations.push_back(Receipt {
                    id,
                    result: result.clone(),
                });
                while next.operations.len() > 256 {
                    next.operations.pop_front();
                }
                next.persist(&file)?;
                *store = next;
                Ok(result)
            }
            _ => Err(unavailable()),
        }
    }
}
