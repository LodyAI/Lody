#![forbid(unsafe_code)]

//! Workspace Flock Bot catalog reads/writes, strict ownership verification,
//! execution access gates, and ACP session bootstrap resolution.
//!
//! Mirrors `apps/cli/src/bot/bot-catalog.ts` against `{workspaceId}:wf:workspace`
//! keys `["bot", botId]` without modifying the existing Workspace Flock format.

use crate::bot_system_prompt::{
    BotPromptProfile, MemoryPromptBootstrap, ResolveBotSystemPromptOptions,
    resolve_bot_system_prompt,
};
use lody_ports::{
    BotKind, BotSessionAccessDenialReason, BotToolsExposure, DataPlaneRoom, DataPlaneSyncPort,
    PortError, PortErrorKind, PortResult, SessionBotContextKind, SessionBotKind, WorkspaceBot,
    WorkspaceId, can_access_bot_session_for_user, can_manage_workspace_bot, is_bot_session_meta,
    is_supported_bot_agent_config, normalize_workspace_bot, read_session_bot_context_kind,
    read_session_bot_id, read_session_bot_kind, resolve_bot_tools_exposure_for_session,
    verify_workspace_bot_ownership,
};
use serde_json::{Map, Value};
use std::path::Path;

pub(crate) fn workspace_flock_room(workspace_id: &WorkspaceId) -> DataPlaneRoom {
    DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf:workspace", workspace_id.0),
    }
}

#[allow(clippy::large_enum_variant)]
pub(crate) enum StrictVerifiedBotRead {
    Ok(WorkspaceBot),
    NotFound,
    Unverified,
    ReadError,
}

#[allow(clippy::large_enum_variant)]
pub(crate) enum StrictSessionBotRead {
    Ok(Option<WorkspaceBot>),
    MissingExplicit,
    Unverified,
    ReadError,
}

/// Reads and ownership-verifies all `["bot", id]` rows from `{ws}:wf:workspace`.
pub(crate) fn read_verified_workspace_bots(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
) -> PortResult<Vec<WorkspaceBot>> {
    let room = workspace_flock_room(workspace_id);
    let rows = dp.flock_scan_prefix(workspace_id, &room, &["bot"])?;
    let mut out = Vec::new();
    for (key, value) in rows {
        if key.len() != 2 || key[0] != "bot" {
            continue;
        }
        let Some(bot) = normalize_workspace_bot(&value) else {
            continue;
        };
        if bot.id != key[1] {
            continue;
        }
        if verify_workspace_bot_ownership(&bot, Some(&workspace_id.0)) {
            out.push(bot);
        }
    }
    Ok(out)
}

/// Fail-closed single-row read + ownership verification by `bot_id` from `{ws}:wf:workspace`.
pub(crate) fn read_verified_workspace_bot_by_id_strict(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    bot_id: &str,
) -> StrictVerifiedBotRead {
    let room = workspace_flock_room(workspace_id);
    let raw = match dp.flock_get_value(workspace_id, &room, &["bot", bot_id]) {
        Ok(val) => val,
        Err(_) => return StrictVerifiedBotRead::ReadError,
    };
    let Some(val) = raw else {
        return StrictVerifiedBotRead::NotFound;
    };
    let Some(bot) = normalize_workspace_bot(&val) else {
        return StrictVerifiedBotRead::Unverified;
    };
    if bot.id != bot_id || !verify_workspace_bot_ownership(&bot, Some(&workspace_id.0)) {
        return StrictVerifiedBotRead::Unverified;
    }
    StrictVerifiedBotRead::Ok(bot)
}

