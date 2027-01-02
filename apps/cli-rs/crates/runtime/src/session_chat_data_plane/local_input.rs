//! Local Desktop input uses the ordinary daemon's queue, history and steer
//! owner. A lost reply can be reconciled by ID, never by offering text again.

use super::{DaemonRuntime, LocalRoostSubmission};
use crate::loro_session_runner::{LoroSessionRunner, OfferAuthority};
use lody_app::VerifiedPrincipal;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, LoroMetaSessionInfo, LoroPendingUserTurn,
    LoroSessionDocMutation, MachineId, PortError, PortErrorKind, PortResult, SessionId, TurnId,
    WorkspaceId,
    data_plane::{
        LocalDraftChange, LocalDraftEdit, LocalQueueEditOp, LocalQueueOp, LocalQueueState,
    },
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};
use tokio::sync::oneshot;

fn unconfirmed() -> PortError {
    PortError::new(PortErrorKind::Internal, "local input outcome unavailable")
}

struct Session<'a> {
    daemon: &'a DaemonRuntime,
    runner: &'a LoroSessionRunner,
    data: Arc<dyn DataPlaneSyncPort>,
    ws: &'a WorkspaceId,
    sid: &'a SessionId,
    uid: &'a str,
    meta: LoroMetaSessionInfo,
    config: Value,
}

fn validate_text_spans(text: &str, raw_spans: &Value) -> PortResult<()> {
    let Some(spans) = raw_spans.as_array() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "spans must be an array",
        ));
    };
    let max_utf16 = text.encode_utf16().count();
    for span in spans {
        let Some(obj) = span.as_object() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid span entry",
            ));
        };
        let (Some(start), Some(end)) = (
            obj.get("start").and_then(Value::as_u64),
            obj.get("end").and_then(Value::as_u64),
        ) else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid span bounds",
            ));
        };
        let (Ok(s), Ok(e)) = (usize::try_from(start), usize::try_from(end)) else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid span bounds",
            ));
        };
        if e <= s || e > max_utf16 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "span out of range",
            ));
        }
        if obj
            .get("kind")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
            || obj
                .get("label")
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid span metadata",
            ));
        }
    }
    Ok(())
}

const MAX_RUN_CONFIG_ID_BYTES: usize = 256;
const MAX_RUN_CONFIG_OPTIONS: usize = 64;
const MAX_RUN_CONFIG_MCP_SERVERS: usize = 64;
const MAX_MEMORY_PROVIDER_BYTES: usize = 100;
const MAX_MEMORY_ID_BYTES: usize = 200;

fn validate_run_config_str<'a>(
    val: &'a Value,
    label: &str,
    max_bytes: usize,
) -> PortResult<&'a str> {
    let Some(raw) = val.as_str() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{label} must be a string"),
        ));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed != raw
        || raw.len() > max_bytes
        || raw.chars().any(char::is_control)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid {label}"),
        ));
    }
    Ok(raw)
}

fn verify_machine_agent_config_override(
    lookup: Option<(&dyn DataPlaneSyncPort, &WorkspaceId, &MachineId)>,
    target_id: &str,
) -> PortResult<(String, String)> {
    let Some((dp, ws, machine)) = lookup else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "agent config override unavailable",
        ));
    };
    let raw = dp
        .read_agent_config(ws, &machine.0, target_id)?
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "agent config not found on this machine",
            )
        })?;
    if raw.get("enabled").and_then(Value::as_bool) == Some(false)
        || raw.get("needsReview").and_then(Value::as_bool) == Some(true)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "agent config is not selectable",
        ));
    }
    if let Some(raw_id) = raw.get("id").and_then(Value::as_str).map(str::trim)
        && !raw_id.is_empty()
        && raw_id != target_id
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "agent config id mismatch",
        ));
    }
    if let Some(raw_machine) = raw.get("machineId").and_then(Value::as_str).map(str::trim)
        && !raw_machine.is_empty()
        && raw_machine != machine.0
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "agent config belongs to another machine",
        ));
    }
    let cli_type = raw
        .get("cliType")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "agent config missing cliType")
        })?;
    let agent_type = raw
        .get("agentType")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "agent config missing agentType",
            )
        })?;
    Ok((cli_type.to_owned(), agent_type.to_owned()))
}

/// Applies strictly allowlisted per-turn `TurnRunConfig` overrides onto a
/// verified base session config *after* the optimistic concurrency check.
/// Rejects unknown or privileged keys (such as `cliType`, `agentType`,
/// `agentRoleSnapshot`, `customAcp`, `env`) with `InvalidInput`, and verifies
/// any changed `agentConfigId` against this machine's live config store.
pub(super) fn apply_allowlisted_run_config_override(
    base_config: &mut Value,
    override_cfg: &Value,
    agent_lookup: Option<(&dyn DataPlaneSyncPort, &WorkspaceId, &MachineId)>,
) -> PortResult<()> {
    let Some(obj) = override_cfg.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "runConfig override must be an object",
        ));
    };
    if !base_config.is_object() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "base run config must be an object",
        ));
    }
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "agentConfigId"
                | "agentRoleId"
                | "agentRoleRevision"
                | "modeId"
                | "modelId"
                | "configOptionValues"
                | "mcpServerIds"
                | "memory"
        ) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("disallowed runConfig key: {key}"),
            ));
        }
    }

    let mode_id = obj
        .get("modeId")
        .map(|v| validate_run_config_str(v, "modeId", MAX_RUN_CONFIG_ID_BYTES))
        .transpose()?
        .map(ToOwned::to_owned);
    let model_id = obj
        .get("modelId")
        .map(|v| validate_run_config_str(v, "modelId", MAX_RUN_CONFIG_ID_BYTES))
        .transpose()?
        .map(ToOwned::to_owned);
    let agent_role_id: Option<Option<String>> = match obj.get("agentRoleId") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => Some(Some(
            validate_run_config_str(v, "agentRoleId", MAX_RUN_CONFIG_ID_BYTES)?.to_owned(),
        )),
    };
    let agent_role_revision = match obj.get("agentRoleRevision") {
        Some(raw) => {
            if !matches!(&agent_role_id, Some(Some(_))) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "agentRoleRevision requires agentRoleId",
                ));
            }
            let Some(rev) = raw.as_u64().filter(|&n| n >= 1) else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "agentRoleRevision must be a positive integer",
                ));
            };
            Some(rev)
        }
        None => None,
    };

    let config_option_values = match obj.get("configOptionValues") {
        Some(raw_opts) => {
            let Some(opts) = raw_opts.as_object() else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "configOptionValues must be an object",
                ));
            };
            if opts.len() > MAX_RUN_CONFIG_OPTIONS {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "too many configOptionValues entries",
                ));
            }
            let mut validated = serde_json::Map::with_capacity(opts.len());
            for (k, v) in opts {
                let key = k.trim();
                if key.is_empty()
                    || key != k
                    || k.len() > MAX_RUN_CONFIG_ID_BYTES
                    || k.chars().any(char::is_control)
                {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid configOptionValues key",
                    ));
                }
                let clean = match v {
                    Value::Bool(b) => Value::Bool(*b),
                    Value::String(s) => {
                        if s.len() > MAX_RUN_CONFIG_ID_BYTES || s.chars().any(char::is_control) {
                            return Err(PortError::new(
                                PortErrorKind::InvalidInput,
                                "invalid configOptionValues string value",
                            ));
                        }
                        Value::String(s.clone())
                    }
                    _ => {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "configOptionValues values must be strings or booleans",
                        ));
                    }
                };
                validated.insert(k.clone(), clean);
            }
            Some(validated)
        }
        None => None,
    };

    let mcp_server_ids = match obj.get("mcpServerIds") {
        Some(raw_ids) => {
            let Some(ids) = raw_ids.as_array() else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "mcpServerIds must be an array",
                ));
            };
            if ids.len() > MAX_RUN_CONFIG_MCP_SERVERS {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "too many mcpServerIds entries",
                ));
            }
            let mut clean = Vec::with_capacity(ids.len());
            for raw_id in ids {
                let id =
                    validate_run_config_str(raw_id, "mcpServerIds[]", MAX_RUN_CONFIG_ID_BYTES)?;
                if clean.iter().any(|prev: &Value| prev.as_str() == Some(id)) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "duplicate mcpServerIds entry",
                    ));
                }
                clean.push(Value::String(id.to_owned()));
            }
            Some(Value::Array(clean))
        }
        None => None,
    };

    let memory = match obj.get("memory") {
        Some(raw_mem) => {
            let Some(mem_obj) = raw_mem.as_object() else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "memory must be an object",
                ));
            };
            for k in mem_obj.keys() {
                if !matches!(k.as_str(), "providerId" | "memoryId") {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("disallowed memory key: {k}"),
                    ));
                }
            }
            let (Some(raw_provider), Some(raw_id)) =
                (mem_obj.get("providerId"), mem_obj.get("memoryId"))
            else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "memory requires providerId and memoryId",
                ));
            };
            let provider_id = validate_run_config_str(
                raw_provider,
                "memory.providerId",
                MAX_MEMORY_PROVIDER_BYTES,
            )?;
            let memory_id =
                validate_run_config_str(raw_id, "memory.memoryId", MAX_MEMORY_ID_BYTES)?;
            let binding = json!({
                "providerId": provider_id,
                "memoryId": memory_id,
            });
            let validated_env = crate::memory_providers::memory_environment(Some(&binding))?;
            drop(validated_env);
            Some(binding)
        }
        None => None,
    };

    let agent_override = match obj.get("agentConfigId") {
        Some(raw_id) => {
            let target_id =
                validate_run_config_str(raw_id, "agentConfigId", MAX_RUN_CONFIG_ID_BYTES)?;
            let current_id = base_config
                .get("agentConfigId")
                .and_then(Value::as_str)
                .map(str::trim);
            if current_id != Some(target_id) {
                let (cli_type, agent_type) =
                    verify_machine_agent_config_override(agent_lookup, target_id)?;
                Some((target_id.to_owned(), cli_type, agent_type))
            } else {
                None
            }
        }
        None => None,
    };

    let Some(base_obj) = base_config.as_object_mut() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "base run config must be an object",
        ));
    };
    if let Some((agent_id, cli_type, agent_type)) = agent_override {
        base_obj.insert("agentConfigId".to_owned(), Value::String(agent_id));
        base_obj.insert("cliType".to_owned(), Value::String(cli_type));
        base_obj.insert("agentType".to_owned(), Value::String(agent_type));
    }
    if let Some(mode) = mode_id {
        base_obj.insert("modeId".to_owned(), Value::String(mode));
    }
    if let Some(model) = model_id {
        base_obj.insert("modelId".to_owned(), Value::String(model));
    }
    if let Some(opts) = config_option_values
        && !opts.is_empty()
    {
        let entry = base_obj
            .entry("configOptionValues".to_owned())
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        if !entry.is_object() {
            *entry = Value::Object(serde_json::Map::new());
        }
        if let Some(target_opts) = entry.as_object_mut() {
            target_opts.extend(opts);
        }
    }
    if let Some(mcp_ids) = mcp_server_ids {
        base_obj.insert("mcpServerIds".to_owned(), mcp_ids);
    }
    let has_explicit_memory = memory.is_some();
    if let Some(mem) = memory {
        base_obj.insert("memory".to_owned(), mem);
    }
    match agent_role_id {
        Some(Some(role_id)) => {
            let same_role =
                base_obj.get("agentRoleId").and_then(Value::as_str) == Some(role_id.as_str());
            let same_rev =
                base_obj.get("agentRoleRevision").and_then(Value::as_u64) == agent_role_revision;
            base_obj.insert("agentRoleId".to_owned(), Value::String(role_id));
            if let Some(rev) = agent_role_revision {
                base_obj.insert("agentRoleRevision".to_owned(), json!(rev));
                if !same_role || !same_rev {
                    base_obj.remove("agentRoleSnapshot");
                }
            } else if !same_role {
                base_obj.remove("agentRoleRevision");
                base_obj.remove("agentRoleSnapshot");
            }
        }
        Some(None) => {
            base_obj.insert("agentRoleId".to_owned(), Value::Null);
            base_obj.remove("agentRoleRevision");
            base_obj.remove("agentRoleSnapshot");
            if !has_explicit_memory {
                base_obj.remove("memory");
            }
        }
        None => {}
    }
    Ok(())
}

