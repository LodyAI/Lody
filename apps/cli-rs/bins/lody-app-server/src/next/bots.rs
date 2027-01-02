//! Bounded read-only K5 local Bot list and status adapter for Desktop Next (`nextBots`).
//!
//! Reads first-class `WorkspaceBot` entries from `{workspaceId}:wf:workspace`
//! (`["bot", botId]`) via `LoroEngineHub` and projects owner-verified local session
//! status from `NextMeta`. Never opens `{workspaceId}:ba` (avatar blobs),
//! `{workspaceId}:br` (cross-member collab requests), or `{workspaceId}:bot:*`
//! (background work items), never borrows another user's identity or active session,
//! and performs zero writes or cloud calls.
//!
//! Wiring in `next/mod.rs`:
//! - `mod bots;`
//! - Add `Bots` (wire name `"nextBots"`) to `DesktopNextAction` in
//!   `crates/lody-app-protocol/src/next.rs`.
//! - Route `DesktopNextAction::Bots => self.bots(data(payload)?).await,` inside `Host::run`
//!   (or `self.bots(payload).await` if unwrapped by the bridge).

use super::{Host, port, wire};
use lody_app_protocol::next::{Error, WorkspaceId};
use lody_engine::LoroEngineHub;
use lody_ports::{PortErrorKind, is_local_workspace_id};
use loro_repo_client::loro_repo_types::RoomKey;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

const WORKSPACE_BOT_VERSION: u64 = 1;
const DEFAULT_BOT_NAME: &str = "Lody";
const BOT_NAME_MAX_CHARS: usize = 120;
const BOT_DESCRIPTION_MAX_CHARS: usize = 280;
const BOT_PENDING_DECISION_TITLE_MAX_CHARS: usize = 80;
const BOT_LIST_MAX_ITEMS: usize = 64;
const BOT_ID_MAX_BYTES: usize = 256;
const DEFAULT_PAGE: usize = 20;
const MAX_PAGE: usize = 50;
const MAX_SCANNED_ROWS: usize = 512;
const MAX_SCANNED_BYTES: usize = 512 * 1024;

fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum BotKind {
    Primary,
    Specialist,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum BotVisibility {
    Private,
    Workspace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum BotSessionStatus {
    Idle,
    Running,
    WaitingPermission,
    Error,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BotPendingDecision {
    pub(super) at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BotCapabilities {
    pub(super) can_write: bool,
    pub(super) can_execute: bool,
    pub(super) cloud_sync: bool,
}

const READ_ONLY_CAPABILITIES: BotCapabilities = BotCapabilities {
    can_write: false,
    can_execute: false,
    cloud_sync: false,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BotSummary {
    pub(super) id: String,
    pub(super) kind: BotKind,
    pub(super) visibility: BotVisibility,
    pub(super) owner_user_id: String,
    pub(super) name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) description: Option<String>,
    pub(super) machine_id: String,
    pub(super) is_owner: bool,
    pub(super) can_direct_chat: bool,
    pub(super) can_manage: bool,
    pub(super) session_status: BotSessionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) active_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) pending_decision: Option<BotPendingDecision>,
    pub(super) has_avatar: bool,
    pub(super) has_memory: bool,
    pub(super) has_run_config: bool,
    pub(super) mcp_server_count: usize,
    pub(super) skill_count: usize,
    pub(super) created_at: u64,
    pub(super) updated_at: u64,
    pub(super) revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BotStatusDetail {
    #[serde(flatten)]
    pub(super) summary: BotSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) agent_config_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    List {
        #[serde(default, deserialize_with = "present_non_null")]
        after: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<u16>,
        #[serde(default, deserialize_with = "present_non_null")]
        kind: Option<BotKind>,
    },
    #[serde(rename_all = "camelCase")]
    Status { bot_id: String },
}

#[derive(Debug)]
struct NormalizedBot {
    id: String,
    kind: BotKind,
    owner_user_id: String,
    visibility: BotVisibility,
    name: String,
    description: Option<String>,
    active_session_id: String,
    machine_id: String,
    agent_config_id: Option<String>,
    has_avatar: bool,
    has_memory: bool,
    has_run_config: bool,
    mcp_server_count: usize,
    skill_count: usize,
    is_archived: bool,
    created_at: u64,
    updated_at: u64,
    revision: u64,
}

#[derive(Debug, PartialEq, Eq)]
enum ParsedBotOwner<'a> {
    Primary {
        workspace_id: &'a str,
        owner_user_id: &'a str,
    },
    Specialist {
        owner_user_id: &'a str,
    },
}

fn workspace_flock_room(ws: &WorkspaceId) -> RoomKey {
    RoomKey::flock(format!("{}:wf:workspace", ws.0))
}

fn validate_bot_id(raw: &str) -> Result<&str, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed != raw
        || trimmed.len() > BOT_ID_MAX_BYTES
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed)
}