/// Resolves and verifies the `WorkspaceBot` backing `session_id` + `meta_fields`.
/// Explicit `meta.bot.botId` uses single-row fail-closed lookup; legacy `botId`-less
/// Bot sessions fall back to matching `activeSessionId`.
pub(crate) fn read_verified_workspace_bot_for_session_strict(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
    meta_fields: &Map<String, Value>,
) -> StrictSessionBotRead {
    if let Some(bot_id) = read_session_bot_id(meta_fields) {
        return match read_verified_workspace_bot_by_id_strict(dp, workspace_id, &bot_id) {
            StrictVerifiedBotRead::Ok(bot) => StrictSessionBotRead::Ok(Some(bot)),
            StrictVerifiedBotRead::NotFound => StrictSessionBotRead::MissingExplicit,
            StrictVerifiedBotRead::Unverified => StrictSessionBotRead::Unverified,
            StrictVerifiedBotRead::ReadError => StrictSessionBotRead::ReadError,
        };
    }
    let room = workspace_flock_room(workspace_id);
    let rows = match dp.flock_scan_prefix(workspace_id, &room, &["bot"]) {
        Ok(rows) => rows,
        Err(_) => return StrictSessionBotRead::ReadError,
    };
    for (key, value) in rows {
        if key.len() != 2 || key[0] != "bot" {
            continue;
        }
        let Some(bot) = normalize_workspace_bot(&value) else {
            continue;
        };
        if bot.is_archived() || bot.active_session_id != session_id {
            continue;
        }
        if bot.id != key[1] || !verify_workspace_bot_ownership(&bot, Some(&workspace_id.0)) {
            return StrictSessionBotRead::Unverified;
        }
        return StrictSessionBotRead::Ok(Some(bot));
    }
    StrictSessionBotRead::Ok(None)
}

/// Reads an ownership-verified Bot owned by `requester_user_id`, failing closed on every check.
pub(crate) fn read_owned_workspace_bot_strict(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    bot_id: &str,
    requester_user_id: &str,
    require_specialist: bool,
    allow_archived: bool,
) -> PortResult<WorkspaceBot> {
    let bot = match read_verified_workspace_bot_by_id_strict(dp, workspace_id, bot_id) {
        StrictVerifiedBotRead::Ok(bot) => bot,
        StrictVerifiedBotRead::ReadError => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Unable to read Bot from workspace catalog",
            ));
        }
        StrictVerifiedBotRead::NotFound | StrictVerifiedBotRead::Unverified => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                if require_specialist {
                    format!("Specialist Bot not found or not managed by you: {bot_id}")
                } else {
                    format!("Target Bot not found or not owned by you: {bot_id}")
                },
            ));
        }
    };
    if !can_manage_workspace_bot(&bot, Some(requester_user_id)) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            if require_specialist {
                format!("Specialist Bot not found or not managed by you: {bot_id}")
            } else {
                format!("Target Bot not found or not owned by you: {bot_id}")
            },
        ));
    }
    if require_specialist && bot.kind != BotKind::Specialist {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Only Specialist Bots can be modified, reset, or archived with lody_bot_manage",
        ));
    }
    if !allow_archived && bot.is_archived() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            if require_specialist {
                format!("Specialist Bot is already archived: {bot_id}")
            } else {
                format!("Target Bot not found or not owned by you: {bot_id}")
            },
        ));
    }
    Ok(bot)
}

/// Persists a verified `WorkspaceBot` into `{ws}:wf:workspace` at key `["bot", bot.id]`.
pub(crate) fn write_verified_workspace_bot(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    bot: &WorkspaceBot,
) -> PortResult<()> {
    if !verify_workspace_bot_ownership(bot, Some(&workspace_id.0)) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Invalid WorkspaceBot ownership: {}", bot.id),
        ));
    }
    let val = serde_json::to_value(bot)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let room = workspace_flock_room(workspace_id);
    dp.flock_put_batch(workspace_id, &room, &[(&["bot", bot.id.as_str()], &val)])
}

pub(crate) fn allow_e2e_scripted_bot_agents() -> bool {
    lody_env::RuntimeTestEnv::from_process().e2e_enabled
}

pub(crate) fn is_bot_runtime_agent_allowed(
    cli_type: Option<&str>,
    agent_type: Option<&str>,
) -> bool {
    is_supported_bot_agent_config(cli_type, agent_type, allow_e2e_scripted_bot_agents())
}

