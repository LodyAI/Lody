//! Mid-turn steer configuration policy enforcement and active-turn config tracking.
//!
//! Invariants:
//! - Under `SteerConfigPolicy::Active`, live steer is only allowed when the requested turn's
//!   agent, MCP selection, model, mode, and config options match the active turn's live config.
//! - Under `SteerConfigPolicy::Apply`, requested config options are applied before steering, and
//!   steer still fails closed (promotes to a new turn) if the live config disagrees or any changed
//!   option was rejected.
//! - `ActiveTurnConfig::merge_steer` merges `config_option_values` key-by-key so untouched keys
//!   from the active turn are preserved.

use super::LoroSessionRunner;
use crate::acp_helpers::{fast_mode_tier_state, is_fast_mode_config_id};
use crate::text::{non_empty_trimmed, non_empty_trimmed_owned};
use lody_ports::{
    AcpLiveConfigOption, LoroMetaSessionInfo, LoroPendingUserTurn, SteerConfigPolicy, WorkspaceId,
};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::Ordering;

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct ActiveTurnConfig {
    pub model_id: Option<String>,
    pub mode_id: Option<String>,
    pub config_option_values: BTreeMap<String, Value>,
    pub agent_config_id: Option<String>,
    pub cli_type: Option<String>,
    pub agent_type: Option<String>,
    pub mcp_server_ids: BTreeSet<String>,
}

impl ActiveTurnConfig {
    pub(crate) fn from_turn(turn: &LoroPendingUserTurn) -> Self {
        Self {
            model_id: non_empty_trimmed_owned(turn.model_id.as_deref()),
            mode_id: non_empty_trimmed_owned(turn.mode_id.as_deref()),
            config_option_values: turn.config_option_values.clone(),
            agent_config_id: non_empty_trimmed_owned(turn.agent_config_id.as_deref()),
            cli_type: non_empty_trimmed_owned(turn.cli_type.as_deref()),
            agent_type: non_empty_trimmed_owned(turn.agent_type.as_deref()),
            mcp_server_ids: turn.mcp_server_ids.iter().cloned().collect(),
        }
    }

    pub(super) fn merge_steer(&mut self, turn: &LoroPendingUserTurn) {
        let next = Self::from_turn(turn);
        self.model_id = next.model_id.or(self.model_id.take());
        self.mode_id = next.mode_id.or(self.mode_id.take());
        self.agent_config_id = next.agent_config_id.or(self.agent_config_id.take());
        self.cli_type = next.cli_type.or(self.cli_type.take());
        self.agent_type = next.agent_type.or(self.agent_type.take());
        self.config_option_values.extend(next.config_option_values);
        if !next.mcp_server_ids.is_empty() {
            self.mcp_server_ids = next.mcp_server_ids;
        }
    }
}