fn validate_page(
    after: Option<&str>,
    limit: Option<u16>,
) -> Result<(Option<String>, usize), Error> {
    let cursor = match after {
        Some(raw) => Some(validate_bot_id(raw)?.to_owned()),
        None => None,
    };
    let size = match limit {
        None => DEFAULT_PAGE,
        Some(n) if (1..=MAX_PAGE as u16).contains(&n) => usize::from(n),
        Some(_) => return Err(Error::InvalidRequest),
    };
    Ok((cursor, size))
}

fn non_empty_trimmed(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn bounded_text(val: Option<&Value>, max_chars: usize) -> Option<String> {
    let raw = non_empty_trimmed(val)?;
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(max_chars)
        .collect();
    let trimmed = cleaned.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn bounded_list_len(val: Option<&Value>) -> usize {
    let Some(items) = val.and_then(Value::as_array) else {
        return 0;
    };
    let mut seen = std::collections::BTreeSet::new();
    for item in items {
        if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            seen.insert(s);
            if seen.len() >= BOT_LIST_MAX_ITEMS {
                break;
            }
        }
    }
    seen.len()
}

fn parse_bot_owner_from_id(bot_id: &str) -> Option<ParsedBotOwner<'_>> {
    if let Some(rest) = bot_id.strip_prefix("bot:primary:") {
        let sep = rest.find(':')?;
        if sep == 0 || sep >= rest.len() - 1 {
            return None;
        }
        let ws = rest[..sep].trim();
        let owner = rest[sep + 1..].trim();
        if ws.is_empty() || owner.is_empty() {
            return None;
        }
        return Some(ParsedBotOwner::Primary {
            workspace_id: ws,
            owner_user_id: owner,
        });
    }
    if let Some(rest) = bot_id.strip_prefix("bot:specialist:") {
        let sep = rest.rfind(':')?;
        if sep == 0 || sep >= rest.len() - 1 {
            return None;
        }
        let owner = rest[..sep].trim();
        let nonce = rest[sep + 1..].trim();
        if owner.is_empty() || nonce.is_empty() {
            return None;
        }
        return Some(ParsedBotOwner::Specialist {
            owner_user_id: owner,
        });
    }
    None
}

/// Mirrors `verifyWorkspaceBotOwnership` in `packages/shared/src/workspace-bot.ts`.
fn verify_bot_ownership(bot: &NormalizedBot, workspace_id: &str) -> bool {
    match parse_bot_owner_from_id(&bot.id) {
        Some(ParsedBotOwner::Primary {
            workspace_id: id_ws,
            owner_user_id,
        }) => {
            bot.kind == BotKind::Primary
                && owner_user_id == bot.owner_user_id
                && id_ws == workspace_id
        }
        Some(ParsedBotOwner::Specialist { owner_user_id }) => {
            bot.kind == BotKind::Specialist && owner_user_id == bot.owner_user_id
        }
        None => false,
    }
}