/// Authoritative Bot execution gate evaluated on every Bot turn, matching TS
/// `assertBotSessionExecutionAccess`.
pub(crate) fn assert_bot_session_execution_access(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
    meta_fields: &Map<String, Value>,
    requester_user_id: Option<&str>,
    agent_cli_type: Option<&str>,
    agent_type: Option<&str>,
) -> PortResult<Option<WorkspaceBot>> {
    match read_session_bot_kind(meta_fields) {
        SessionBotKind::None => return Ok(None),
        SessionBotKind::Unsupported => {
            return Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                "[BOT_SESSION_UNSUPPORTED] This conversation is a Bot of a newer version than this machine supports. Update Lody on this machine.",
            ));
        }
        SessionBotKind::V1 => {}
    }

    let verified_bot = match read_verified_workspace_bot_for_session_strict(
        dp,
        workspace_id,
        session_id,
        meta_fields,
    ) {
        StrictSessionBotRead::Ok(bot) => bot,
        StrictSessionBotRead::ReadError => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "[BOT_ACCESS_REVOKED] Unable to verify Bot access from the workspace catalog.",
            ));
        }
        StrictSessionBotRead::MissingExplicit => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "[BOT_ACCESS_REVOKED] This Bot is no longer present in the workspace.",
            ));
        }
        StrictSessionBotRead::Unverified => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "[BOT_ACCESS_REVOKED] Bot ownership verification failed.",
            ));
        }
    };

    if let Err(reason) = can_access_bot_session_for_user(
        verified_bot.as_ref(),
        session_id,
        meta_fields,
        requester_user_id,
    ) {
        let message = match reason {
            BotSessionAccessDenialReason::BotArchived => {
                "[BOT_ACCESS_REVOKED] This Bot has been archived by its owner."
            }
            BotSessionAccessDenialReason::BotPrivate => {
                "[BOT_ACCESS_REVOKED] This Bot is now private and no longer shared with the workspace."
            }
            BotSessionAccessDenialReason::BotOwnerOnly => {
                "[BOT_ACCESS_REVOKED] Only the Bot owner can run turns in this Bot conversation."
            }
        };
        return Err(PortError::new(PortErrorKind::Forbidden, message));
    }

    let eff_cli = agent_cli_type.or_else(|| meta_fields.get("cliType").and_then(Value::as_str));
    let eff_agent = agent_type.or_else(|| meta_fields.get("agentType").and_then(Value::as_str));
    if !is_bot_runtime_agent_allowed(eff_cli, eff_agent) {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "[BOT_AGENT_UNSUPPORTED] Bots only run on Lody Agent. Start a new chat or update this Bot to Lody Agent.",
        ));
    }

    Ok(verified_bot)
}

#[derive(Debug, Clone)]
pub(crate) struct BotSessionBootstrap {
    pub system_prompt: Option<String>,
    pub expose_bot_tools: BotToolsExposure,
    pub default_mcp_server_ids: Vec<String>,
    pub bot: Option<WorkspaceBot>,
}

impl Default for BotSessionBootstrap {
    fn default() -> Self {
        Self {
            system_prompt: None,
            expose_bot_tools: BotToolsExposure::None,
            default_mcp_server_ids: Vec::new(),
            bot: None,
        }
    }
}

/// Best-effort read of local Lody Memory `SOUL.md` and `MEMORY.md` when a Bot is bound to a
/// local Lody Memory repo on this machine (`<dataDir>/memories/<workspaceId>/<memoryId>`).
fn read_local_memory_bootstrap_best_effort(
    dp: &dyn DataPlaneSyncPort,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    bot: &WorkspaceBot,
    requester_user_id: Option<&str>,
) -> Option<MemoryPromptBootstrap> {
    let data_dir = data_dir?;
    let memory_id = bot.lody_memory_id()?;
    let requester = requester_user_id.map(str::trim).filter(|s| !s.is_empty())?;

    let room = workspace_flock_room(workspace_id);
    let repo_doc = dp
        .flock_get_value(workspace_id, &room, &["memoryRepo", memory_id])
        .ok()??;
    let obj = repo_doc.as_object()?;
    if obj.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let owner = obj.get("ownerUserId").and_then(Value::as_str)?;
    let visibility = obj.get("visibility").and_then(Value::as_str)?;
    if visibility != "workspace" && owner != requester {
        return None;
    }
    let storage = obj.get("storage")?.as_object()?;
    if storage.get("kind").and_then(Value::as_str) != Some("local")
        || storage.get("machineId").and_then(Value::as_str) != Some(machine_id)
    {
        return None;
    }

    let ws_safe: String = workspace_id
        .0
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let repo_dir = data_dir.join("memories").join(ws_safe).join(memory_id);
    let soul_markdown = match std::fs::read_to_string(repo_dir.join("SOUL.md")) {
        Ok(content) => Some(content),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => {
            lody_telemetry::tracing::debug!(error = %err, "bot_catalog.read_soul_failed");
            None
        }
    };
    let index_markdown = match std::fs::read_to_string(repo_dir.join("MEMORY.md")) {
        Ok(content) => Some(content),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => {
            lody_telemetry::tracing::debug!(error = %err, "bot_catalog.read_memory_index_failed");
            None
        }
    };
    if soul_markdown.is_none() && index_markdown.is_none() {
        return None;
    }
    Some(MemoryPromptBootstrap {
        soul_markdown,
        index_markdown,
    })
}