impl LoroSessionRunner {
    pub(super) async fn prepare_steer_config_for_slot(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected_turn_id: Option<&str>,
        turn: &LoroPendingUserTurn,
        meta: Option<&LoroMetaSessionInfo>,
    ) -> Result<(), String> {
        let Some((_, slot)) = self
            .existing_targets(workspace_id, session_id)
            .into_iter()
            .next()
        else {
            return Ok(());
        };
        let (port, active_turn_config, expected_gen, expected_active_turn_id, steer_config_mutex) = {
            let guard = slot.lock();
            let Some(running) = guard.steer_target(expected_turn_id) else {
                return Ok(());
            };
            let Some(warm) = guard.warm.as_ref() else {
                return Ok(());
            };
            if warm.exited.load(Ordering::SeqCst) {
                return Ok(());
            }
            (
                Arc::clone(&warm.port),
                guard.active_turn_config.clone(),
                running.generation,
                running.invocation.turn_id.clone(),
                Arc::clone(&guard.steer_config_mutex),
            )
        };

        let Some(policy) = port.steer_config_policy() else {
            return Err("Agent does not support acknowledged steer".to_string());
        };
        if let Some(reason) =
            check_steer_agent_or_mcp_change(turn, active_turn_config.as_ref(), meta)
        {
            return Err(reason.to_string());
        }
        if self
            .has_earlier_pending_history_turn(
                workspace_id,
                session_id,
                &turn.turn_id,
                &expected_active_turn_id,
                meta,
            )
            .await
        {
            return Err(
                "An earlier message is waiting for a new turn, so this message needs to wait in order."
                    .to_string(),
            );
        }

        match policy {
            SteerConfigPolicy::Active => {
                let live_options = port.current_config_options();
                if let Some(mismatch) = find_active_steer_config_mismatch(
                    turn,
                    &live_options,
                    active_turn_config.as_ref(),
                ) {
                    return Err(format!("Active turn configuration differs: {mismatch}"));
                }
            }
            SteerConfigPolicy::Apply => {
                let has_run_config = non_empty_trimmed(turn.model_id.as_deref()).is_some()
                    || non_empty_trimmed(turn.mode_id.as_deref()).is_some()
                    || !turn.config_option_values.is_empty();
                if has_run_config {
                    let _cfg_guard = steer_config_mutex.lock().await;
                    let still_owned = move || {
                        let guard = slot.lock();
                        guard.steer_target(None).is_some_and(|r| {
                            r.generation == expected_gen
                                && r.invocation.turn_id == expected_active_turn_id
                        }) && guard
                            .warm
                            .as_ref()
                            .is_some_and(|w| !w.exited.load(Ordering::SeqCst))
                    };
                    if !still_owned() {
                        return Ok(());
                    }
                    let (rejected, fenced_out) =
                        crate::turn_robustness::apply_turn_config_options_with_warnings_fenced(
                            &port,
                            turn,
                            still_owned,
                        )
                        .await;
                    if fenced_out {
                        return Ok(());
                    }
                    let live_options = port.current_config_options();
                    if !live_options.is_empty() {
                        if let Some(mismatch) = find_active_steer_config_mismatch(
                            turn,
                            &live_options,
                            active_turn_config.as_ref(),
                        ) {
                            return Err(format!("Active turn configuration differs: {mismatch}"));
                        }
                    } else if !rejected.is_empty() {
                        let changed_rejected: Vec<&str> = rejected
                            .iter()
                            .filter(|key| {
                                is_rejected_config_key_changed(
                                    key,
                                    turn,
                                    active_turn_config.as_ref(),
                                )
                            })
                            .map(String::as_str)
                            .collect();
                        if !changed_rejected.is_empty() {
                            return Err(format!(
                                "Active turn configuration differs: rejected {}",
                                changed_rejected.join(", ")
                            ));
                        }
                    }
                }
            }
        }
        Ok(())
    }

    async fn has_earlier_pending_history_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        incoming_turn_id: &str,
        active_turn_id: &str,
        meta: Option<&LoroMetaSessionInfo>,
    ) -> bool {
        let is_roost = meta.and_then(|m| m.history_backend.as_deref()) == Some("roost");
        let (dp, ws, sid, incoming, active) = (
            Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_owned(),
            incoming_turn_id.to_owned(),
            active_turn_id.to_owned(),
        );
        tokio::task::spawn_blocking(move || {
            let fields = dp
                .read_session_meta_fields_map(&ws, &sid)
                .ok()
                .flatten()
                .unwrap_or_default();
            let mut missing_ids: BTreeSet<&str> = fields
                .get("lastMissingHistoryUserMsgId")
                .and_then(Value::as_str)
                .into_iter()
                .collect();
            if let Some(obj) = fields
                .get("missingHistoryUserMsgIds")
                .and_then(Value::as_object)
            {
                missing_ids.extend(
                    obj.iter()
                        .filter(|(_, v)| {
                            v.as_bool() == Some(true) || v.is_number() || v.is_string()
                        })
                        .map(|(k, _)| k.as_str()),
                );
            }
            let rows: Vec<(String, String)> = if is_roost {
                dp.roost_read_raw_entries(&ws, &sid)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|e| e.get("role").and_then(Value::as_str) == Some("user"))
                    .filter_map(|e| {
                        let id = e.get("id")?.as_str()?.to_owned();
                        let st = e
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        Some((id, st))
                    })
                    .collect()
            } else {
                dp.read_pending_loro_session_turns(&ws, &sid)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|t| (t.turn_id, t.status))
                    .collect()
            };
            let seen_statuses: BTreeMap<&str, &str> = rows
                .iter()
                .map(|(id, st)| (id.as_str(), st.as_str()))
                .collect();
            for (id, st) in &rows {
                if id == &incoming {
                    break;
                }
                if id != &active
                    && !missing_ids.contains(id.as_str())
                    && matches!(st.as_str(), "pending" | "seen" | "prepared")
                {
                    return true;
                }
            }
            fields
                .get("steerTurnStatuses")
                .and_then(Value::as_object)
                .is_some_and(|statuses| {
                    statuses.iter().any(|(id, st)| {
                        st.as_str() == Some("pending")
                            && id != &incoming
                            && id != &active
                            && !missing_ids.contains(id.as_str())
                            && seen_statuses.get(id.as_str()).is_none_or(|h| {
                                matches!(*h, "pending" | "seen" | "prepared" | "pending_apply")
                            })
                    })
                })
        })
        .await
        .unwrap_or(false)
    }
}