fn normalize_bot(key_id: &str, raw: &Value) -> Option<NormalizedBot> {
    let obj = raw.as_object()?;
    if obj.get("v").and_then(Value::as_u64) != Some(WORKSPACE_BOT_VERSION) {
        return None;
    }
    let id = non_empty_trimmed(obj.get("id"))?;
    if id != key_id || validate_bot_id(id).is_err() {
        return None;
    }
    let owner_user_id = non_empty_trimmed(obj.get("ownerUserId"))?.to_owned();
    let active_session_id = non_empty_trimmed(obj.get("activeSessionId"))?.to_owned();
    let machine_id = non_empty_trimmed(obj.get("machineId"))?.to_owned();
    let kind = match obj.get("kind").and_then(Value::as_str) {
        Some("specialist") => BotKind::Specialist,
        Some("primary") | None => BotKind::Primary,
        Some(_) => return None,
    };
    let visibility = match obj.get("visibility").and_then(Value::as_str) {
        Some("workspace") => BotVisibility::Workspace,
        Some("private") => BotVisibility::Private,
        _ => match kind {
            BotKind::Specialist => BotVisibility::Private,
            BotKind::Primary => BotVisibility::Workspace,
        },
    };
    let is_archived = obj.get("isArchived").and_then(Value::as_bool) == Some(true);
    let name = bounded_text(obj.get("name"), BOT_NAME_MAX_CHARS)
        .unwrap_or_else(|| DEFAULT_BOT_NAME.to_owned());
    let description = bounded_text(obj.get("description"), BOT_DESCRIPTION_MAX_CHARS);
    let has_avatar = !is_archived && non_empty_trimmed(obj.get("avatarRev")).is_some();
    let agent_config_id = non_empty_trimmed(obj.get("agentConfigId")).map(str::to_owned);
    let has_memory = obj
        .get("memory")
        .and_then(Value::as_object)
        .is_some_and(|m| {
            non_empty_trimmed(m.get("providerId")).is_some()
                && non_empty_trimmed(m.get("memoryId")).is_some()
        });
    let has_run_config = obj.get("runConfig").is_some_and(Value::is_object);
    let mcp_server_count = bounded_list_len(obj.get("mcpServerIds"));
    let skill_count = bounded_list_len(obj.get("skillNames"));
    let created_at = obj.get("createdAt").and_then(Value::as_u64).unwrap_or(0);
    let updated_at = obj
        .get("updatedAt")
        .and_then(Value::as_u64)
        .unwrap_or(created_at);
    let revision = obj
        .get("revision")
        .and_then(Value::as_u64)
        .filter(|r| *r >= 1)
        .unwrap_or(1);

    Some(NormalizedBot {
        id: id.to_owned(),
        kind,
        owner_user_id,
        visibility,
        name,
        description,
        active_session_id,
        machine_id,
        agent_config_id,
        has_avatar,
        has_memory,
        has_run_config,
        mcp_server_count,
        skill_count,
        is_archived,
        created_at,
        updated_at,
        revision,
    })
}

fn can_read(bot: &NormalizedBot, user_id: &str) -> bool {
    !bot.is_archived && (bot.visibility == BotVisibility::Workspace || bot.owner_user_id == user_id)
}

fn can_direct_chat(bot: &NormalizedBot, user_id: &str) -> bool {
    if bot.is_archived {
        return false;
    }
    if bot.owner_user_id == user_id {
        return true;
    }
    bot.kind == BotKind::Specialist && bot.visibility == BotVisibility::Workspace
}

fn map_session_status(raw: Option<&Value>) -> BotSessionStatus {
    let label = match raw {
        Some(Value::String(s)) => Some(s.as_str()),
        Some(Value::Object(obj)) => obj.get("type").and_then(Value::as_str),
        _ => None,
    };
    match label.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("idle") => BotSessionStatus::Idle,
        Some("running" | "processing" | "streaming" | "working") => BotSessionStatus::Running,
        Some("waitingpermission" | "waiting_permission" | "permission") => {
            BotSessionStatus::WaitingPermission
        }
        Some("error" | "failed") => BotSessionStatus::Error,
        _ => BotSessionStatus::Unavailable,
    }
}