/// Resolves generic ACP session bootstrap parameters for a session turn, matching TS
/// `resolveBotSessionBootstrap`.
pub(crate) fn resolve_bot_session_bootstrap(
    dp: &dyn DataPlaneSyncPort,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    session_id: &str,
    meta_fields: &Map<String, Value>,
    requester_user_id: Option<&str>,
) -> PortResult<BotSessionBootstrap> {
    let bot_kind = read_session_bot_kind(meta_fields);
    if bot_kind == SessionBotKind::None {
        return Ok(BotSessionBootstrap::default());
    }
    if bot_kind == SessionBotKind::Unsupported {
        resolve_bot_system_prompt(
            SessionBotKind::Unsupported,
            None,
            &ResolveBotSystemPromptOptions::default(),
        )?;
    }

    let context_kind = read_session_bot_context_kind(meta_fields);
    let is_collab = context_kind == SessionBotContextKind::CollabRequest;
    let bot = match read_verified_workspace_bot_for_session_strict(
        dp,
        workspace_id,
        session_id,
        meta_fields,
    ) {
        StrictSessionBotRead::Ok(bot) => bot,
        _ => None,
    };
    let profile = bot.as_ref().map(BotPromptProfile::from);
    let effective_requester = if is_collab {
        bot.as_ref().map(|b| b.owner_user_id.as_str())
    } else {
        requester_user_id.or_else(|| meta_fields.get("userId").and_then(Value::as_str))
    };
    let memory_bootstrap = bot.as_ref().and_then(|b| {
        read_local_memory_bootstrap_best_effort(
            dp,
            data_dir,
            workspace_id,
            machine_id,
            b,
            effective_requester,
        )
    });
    let has_mounted_memory =
        bot.as_ref().is_some_and(|b| b.lody_memory_id().is_some()) || memory_bootstrap.is_some();
    let system_prompt = resolve_bot_system_prompt(
        bot_kind,
        profile.as_ref(),
        &ResolveBotSystemPromptOptions {
            context_kind: Some(context_kind),
            connected_channels: &[],
            memory_bootstrap: memory_bootstrap.as_ref(),
            has_mounted_memory: Some(has_mounted_memory),
        },
    )?;
    let expose_bot_tools =
        resolve_bot_tools_exposure_for_session(meta_fields, bot.as_ref(), requester_user_id);
    let default_mcp_server_ids = if is_collab {
        Vec::new()
    } else {
        bot.as_ref()
            .and_then(|b| b.mcp_server_ids.clone())
            .unwrap_or_default()
    };

    Ok(BotSessionBootstrap {
        system_prompt,
        expose_bot_tools,
        default_mcp_server_ids,
        bot,
    })
}

/// Authoritative per-session Bot MCP tool exposure resolution for `tools/list`, `tools/call`,
/// and `session/call-tool`.
#[allow(dead_code)]
pub(crate) fn resolve_session_bot_tools_exposure(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    session_id: &str,
    requester_user_id: Option<&str>,
) -> BotToolsExposure {
    let Ok(Some(meta_fields)) = dp.read_session_meta_fields_map(workspace_id, session_id) else {
        return BotToolsExposure::None;
    };
    if !is_bot_session_meta(&meta_fields) {
        return BotToolsExposure::None;
    }
    let verified_bot = match read_verified_workspace_bot_for_session_strict(
        dp,
        workspace_id,
        session_id,
        &meta_fields,
    ) {
        StrictSessionBotRead::Ok(bot) => bot,
        _ => None,
    };
    resolve_bot_tools_exposure_for_session(&meta_fields, verified_bot.as_ref(), requester_user_id)
}