pub(super) fn bind_with_override(
    mut config: Value,
    frozen: Option<Value>,
    override_cfg: Option<&Value>,
    text: &str,
    mut blocks: Vec<Value>,
    agent_lookup: Option<(&dyn DataPlaneSyncPort, &WorkspaceId, &MachineId)>,
) -> PortResult<Value> {
    if frozen.is_some_and(|captured| captured != config) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "local run settings changed",
        ));
    }
    if let Some(ov) = override_cfg {
        apply_allowlisted_run_config_override(&mut config, ov, agent_lookup)?;
    }
    config["prompt"] = json!(text);
    if !blocks.is_empty() {
        if blocks[0].get("type").and_then(Value::as_str) == Some("text") {
            let leading = &blocks[0];
            let Some(leading_text) = leading.get("text").and_then(Value::as_str) else {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "leading text block missing text",
                ));
            };
            let matches_prompt = leading_text == text
                || (!leading_text.is_empty()
                    && text
                        .strip_prefix(leading_text.trim())
                        .is_some_and(|rest| rest.starts_with("\n\n")));
            if !matches_prompt {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "leading text block does not match prompt",
                ));
            }
            if let Some(spans) = leading.get("spans") {
                validate_text_spans(leading_text, spans)?;
            }
        } else if !text.trim().is_empty() {
            blocks.insert(0, json!({"type":"text","text":text}));
        }
        config["inputBlocks"] = Value::Array(blocks);
    }
    Ok(config)
}

#[cfg(test)]
pub(super) fn bind(
    config: Value,
    frozen: Option<Value>,
    text: &str,
    blocks: Vec<Value>,
) -> PortResult<Value> {
    bind_with_override(config, frozen, None, text, blocks, None)
}

impl DaemonRuntime {
    fn local_input_session<'a>(
        &'a self,
        caller: &'a VerifiedPrincipal,
        machine: &MachineId,
        ws: &'a WorkspaceId,
        sid: &'a SessionId,
    ) -> PortResult<Session<'a>> {
        if self.root_cancel.is_cancelled() {
            return Err(PortError::capability_unavailable("local runner"));
        }
        let (uid, data) = self.authorize_local_roost(caller, machine, ws)?;
        let meta = data
            .read_session_meta_entry(ws, &sid.0)?
            .filter(|meta| meta.session_id == sid.0)
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "session unavailable"))?;
        let config = self.require_local_roost(caller, machine, ws, &meta)?;
        let runner = self
            .loro_runner
            .as_ref()
            .ok_or_else(|| PortError::capability_unavailable("local runner"))?;
        Ok(Session {
            daemon: self,
            runner,
            data,
            ws,
            sid,
            uid,
            meta,
            config,
        })
    }

    /// Read the same verified model, mode and options used by admission.
    pub fn local_roost_input_config(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
        with_media: bool,
    ) -> PortResult<Value> {
        let session = self.local_input_session(caller, machine, ws, sid)?;
        if with_media {
            let machine_doc = format!("machine-{}", machine.0);
            let owner = session.data.flock_get_value(
                ws,
                &DataPlaneRoom::Meta,
                &["m", &machine_doc, "ownerUserId"],
            )?;
            if owner.as_ref().and_then(Value::as_str) != Some(session.uid) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "local machine owner changed",
                ));
            }
        }
        Ok(session.config)
    }

    /// Applies a strictly allowlisted per-turn `TurnRunConfig` override onto a
    /// base local Roost input config using this daemon's live agent config store.
    pub fn apply_local_roost_run_config_override(
        &self,
        base_config: &mut Value,
        override_cfg: &Value,
        ws: &WorkspaceId,
        machine: &MachineId,
    ) -> PortResult<()> {
        if &self.deps.machine_id != machine {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "local machine mismatch",
            ));
        }
        let lookup = self.data_plane.as_deref().map(|dp| (dp, ws, machine));
        apply_allowlisted_run_config_override(base_config, override_cfg, lookup)
    }

    /// Only the verified local human's drafts are visible.
    pub fn local_roost_queue_page(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
        after: Option<&str>,
    ) -> PortResult<Value> {
        let s = self.local_input_session(caller, machine, ws, sid)?;
        s.data.local_roost_queue_page(ws, &sid.0, s.uid, after)
    }

    /// Probe before reading history. Promotion commits history before removing
    /// the queue row, so there is no gap that could admit a second offer.
    pub fn local_roost_input_state(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
        input_id: &str,
        expected: Option<&Value>,
    ) -> PortResult<LocalQueueState> {
        self.local_input_session(caller, machine, ws, sid)?
            .op(input_id, LocalQueueOp::Lookup { expected })
    }
    /// Reads live pending permission requests for the authorized local plaintext session
    /// without enumerating conversation history.
    pub fn local_roost_pending_permissions(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<Value> {
        let session = self.local_input_session(caller, machine, ws, sid)?;
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let items = session.runner.pending_permissions(ws, &sid.0, now_ms, 32);
        Ok(json!({
            "sessionId": sid.0,
            "items": items,
        }))
    }

    /// Claims and forwards one live permission reply after verifying owner, turn,
    /// generation, tool call, expiry, and allowed option ID inside the runner slot lock.
    #[allow(clippy::too_many_arguments)]
    pub async fn local_roost_reply_permission(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
        user_turn_id: String,
        assistant_id: String,
        generation: u64,
        tool_call_id: String,
        decision: lody_ports::PermissionDecision,
    ) -> PortResult<bool> {
        let runner = {
            let session = self.local_input_session(caller, machine, ws, sid)?;
            session.runner.clone()
        };
        let owner = crate::session_history_sink::PermissionOwner {
            generation: lody_kernel::Generation(generation),
            user_turn_id,
            assistant_id,
        };
        Ok(runner
            .reply_local_permission(ws, &sid.0, (&owner, &tool_call_id), &decision)
            .await)
    }

    /// Cancels auto-resolve countdown on one live local permission or async elicitation
    /// after verifying caller ownership, turn, generation, and tool call under the slot lock.
    #[allow(clippy::too_many_arguments)]
    pub fn local_roost_hold_permission(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
        user_turn_id: String,
        assistant_id: String,
        generation: u64,
        tool_call_id: String,
        request_id: String,
    ) -> PortResult<bool> {
        let session = self.local_input_session(caller, machine, ws, sid)?;
        let owner = crate::session_history_sink::PermissionOwner {
            generation: lody_kernel::Generation(generation),
            user_turn_id,
            assistant_id,
        };
        let held =
            session
                .runner
                .hold_local_permission(ws, &sid.0, (&owner, &tool_call_id), &request_id);
        if held {
            self.roost_history.notify_external_change(ws, sid);
        }
        Ok(held)
    }

    /// Executes either a local permission reply (`Some(decision)`) or auto-resolve hold (`None`).
    pub async fn local_roost_interaction_action(
        self: &Arc<Self>,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        ws: &WorkspaceId,
        sid: &SessionId,
        target: (String, String, u64, String, String),
        decision: Option<lody_ports::PermissionDecision>,
    ) -> PortResult<bool> {
        let (user_turn_id, assistant_id, generation, tool_call_id, request_id) = target;
        if let Some(decision) = decision {
            self.local_roost_reply_permission(
                caller,
                machine,
                ws,
                sid,
                user_turn_id,
                assistant_id,
                generation,
                tool_call_id,
                decision,
            )
            .await
        } else {
            let (rt, caller, machine, ws, sid) = (
                Arc::clone(self),
                caller.clone(),
                machine.clone(),
                ws.clone(),
                sid.clone(),
            );
            tokio::task::spawn_blocking(move || {
                rt.local_roost_hold_permission(
                    &caller,
                    &machine,
                    &ws,
                    &sid,
                    user_turn_id,
                    assistant_id,
                    generation,
                    tool_call_id,
                    request_id,
                )
            })
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "local_hold_join_failed"))?
        }
    }
}

