//! Owner-approval persistence for shared execution surfaces (stdio MCP servers
//! and worktree scripts) in encrypted workspaces.

use crate::LoroEngineHub;
use crate::agent_store::unavailable;
use lody_ports::{PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_engine::RoomKey;
use serde_json::Value;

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
        if !self.is_unlocked_encrypted_workspace(ws) {
            return Err(unavailable());
        }

        let hash = valid_approval_item(&item)
            .ok_or_else(unavailable)?
            .to_owned();
        let file = self.owner_path(ws)?;
        let mid = &self.machine_id().0;
        let room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        let mut stores = self.agents.lock();
        self.load_and_migrate_store(&mut stores, ws, mid, &file, &room, false)?;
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
}
