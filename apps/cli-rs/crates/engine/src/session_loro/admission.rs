use super::{
    LoroEngineHub, PortResult, RoostRpcTurnLookup, SessionRows, WorkspaceId,
    read_loro_session_rows, read_session_meta_fields, roost_read_raw_entries,
    roost_read_rpc_turn_lookup,
};
use lody_ports::{LoroPendingUserTurn, RpcTurnState};
use loro_repo_engine::EncryptionPolicy;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

const MAX_ROOST_EMPTY_PENDING_ENTRIES: usize = 512;

struct RoostEmptyPendingStamp {
    event_cursor: u64,
    meta_snapshot: Value,
    control_vv: Vec<u8>,
}

/// Bounded in-memory cache of Roost sessions whose last `filter_pending` scan
/// returned empty for a specific `(event_cursor, meta_snapshot, control_vv)`.
/// Any new Roost event (including a user turn written before `:meta`), any
/// `:meta` update, any control-doc edit, or a process restart misses the cache
/// and triggers a fresh scan.
#[derive(Default)]
pub(crate) struct RoostEmptyPendingCache {
    entries: Mutex<BTreeMap<(WorkspaceId, String), RoostEmptyPendingStamp>>,
}

impl RoostEmptyPendingCache {
    fn matches(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        event_cursor: u64,
        meta: &Value,
        control_vv: &[u8],
    ) -> bool {
        let guard = self.entries.lock();
        guard
            .get(&(workspace_id.clone(), session_id.to_owned()))
            .is_some_and(|stamp| {
                stamp.event_cursor == event_cursor
                    && stamp.control_vv == control_vv
                    && stamp.meta_snapshot == *meta
            })
    }

    fn insert(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        event_cursor: u64,
        meta: Value,
        control_vv: Vec<u8>,
    ) {
        let mut guard = self.entries.lock();
        let key = (workspace_id.clone(), session_id.to_owned());
        if !guard.contains_key(&key) && guard.len() >= MAX_ROOST_EMPTY_PENDING_ENTRIES {
            guard.pop_first();
        }
        guard.insert(
            key,
            RoostEmptyPendingStamp {
                event_cursor,
                meta_snapshot: meta,
                control_vv,
            },
        );
    }

    fn remove(&self, workspace_id: &WorkspaceId, session_id: &str) {
        self.entries
            .lock()
            .remove(&(workspace_id.clone(), session_id.to_owned()));
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.lock().len()
    }
}

pub(super) fn owned_marker(meta: &Value, id: &str) -> bool {
    meta.as_object()
        .is_some_and(|fields| lody_ports::input_queue::has_owned_input_marker(fields, id))
}

/// Admission uses one metadata snapshot, including exact-ID receipts for
/// timed-out inputs. The current activation must never revive an older receipt.
pub(super) struct Admission<'a> {
    meta: &'a Value,
    imported: HashSet<&'a str>,
    imported_queue_items: HashSet<&'a str>,
    replay_prefix: Option<String>,
    activation: Option<&'a str>,
}