impl Session<'_> {
    fn op(&self, input: &str, op: LocalQueueOp<'_>) -> PortResult<LocalQueueState> {
        self.data
            .local_roost_queue_op(self.ws, &self.sid.0, self.uid, input, op)
    }

    fn queue_edited(&self, drain: bool) {
        let now = self.daemon.deps.clock.now_epoch_ms().as_i64();
        let patch = BTreeMap::from([("messageQueueUpdatedAt".to_string(), json!(now))]);
        self.data
            .update_loro_session_meta_fields(self.ws, &self.sid.0, &patch)
            .log_warn_if_err("runtime.local_input_meta");
        self.runner
            .notify_room_changed(self.ws, &DataPlaneRoom::Meta);
        if drain {
            self.runner
                .schedule_session_drain(self.ws.clone(), self.sid.0.clone());
        }
    }

    fn changed(&self, queue: bool) {
        let now = self.daemon.deps.clock.now_epoch_ms().as_i64();
        let mut patch = BTreeMap::from([
            ("lastActivityAt".to_string(), json!(now)),
            ("lastMessageAt".to_string(), json!(now)),
        ]);
        if queue {
            patch.insert("messageQueueUpdatedAt".to_string(), json!(now));
        }
        self.data
            .update_loro_session_meta_fields(self.ws, &self.sid.0, &patch)
            .log_warn_if_err("runtime.local_input_meta");
        self.runner
            .notify_room_changed(self.ws, &DataPlaneRoom::Meta);
        if queue {
            self.runner
                .schedule_session_drain(self.ws.clone(), self.sid.0.clone());
        } else {
            self.daemon
                .roost_history
                .notify_external_change(self.ws, self.sid);
        }
    }
}