fn values_match_for_config(config_id: &str, requested: &Value, candidate: &Value) -> bool {
    if requested == candidate {
        return true;
    }
    if is_fast_mode_config_id(config_id)
        && let (Some(a), Some(b)) = (
            fast_mode_tier_state(requested),
            fast_mode_tier_state(candidate),
        )
    {
        return a == b;
    }
    false
}

fn check_steer_agent_or_mcp_change(
    turn: &LoroPendingUserTurn,
    active_turn_config: Option<&ActiveTurnConfig>,
    meta: Option<&LoroMetaSessionInfo>,
) -> Option<&'static str> {
    let agent_pairs = [
        (
            turn.agent_config_id.as_deref(),
            active_turn_config
                .and_then(|c| c.agent_config_id.as_deref())
                .or_else(|| meta.and_then(|m| m.agent_config_id.as_deref())),
        ),
        (
            turn.cli_type.as_deref(),
            active_turn_config
                .and_then(|c| c.cli_type.as_deref())
                .or_else(|| meta.map(|m| m.cli_type.as_str())),
        ),
        (
            turn.agent_type.as_deref(),
            active_turn_config
                .and_then(|c| c.agent_type.as_deref())
                .or_else(|| meta.map(|m| m.agent_type.as_str())),
        ),
    ];
    for (req_raw, base_raw) in agent_pairs {
        if let (Some(req), Some(base)) = (non_empty_trimmed(req_raw), non_empty_trimmed(base_raw))
            && req != base
        {
            return Some("The agent changed, so this message needs a new turn.");
        }
    }
    if let Some(active) = active_turn_config {
        let same_mcp = turn.mcp_server_ids.len() == active.mcp_server_ids.len()
            && turn
                .mcp_server_ids
                .iter()
                .all(|id| active.mcp_server_ids.contains(id));
        if !same_mcp {
            let req_set: BTreeSet<&str> = turn.mcp_server_ids.iter().map(String::as_str).collect();
            if req_set.len() != active.mcp_server_ids.len()
                || !req_set.iter().all(|id| active.mcp_server_ids.contains(*id))
            {
                return Some(
                    "The MCP selection or configuration changed, so this message needs a new turn.",
                );
            }
        }
    }
    None
}

fn requested_and_active_value_for_key<'a>(
    key: &str,
    turn: &'a LoroPendingUserTurn,
    active_turn_config: Option<&'a ActiveTurnConfig>,
) -> (Option<Cow<'a, Value>>, Option<Cow<'a, Value>>) {
    match key {
        "model" => (
            non_empty_trimmed(turn.model_id.as_deref())
                .map(|v| Cow::Owned(Value::String(v.to_string())))
                .or_else(|| turn.config_option_values.get("model").map(Cow::Borrowed)),
            active_turn_config.and_then(|c| {
                c.model_id
                    .as_deref()
                    .map(|v| Cow::Owned(Value::String(v.to_string())))
                    .or_else(|| c.config_option_values.get("model").map(Cow::Borrowed))
            }),
        ),
        "mode" | "permission_mode" => (
            non_empty_trimmed(turn.mode_id.as_deref())
                .map(|v| Cow::Owned(Value::String(v.to_string())))
                .or_else(|| turn.config_option_values.get(key).map(Cow::Borrowed)),
            active_turn_config.and_then(|c| {
                c.mode_id
                    .as_deref()
                    .map(|v| Cow::Owned(Value::String(v.to_string())))
                    .or_else(|| c.config_option_values.get(key).map(Cow::Borrowed))
            }),
        ),
        other => (
            turn.config_option_values.get(other).map(Cow::Borrowed),
            active_turn_config
                .and_then(|c| c.config_option_values.get(other))
                .map(Cow::Borrowed),
        ),
    }
}