/// Projects status and pending decision strictly from the owner's active non-background
/// chat session on the verified local machine. Fails closed on any mismatch.
fn project_owned_session_status(
    bot: &NormalizedBot,
    owner_user_id: &str,
    machine_id: &str,
    meta: Option<Map<String, Value>>,
) -> (BotSessionStatus, Option<BotPendingDecision>) {
    let Some(obj) = meta else {
        return (BotSessionStatus::Unavailable, None);
    };
    if obj.get("isArchived").and_then(Value::as_bool) == Some(true)
        || non_empty_trimmed(obj.get("userId")) != Some(owner_user_id)
        || non_empty_trimmed(obj.get("machineId")) != Some(machine_id)
    {
        return (BotSessionStatus::Unavailable, None);
    }
    let Some(marker) = obj.get("bot").and_then(Value::as_object) else {
        return (BotSessionStatus::Unavailable, None);
    };
    if marker.get("version").and_then(Value::as_u64) != Some(WORKSPACE_BOT_VERSION)
        || non_empty_trimmed(marker.get("botId")) != Some(bot.id.as_str())
    {
        return (BotSessionStatus::Unavailable, None);
    }
    if matches!(
        non_empty_trimmed(marker.get("contextKind")),
        Some("trigger" | "collab_request" | "channel")
    ) {
        return (BotSessionStatus::Unavailable, None);
    }
    let status = map_session_status(obj.get("status"));
    let pending_decision = marker
        .get("pendingDecisionAt")
        .and_then(Value::as_u64)
        .filter(|at| *at > 0)
        .map(|at| BotPendingDecision {
            at,
            title: bounded_text(
                marker.get("pendingDecisionTitle"),
                BOT_PENDING_DECISION_TITLE_MAX_CHARS,
            ),
        });
    (status, pending_decision)
}

fn project_summary<F>(
    bot: NormalizedBot,
    user_id: &str,
    machine_id: &str,
    read_session: &F,
) -> Result<(BotSummary, Option<String>), Error>
where
    F: Fn(&str) -> Result<Option<Map<String, Value>>, Error>,
{
    let is_owner = bot.owner_user_id == user_id;
    let direct_chat = can_direct_chat(&bot, user_id);
    // Never read or expose another member's active session ID, status, or agentConfigId.
    let (session_status, active_session_id, pending_decision, agent_config_id) = if is_owner {
        let meta = read_session(&bot.active_session_id)?;
        let (status, pending) = project_owned_session_status(&bot, user_id, machine_id, meta);
        (
            status,
            Some(bot.active_session_id),
            pending,
            bot.agent_config_id,
        )
    } else {
        (BotSessionStatus::Unavailable, None, None, None)
    };
    let summary = BotSummary {
        id: bot.id,
        kind: bot.kind,
        visibility: bot.visibility,
        owner_user_id: bot.owner_user_id,
        name: bot.name,
        description: bot.description,
        machine_id: bot.machine_id,
        is_owner,
        can_direct_chat: direct_chat,
        can_manage: is_owner,
        session_status,
        active_session_id,
        pending_decision,
        has_avatar: bot.has_avatar,
        has_memory: bot.has_memory,
        has_run_config: bot.has_run_config,
        mcp_server_count: bot.mcp_server_count,
        skill_count: bot.skill_count,
        created_at: bot.created_at,
        updated_at: bot.updated_at,
        revision: bot.revision,
    };
    Ok((summary, agent_config_id))
}

struct ListQuery<'a> {
    kind_filter: Option<BotKind>,
    after: Option<&'a str>,
    limit: usize,
}

fn list_bots<F>(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    user_id: &str,
    machine_id: &str,
    query: ListQuery<'_>,
    read_session: F,
) -> Result<Value, Error>
where
    F: Fn(&str) -> Result<Option<Map<String, Value>>, Error>,
{
    let room = workspace_flock_room(ws);
    let rows = match hub.flock_scan_prefix_bounded(
        ws,
        &room,
        &["bot"],
        MAX_SCANNED_ROWS,
        MAX_SCANNED_BYTES,
    ) {
        Ok(rows) => rows,
        Err(err) if err.kind == PortErrorKind::NotFound => Vec::new(),
        Err(err) => return Err(super::port_read(err)),
    };

    let mut eligible = BTreeMap::new();
    for (key, value) in rows {
        let [prefix, id] = key.as_slice() else {
            continue;
        };
        if prefix != "bot" {
            continue;
        }
        let Some(bot) = normalize_bot(id, &value) else {
            continue;
        };
        if !verify_bot_ownership(&bot, &ws.0)
            || bot.machine_id != machine_id
            || !can_read(&bot, user_id)
            || query.kind_filter.is_some_and(|k| bot.kind != k)
        {
            continue;
        }
        eligible.insert(bot.id.clone(), bot);
    }

    let total = eligible.len();
    let mut page: Vec<(String, NormalizedBot)> = eligible
        .into_iter()
        .filter(|(id, _)| query.after.is_none_or(|cursor| id.as_str() > cursor))
        .take(query.limit + 1)
        .collect();
    let more = page.len() > query.limit;
    page.truncate(query.limit);
    let next = more
        .then(|| page.last().map(|(id, _)| id.clone()))
        .flatten();

    let mut items = Vec::with_capacity(page.len());
    for (_, bot) in page {
        let (summary, _) = project_summary(bot, user_id, machine_id, &read_session)?;
        items.push(summary);
    }

    Ok(json!({
        "op": "list",
        "items": items,
        "next": next,
        "total": total,
        "capabilities": READ_ONLY_CAPABILITIES,
    }))
}