impl<'a> Admission<'a> {
    pub(super) fn new(meta: &'a Value, workspace_id: &str) -> Self {
        let fence = &meta["importFence"];
        let fence_matches =
            !workspace_id.is_empty() && fence["workspaceId"].as_str() == Some(workspace_id);
        let imported = fence["turnIds"]
            .as_array()
            .filter(|_| fence_matches)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let imported_queue_items = fence["queueItemIds"]
            .as_array()
            .filter(|_| fence_matches)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let external = &meta["externalHistory"];
        let provider = &external["provider"];
        let replay_prefix = external["sourceAcpSessionId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .and_then(|id| {
                Some(format!(
                    "{}:{}:{id}:turn:",
                    provider["cliType"].as_str()?,
                    provider["agentType"].as_str()?
                ))
            });
        let mut gate = Self {
            meta,
            imported,
            imported_queue_items,
            replay_prefix,
            activation: None,
        };
        let live = |id: &str| {
            !id.is_empty()
                && !gate.missing(id)
                && !owned_marker(meta, id)
                && !gate.steer_claimed(id)
                && meta["settledActivationUserMsgId"].as_str() != Some(id)
        };
        gate.activation = meta["processingUserMsgId"]
            .as_str()
            .filter(|id| live(id))
            .or_else(|| {
                meta["latestUserMsgId"]
                    .as_str()
                    .filter(|id| live(id) && gate.is_unhandled_latest(id))
            })
            .or_else(|| {
                meta["steerTurnStatuses"]
                    .as_object()?
                    .iter()
                    .find(|(id, status)| live(id) && status.as_str() == Some("pending"))
                    .map(|(id, _)| id.as_str())
            });
        gate
    }

    fn missing(&self, id: &str) -> bool {
        self.meta["lastMissingHistoryUserMsgId"].as_str() == Some(id)
            || self.meta["missingHistoryUserMsgIds"][id].as_bool() == Some(true)
    }

    fn is_unhandled_latest(&self, id: &str) -> bool {
        self.meta["latestUserMsgId"].as_str() == Some(id)
            && self.meta["lastHandledUserMsgId"].as_str() != Some(id)
    }

    pub(super) fn pending_activation(&self) -> Option<&'a str> {
        self.activation
    }

    pub(super) fn is_queue_item_fenced(
        &self,
        cid: Option<&str>,
        user_turn_id: Option<&str>,
        resolved_turn_id: &str,
    ) -> bool {
        cid.is_some_and(|id| self.imported_queue_items.contains(id))
            || user_turn_id.is_some_and(|id| self.imported.contains(id))
            || self.imported.contains(resolved_turn_id)
    }

    // A stale history row or activation can arrive after the Steer RPC.
    // Only an explicit fallback to pending is eligible for ordinary dispatch.
    fn steer_claimed(&self, id: &str) -> bool {
        self.meta["steerTurnStatuses"][id]
            .as_str()
            .is_some_and(|s| s != "pending")
    }

    pub(super) fn is_queued_turn_settled_by_meta(&self, id: &str) -> bool {
        id.trim().is_empty()
            || self.missing(id)
            || self.steer_claimed(id)
            || self
                .replay_prefix
                .as_ref()
                .is_some_and(|prefix| id.starts_with(prefix))
            || self.meta["settledActivationUserMsgId"].as_str() == Some(id)
            || self.meta["lastHandledUserMsgId"].as_str() == Some(id)
    }

    pub(super) fn retired(&self, id: &str) -> bool {
        self.imported.contains(id)
            || self.is_queued_turn_settled_by_meta(id)
            || self.meta["lastCanceledTurn"].as_str() == Some(id)
    }

    pub(super) fn ready_status<'b>(&self, entry: &'b Value, id: &str) -> Option<&'b str> {
        if entry["role"].as_str() != Some("user")
            || self.retired(id)
            || owned_marker(self.meta, id)
            // Only filter_pending can verify the actual claim and execution record.
            || !entry["queueRevisionId"].is_null()
            || entry["inputConfig"]["_lodyDeliveryKind"].as_str() == Some("steer")
        {
            return None;
        }
        match entry["status"].as_str() {
            Some(status @ ("pending" | "seen")) => Some(status),
            Some("prepared") if self.activation == Some(id) => Some("prepared"),
            Some("pending_apply")
                if self.meta["steerTurnStatuses"][id].as_str() == Some("pending")
                    || self.is_unhandled_latest(id) =>
            {
                Some("pending_apply")
            }
            None if entry["read"].as_bool() == Some(false)
                || self.is_unhandled_latest(id)
                || self.meta["processingUserMsgId"].as_str() == Some(id) =>
            {
                Some("pending")
            }
            // Explicit processing rows belong to startup recovery. Replaying their
            // payload here would send the original command a second time.
            _ => None,
        }
    }
}

/// An RPC can finish before its user row arrives. Once the next turn
/// advances lastHandledUserMsgId, only the linked assistant still proves the
/// input ran. This says nothing about success or a separate continuation.
fn completed_input_ids(history: &[Value]) -> impl Iterator<Item = &str> {
    history
        .iter()
        .filter(|row| {
            row["role"] == "assistant"
                && (row["finished"].as_bool() == Some(true) || row["endedAt"].is_number())
        })
        .filter_map(|row| row["userTurnId"].as_str())
}

pub(super) fn dispatchable_history_inputs(
    history: &[Value],
    meta: &Value,
    workspace_id: &str,
) -> Vec<LoroPendingUserTurn> {
    let gate = Admission::new(meta, workspace_id);
    matching_inputs(history, |entry, id| {
        Some(pending_input(entry, id, gate.ready_status(entry, id)?))
    })
}