fn is_rejected_config_key_changed(
    key: &str,
    turn: &LoroPendingUserTurn,
    active_turn_config: Option<&ActiveTurnConfig>,
) -> bool {
    let (Some(req), active) = requested_and_active_value_for_key(key, turn, active_turn_config)
    else {
        return false;
    };
    !active.is_some_and(|act| values_match_for_config(key, &req, &act))
}

pub(crate) fn find_active_steer_config_mismatch(
    turn: &LoroPendingUserTurn,
    live_config_options: &[AcpLiveConfigOption],
    active_turn_config: Option<&ActiveTurnConfig>,
) -> Option<String> {
    let mut by_id: BTreeMap<&str, &Value> = BTreeMap::new();
    let mut by_category: BTreeMap<&str, &Value> = BTreeMap::new();
    for opt in live_config_options {
        by_id.insert(opt.id.as_str(), &opt.current_value);
        if let Some(cat) = opt.category.as_deref() {
            by_category.insert(cat, &opt.current_value);
        }
    }

    let mut mismatches: Vec<String> = Vec::new();
    let mut check_value = |config_id: &str,
                           label: Option<&str>,
                           requested: &Value,
                           current: Option<&Value>,
                           active_requested: Option<&Value>| {
        let matches_live =
            current.is_some_and(|curr| values_match_for_config(config_id, requested, curr));
        let matches_active =
            active_requested.is_some_and(|act| values_match_for_config(config_id, requested, act));
        if !matches_live && !matches_active {
            let curr_str = current
                .map(Value::to_string)
                .unwrap_or_else(|| "undefined".to_string());
            match label {
                Some(name) => {
                    mismatches.push(format!("{name} requested {requested}, active {curr_str}"))
                }
                None => mismatches.push(format!(
                    "config {config_id} requested {requested}, active {curr_str}"
                )),
            }
        }
    };

    let req_model_str = non_empty_trimmed(turn.model_id.as_deref());
    if let Some(req_model) = req_model_str {
        let req_val = Value::String(req_model.to_string());
        let active_val = active_turn_config
            .and_then(|c| c.model_id.as_deref())
            .map(|m| Value::String(m.to_string()));
        let live_val = by_category
            .get("model")
            .copied()
            .or_else(|| by_id.get("model").copied());
        check_value(
            "model",
            Some("model"),
            &req_val,
            live_val,
            active_val.as_ref(),
        );
    }

    let req_mode_str = non_empty_trimmed(turn.mode_id.as_deref());
    if let Some(req_mode) = req_mode_str {
        let req_val = Value::String(req_mode.to_string());
        let active_val = active_turn_config
            .and_then(|c| c.mode_id.as_deref())
            .map(|m| Value::String(m.to_string()));
        let live_val = by_category
            .get("mode")
            .copied()
            .or_else(|| by_category.get("_permission").copied())
            .or_else(|| by_id.get("mode").copied())
            .or_else(|| by_id.get("permission_mode").copied());
        check_value(
            "mode",
            Some("mode"),
            &req_val,
            live_val,
            active_val.as_ref(),
        );
    }

    for (config_id, requested) in &turn.config_option_values {
        if config_id == "model" && req_model_str.is_some_and(|m| requested.as_str() == Some(m)) {
            continue;
        }
        if matches!(config_id.as_str(), "mode" | "permission_mode")
            && req_mode_str.is_some_and(|m| requested.as_str() == Some(m))
        {
            continue;
        }
        check_value(
            config_id.as_str(),
            None,
            requested,
            by_id.get(config_id.as_str()).copied(),
            active_turn_config.and_then(|c| c.config_option_values.get(config_id)),
        );
    }

    (!mismatches.is_empty()).then(|| mismatches.join("; "))
}