fn bot_status<F>(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    user_id: &str,
    machine_id: &str,
    bot_id: &str,
    read_session: F,
) -> Result<Value, Error>
where
    F: Fn(&str) -> Result<Option<Map<String, Value>>, Error>,
{
    let room = workspace_flock_room(ws);
    let raw = match hub.flock_get_optional(ws, &room, &["bot", bot_id]) {
        Ok(Some(value)) => value,
        Ok(None) => return Err(Error::Stale),
        Err(err) if err.kind == PortErrorKind::NotFound => return Err(Error::Stale),
        Err(err) => return Err(super::port_read(err)),
    };
    let bot = normalize_bot(bot_id, &raw).ok_or(Error::Unauthorized)?;
    if !verify_bot_ownership(&bot, &ws.0) || bot.machine_id != machine_id {
        return Err(Error::Unauthorized);
    }
    if bot.is_archived {
        return Err(Error::Stale);
    }
    if !can_read(&bot, user_id) {
        return Err(Error::Unauthorized);
    }
    let (summary, agent_config_id) = project_summary(bot, user_id, machine_id, &read_session)?;
    let detail = BotStatusDetail {
        summary,
        agent_config_id,
    };
    Ok(json!({
        "op": "status",
        "item": detail,
        "capabilities": READ_ONLY_CAPABILITIES,
    }))
}

impl Host {
    /// Handles read-only K5 local Bot list and status queries (`nextBots`).
    pub(crate) async fn bots(&self, data: Value) -> Result<Value, Error> {
        let req: Request = serde_json::from_value(data).map_err(|_| Error::InvalidRequest)?;
        if !is_local_workspace_id(&self.owner.ws.0) {
            return Err(Error::Unauthorized);
        }
        self.verify().await?;
        let hub = self
            .server
            .owned_engine_hub
            .clone()
            .ok_or(Error::Unsupported)?;
        let ws = self.owner.ws.clone();
        let user_id = self.owner.user.0.clone();
        let machine_id = self.owner.machine.0.clone();
        let meta = self.meta.clone();
        let cancel = self.cancel.clone();

        let result = match req {
            Request::List { after, limit, kind } => {
                let (cursor, page_size) = validate_page(after.as_deref(), limit)?;
                tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    list_bots(
                        &hub,
                        &ws,
                        &user_id,
                        &machine_id,
                        ListQuery {
                            kind_filter: kind,
                            after: cursor.as_deref(),
                            limit: page_size,
                        },
                        |sid| meta.session(sid).map(|(_, obj)| obj).map_err(port),
                    )
                })
                .await
                .map_err(|_| Error::Unconfirmed)??
            }
            Request::Status { bot_id } => {
                let bot_id = validate_bot_id(&bot_id)?.to_owned();
                tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    bot_status(&hub, &ws, &user_id, &machine_id, &bot_id, |sid| {
                        meta.session(sid).map(|(_, obj)| obj).map_err(port)
                    })
                })
                .await
                .map_err(|_| Error::Unconfirmed)??
            }
        };
        self.verify().await?;
        wire(result)
    }
}

#[cfg(test)]
#[path = "bots_tests.rs"]
mod tests;