impl LocalRoostSubmission<'_> {
    /// Attaches a strictly allowlisted per-turn `TurnRunConfig` override. The
    /// base `frozen` config check still runs first, so concurrent Meta drift
    /// continues to fail closed with `Conflict`.
    pub fn with_run_config_override(mut self, override_cfg: Value) -> Self {
        self.run_config_override = Some(override_cfg);
        self
    }

    /// Stop and interrupt-and-send have different queue semantics. Serialize
    /// the pause with local admissions so newer drafts never inherit this Stop.
    pub(super) async fn stop(
        self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        expected: &TurnId,
    ) -> PortResult<bool> {
        let runner = self
            .runtime
            .loro_runner
            .as_ref()
            .ok_or_else(|| PortError::capability_unavailable("local runner"))?;
        let runtime = self.runtime.clone();
        let ws = self.workspace.clone();
        let sid = self.session.clone();
        let caller = caller.clone();
        let machine = machine.clone();
        let expected = expected.clone();
        let permit = self.permit;
        let (tx, rx) = oneshot::channel();
        runner.spawn_tracked_task(&tokio::runtime::Handle::current(), async move {
            let _permit = permit;
            let outcome = async {
                let session = runtime.local_input_session(&caller, &machine, &ws, &sid)?;
                let Some((_, invocation)) =
                    session.runner.observed_assistant(&ws, &sid.0, &expected.0)
                else {
                    return Ok(false);
                };
                let out = session
                    .runner
                    .apply_cancel_event_targeted(&ws, &sid.0, Some(&invocation), true, None, false)
                    .await;
                if out.applied && out.paused_inbox {
                    let current = runtime.local_input_session(&caller, &machine, &ws, &sid)?;
                    if current.op(&expected.0, LocalQueueOp::PauseAfterStop)?
                        == LocalQueueState::Changed
                    {
                        current.changed(true);
                    }
                }
                Ok(out.applied)
            }
            .await;
            if tx.send(outcome).is_err() {
                lody_telemetry::tracing::debug!("stop completed after the window disconnected");
            }
        });
        rx.await.map_err(|_| unconfirmed())?
    }

    /// Keep the admission permit with the blocking write, even if the window
    /// disappears. Never hold it across an ACP call or a cancellation wait.
    async fn write<T: Send + 'static>(
        self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        work: impl FnOnce(Session<'_>, tokio::sync::OwnedMutexGuard<()>) -> PortResult<T>
        + Send
        + 'static,
    ) -> PortResult<T> {
        let runtime = self.runtime.clone();
        let ws = self.workspace.clone();
        let sid = self.session.clone();
        let caller = caller.clone();
        let machine = machine.clone();
        let permit = self.permit;
        tokio::task::spawn_blocking(move || {
            let s = runtime.local_input_session(&caller, &machine, &ws, &sid)?;
            work(s, permit)
        })
        .await
        .map_err(|_| unconfirmed())?
    }

    /// Admit the stored follow-up before interrupting only the assistant
    /// observed at admission. A repeated submission can never interrupt.
    pub async fn enqueue(
        self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        input: TurnId,
        text: String,
        interrupt: Option<TurnId>,
    ) -> PortResult<bool> {
        let mut submission = self;
        let frozen = submission.frozen.take();
        let run_config_override = submission.run_config_override.take();
        let blocks = std::mem::take(&mut submission.blocks);
        submission
            .write(caller, machine, move |s, permit| {
                let target = if let Some(expected) = interrupt {
                    let Some((target, _)) =
                        s.runner.observed_assistant(s.ws, &s.sid.0, &expected.0)
                    else {
                        return Ok(false);
                    };
                    Some(target)
                } else {
                    None
                };
                s.daemon.tonbo_hold.mark_activity("user-turn");
                let item = json!({
                    "userTurnId":input.0, "userId":s.uid, "task":text,
                    "acpSessionConfig":bind_with_override(
                        s.config.clone(),
                        frozen,
                        run_config_override.as_ref(),
                        &text,
                        blocks,
                        Some((s.data.as_ref(), s.ws, &s.daemon.deps.machine_id)),
                    )?,
                    "timestamp":s.daemon.deps.clock.now_iso_utc(),
                    "createdAt":s.daemon.deps.clock.now_epoch_ms().as_i64(),
                });
                match s.op(
                    &input.0,
                    LocalQueueOp::Enqueue {
                        item: &item,
                        first: target.is_some(),
                    },
                )? {
                    LocalQueueState::Changed => {}
                    LocalQueueState::Queued => return Ok(true),
                    _ => return Err(unconfirmed()),
                }
                s.changed(true);
                if let Some(target) = target {
                    let runner = s.runner.clone();
                    let ws = s.ws.clone();
                    let sid = s.sid.clone();
                    s.runner
                        .spawn_tracked_task(&tokio::runtime::Handle::current(), async move {
                            // A local withdrawal or a second submission cannot race
                            // the decision. Release admission before any ACP I/O.
                            let observed = runner.observed_assistant(&ws, &sid.0, &target);
                            drop(permit);
                            if let Some((_, invocation)) = observed {
                                let marker = format!("interrupt-{}", input.0);
                                runner
                                    .cancel_session_targeted(
                                        &ws,
                                        &sid.0,
                                        Some(&invocation),
                                        None,
                                        Some(&marker),
                                        false,
                                    )
                                    .await
                                    .log_warn_if_err("runtime.local_input_interrupt");
                            }
                        });
                }
                Ok(true)
            })
            .await
    }

    /// Freeze a pending-apply history row. Only the runner may decide whether
    /// to apply it, promote it under the same ID, or record unknown delivery.
    pub async fn steer(
        self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        input: TurnId,
        text: String,
        expected: TurnId,
    ) -> PortResult<bool> {
        let mut submission = self;
        let frozen = submission.frozen.take();
        let run_config_override = submission.run_config_override.take();
        let blocks = std::mem::take(&mut submission.blocks);
        let result = submission
            .write(caller, machine, move |s, _permit| {
                let Some((target, _)) = s.runner.observed_assistant(s.ws, &s.sid.0, &expected.0)
                else {
                    return Ok(None);
                };
                if (text.trim().is_empty() && blocks.is_empty())
                    || input.0.trim().is_empty()
                    || input.0 == expected.0
                {
                    return Err(PortError::new(PortErrorKind::InvalidInput, "invalid steer"));
                }
                if s.op(&input.0, LocalQueueOp::Lookup { expected: None })?
                    != LocalQueueState::Missing
                {
                    return Err(unconfirmed());
                }
                s.daemon.tonbo_hold.mark_activity("user-turn");
                let input_config = bind_with_override(
                    s.config.clone(),
                    frozen,
                    run_config_override.as_ref(),
                    &text,
                    blocks,
                    Some((s.data.as_ref(), s.ws, &s.daemon.deps.machine_id)),
                )?;
                let items = input_config
                    .get("inputBlocks")
                    .and_then(Value::as_array)
                    .cloned();
                let input_blocks = items.clone().unwrap_or_default();
                let mcp_server_ids = lody_ports::read_turn_mcp_server_ids(Some(&input_config));
                let status = "pending_apply";
                let row = LoroSessionDocMutation::AppendSignedUserTurn {
                    turn_id: input.0.clone(),
                    user_id: s.uid.to_string(),
                    author: None,
                    status: status.to_string(),
                    text: text.clone(),
                    items,
                    input_config: input_config.clone(),
                    timestamp: s.daemon.deps.clock.now_iso_utc(),
                    e2ee_intent: None,
                    derived_from: None,
                };
                if s.data
                    .mutate_loro_session_doc(s.ws, &s.sid.0, true, &row)?
                    .as_deref()
                    != Some(status)
                {
                    return Err(unconfirmed());
                }
                s.changed(false);
                if s.op(
                    &input.0,
                    LocalQueueOp::LinkSteer {
                        assistant_id: &target,
                    },
                )? != LocalQueueState::Changed
                {
                    return Err(unconfirmed());
                }
                let turn = LoroPendingUserTurn {
                    turn_id: input.0,
                    user_id: Some(s.uid.to_owned()),
                    prompt: text,
                    input_blocks,
                    mcp_server_ids,
                    agent_config_id: lody_ports::read_turn_agent_config_id(Some(&input_config))
                        .or(s.meta.agent_config_id),
                    cli_type: input_config
                        .get("cliType")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .or(Some(s.meta.cli_type)),
                    agent_type: input_config
                        .get("agentType")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .or(Some(s.meta.agent_type)),
                    mode_id: input_config
                        .get("modeId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    model_id: input_config
                        .get("modelId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    config_option_values: input_config
                        .get("configOptionValues")
                        .and_then(Value::as_object)
                        .into_iter()
                        .flatten()
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                    status: status.to_string(),
                };
                let runner = s.runner.clone();
                let ws = s.ws.clone();
                let sid = s.sid.clone();
                let runtime = s.daemon.clone();
                let (tx, rx) = oneshot::channel();
                s.runner
                    .spawn_tracked_task(&tokio::runtime::Handle::current(), async move {
                        let outcome = runner
                            .steer_session_rpc(
                                &ws,
                                &sid.0,
                                Some(&target),
                                turn,
                                &OfferAuthority::Local,
                            )
                            .await;
                        runtime.roost_history.notify_external_change(&ws, &sid);
                        let confirmed = outcome.is_ok_and(|result| {
                            result.applied
                                || (result.recovery_owned
                                    && matches!(
                                        result.disposition,
                                        "no-active-turn" | "stale-turn" | "unsupported"
                                    ))
                        });
                        if !confirmed {
                            lody_telemetry::tracing::warn!("local steer delivery unconfirmed");
                        }
                        if tx.send(confirmed).is_err() {
                            lody_telemetry::tracing::debug!(
                                "steer completed after the window disconnected"
                            );
                        }
                    });
                Ok(Some(rx))
            })
            .await?;
        let Some(reply) = result else {
            return Ok(false);
        };
        if !reply.await.map_err(|_| unconfirmed())? {
            return Err(unconfirmed());
        }
        Ok(true)
    }

    /// Never dispatch the caller's copy of a queue entry.
    pub async fn change_queue(
        self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        input: TurnId,
        cid: String,
        change: LocalDraftChange,
    ) -> PortResult<bool> {
        self.write(caller, machine, move |s, permit| {
            let timestamp = s.daemon.deps.clock.now_iso_utc();
            let resumed_id;
            let interrupt_target = match &change {
                LocalDraftChange::Promote {
                    interrupt_expected_turn_id: Some(expected),
                } => {
                    let Some((target, _)) =
                        s.runner.observed_assistant(s.ws, &s.sid.0, &expected.0)
                    else {
                        return Ok(false);
                    };
                    Some(target)
                }
                _ => None,
            };
            let op = match &change {
                LocalDraftChange::Withdraw => LocalQueueOp::Withdraw { cid: &cid },
                LocalDraftChange::Move { before } => LocalQueueOp::Move {
                    cid: &cid,
                    before: before.as_deref(),
                },
                LocalDraftChange::Send => {
                    resumed_id = s.daemon.deps.ids.next_uuid();
                    LocalQueueOp::Send {
                        cid: &cid,
                        timestamp: &timestamp,
                        resumed_id: Some(&resumed_id),
                    }
                }
                LocalDraftChange::Promote { .. } => LocalQueueOp::Send {
                    cid: &cid,
                    timestamp: &timestamp,
                    resumed_id: None,
                },
            };
            if s.op(&input.0, op)? != LocalQueueState::Changed {
                return Ok(false);
            }
            match &change {
                LocalDraftChange::Withdraw => {
                    s.runner.retire_withdrawn_draft(s.ws, &s.sid.0, &input.0)
                }
                LocalDraftChange::Send | LocalDraftChange::Promote { .. } => {
                    s.runner.unpause_session_inbox(s.ws, &s.sid.0)
                }
                LocalDraftChange::Move { .. } => {}
            }
            s.changed(true);
            if let Some(target) = interrupt_target {
                let runner = s.runner.clone();
                let ws = s.ws.clone();
                let sid = s.sid.clone();
                let input_id = input.0;
                s.runner
                    .spawn_tracked_task(&tokio::runtime::Handle::current(), async move {
                        let observed = runner.observed_assistant(&ws, &sid.0, &target);
                        drop(permit);
                        if let Some((_, invocation)) = observed {
                            let marker = format!("promote-{input_id}");
                            runner
                                .cancel_session_targeted(
                                    &ws,
                                    &sid.0,
                                    Some(&invocation),
                                    None,
                                    Some(&marker),
                                    false,
                                )
                                .await
                                .log_warn_if_err("runtime.local_queue_promote_interrupt");
                        }
                    });
            }
            Ok(true)
        })
        .await
    }

    /// CAS-protected edit lock, renew, save, and cancel for an owned local queue draft.
    pub async fn edit_queue(
        self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        input: TurnId,
        cid: String,
        edit: LocalDraftEdit,
    ) -> PortResult<Value> {
        self.write(caller, machine, move |s, _permit| {
            let now_ms = s.daemon.deps.clock.now_epoch_ms().as_u64();
            let holds_lock = matches!(
                edit,
                LocalDraftEdit::Start { .. } | LocalDraftEdit::Renew { .. }
            );
            let op = match &edit {
                LocalDraftEdit::Start {
                    edit_token,
                    allow_replay,
                } => LocalQueueEditOp::Start {
                    cid: &cid,
                    edit_token,
                    allow_replay: *allow_replay,
                    now_ms,
                },
                LocalDraftEdit::Renew {
                    edit_token,
                    expected_started_at,
                } => LocalQueueEditOp::Renew {
                    cid: &cid,
                    edit_token,
                    expected_started_at: *expected_started_at,
                    now_ms,
                },
                LocalDraftEdit::Save {
                    edit_token,
                    expected_started_at,
                    expected_version,
                    content,
                } => LocalQueueEditOp::Save {
                    cid: &cid,
                    edit_token,
                    expected_started_at: *expected_started_at,
                    expected_version,
                    content,
                    now_ms,
                },
                LocalDraftEdit::Cancel {
                    edit_token,
                    expected_started_at,
                } => LocalQueueEditOp::Cancel {
                    cid: &cid,
                    edit_token,
                    expected_started_at: *expected_started_at,
                    now_ms,
                },
            };
            let result = s
                .data
                .local_roost_queue_edit(s.ws, &s.sid.0, s.uid, &input.0, op)?;
            let replayed = result.get("replayed").and_then(Value::as_bool) == Some(true);
            if !replayed {
                // Only update messageQueueUpdatedAt (never lastActivityAt/lastMessageAt),
                // and only schedule drain when unlocking a non-paused draft.
                let drain =
                    !holds_lock && result.get("paused").and_then(Value::as_bool) == Some(false);
                s.queue_edited(drain);
            }
            Ok(result)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DaemonDependencies, test_support::noop_deps};
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpPromptBlock, AcpSessionPort,
        AcpSpawnSpec, PermissionDecision, SteerVerdict, UserId,
    };
    use tokio::sync::mpsc;
    use tokio::time::{Duration, timeout};

    enum Event {
        Prompt(String, Arc<dyn AcpEventSink>),
        Media(
            Vec<AcpPromptBlock>,
            BTreeMap<String, Value>,
            Arc<dyn AcpEventSink>,
        ),
        Steer(String),
        SteerBlocks(Vec<AcpPromptBlock>),
        Cancel,
    }

    struct Agent(mpsc::UnboundedSender<Event>);
    struct Prompt(
        mpsc::UnboundedSender<Event>,
        Arc<dyn AcpEventSink>,
        parking_lot::Mutex<BTreeMap<String, Value>>,
    );

    impl AcpLauncherPort for Agent {
        fn max_concurrent_starts(&self) -> usize {
            2
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            sink: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Ok(Box::new(Prompt(
                self.0.clone(),
                sink,
                parking_lot::Mutex::default(),
            )))
        }
    }

    impl AcpSessionPort for Prompt {
        fn acp_session_id(&self) -> &str {
            "local-agent"
        }
        fn send_prompt(&self, text: &str) -> PortResult<()> {
            self.0
                .send(Event::Prompt(text.into(), self.1.clone()))
                .map_err(|_| unconfirmed())
        }
        fn set_config_option(&self, key: &str, value: &Value) -> PortResult<()> {
            self.2.lock().insert(key.into(), value.clone());
            Ok(())
        }
        fn send_prompt_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<()> {
            if blocks
                .iter()
                .any(|b| !matches!(b, AcpPromptBlock::Text { .. }))
            {
                let settings = std::mem::take(&mut *self.2.lock());
                return self
                    .0
                    .send(Event::Media(blocks.to_vec(), settings, self.1.clone()))
                    .map_err(|_| unconfirmed());
            }
            let text = blocks
                .iter()
                .filter_map(|b| match b {
                    AcpPromptBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            self.send_prompt(&text)
        }
        fn steer(&self, text: &str) -> PortResult<SteerVerdict> {
            self.0
                .send(Event::Steer(text.into()))
                .map_err(|_| unconfirmed())?;
            Ok(match text {
                "uncertain" => SteerVerdict::Unknown,
                "follow up" => SteerVerdict::NotApplied,
                _ => SteerVerdict::Applied,
            })
        }
        fn steer_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<SteerVerdict> {
            if blocks
                .iter()
                .all(|b| matches!(b, AcpPromptBlock::Text { .. }))
            {
                let joined = blocks
                    .iter()
                    .filter_map(|b| match b {
                        AcpPromptBlock::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                return self.steer(&joined);
            }
            self.0
                .send(Event::SteerBlocks(blocks.to_vec()))
                .map_err(|_| unconfirmed())?;
            let promote = blocks
                .iter()
                .any(|b| matches!(b, AcpPromptBlock::Text { text } if text.contains("promote")));
            Ok(if promote {
                SteerVerdict::NotApplied
            } else {
                SteerVerdict::Applied
            })
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            self.0.send(Event::Cancel).map_err(|_| unconfirmed())?;
            self.1.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "cancelled".into(),
            });
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    async fn next(events: &mut mpsc::UnboundedReceiver<Event>) -> Event {
        timeout(Duration::from_secs(10), events.recv())
            .await
            .expect("ACP event")
            .expect("open channel")
    }

    struct Setup {
        runtime: DaemonRuntime,
        ws: WorkspaceId,
        machine: MachineId,
        sid: SessionId,
        caller: VerifiedPrincipal,
        hub: Arc<LoroEngineHub>,
        events: mpsc::UnboundedReceiver<Event>,
    }

    fn setup(dir: &tempfile::TempDir) -> PortResult<Setup> {
        let ws = WorkspaceId("lw_input".into());
        let machine = MachineId("machine".into());
        let sid = SessionId("input-session".into());
        let caller = VerifiedPrincipal::LocalHost {
            account_id: Some(UserId("local:owner".into())),
            caller_pid: None,
        };
        let hub = LoroEngineHub::in_memory(machine.clone());
        let cfg = json!({"id":"cfg","machineId":machine.0,"cliType":"custom","agentType":"ok","name":"Local"});
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", ws.0, machine.0),
            },
            &[(&["agentConfig", "cfg"], &cfg)],
        )?;
        hub.create_loro_session_meta(
            &ws,
            &sid.0,
            &BTreeMap::from([
                ("id".into(), json!(sid.0)),
                ("machineId".into(), json!(machine.0)),
                ("userId".into(), json!("local:owner")),
                ("historyBackend".into(), json!("roost")),
                ("cliType".into(), json!("custom")),
                ("agentType".into(), json!("ok")),
                ("agentConfigId".into(), json!("cfg")),
                ("status".into(), json!({"type":"idle"})),
                ("title".into(), json!("Local test")),
                ("titleSource".into(), json!("user")),
            ]),
        )?;
        let (tx, events) = mpsc::unbounded_channel();
        let runtime = DaemonRuntime::new(DaemonDependencies {
            default_cwd: dir.path().to_owned(),
            engine: Arc::new(RepoEngineClient::new(hub.clone())),
            acp: Arc::new(Agent(tx)),
            ..noop_deps(machine.clone())
        })
        .with_data_plane(hub.clone());
        let runner = runtime.loro_runner.as_ref().unwrap();
        runner.set_offered_message_wait(Duration::ZERO);
        runtime.attachments.set_data_dir(dir.path().to_owned());
        Ok(Setup {
            runtime,
            ws,
            machine,
            sid,
            caller,
            hub,
            events,
        })
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_roost_targeted_input_never_replays_steer_or_interrupts_the_successor()
    -> PortResult<()> {
        let dir = tempfile::tempdir().unwrap();
        let Setup {
            runtime,
            ws,
            machine,
            sid,
            caller,
            hub,
            mut events,
        } = setup(&dir)?;
        let runner = runtime.loro_runner.as_ref().unwrap();
        let offer = || runtime.local_roost_submission(&ws, &sid);
        let first = TurnId("turn-one".into());
        let second = TurnId("turn-two".into());
        offer()
            .await
            .send(&caller, &machine, &first, "start")
            .await?;
        assert!(
            matches!(next(&mut events).await, Event::Prompt(text, _) if text.contains("start"))
        );
        assert!(
            offer()
                .await
                .steer(
                    &caller,
                    &machine,
                    TurnId("guide".into()),
                    "continue".into(),
                    first.clone()
                )
                .await?
        );
        assert!(matches!(next(&mut events).await, Event::Steer(text) if text == "continue"));
        assert!(
            offer()
                .await
                .steer(
                    &caller,
                    &machine,
                    TurnId("lost".into()),
                    "uncertain".into(),
                    first.clone()
                )
                .await
                .is_err()
        );
        assert!(matches!(next(&mut events).await, Event::Steer(text) if text == "uncertain"));
        let history = hub.roost_read_raw_entries(&ws, &sid.0)?;
        assert!(
            history
                .iter()
                .any(|entry| entry["id"] == "lost" && entry["status"] == "delivery_unknown")
        );
        assert!(
            history.iter().any(|entry| entry["id"] == "guide"
                && entry["inputConfig"]["_lodyDeliveryKind"] == "steer")
        );
        assert_eq!(
            runtime.local_roost_input_state(&caller, &machine, &ws, &sid, "lost", None)?,
            LocalQueueState::Receipt
        );
        assert!(
            offer()
                .await
                .steer(
                    &caller,
                    &machine,
                    TurnId("lost".into()),
                    "uncertain".into(),
                    first.clone()
                )
                .await
                .is_err()
        );
        assert!(
            offer()
                .await
                .enqueue(
                    &caller,
                    &machine,
                    second.clone(),
                    "replacement".into(),
                    Some(first.clone())
                )
                .await?
        );
        assert!(matches!(next(&mut events).await, Event::Cancel));
        let Event::Prompt(text, sink) = next(&mut events).await else {
            panic!("replacement must run")
        };
        assert!(text.contains("replacement"));
        assert!(
            !runtime
                .stop_local_roost(&caller, &machine, &ws, &sid, &first)
                .await?
        );
        assert!(
            !offer()
                .await
                .enqueue(
                    &caller,
                    &machine,
                    TurnId("late".into()),
                    "late".into(),
                    Some(first.clone())
                )
                .await?
        );
        assert!(
            !offer()
                .await
                .steer(
                    &caller,
                    &machine,
                    TurnId("late-steer".into()),
                    "late".into(),
                    first
                )
                .await?
        );
        assert!(
            offer()
                .await
                .steer(
                    &caller,
                    &machine,
                    TurnId("follow".into()),
                    "follow up".into(),
                    second
                )
                .await?
        );
        assert!(matches!(next(&mut events).await, Event::Steer(text) if text == "follow up"));
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        let Event::Prompt(text, _) = next(&mut events).await else {
            panic!("runner must promote refused steer")
        };
        assert!(text.contains("follow up"));
        let saved = TurnId("saved".into());
        assert!(
            offer()
                .await
                .enqueue(&caller, &machine, saved.clone(), "saved draft".into(), None)
                .await?
        );
        let other = VerifiedPrincipal::LocalHost {
            account_id: Some(UserId("local:someone-else".into())),
            caller_pid: None,
        };
        assert!(
            runtime
                .local_roost_queue_page(&other, &machine, &ws, &sid, None)
                .is_err()
        );
        let mut active = runner
            .slot_for(&ws, &sid.0)
            .lock()
            .drain_active_tx
            .subscribe();
        assert!(
            runtime
                .stop_local_roost(&caller, &machine, &ws, &sid, &TurnId("follow".into()))
                .await?
        );
        assert!(matches!(next(&mut events).await, Event::Cancel));
        timeout(
            Duration::from_secs(10),
            active.wait_for(|running| !*running),
        )
        .await
        .unwrap()
        .unwrap();
        let page = runtime.local_roost_queue_page(&caller, &machine, &ws, &sid, None)?;
        assert_eq!(page["items"][0]["paused"], true);
        assert_eq!(page["items"][0]["inputId"], saved.0);
        let cid = page["items"][0]["queueItemId"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            !offer()
                .await
                .change_queue(
                    &caller,
                    &machine,
                    TurnId("wrong".into()),
                    cid.clone(),
                    LocalDraftChange::Send
                )
                .await?
        );
        assert!(
            offer()
                .await
                .change_queue(
                    &caller,
                    &machine,
                    saved.clone(),
                    cid.clone(),
                    LocalDraftChange::Send
                )
                .await?
        );
        assert!(
            !offer()
                .await
                .change_queue(&caller, &machine, saved, cid, LocalDraftChange::Send)
                .await?
        );
        let Event::Prompt(text, sink) = next(&mut events).await else {
            panic!("resume saved draft")
        };
        assert!(text.contains("saved draft"));
        let mut active = runner
            .slot_for(&ws, &sid.0)
            .lock()
            .drain_active_tx
            .subscribe();
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        timeout(
            Duration::from_secs(10),
            active.wait_for(|running| !*running),
        )
        .await
        .unwrap()
        .unwrap();
        let history = hub.roost_read_raw_entries(&ws, &sid.0)?;
        assert_eq!(
            history
                .iter()
                .filter(|entry| entry["role"] == "user")
                .count(),
            6
        );
        assert!(history.iter().all(|entry| entry["id"] != "late"
            && entry["id"] != "late-steer"
            && entry["id"] != "saved"));
        assert_eq!(
            history
                .iter()
                .filter(|entry| entry["inputConfig"]["prompt"] == "saved draft")
                .count(),
            1
        );
        assert!(hub.read_loro_session_mq_entries(&ws, &sid.0)?.is_empty());
        assert!(events.try_recv().is_err());
        runtime.shutdown().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_roost_targeted_input_media_reaches_acp_with_the_stored_model_and_options()
    -> PortResult<()> {
        use lody_ports::{
            LocalImageSource, PrepareAttachmentRequest, PrepareLocalImageRequest,
            SessionAttachmentPort,
        };
        let dir = tempfile::tempdir().unwrap();
        let Setup {
            runtime,
            ws,
            machine,
            sid,
            caller,
            hub,
            mut events,
        } = setup(&dir)?;
        let settings = || runtime.local_roost_input_config(&caller, &machine, &ws, &sid, true);
        assert!(settings().is_err());
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(
                &["m", "machine-machine", "ownerUserId"],
                &json!("local:owner"),
            )],
        )?;
        hub.update_loro_session_meta_fields(
            &ws,
            &sid.0,
            &BTreeMap::from([
                ("modelId".into(), json!("m1")),
                ("modeId".into(), json!("plan")),
                ("configOptionValues".into(), json!({"effort":"high"})),
            ]),
        )?;
        let config = settings()?;
        let image = runtime
            .attachments
            .prepare_local_image(&PrepareLocalImageRequest {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                image_id: "fresh".into(),
                source: LocalImageSource::Base64 {
                    base64: "iVBORw0KGgo=".into(),
                },
                file_name: "image.png".into(),
                mime_type: "image/png".into(),
            })?;
        let mut image = json!(image);
        image["type"] = json!("image");
        let original = dir.path().join("file.txt");
        std::fs::write(&original, b"stored bytes").unwrap();
        let file = json!(
            runtime
                .attachments
                .prepare_attachment(&PrepareAttachmentRequest {
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    path: original.clone(),
                    kind: "file".into(),
                    file_name: "file.txt".into(),
                    mime_type: "text/plain".into(),
                })?
        );
        std::fs::remove_file(original).unwrap();
        let offer = || runtime.local_roost_submission(&ws, &sid);
        let blocks = vec![image.clone(), file.clone()];
        let first = TurnId("media".into());
        offer()
            .await
            .bind_local_input(config.clone(), blocks.clone())
            .send(&caller, &machine, &first, "")
            .await?;
        let Event::Media(delivered, options, sink) = next(&mut events).await else {
            panic!("a pure media input must not become empty text");
        };
        assert!(
            delivered
                .iter()
                .any(|b| matches!(b,AcpPromptBlock::Image {data,..} if data=="iVBORw0KGgo="))
        );
        assert!(
            delivered
                .iter()
                .any(|b| matches!(b,AcpPromptBlock::ResourceLink {name,..} if name=="file.txt"))
        );
        assert_eq!(options.get("model"), Some(&json!("m1")));
        assert_eq!(options.get("mode"), Some(&json!("plan")));
        assert_eq!(options.get("effort"), Some(&json!("high")));
        assert!(
            offer()
                .await
                .bind_local_input(config.clone(), blocks)
                .enqueue(
                    &caller,
                    &machine,
                    TurnId("queued".into()),
                    "second".into(),
                    None
                )
                .await?
        );
        hub.update_loro_session_meta_fields(
            &ws,
            &sid.0,
            &BTreeMap::from([("modelId".into(), json!("m2"))]),
        )?;
        assert!(
            offer()
                .await
                .bind_local_input(config, Vec::new())
                .send(&caller, &machine, &TurnId("changed".into()), "third")
                .await
                .is_err()
        );
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        let Event::Media(delivered, options, sink) = next(&mut events).await else {
            panic!("the queued media must reach the runner");
        };
        assert_eq!(options.get("model"), Some(&json!("m1")));
        assert!(
            delivered
                .iter()
                .any(|b| matches!(b,AcpPromptBlock::Text {text} if text.contains("second")))
        );
        let mut active = runtime
            .loro_runner
            .as_ref()
            .unwrap()
            .slot_for(&ws, &sid.0)
            .lock()
            .drain_active_tx
            .subscribe();
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        timeout(
            Duration::from_secs(10),
            active.wait_for(|running| !*running),
        )
        .await
        .unwrap()
        .unwrap();
        let history = hub.roost_read_raw_entries(&ws, &sid.0)?;
        let user: Vec<_> = history.iter().filter(|row| row["role"] == "user").collect();
        assert_eq!(user.len(), 2);
        assert_eq!(user[0]["inputConfig"]["inputBlocks"], json!([image, file]));
        assert_eq!(user[1]["inputConfig"]["inputBlocks"][1], image);
        assert_eq!(user[1]["items"][2], file);
        assert!(events.try_recv().is_err());
        runtime.shutdown().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_roost_steer_with_attachments_and_attachment_only_deliver_and_promote_intact()
    -> PortResult<()> {
        use lody_ports::{
            LocalImageSource, PrepareAttachmentRequest, PrepareLocalImageRequest,
            SessionAttachmentPort,
        };
        let dir = tempfile::tempdir().unwrap();
        let Setup {
            runtime,
            ws,
            machine,
            sid,
            caller,
            hub,
            mut events,
        } = setup(&dir)?;
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(
                &["m", "machine-machine", "ownerUserId"],
                &json!("local:owner"),
            )],
        )?;
        let config = runtime.local_roost_input_config(&caller, &machine, &ws, &sid, true)?;
        let image = runtime
            .attachments
            .prepare_local_image(&PrepareLocalImageRequest {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                image_id: "steer-img".into(),
                source: LocalImageSource::Base64 {
                    base64: "iVBORw0KGgo=".into(),
                },
                file_name: "steer.png".into(),
                mime_type: "image/png".into(),
            })?;
        let mut image = json!(image);
        image["type"] = json!("image");
        let original = dir.path().join("notes.txt");
        std::fs::write(&original, b"steer bytes").unwrap();
        let file = json!(
            runtime
                .attachments
                .prepare_attachment(&PrepareAttachmentRequest {
                    workspace_id: ws.clone(),
                    session_id: sid.clone(),
                    path: original.clone(),
                    kind: "file".into(),
                    file_name: "notes.txt".into(),
                    mime_type: "text/plain".into(),
                })?
        );
        std::fs::remove_file(original).unwrap();
        let blocks = vec![image.clone(), file.clone()];
        let offer = || runtime.local_roost_submission(&ws, &sid);
        let first = TurnId("turn-steer-base".into());
        offer()
            .await
            .send(&caller, &machine, &first, "start")
            .await?;
        let Event::Prompt(text, sink) = next(&mut events).await else {
            panic!("initial prompt must run")
        };
        assert!(text.contains("start"));

        // 1) Text + image + file attachment steer delivers all blocks and persists items + inputBlocks.
        assert!(
            offer()
                .await
                .bind_local_input(config.clone(), blocks.clone())
                .steer(
                    &caller,
                    &machine,
                    TurnId("steer-mixed".into()),
                    "check this image".into(),
                    first.clone(),
                )
                .await?
        );
        let Event::SteerBlocks(delivered) = next(&mut events).await else {
            panic!("mixed attachment steer must call steer_blocks");
        };
        assert!(
            delivered
                .iter()
                .any(|b| matches!(b, AcpPromptBlock::Image { data, .. } if data == "iVBORw0KGgo="))
        );
        assert!(delivered.iter().any(
            |b| matches!(b, AcpPromptBlock::ResourceLink { name, .. } if name == "notes.txt")
        ));
        assert!(delivered.iter().any(
            |b| matches!(b, AcpPromptBlock::Text { text } if text.contains("check this image"))
        ));

        // 2) Attachment-only steer (empty text, non-empty blocks) also succeeds.
        assert!(
            offer()
                .await
                .bind_local_input(config.clone(), blocks.clone())
                .steer(
                    &caller,
                    &machine,
                    TurnId("steer-media-only".into()),
                    String::new(),
                    first.clone(),
                )
                .await?
        );
        let Event::SteerBlocks(delivered) = next(&mut events).await else {
            panic!("attachment-only steer must call steer_blocks");
        };
        assert!(
            delivered
                .iter()
                .any(|b| matches!(b, AcpPromptBlock::Image { data, .. } if data == "iVBORw0KGgo="))
        );
        assert!(delivered.iter().any(
            |b| matches!(b, AcpPromptBlock::ResourceLink { name, .. } if name == "notes.txt")
        ));

        // 3) Empty text AND empty blocks is still rejected as InvalidInput.
        let empty_err = offer()
            .await
            .steer(
                &caller,
                &machine,
                TurnId("steer-empty".into()),
                "   ".into(),
                first.clone(),
            )
            .await
            .expect_err("empty text and empty blocks must fail");
        assert_eq!(empty_err.kind, PortErrorKind::InvalidInput);

        // 4) NotApplied attachment steer promotes with attachments intact.
        assert!(
            offer()
                .await
                .bind_local_input(config, blocks.clone())
                .steer(
                    &caller,
                    &machine,
                    TurnId("steer-promote".into()),
                    "please promote".into(),
                    first,
                )
                .await?
        );
        assert!(matches!(next(&mut events).await, Event::SteerBlocks(_)));
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        let Event::Media(promoted, _, sink) = next(&mut events).await else {
            panic!("NotApplied attachment steer must promote with attachments intact");
        };
        assert!(
            promoted
                .iter()
                .any(|b| matches!(b, AcpPromptBlock::Image { data, .. } if data == "iVBORw0KGgo="))
        );
        assert!(promoted.iter().any(
            |b| matches!(b, AcpPromptBlock::ResourceLink { name, .. } if name == "notes.txt")
        ));
        let mut active = runtime
            .loro_runner
            .as_ref()
            .unwrap()
            .slot_for(&ws, &sid.0)
            .lock()
            .drain_active_tx
            .subscribe();
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "promoted reply".into(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        timeout(
            Duration::from_secs(10),
            active.wait_for(|running| !*running),
        )
        .await
        .unwrap()
        .unwrap();

        let history = hub.roost_read_raw_entries(&ws, &sid.0)?;
        let mixed = history
            .iter()
            .find(|e| e["id"] == "steer-mixed")
            .expect("persisted mixed steer");
        assert_eq!(mixed["inputConfig"]["_lodyDeliveryKind"], "steer");
        assert_eq!(mixed["items"][1], image);
        assert_eq!(mixed["items"][2], file);
        assert_eq!(mixed["inputConfig"]["inputBlocks"][1], image);
        assert_eq!(mixed["inputConfig"]["inputBlocks"][2], file);

        let media_only = history
            .iter()
            .find(|e| e["id"] == "steer-media-only")
            .expect("persisted attachment-only steer");
        assert_eq!(media_only["inputConfig"]["_lodyDeliveryKind"], "steer");
        assert_eq!(media_only["items"], json!([image, file]));
        assert_eq!(
            media_only["inputConfig"]["inputBlocks"],
            json!([image, file])
        );

        let promoted_row = history
            .iter()
            .find(|e| e["id"] == "steer-promote")
            .expect("persisted promoted steer");
        assert_eq!(promoted_row["status"], "handled");
        assert_eq!(promoted_row["items"][1], image);
        assert_eq!(promoted_row["items"][2], file);

        runtime.shutdown().await;
        Ok(())
    }

    #[test]
    fn bind_accepts_verified_leading_text_block_with_spans() {
        let base = json!({ "modelId": "m1" });
        let composed = "Check:\n\n> quoted";
        let end_u16 = composed.encode_utf16().count();
        let text_block = json!({
            "type": "text",
            "text": composed,
            "spans": [{
                "start": 8,
                "end": end_u16,
                "kind": "message_quote",
                "label": "quoted",
                "target": "msg-1"
            }]
        });
        let img = json!({ "type": "image", "fileId": "f1" });

        // Quote + attachment keeps one leading text block (no duplicate prompt prepend).
        let bound = bind(
            base.clone(),
            None,
            composed,
            vec![text_block.clone(), img.clone()],
        )
        .expect("quote + image bind");
        assert_eq!(bound["prompt"], json!(composed));
        assert_eq!(
            bound["inputBlocks"],
            json!([text_block.clone(), img.clone()])
        );

        // Host-generated GenUI state note appended to execution prompt keeps leading display block clean.
        let augmented = format!(
            "{composed}\n\n---\nLody interactive UI state (user-adjusted, host-generated):\n- `m1/genui@0`: {{\"slot\":\"Tue 10:00\"}}"
        );
        let bound_augmented = bind(base.clone(), None, &augmented, vec![text_block.clone()])
            .expect("augmented prompt bind");
        assert_eq!(bound_augmented["prompt"], json!(augmented));
        assert_eq!(bound_augmented["inputBlocks"], json!([text_block.clone()]));

        // Mismatched leading text or out-of-range span fails closed.
        let wrong_text = json!({ "type": "text", "text": "other", "spans": [] });
        assert_eq!(
            bind(base.clone(), None, composed, vec![wrong_text])
                .expect_err("mismatch")
                .kind,
            PortErrorKind::InvalidInput
        );
        let bad_span = json!({
            "type": "text",
            "text": composed,
            "spans": [{ "start": 0, "end": end_u16 + 1, "kind": "message_quote", "label": "q" }]
        });
        assert_eq!(
            bind(base.clone(), None, composed, vec![bad_span])
                .expect_err("out of range")
                .kind,
            PortErrorKind::InvalidInput
        );

        // Legacy media-only path still prepends the prompt text block.
        let legacy = bind(base.clone(), None, "hi", vec![img.clone()]).expect("legacy media");
        assert_eq!(
            legacy["inputBlocks"],
            json!([{ "type": "text", "text": "hi" }, img])
        );

        // Legacy empty-blocks path omits inputBlocks (keeps steer items: None).
        let plain = bind(base, None, "hi", Vec::new()).expect("plain");
        assert!(plain.get("inputBlocks").is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_roost_quote_steer_not_applied_preserves_spans_and_keeps_unset_mcp_empty()
    -> PortResult<()> {
        let dir = tempfile::tempdir().unwrap();
        let Setup {
            runtime,
            ws,
            machine,
            sid,
            caller,
            hub,
            mut events,
        } = setup(&dir)?;
        let config = runtime.local_roost_input_config(&caller, &machine, &ws, &sid, false)?;
        assert!(config.get("mcpServerIds").is_none());
        assert!(lody_ports::read_turn_mcp_server_ids(Some(&config)).is_empty());

        let offer = || runtime.local_roost_submission(&ws, &sid);
        let first = TurnId("turn-base".into());
        offer()
            .await
            .send(&caller, &machine, &first, "start")
            .await?;
        let Event::Prompt(text, sink) = next(&mut events).await else {
            panic!("initial prompt must run")
        };
        assert!(text.contains("start"));

        let quote_text = "follow up";
        let quote_block = json!({
            "type": "text",
            "text": quote_text,
            "spans": [{
                "start": 0,
                "end": quote_text.encode_utf16().count(),
                "kind": "message_quote",
                "label": "quoted",
                "target": "msg-1"
            }]
        });
        assert!(
            offer()
                .await
                .bind_local_input(config, vec![quote_block.clone()])
                .steer(
                    &caller,
                    &machine,
                    TurnId("quote-follow".into()),
                    quote_text.into(),
                    first,
                )
                .await?
        );
        // Direct ACP steer still receives plain prompt text only.
        assert!(matches!(next(&mut events).await, Event::Steer(t) if t == quote_text));
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "base reply".into(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        let Event::Prompt(promoted, sink) = next(&mut events).await else {
            panic!("NotApplied quote steer must be promoted")
        };
        assert!(promoted.contains(quote_text));
        let mut active = runtime
            .loro_runner
            .as_ref()
            .unwrap()
            .slot_for(&ws, &sid.0)
            .lock()
            .drain_active_tx
            .subscribe();
        let promoted_reply = "quote reply";
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: promoted_reply.into(),
        });
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        timeout(
            Duration::from_secs(10),
            active.wait_for(|running| !*running),
        )
        .await
        .unwrap()
        .unwrap();

        let history = hub.roost_read_raw_entries(&ws, &sid.0)?;
        let row = history
            .iter()
            .find(|entry| entry["id"] == "quote-follow")
            .expect("persisted quote steer row");
        assert_eq!(row["items"], json!([quote_block]));
        assert_eq!(row["inputConfig"]["inputBlocks"], json!([quote_block]));
        assert_eq!(row["status"], "handled");
        assert!(row["inputConfig"].get("mcpServerIds").is_none());
        let assistant = history
            .iter()
            .find(|entry| entry["role"] == "assistant" && entry["userTurnId"] == "quote-follow")
            .expect("persisted assistant reply for promoted quote steer");
        assert!(
            assistant["items"].as_array().is_some_and(|items| {
                items.iter().any(|item| {
                    item["type"] == "text"
                        && item["text"]
                            .as_str()
                            .is_some_and(|t| t.contains(promoted_reply))
                })
            }),
            "assistant reply text must be persisted"
        );
        runtime.shutdown().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_roost_queue_promote_interrupts_without_pausing_queue_or_minting_new_id()
    -> PortResult<()> {
        let dir = tempfile::tempdir().unwrap();
        let Setup {
            runtime,
            ws,
            machine,
            sid,
            caller,
            hub,
            mut events,
        } = setup(&dir)?;
        let runner = runtime.loro_runner.as_ref().unwrap();
        let offer = || runtime.local_roost_submission(&ws, &sid);
        let first = TurnId("turn-active".into());
        let queued_head = TurnId("queued-original-id".into());
        let queued_tail = TurnId("queued-tail-id".into());

        offer()
            .await
            .send(&caller, &machine, &first, "working")
            .await?;
        let Event::Prompt(text, _sink) = next(&mut events).await else {
            panic!("initial prompt must run")
        };
        assert!(text.contains("working"));

        assert!(
            offer()
                .await
                .enqueue(
                    &caller,
                    &machine,
                    queued_head.clone(),
                    "promote me".into(),
                    None
                )
                .await?
        );
        assert!(
            offer()
                .await
                .enqueue(
                    &caller,
                    &machine,
                    queued_tail.clone(),
                    "stay queued unpaused".into(),
                    None
                )
                .await?
        );
        let page = runtime.local_roost_queue_page(&caller, &machine, &ws, &sid, None)?;
        let cid = page["items"][0]["queueItemId"]
            .as_str()
            .unwrap()
            .to_string();

        // Stale expected_turn_id does not interrupt or promote.
        assert!(
            !offer()
                .await
                .change_queue(
                    &caller,
                    &machine,
                    queued_head.clone(),
                    cid.clone(),
                    LocalDraftChange::Promote {
                        interrupt_expected_turn_id: Some(TurnId("stale-turn".into())),
                    },
                )
                .await?
        );

        // Matching expected_turn_id interrupts without pausing the queue and reuses original inputId.
        assert!(
            offer()
                .await
                .change_queue(
                    &caller,
                    &machine,
                    queued_head.clone(),
                    cid,
                    LocalDraftChange::Promote {
                        interrupt_expected_turn_id: Some(first),
                    },
                )
                .await?
        );
        assert!(matches!(next(&mut events).await, Event::Cancel));
        let Event::Prompt(text, sink) = next(&mut events).await else {
            panic!("promoted head item must run immediately without pausing queue")
        };
        assert!(text.contains("promote me"));

        // Queue remained unpaused: finishing promoted item automatically runs tail item.
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        let Event::Prompt(text, sink) = next(&mut events).await else {
            panic!("queue must stay unpaused after promote interrupt")
        };
        assert!(text.contains("stay queued unpaused"));

        let mut active = runner
            .slot_for(&ws, &sid.0)
            .lock()
            .drain_active_tx
            .subscribe();
        sink.on_acp_event(AcpInboundEvent::PromptFinished {
            stop_reason: "end_turn".into(),
        });
        timeout(
            Duration::from_secs(10),
            active.wait_for(|running| !*running),
        )
        .await
        .unwrap()
        .unwrap();

        let history = hub.roost_read_raw_entries(&ws, &sid.0)?;
        assert!(
            history
                .iter()
                .any(|entry| entry["id"] == queued_head.0 && entry["role"] == "user"),
            "promoted row must keep its original inputId in history"
        );
        assert!(
            history
                .iter()
                .any(|entry| entry["id"] == queued_tail.0 && entry["role"] == "user"),
            "remaining queued row must run without manual unpause"
        );
        assert!(hub.read_loro_session_mq_entries(&ws, &sid.0)?.is_empty());
        runtime.shutdown().await;
        Ok(())
    }

    #[test]
    fn apply_allowlisted_run_config_override_preserves_drift_check_and_rejects_privileged_keys() {
        let machine = MachineId("m-local".into());
        let ws = WorkspaceId("lw_override".into());
        let hub = LoroEngineHub::in_memory(machine.clone());
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, machine.0),
        };
        hub.flock_put_batch(
            &ws,
            &mf_room,
            &[
                (
                    &["agentConfig", "cfg-alt"],
                    &json!({
                        "id": "cfg-alt",
                        "machineId": machine.0,
                        "cliType": "custom",
                        "agentType": "codex",
                        "enabled": true
                    }),
                ),
                (
                    &["agentConfig", "cfg-disabled"],
                    &json!({
                        "id": "cfg-disabled",
                        "machineId": machine.0,
                        "cliType": "custom",
                        "agentType": "codex",
                        "enabled": false
                    }),
                ),
                (
                    &["agentConfig", "cfg-other-machine"],
                    &json!({
                        "id": "cfg-other-machine",
                        "machineId": "m-other",
                        "cliType": "custom",
                        "agentType": "codex",
                        "enabled": true
                    }),
                ),
                (
                    &["agentConfig", "cfg-review"],
                    &json!({
                        "id": "cfg-review",
                        "machineId": machine.0,
                        "cliType": "custom",
                        "agentType": "codex",
                        "needsReview": true
                    }),
                ),
            ],
        )
        .expect("seed agent configs");

        let base = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "agentConfigId": "cfg-base",
            "modelId": "model-base",
            "modeId": "default",
            "configOptionValues": { "keep": true, "effort": "low" },
            "agentRoleId": "role-old",
            "agentRoleRevision": 1,
            "agentRoleSnapshot": { "name": "Old Role" }
        });

        // Concurrent Meta drift still fails closed with Conflict even when override is supplied.
        let mut drifted = base.clone();
        drifted["modelId"] = json!("model-drifted");
        let drift_err = bind_with_override(
            drifted,
            Some(base.clone()),
            Some(&json!({ "modelId": "model-override" })),
            "hello",
            Vec::new(),
            Some((hub.as_ref(), &ws, &machine)),
        )
        .expect_err("drift must fail closed");
        assert_eq!(drift_err.kind, PortErrorKind::Conflict);

        // Allowlisted overrides apply cleanly and resolve cliType/agentType from machine store.
        let applied = bind_with_override(
            base.clone(),
            Some(base.clone()),
            Some(&json!({
                "agentConfigId": "cfg-alt",
                "modelId": "model-override",
                "modeId": "plan",
                "configOptionValues": { "effort": "high", "fast": false },
                "mcpServerIds": ["mcp-a", "mcp-b"],
                "memory": { "providerId": "nowledge-mem", "memoryId": "mem-42" },
                "agentRoleId": "role-new",
                "agentRoleRevision": 3
            })),
            "hello",
            Vec::new(),
            Some((hub.as_ref(), &ws, &machine)),
        )
        .expect("allowlisted override");
        assert_eq!(applied["agentConfigId"], json!("cfg-alt"));
        assert_eq!(applied["cliType"], json!("custom"));
        assert_eq!(applied["agentType"], json!("codex"));
        assert_eq!(applied["modelId"], json!("model-override"));
        assert_eq!(applied["modeId"], json!("plan"));
        assert_eq!(
            applied["configOptionValues"],
            json!({ "keep": true, "effort": "high", "fast": false })
        );
        assert_eq!(applied["mcpServerIds"], json!(["mcp-a", "mcp-b"]));
        assert_eq!(
            applied["memory"],
            json!({ "providerId": "nowledge-mem", "memoryId": "mem-42" })
        );
        assert_eq!(applied["agentRoleId"], json!("role-new"));
        assert_eq!(applied["agentRoleRevision"], json!(3));
        assert!(
            applied.get("agentRoleSnapshot").is_none(),
            "changing role/revision must drop stale agentRoleSnapshot"
        );

        // Switching agentRoleId without revision drops stale revision and snapshot.
        let role_only = bind_with_override(
            base.clone(),
            Some(base.clone()),
            Some(&json!({ "agentRoleId": "role-solo" })),
            "hello",
            Vec::new(),
            None,
        )
        .expect("role-only override");
        assert_eq!(role_only["agentRoleId"], json!("role-solo"));
        assert!(role_only.get("agentRoleRevision").is_none());
        assert!(role_only.get("agentRoleSnapshot").is_none());

        // Absent agentRoleId inherits the existing role.
        let inherited = bind_with_override(
            base.clone(),
            Some(base.clone()),
            Some(&json!({ "modelId": "model-next" })),
            "hello",
            Vec::new(),
            None,
        )
        .expect("absent agentRoleId inherits");
        assert_eq!(inherited["agentRoleId"], json!("role-old"));
        assert_eq!(inherited["agentRoleRevision"], json!(1));
        assert_eq!(
            inherited["agentRoleSnapshot"],
            json!({ "name": "Old Role" })
        );

        // Explicit agentRoleId: null clears the role, revision, snapshot, and inherited memory.
        let mut base_with_mem = base.clone();
        base_with_mem["memory"] = json!({ "providerId": "nowledge-mem", "memoryId": "mem-old" });
        let cleared = bind_with_override(
            base_with_mem.clone(),
            Some(base_with_mem.clone()),
            Some(&json!({ "agentRoleId": null })),
            "hello",
            Vec::new(),
            None,
        )
        .expect("null agentRoleId clears role");
        assert_eq!(cleared["agentRoleId"], Value::Null);
        assert!(cleared.get("agentRoleRevision").is_none());
        assert!(cleared.get("agentRoleSnapshot").is_none());
        assert!(cleared.get("memory").is_none());

        // Explicit agentRoleId: null with agentRoleRevision must fail closed.
        let mut bad_clear = base.clone();
        let clear_rev_err = apply_allowlisted_run_config_override(
            &mut bad_clear,
            &json!({ "agentRoleId": null, "agentRoleRevision": 1 }),
            None,
        )
        .expect_err("null agentRoleId with revision must be rejected");
        assert_eq!(clear_rev_err.kind, PortErrorKind::InvalidInput);
        assert_eq!(bad_clear, base);

        // Same agentConfigId requires no lookup context.
        let same_cfg = bind_with_override(
            base.clone(),
            Some(base.clone()),
            Some(&json!({ "agentConfigId": "cfg-base", "mcpServerIds": [] })),
            "hello",
            Vec::new(),
            None,
        )
        .expect("same agentConfigId with empty mcpServerIds");
        assert_eq!(same_cfg["agentConfigId"], json!("cfg-base"));
        assert_eq!(same_cfg["mcpServerIds"], json!([]));

        // Disallowed/privileged keys fail closed with InvalidInput and never mutate base.
        for bad in [
            json!({ "cliType": "custom" }),
            json!({ "agentType": "evil" }),
            json!({ "agentRoleSnapshot": { "name": "Spoofed" } }),
            json!({ "customAcp": { "command": "/bin/sh" } }),
            json!({ "env": { "SECRET": "1" } }),
            json!({ "agentRoleRevision": 2 }),
            json!({ "agentRoleId": "r1", "agentRoleRevision": 0 }),
            json!({ "memory": { "providerId": "nowledge-mem", "memoryId": "m", "token": "x" } }),
            json!({ "memory": { "providerId": "untrusted-mem", "memoryId": "m" } }),
            json!({ "mcpServerIds": ["dup", "dup"] }),
            json!({ "configOptionValues": { "bad": 42 } }),
        ] {
            let mut candidate = base.clone();
            let err = apply_allowlisted_run_config_override(
                &mut candidate,
                &bad,
                Some((hub.as_ref(), &ws, &machine)),
            )
            .expect_err(&format!("must reject {bad}"));
            assert_eq!(err.kind, PortErrorKind::InvalidInput, "bad={bad}");
            assert_eq!(candidate, base, "failed override must not mutate base");
        }

        // Changed agentConfigId must exist, be enabled/selectable, and belong to this machine.
        for (bad_id, expected_kind) in [
            ("cfg-missing", PortErrorKind::InvalidInput),
            ("cfg-disabled", PortErrorKind::InvalidInput),
            ("cfg-review", PortErrorKind::InvalidInput),
            ("cfg-other-machine", PortErrorKind::Forbidden),
        ] {
            let mut candidate = base.clone();
            let err = apply_allowlisted_run_config_override(
                &mut candidate,
                &json!({ "agentConfigId": bad_id }),
                Some((hub.as_ref(), &ws, &machine)),
            )
            .expect_err(&format!("must reject {bad_id}"));
            assert_eq!(err.kind, expected_kind, "bad_id={bad_id}");
            assert_eq!(candidate, base);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn local_roost_stop_steer_and_interrupt_accept_colon_assistant_target() -> PortResult<()>
    {
        let dir = tempfile::tempdir().unwrap();
        let Setup {
            runtime,
            ws,
            machine,
            sid,
            caller,
            mut events,
            ..
        } = setup(&dir)?;
        let offer = || runtime.local_roost_submission(&ws, &sid);

        // 1. Start turn-one -> steer and stop using `assistant:<id>` (colon format used by UI).
        let first = TurnId("turn-one".into());
        let first_colon = TurnId("assistant:turn-one".into());
        offer()
            .await
            .send(&caller, &machine, &first, "start")
            .await?;
        assert!(
            matches!(next(&mut events).await, Event::Prompt(text, _) if text.contains("start"))
        );

        assert!(
            offer()
                .await
                .steer(
                    &caller,
                    &machine,
                    TurnId("guide-colon".into()),
                    "continue".into(),
                    first_colon.clone(),
                )
                .await?,
            "local steer must accept assistant:<user_turn_id>"
        );
        assert!(matches!(next(&mut events).await, Event::Steer(text) if text == "continue"));

        // Even after an applied steer replaces active invocation, `assistant:<original_turn_id>`
        // still denotes the active run and must stop it.
        assert!(
            runtime
                .stop_local_roost(&caller, &machine, &ws, &sid, &first_colon)
                .await?,
            "local stop must accept assistant:<user_turn_id>"
        );
        assert!(matches!(next(&mut events).await, Event::Cancel));
        runtime
            .loro_runner
            .as_ref()
            .unwrap()
            .unpause_session_inbox(&ws, &sid.0);

        // 2. Start turn-two -> stale `assistant:turn-one` must be rejected; interrupt with
        // `assistant:turn-two` must cancel turn-two and launch turn-three; stop with
        // `assistant:turn-three` must cancel turn-three.
        let second = TurnId("turn-two".into());
        let second_colon = TurnId("assistant:turn-two".into());
        let third = TurnId("turn-three".into());
        let third_colon = TurnId("assistant:turn-three".into());
        offer()
            .await
            .send(&caller, &machine, &second, "second prompt")
            .await?;
        assert!(
            matches!(next(&mut events).await, Event::Prompt(text, _) if text.contains("second prompt"))
        );
        assert!(
            !runtime
                .stop_local_roost(&caller, &machine, &ws, &sid, &first_colon)
                .await?,
            "stale assistant:<old_turn_id> must not stop a newer turn"
        );
        assert!(
            offer()
                .await
                .enqueue(
                    &caller,
                    &machine,
                    third.clone(),
                    "third replacement".into(),
                    Some(second_colon),
                )
                .await?,
            "local interrupt must accept assistant:<user_turn_id>"
        );
        assert!(matches!(next(&mut events).await, Event::Cancel));
        assert!(
            matches!(next(&mut events).await, Event::Prompt(text, _) if text.contains("third replacement"))
        );
        assert!(
            runtime
                .stop_local_roost(&caller, &machine, &ws, &sid, &third_colon)
                .await?,
            "local stop must cancel turn-three via assistant:<user_turn_id>"
        );
        assert!(matches!(next(&mut events).await, Event::Cancel));

        runtime.shutdown().await;
        Ok(())
    }
}