/// Mixes Bot exposure tier and system prompt content into `mcp_selection_digest` so a warm ACP
/// agent is automatically retired whenever exposure (e.g. owner <-> teammate) or Soul/prompt changes.
pub(crate) fn mix_bot_bootstrap_into_digest(bootstrap: &BotSessionBootstrap, digest: &mut String) {
    if bootstrap.expose_bot_tools == BotToolsExposure::None && bootstrap.system_prompt.is_none() {
        return;
    }
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bootstrap.expose_bot_tools.as_str().as_bytes());
    if let Some(sp) = bootstrap.system_prompt.as_deref() {
        hasher.update(b"\0");
        hasher.update(sp.as_bytes());
    }
    let hex = hex::encode(hasher.finalize());
    digest.push_str("|bot:");
    digest.push_str(&hex[..16]);
}

/// Applies Bot-level `runConfig` defaults (`modelId`, model-scoped `configOptionValues`) onto a
/// turn without overriding explicit per-turn selections.
pub(crate) fn apply_bot_run_config_defaults_to_turn(
    turn: &mut lody_ports::LoroPendingUserTurn,
    bootstrap: &BotSessionBootstrap,
) {
    let Some(run_cfg) = bootstrap.bot.as_ref().and_then(|b| b.run_config.as_ref()) else {
        return;
    };
    if turn
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
        && let Some(model_id) = run_cfg.model_id.as_ref()
    {
        turn.model_id = Some(model_id.clone());
    }
    for (k, v) in &run_cfg.config_option_values {
        turn.config_option_values
            .entry(k.clone())
            .or_insert_with(|| v.clone());
    }
}