// One traversal supplies both ownership paths with the final copy and the
// same completion evidence. An assistant may precede a late user row.
pub(super) fn matching_inputs(
    history: &[Value],
    mut select: impl FnMut(&Value, &str) -> Option<LoroPendingUserTurn>,
) -> Vec<LoroPendingUserTurn> {
    let completed: HashSet<_> = completed_input_ids(history).collect();
    let last_positions: HashMap<_, _> = history
        .iter()
        .enumerate()
        .filter_map(|(i, row)| Some((row["id"].as_str()?, i)))
        .collect();
    let mut out = Vec::new();
    for (position, entry) in history.iter().enumerate() {
        let Some(turn_id) = entry["id"].as_str() else {
            continue;
        };
        if last_positions.get(turn_id) != Some(&position) || completed.contains(turn_id) {
            continue;
        }
        if entry["role"] == "user"
            && let Some(turn) = select(entry, turn_id)
        {
            out.push(turn);
        }
    }
    out
}

pub(super) fn pending_input(entry: &Value, turn_id: &str, status: &str) -> LoroPendingUserTurn {
    let input_cfg = entry.get("inputConfig");
    let prompt_from_cfg = input_cfg
        .and_then(|c| c.get("prompt"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let prompt = if !prompt_from_cfg.is_empty() {
        prompt_from_cfg
    } else {
        entry
            .get("items")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|i| i.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|i| i.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default()
    };
    let mut config_option_values = BTreeMap::new();
    if let Some(obj) = input_cfg
        .and_then(|c| c.get("configOptionValues"))
        .and_then(Value::as_object)
    {
        for (k, v) in obj {
            if !v.is_null() {
                config_option_values.insert(k.clone(), v.clone());
            }
        }
    }
    let input_blocks = input_cfg
        .and_then(|c| c.get("inputBlocks"))
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .cloned()
        .or_else(|| {
            entry
                .get("items")
                .and_then(Value::as_array)
                .filter(|arr| !arr.is_empty())
                .cloned()
        })
        .unwrap_or_default();
    LoroPendingUserTurn {
        turn_id: turn_id.to_string(),
        user_id: entry
            .get("userId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        prompt,
        input_blocks,
        mcp_server_ids: lody_ports::read_turn_mcp_server_ids(input_cfg),
        agent_config_id: lody_ports::read_turn_agent_config_id(input_cfg),
        cli_type: input_cfg
            .and_then(|c| c.get("cliType"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        agent_type: input_cfg
            .and_then(|c| c.get("agentType"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        mode_id: input_cfg
            .and_then(|c| c.get("modeId"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        model_id: input_cfg
            .and_then(|c| c.get("modelId"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        config_option_values,
        status: status.to_string(),
    }
}

fn read_session_rows(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    meta: &Value,
) -> PortResult<SessionRows> {
    if meta["historyBackend"].as_str() == Some("roost") {
        return Ok(SessionRows {
            history: roost_read_raw_entries(hub, workspace_id, session_id)?,
            control: super::load_session_doc(hub, workspace_id, session_id)?.1,
            queue: Vec::new(),
        });
    }
    read_loro_session_rows(hub, workspace_id, session_id)
}

pub(crate) fn read_pending_loro_session_turns(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Vec<LoroPendingUserTurn>> {
    let meta =
        Value::Object(read_session_meta_fields(hub, workspace_id, session_id)?.unwrap_or_default());
    if meta["historyBackend"].as_str() == Some("roost") {
        // An encrypted turn can become verified without a new event, so an
        // empty result there is never reusable.
        let cacheable = hub.encryption_policy(workspace_id) == EncryptionPolicy::Plaintext;
        let cursor_before = if cacheable {
            super::roost_read_event_cursor(hub, workspace_id, session_id)?
        } else {
            None
        };
        let control = super::load_session_doc(hub, workspace_id, session_id)?.1;
        let control_vv = control.oplog_vv().encode();
        if let Some(c) = cursor_before
            && hub
                .roost_empty_pending
                .matches(workspace_id, session_id, c, &meta, &control_vv)
        {
            return Ok(Vec::new());
        }
        let rows = SessionRows {
            history: roost_read_raw_entries(hub, workspace_id, session_id)?,
            control,
            queue: Vec::new(),
        };
        let pending =
            super::input_queue::filter_pending(hub, workspace_id, session_id, &rows, &meta);
        if pending.is_empty()
            && let Some(c) = cursor_before
            && super::roost_read_event_cursor(hub, workspace_id, session_id)? == Some(c)
        {
            hub.roost_empty_pending
                .insert(workspace_id, session_id, c, meta, control_vv);
        } else {
            hub.roost_empty_pending.remove(workspace_id, session_id);
        }
        return Ok(pending);
    }
    // An active legacy input may already have read=true without a status.
    // Only skip an idle Loro session when neither metadata nor rows can wake it.
    if !meta["processingUserMsgId"].is_string()
        && (!meta["latestUserMsgId"].is_string()
            || meta["latestUserMsgId"] == meta["lastHandledUserMsgId"])
        && !super::needs_full_read(
            hub,
            workspace_id,
            &super::RoomKey::doc(format!("session-{session_id}")),
            super::DrainList::History,
        )?
    {
        return Ok(Vec::new());
    }
    // A Doc head can precede every Meta wake, including messageQueueUpdatedAt.
    // Use the same control snapshot for history admission and reservation.
    let rows = read_session_rows(hub, workspace_id, session_id, &meta)?;
    Ok(super::input_queue::filter_pending(
        hub,
        workspace_id,
        session_id,
        &rows,
        &meta,
    ))
}

pub(crate) fn rpc_turn_state(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    id: &str,
) -> PortResult<RpcTurnState> {
    let meta =
        Value::Object(read_session_meta_fields(hub, workspace_id, session_id)?.unwrap_or_default());
    let gate = Admission::new(&meta, &workspace_id.0);
    if gate.retired(id) || owned_marker(&meta, id) {
        return Ok(RpcTurnState::Retired);
    }
    if meta["historyBackend"].as_str() == Some("roost") {
        let control = super::load_session_doc(hub, workspace_id, session_id)?.1;
        if super::input_queue::reserved(&control, id) {
            return Ok(RpcTurnState::Retired);
        }
        let entry = match roost_read_rpc_turn_lookup(hub, workspace_id, session_id, id)? {
            RoostRpcTurnLookup::Completed => return Ok(RpcTurnState::Retired),
            RoostRpcTurnLookup::Missing => return Ok(RpcTurnState::AwaitingHistory),
            RoostRpcTurnLookup::Found(entry) => entry,
            RoostRpcTurnLookup::Fallback => {
                let history = roost_read_raw_entries(hub, workspace_id, session_id)?;
                if completed_input_ids(&history).any(|completed| completed == id) {
                    return Ok(RpcTurnState::Retired);
                }
                let Some(entry) = history
                    .into_iter()
                    .rev()
                    .find(|entry| entry["id"].as_str() == Some(id))
                else {
                    return Ok(RpcTurnState::AwaitingHistory);
                };
                entry
            }
        };
        if entry["queueRevisionId"].is_string() {
            return Ok(RpcTurnState::Retired);
        }
        return Ok(
            if gate.ready_status(&entry, id).is_some()
                || matches!(
                    entry["status"].as_str(),
                    Some("prepared" | "pending_apply" | "processing")
                )
            {
                RpcTurnState::InHistory
            } else {
                RpcTurnState::Retired
            },
        );
    }
    let SessionRows {
        history,
        queue,
        control,
    } = read_session_rows(hub, workspace_id, session_id, &meta)?;
    if super::input_queue::reserved(&control, id)
        || completed_input_ids(&history).any(|completed| completed == id)
    {
        return Ok(RpcTurnState::Retired);
    }
    let Some(entry) = history
        .iter()
        .rev()
        .find(|entry| entry["id"].as_str() == Some(id))
    else {
        // Mobile createSession writes the first Loro turn to mq. Waiting for history
        // here blocks the same session drain that must promote the stored message.
        let queued = queue
            .iter()
            .any(|row| row["userTurnId"].as_str().map(str::trim) == Some(id));
        return Ok(if queued {
            RpcTurnState::Queued
        } else {
            RpcTurnState::AwaitingHistory
        });
    };
    if entry["queueRevisionId"].is_string() {
        return Ok(RpcTurnState::Retired);
    }
    if gate.ready_status(entry, id).is_some()
        || matches!(
            entry["status"].as_str(),
            Some("prepared" | "pending_apply" | "processing")
        )
    {
        Ok(RpcTurnState::InHistory)
    } else {
        Ok(RpcTurnState::Retired)
    }
}