/// Enforces Bot execution access and resolves Bot session bootstrap for an active turn.
#[allow(clippy::too_many_arguments)]
pub(crate) fn validate_and_bootstrap_bot_turn(
    dp: &dyn DataPlaneSyncPort,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    session_id: &str,
    meta_fields: Option<&Map<String, Value>>,
    requester_user_id: Option<&str>,
    cfg: &lody_ports::AgentConfigRecord,
) -> PortResult<BotSessionBootstrap> {
    let Some(fields) = meta_fields else {
        return Ok(BotSessionBootstrap::default());
    };
    if !is_bot_session_meta(fields) {
        return Ok(BotSessionBootstrap::default());
    }
    let _verified = assert_bot_session_execution_access(
        dp,
        workspace_id,
        session_id,
        fields,
        requester_user_id,
        Some(&cfg.cli_type),
        Some(&cfg.agent_type),
    )?;
    resolve_bot_session_bootstrap(
        dp,
        data_dir,
        workspace_id,
        machine_id,
        session_id,
        fields,
        requester_user_id,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_engine::LoroEngineHub;
    use lody_ports::{
        BOT_CONNECTOR_TOOL_NAME, BOT_MANAGE_TOOL_NAME, BOT_REACT_TOOL_NAME, BOT_REQUEST_TOOL_NAME,
        BOT_SEND_MESSAGE_TOOL_NAME, BOT_SET_STATUS_TOOL_NAME, BOT_TRIGGER_TOOL_NAME,
        BOT_WORK_ITEM_TOOL_NAME, BotVisibility, MachineId, create_session_bot_marker,
        create_specialist_bot_id, derive_primary_bot_id, is_tool_allowed_for_bot_exposure,
    };
    use serde_json::json;

    fn sample_specialist(
        owner: &str,
        sid: &str,
        vis: BotVisibility,
        archived: bool,
    ) -> WorkspaceBot {
        WorkspaceBot {
            v: 1,
            id: create_specialist_bot_id(owner, "spec-1"),
            kind: BotKind::Specialist,
            owner_user_id: owner.to_string(),
            visibility: vis,
            name: "Reviewer".to_string(),
            description: Some("Reviews PRs".to_string()),
            avatar_rev: None,
            active_session_id: sid.to_string(),
            machine_id: "m-1".to_string(),
            agent_config_id: Some("sorbet-1".to_string()),
            run_config: None,
            memory: None,
            mcp_server_ids: None,
            skill_names: None,
            is_archived: archived.then_some(true),
            created_at: 1_000,
            updated_at: 1_000,
            revision: 1,
        }
    }

    #[test]
    fn bot_ownership_access_and_exposure_fail_closed() {
        let hub = LoroEngineHub::in_memory(MachineId("m-1".to_string()));
        let ws = WorkspaceId("ws-bot".to_string());
        let primary_id = derive_primary_bot_id(&ws.0, "user-alice");
        let primary = WorkspaceBot {
            v: 1,
            id: primary_id.clone(),
            kind: BotKind::Primary,
            owner_user_id: "user-alice".to_string(),
            visibility: BotVisibility::Workspace,
            name: "Alice Bot".to_string(),
            description: None,
            avatar_rev: None,
            active_session_id: "s-primary".to_string(),
            machine_id: "m-1".to_string(),
            agent_config_id: Some("sorbet-1".to_string()),
            run_config: None,
            memory: None,
            mcp_server_ids: None,
            skill_names: None,
            is_archived: None,
            created_at: 1_000,
            updated_at: 1_000,
            revision: 1,
        };
        let dp = hub.as_ref();
        write_verified_workspace_bot(dp, &ws, &primary).expect("write primary");

        let mut primary_meta = Map::new();
        primary_meta.insert("userId".to_string(), json!("user-alice"));
        primary_meta.insert("cliType".to_string(), json!("builtin"));
        primary_meta.insert("agentType".to_string(), json!("sorbet"));
        primary_meta.insert(
            "bot".to_string(),
            create_session_bot_marker(Some(&primary_id), None, None, None, None),
        );

        // Owner allowed on Lody Agent -> OwnerPrimary exposure (all 8 tools)
        let ok = assert_bot_session_execution_access(
            dp,
            &ws,
            "s-primary",
            &primary_meta,
            Some("user-alice"),
            None,
            None,
        )
        .expect("owner allowed");
        assert_eq!(
            ok.as_ref().map(|b| b.id.as_str()),
            Some(primary_id.as_str())
        );
        let boot = resolve_bot_session_bootstrap(
            dp,
            None,
            &ws,
            "m-1",
            "s-primary",
            &primary_meta,
            Some("user-alice"),
        )
        .expect("bootstrap");
        assert_eq!(boot.expose_bot_tools, BotToolsExposure::OwnerPrimary);
        assert!(
            boot.system_prompt
                .as_deref()
                .is_some_and(|p| p.contains("Alice Bot"))
        );
        assert!(is_tool_allowed_for_bot_exposure(
            boot.expose_bot_tools,
            BOT_REQUEST_TOOL_NAME
        ));

        // Colleague denied direct turn on Primary Bot
        let err = assert_bot_session_execution_access(
            dp,
            &ws,
            "s-primary",
            &primary_meta,
            Some("user-bob"),
            None,
            None,
        )
        .expect_err("colleague must be denied on Primary Bot");
        assert!(err.message().contains("[BOT_ACCESS_REVOKED]"));

        // Non-Lody-Agent rejected with [BOT_AGENT_UNSUPPORTED]
        let err_agent = assert_bot_session_execution_access(
            dp,
            &ws,
            "s-primary",
            &primary_meta,
            Some("user-alice"),
            Some("claude"),
            Some("claude"),
        )
        .expect_err("non-sorbet agent rejected");
        assert!(err_agent.message().contains("[BOT_AGENT_UNSUPPORTED]"));

        // Shared workspace Specialist Bot allows teammate with Member exposure (no manage/trigger/connector/request)
        let spec = sample_specialist("user-alice", "s-spec", BotVisibility::Workspace, false);
        write_verified_workspace_bot(dp, &ws, &spec).expect("write spec");
        let mut spec_meta = Map::new();
        spec_meta.insert("userId".to_string(), json!("user-alice"));
        spec_meta.insert("cliType".to_string(), json!("builtin"));
        spec_meta.insert("agentType".to_string(), json!("sorbet"));
        spec_meta.insert(
            "bot".to_string(),
            create_session_bot_marker(Some(&spec.id), None, None, None, None),
        );
        assert_bot_session_execution_access(
            dp,
            &ws,
            "s-spec",
            &spec_meta,
            Some("user-bob"),
            None,
            None,
        )
        .expect("teammate allowed on workspace-shared specialist");
        let member_boot = resolve_bot_session_bootstrap(
            dp,
            None,
            &ws,
            "m-1",
            "s-spec",
            &spec_meta,
            Some("user-bob"),
        )
        .expect("member bootstrap");
        assert_eq!(member_boot.expose_bot_tools, BotToolsExposure::Member);
        assert!(is_tool_allowed_for_bot_exposure(
            BotToolsExposure::Member,
            BOT_SEND_MESSAGE_TOOL_NAME
        ));
        assert!(is_tool_allowed_for_bot_exposure(
            BotToolsExposure::Member,
            BOT_SET_STATUS_TOOL_NAME
        ));
        assert!(is_tool_allowed_for_bot_exposure(
            BotToolsExposure::Member,
            BOT_REACT_TOOL_NAME
        ));
        assert!(is_tool_allowed_for_bot_exposure(
            BotToolsExposure::Member,
            BOT_WORK_ITEM_TOOL_NAME
        ));
        assert!(!is_tool_allowed_for_bot_exposure(
            BotToolsExposure::Member,
            BOT_MANAGE_TOOL_NAME
        ));
        assert!(!is_tool_allowed_for_bot_exposure(
            BotToolsExposure::Member,
            BOT_TRIGGER_TOOL_NAME
        ));
        assert!(!is_tool_allowed_for_bot_exposure(
            BotToolsExposure::Member,
            BOT_CONNECTOR_TOOL_NAME
        ));
        assert!(!is_tool_allowed_for_bot_exposure(
            BotToolsExposure::Member,
            BOT_REQUEST_TOOL_NAME
        ));

        // Spoofed ownerUserId in Workspace Flock fails closed
        let spoofed_id = create_specialist_bot_id("user-alice", "spoof-1");
        let spoofed_val = json!({
            "v": 1,
            "id": spoofed_id,
            "kind": "specialist",
            "ownerUserId": "user-mallory",
            "visibility": "workspace",
            "name": "Spoofed",
            "activeSessionId": "s-spoof",
            "machineId": "m-1",
            "createdAt": 1000,
            "updatedAt": 1000,
            "revision": 1
        });
        hub.flock_put_batch(
            &ws,
            &workspace_flock_room(&ws),
            &[(&["bot", spoofed_id.as_str()], &spoofed_val)],
        )
        .expect("seed spoofed row");
        let mut spoof_meta = Map::new();
        spoof_meta.insert("userId".to_string(), json!("user-mallory"));
        spoof_meta.insert("cliType".to_string(), json!("builtin"));
        spoof_meta.insert("agentType".to_string(), json!("sorbet"));
        spoof_meta.insert(
            "bot".to_string(),
            create_session_bot_marker(Some(&spoofed_id), None, None, None, None),
        );
        let owner_spec_boot = resolve_bot_session_bootstrap(
            dp,
            None,
            &ws,
            "m-1",
            "s-spec",
            &spec_meta,
            Some("user-alice"),
        )
        .expect("owner spec bootstrap");
        assert_eq!(
            owner_spec_boot.expose_bot_tools,
            BotToolsExposure::OwnerSpecialist
        );
        let mut digest_owner = "mcp-base".to_string();
        let mut digest_member = "mcp-base".to_string();
        mix_bot_bootstrap_into_digest(&owner_spec_boot, &mut digest_owner);
        mix_bot_bootstrap_into_digest(&member_boot, &mut digest_member);
        assert_ne!(
            digest_owner, digest_member,
            "exposure switch between owner and teammate must change digest to retire warm ACP"
        );

        let spoof_err = assert_bot_session_execution_access(
            dp,
            &ws,
            "s-spoof",
            &spoof_meta,
            Some("user-mallory"),
            None,
            None,
        )
        .expect_err("spoofed bot must fail closed");
        assert!(spoof_err.message().contains("[BOT_ACCESS_REVOKED]"));
    }
}
