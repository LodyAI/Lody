use lody_ports::{PortError, PortErrorKind, PortResult, RoostRawEntryRecord};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet, VecDeque};

pub const SESSION_HISTORY_READ_MAX_RANGE: usize = 500;
pub const SESSION_HISTORY_READ_MAX_PAGE: usize = 500;
const DEFAULT_PAGE_LIMIT: usize = 50;
const MAX_REVISION_LOG_ENTRIES: usize = 64;

/// The existing transcript cursor uses raw positions, even for filtered CLI pages.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCursorV1 {
    pub v: u8,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_index: Option<usize>,
}

impl HistoryCursorV1 {
    pub fn position(&self, session: &str, forward: bool) -> Option<usize> {
        if self.v != 1 || self.session_id != session {
            return None;
        }
        match (forward, self.before_index, self.from_index) {
            (true, None, position) | (false, position, None) => position,
            _ => None,
        }
    }
}

/// A CLI page counts visible transcript rows but resumes at a raw history position.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliHistoryWindow {
    Latest {
        limit: std::num::NonZeroUsize,
        cursor: Option<String>,
    },
    All,
}

impl CliHistoryWindow {
    /// Both local IPC and one-shot commands resolve omission to the same tail page.
    pub fn from_options(
        all: bool,
        limit: Option<usize>,
        cursor: Option<String>,
    ) -> PortResult<Self> {
        if all {
            if limit.is_some() || cursor.is_some() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "--all cannot be combined with a limit or cursor",
                ));
            }
            return Ok(Self::All);
        }
        if cursor
            .as_deref()
            .is_some_and(|value| value.trim().is_empty())
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Empty history cursor",
            ));
        }
        let limit =
            std::num::NonZeroUsize::new(limit.unwrap_or(DEFAULT_PAGE_LIMIT)).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "--limit must be a positive integer",
                )
            })?;
        Ok(Self::Latest { limit, cursor })
    }
}

// Leave room for the response envelope in a 32 MiB local history frame.
const CLI_HISTORY_PAYLOAD_BYTES: usize = 32 * 1024 * 1024 - 64 * 1024;

/// Refuse an oversized transcript instead of passing off an excerpt as a whole turn.
pub fn check_cli_history_size(bytes: usize) -> PortResult<()> {
    if bytes > CLI_HISTORY_PAYLOAD_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Transcript exceeds the local history frame budget. Request a smaller --limit.",
        ));
    }
    Ok(())
}

/// Count escaped bytes and metadata without allocating a second serialized body.
pub fn check_cli_history_page(page: &Value) -> PortResult<()> {
    struct Size(usize);
    impl std::io::Write for Size {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 = self.0.saturating_add(bytes.len());
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut size = Size(0);
    serde_json::to_writer(&mut size, page)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    check_cli_history_size(size.0)
}

const VALID_ROLES: [&str; 3] = ["user", "assistant", "system"];
const VALID_STATUSES: [&str; 9] = [
    "prepared",
    "pending",
    "pending_apply",
    "delivery_unknown",
    "seen",
    "processing",
    "handled",
    "failed",
    "canceled",
];
const DIRECTORY_INPUT_CONFIG_KEYS: [&str; 13] = [
    "_lodyDeliveryKind",
    "_lodyStandaloneCreate",
    "agentConfigId",
    "agentRoleId",
    "agentRoleRevision",
    "agentRoleSnapshot",
    "modeId",
    "modelId",
    "cliType",
    "agentType",
    "memory",
    "mcpServerIds",
    "configOptionValues",
];

#[derive(Debug, Clone)]
pub struct EvaluatedHistoryQuery {
    pub result: Value,
    pub page_turns: Option<Vec<Value>>,
}

#[derive(Debug, Clone)]
pub struct TrackedRevisionDelta {
    pub revision: u64,
    pub structural: bool,
    pub from: Option<usize>,
    pub ids: Vec<String>,
}

#[derive(Debug, Clone)]
pub enum RevisionChangesSince {
    UpToDate,
    Delta {
        structural: bool,
        from: Option<usize>,
        ids: Vec<String>,
    },
    Reset,
}

#[derive(Debug, Clone, Default)]
pub struct SessionRevisionLog {
    base_revision: u64,
    deltas: VecDeque<TrackedRevisionDelta>,
}

impl SessionRevisionLog {
    pub fn record_write(
        &mut self,
        revision: u64,
        structural: bool,
        from: Option<usize>,
        ids: Vec<String>,
    ) {
        if let Some(last) = self.deltas.back()
            && revision != last.revision + 1
        {
            self.deltas.clear();
            self.base_revision = revision;
            return;
        }
        if self.deltas.is_empty() && self.base_revision == 0 {
            self.base_revision = revision.saturating_sub(1);
        }
        self.deltas.push_back(TrackedRevisionDelta {
            revision,
            structural,
            from,
            ids,
        });
        while self.deltas.len() > MAX_REVISION_LOG_ENTRIES {
            if let Some(evicted) = self.deltas.pop_front() {
                self.base_revision = evicted.revision;
            }
        }
    }

    pub fn record_external_reset(&mut self, revision: u64) {
        self.deltas.clear();
        self.base_revision = revision;
    }

    pub fn changes_since(
        &self,
        since_revision: u64,
        current_revision: u64,
    ) -> RevisionChangesSince {
        if since_revision == current_revision {
            return RevisionChangesSince::UpToDate;
        }
        if since_revision > current_revision || since_revision < self.base_revision {
            return RevisionChangesSince::Reset;
        }
        let Some(first) = self.deltas.front() else {
            return RevisionChangesSince::Reset;
        };
        if since_revision + 1 < first.revision {
            return RevisionChangesSince::Reset;
        }
        let mut structural = false;
        let mut min_from: Option<usize> = None;
        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        let mut expected = since_revision + 1;
        for delta in &self.deltas {
            if delta.revision <= since_revision {
                continue;
            }
            if delta.revision != expected {
                return RevisionChangesSince::Reset;
            }
            expected += 1;
            if delta.structural {
                structural = true;
                if let Some(f) = delta.from {
                    min_from = Some(min_from.map_or(f, |cur| cur.min(f)));
                }
            }
            for id in &delta.ids {
                if seen.insert(id.clone()) {
                    ids.push(id.clone());
                }
            }
        }
        if expected != current_revision + 1 {
            return RevisionChangesSince::Reset;
        }
        RevisionChangesSince::Delta {
            structural,
            from: min_from,
            ids,
        }
    }
}

pub fn checkpoint_for_revision(generation: &str, revision: u64) -> String {
    format!("gen:{generation}:rev:{revision}")
}

fn parse_revision_checkpoint(checkpoint: &str, expected_generation: &str) -> Option<u64> {
    let rest = checkpoint.strip_prefix("gen:")?;
    let (generation, rev_str) = rest.split_once(":rev:")?;
    if generation.is_empty() || generation != expected_generation {
        return None;
    }
    rev_str.parse::<u64>().ok()
}

pub fn entry_business_id(entry: &Value) -> Option<&str> {
    entry
        .get("id")
        .or_else(|| entry.get("lodyTurnId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn entry_role(entry: &Value) -> Option<&str> {
    entry
        .get("role")
        .and_then(Value::as_str)
        .filter(|r| VALID_ROLES.contains(r))
}

pub fn row_cursor(record: &RoostRawEntryRecord) -> Option<String> {
    if !record.roost_turn_id.is_empty() {
        return Some(record.roost_turn_id.clone());
    }
    entry_business_id(&record.entry).map(|id| format!("id:{id}"))
}

fn pick_directory_scalars(entry: &Value) -> Option<Map<String, Value>> {
    let id = entry_business_id(entry)?;
    let role = entry_role(entry)?;
    let timestamp = entry.get("timestamp").and_then(Value::as_str).unwrap_or("");
    let mut scalars = Map::new();
    scalars.insert("id".to_string(), Value::String(id.to_string()));
    scalars.insert("role".to_string(), Value::String(role.to_string()));
    scalars.insert(
        "timestamp".to_string(),
        Value::String(timestamp.to_string()),
    );

    if let Some(status) = entry.get("status").and_then(Value::as_str)
        && VALID_STATUSES.contains(&status)
    {
        scalars.insert("status".to_string(), Value::String(status.to_string()));
    }
    if let Some(read) = entry.get("read").and_then(Value::as_bool) {
        scalars.insert("read".to_string(), Value::Bool(read));
    }
    if let Some(reason) = entry.get("cancellationReason").and_then(Value::as_str)
        && matches!(reason, "user_stop" | "machine_update")
    {
        scalars.insert(
            "cancellationReason".to_string(),
            Value::String(reason.to_string()),
        );
    }
    if let Some(finished) = entry.get("finished").and_then(Value::as_bool) {
        scalars.insert("finished".to_string(), Value::Bool(finished));
    }
    if let Some(ended_at) = entry.get("endedAt").and_then(Value::as_f64)
        && ended_at.is_finite()
        && let Some(val) = entry.get("endedAt")
    {
        scalars.insert("endedAt".to_string(), val.clone());
    }
    if entry.get("sendStatus").and_then(Value::as_str) == Some("timeout") {
        scalars.insert(
            "sendStatus".to_string(),
            Value::String("timeout".to_string()),
        );
    }
    if let Some(user_turn_id) = entry.get("userTurnId").and_then(Value::as_str) {
        scalars.insert(
            "userTurnId".to_string(),
            Value::String(user_turn_id.to_string()),
        );
    }
    if let Some(acp_turn_id) = entry.get("acpTurnId").and_then(Value::as_str) {
        scalars.insert(
            "acpTurnId".to_string(),
            Value::String(acp_turn_id.to_string()),
        );
    }
    if let Some(started_at) = entry.get("startedAt").and_then(Value::as_f64)
        && started_at.is_finite()
        && let Some(val) = entry.get("startedAt")
    {
        scalars.insert("startedAt".to_string(), val.clone());
    }
    if let Some(wait_ms) = entry.get("permissionWaitMs").and_then(Value::as_f64)
        && wait_ms.is_finite()
        && let Some(val) = entry.get("permissionWaitMs")
    {
        scalars.insert("permissionWaitMs".to_string(), val.clone());
    }
    Some(scalars)
}

fn pick_directory_input_config(source: &Value) -> Option<Value> {
    let obj = source.as_object()?;
    let mut picked = Map::new();
    for key in DIRECTORY_INPUT_CONFIG_KEYS {
        if let Some(val) = obj.get(key)
            && !val.is_null()
        {
            picked.insert(key.to_string(), val.clone());
        }
    }
    Some(Value::Object(picked))
}

pub fn build_directory_row(position: Option<usize>, record: &RoostRawEntryRecord) -> Value {
    let cursor = row_cursor(record);
    let Some(scalars) = pick_directory_scalars(&record.entry) else {
        let mut row = Map::new();
        if let Some(pos) = position {
            row.insert("position".to_string(), json!(pos));
        }
        if let Some(cur) = cursor {
            row.insert("cursor".to_string(), Value::String(cur));
        }
        row.insert("state".to_string(), Value::String("invalid".to_string()));
        return Value::Object(row);
    };

    let turn_id = scalars
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let is_user = scalars.get("role").and_then(Value::as_str) == Some("user");
    let mut row = Map::new();
    row.insert("metadataVersion".to_string(), json!(1));
    if let Some(pos) = position {
        row.insert("position".to_string(), json!(pos));
    }
    if let Some(cur) = cursor {
        row.insert("cursor".to_string(), Value::String(cur));
    }
    row.insert("state".to_string(), Value::String("ready".to_string()));
    row.insert("turnId".to_string(), Value::String(turn_id));
    row.insert("scalars".to_string(), Value::Object(scalars));

    if let Some(user_id) = record.entry.get("userId").and_then(Value::as_str) {
        row.insert("userId".to_string(), Value::String(user_id.to_string()));
    }
    if let Some(schedule_run) = record.entry.get("scheduleRun")
        && !schedule_run.is_null()
    {
        row.insert("scheduleRun".to_string(), schedule_run.clone());
    }
    if is_user
        && let Some(input_cfg) = record.entry.get("inputConfig")
        && let Some(picked_cfg) = pick_directory_input_config(input_cfg)
    {
        row.insert("inputConfig".to_string(), picked_cfg);
    }
    if let Some(items) = record.entry.get("items").and_then(Value::as_array) {
        row.insert("itemCount".to_string(), json!(items.len()));
    }
    if let Some(plan) = record.entry.get("plan").and_then(Value::as_array) {
        row.insert("planCount".to_string(), json!(plan.len()));
    }
    Value::Object(row)
}

fn turn_read_value(entry: &Value) -> Value {
    if entry_business_id(entry).is_some() && entry_role(entry).is_some() {
        json!({ "state": "ready", "turn": entry })
    } else {
        json!({ "state": "invalid" })
    }
}

fn resolve_cursor_index(records: &[RoostRawEntryRecord], cursor: &str) -> Option<usize> {
    if let Some(pos) = records
        .iter()
        .position(|rec| !rec.roost_turn_id.is_empty() && rec.roost_turn_id == cursor)
    {
        return Some(pos);
    }
    let target_id = cursor.strip_prefix("id:").unwrap_or(cursor);
    records
        .iter()
        .rposition(|rec| entry_business_id(&rec.entry) == Some(target_id))
}

fn page_limit(query: &Value) -> usize {
    query
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_PAGE_LIMIT as u64)
        .clamp(1, SESSION_HISTORY_READ_MAX_PAGE as u64) as usize
}

fn build_backward_page(
    records: &[RoostRawEntryRecord],
    start: usize,
    end: usize,
    cursor_addressed: bool,
    checkpoint: Option<&str>,
) -> (Value, Vec<Value>) {
    let total_count = records.len();
    let slice = &records[start..end];
    let has_more_older = start > 0;
    let rows: Vec<Value> = slice
        .iter()
        .enumerate()
        .map(|(offset, rec)| {
            let pos = if cursor_addressed {
                None
            } else {
                Some(start + offset)
            };
            build_directory_row(pos, rec)
        })
        .collect();
    let cursor = if has_more_older {
        if cursor_addressed {
            rows.first()
                .and_then(|row| row.get("cursor").cloned())
                .unwrap_or(Value::Null)
        } else {
            Value::String(start.to_string())
        }
    } else {
        Value::Null
    };
    let mut page = Map::new();
    page.insert("rows".to_string(), Value::Array(rows));
    page.insert("hasMoreOlder".to_string(), Value::Bool(has_more_older));
    page.insert("cursor".to_string(), cursor);
    if !cursor_addressed {
        page.insert("startPosition".to_string(), json!(start));
        page.insert("totalCount".to_string(), json!(total_count));
    }
    if let Some(cp) = checkpoint {
        page.insert("checkpoint".to_string(), Value::String(cp.to_string()));
    }
    let turns = slice.iter().map(|rec| rec.entry.clone()).collect();
    (Value::Object(page), turns)
}

fn build_forward_page(
    records: &[RoostRawEntryRecord],
    start: usize,
    end: usize,
    has_previous_cursor: bool,
    checkpoint: Option<&str>,
) -> (Value, Vec<Value>) {
    let total_count = records.len();
    let slice = &records[start..end];
    let rows: Vec<Value> = slice
        .iter()
        .map(|rec| build_directory_row(None, rec))
        .collect();
    let older_cursor = if has_previous_cursor && start > 0 {
        rows.first()
            .and_then(|row| row.get("cursor").cloned())
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let has_more_older = !older_cursor.is_null();
    let has_more_newer = end < total_count;
    let forward_cursor = if has_more_newer {
        rows.last()
            .and_then(|row| row.get("cursor").cloned())
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let mut page = Map::new();
    page.insert("rows".to_string(), Value::Array(rows));
    page.insert("hasMoreOlder".to_string(), Value::Bool(has_more_older));
    page.insert("cursor".to_string(), older_cursor);
    page.insert("hasMoreNewer".to_string(), Value::Bool(has_more_newer));
    page.insert("forwardCursor".to_string(), forward_cursor);
    if let Some(cp) = checkpoint {
        page.insert("checkpoint".to_string(), Value::String(cp.to_string()));
    }
    let turns = slice.iter().map(|rec| rec.entry.clone()).collect();
    (Value::Object(page), turns)
}

fn evaluate_range_bounds(query: &Value, count: usize) -> PortResult<(usize, usize)> {
    let from =
        query.get("from").and_then(Value::as_u64).ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "History range missing from")
        })? as usize;
    let to =
        query.get("to").and_then(Value::as_u64).ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "History range missing to")
        })? as usize;
    if to < from {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "History read range end must not precede its start",
        ));
    }
    let lo = from.min(count);
    let hi = to.min(count).max(lo);
    if hi - lo > SESSION_HISTORY_READ_MAX_RANGE {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("History read range cannot exceed {SESSION_HISTORY_READ_MAX_RANGE} rows"),
        ));
    }
    Ok((lo, hi))
}

fn evaluate_turn_output(records: &[RoostRawEntryRecord], user_turn_id: &str) -> Value {
    let asst_colon = format!("assistant:{user_turn_id}");
    let asst_dash = format!("assistant-{user_turn_id}");
    for (idx, rec) in records.iter().enumerate() {
        let Some(scalars) = pick_directory_scalars(&rec.entry) else {
            continue;
        };
        if scalars.get("id").and_then(Value::as_str) != Some(user_turn_id)
            || scalars.get("role").and_then(Value::as_str) != Some("user")
        {
            continue;
        }
        let user_failed = scalars.get("status").and_then(Value::as_str) == Some("failed");
        let mut user_summary = scalars;
        user_summary.insert("items".to_string(), Value::Array(Vec::new()));
        user_summary.insert("fileDiff".to_string(), Value::Array(Vec::new()));
        let mut selected = vec![Value::Object(user_summary)];
        let mut assistant_found = false;
        for candidate in &records[(idx + 1)..] {
            let role = entry_role(&candidate.entry);
            let is_matching_assistant = !assistant_found
                && role == Some("assistant")
                && (candidate.entry.get("userTurnId").and_then(Value::as_str)
                    == Some(user_turn_id)
                    || entry_business_id(&candidate.entry) == Some(asst_colon.as_str())
                    || entry_business_id(&candidate.entry) == Some(asst_dash.as_str()));
            if is_matching_assistant || (user_failed && role == Some("system")) {
                selected.push(candidate.entry.clone());
                if is_matching_assistant {
                    assistant_found = true;
                }
            }
            if assistant_found && !user_failed {
                break;
            }
        }
        return Value::Array(selected);
    }
    Value::Array(Vec::new())
}

fn evaluate_read_changes(
    records: &[RoostRawEntryRecord],
    query: &Value,
    generation: &str,
    revision: u64,
    revision_log: Option<&SessionRevisionLog>,
) -> PortResult<Value> {
    let requested_cp = query
        .get("checkpoint")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "History readChanges requires checkpoint",
            )
        })?;
    let current_cp = checkpoint_for_revision(generation, revision);
    let Some(since_rev) = parse_revision_checkpoint(requested_cp, generation) else {
        return Ok(json!({ "state": "reset", "checkpoint": current_cp }));
    };
    let delta = match revision_log {
        Some(log) => log.changes_since(since_rev, revision),
        None if since_rev == revision => RevisionChangesSince::UpToDate,
        None => RevisionChangesSince::Reset,
    };

    let include_bodies = query
        .get("includeBodies")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let include_bodies_from = query.get("includeBodiesFrom").and_then(Value::as_u64);

    match delta {
        RevisionChangesSince::Reset => Ok(json!({ "state": "reset", "checkpoint": current_cp })),
        RevisionChangesSince::UpToDate => {
            let mut res = Map::new();
            res.insert("state".to_string(), Value::String("ready".to_string()));
            res.insert("checkpoint".to_string(), Value::String(current_cp));
            res.insert("ids".to_string(), Value::Array(Vec::new()));
            if include_bodies || include_bodies_from.is_some() {
                res.insert("bodies".to_string(), json!({ "changed": [], "suffix": [] }));
            }
            Ok(Value::Object(res))
        }
        RevisionChangesSince::Delta {
            structural,
            from,
            ids,
        } => {
            let by_id: HashMap<&str, &Value> = records
                .iter()
                .filter_map(|r| entry_business_id(&r.entry).map(|id| (id, &r.entry)))
                .collect();
            let mut present_ids = Vec::new();
            let mut removed_ids = Vec::new();
            for id in &ids {
                if by_id.contains_key(id.as_str()) {
                    present_ids.push(id.clone());
                } else {
                    removed_ids.push(id.clone());
                }
            }

            let mut res = Map::new();
            res.insert("state".to_string(), Value::String("ready".to_string()));
            res.insert("checkpoint".to_string(), Value::String(current_cp));
            if structural {
                res.insert("structure".to_string(), Value::Bool(true));
                if let Some(f) = from {
                    res.insert("from".to_string(), json!(f));
                }
            }
            res.insert("ids".to_string(), json!(present_ids));
            if !removed_ids.is_empty() {
                res.insert("removedIds".to_string(), json!(removed_ids));
            }

            let count = records.len();
            if let Some(inc_from_u64) = include_bodies_from {
                let inc_from = inc_from_u64 as usize;
                let retained_from = if inc_from >= count && count > 0 {
                    count.saturating_sub(40)
                } else {
                    inc_from.min(count)
                };
                let effective_from = match from {
                    Some(f) => retained_from.max(f.min(count)),
                    None => retained_from,
                };
                if present_ids.len() + count.saturating_sub(effective_from)
                    <= SESSION_HISTORY_READ_MAX_RANGE
                {
                    let changed: Vec<Value> = present_ids
                        .iter()
                        .filter_map(|id| by_id.get(id.as_str()).map(|v| (*v).clone()))
                        .collect();
                    let suffix: Vec<Value> = records[effective_from..count]
                        .iter()
                        .map(|r| r.entry.clone())
                        .collect();
                    res.insert(
                        "bodies".to_string(),
                        json!({
                            "changed": changed,
                            "from": effective_from,
                            "suffix": suffix,
                        }),
                    );
                }
            } else if include_bodies {
                if structural {
                    let latest_limit = query
                        .get("latestLimit")
                        .and_then(Value::as_u64)
                        .unwrap_or(40)
                        .clamp(1, SESSION_HISTORY_READ_MAX_PAGE as u64)
                        as usize;
                    let start = count.saturating_sub(latest_limit);
                    let (latest_page, latest_turns) =
                        build_backward_page(records, start, count, true, None);
                    if present_ids.len() + latest_turns.len() <= SESSION_HISTORY_READ_MAX_RANGE {
                        let changed: Vec<Value> = present_ids
                            .iter()
                            .filter_map(|id| by_id.get(id.as_str()).map(|v| (*v).clone()))
                            .collect();
                        res.insert(
                            "bodies".to_string(),
                            json!({
                                "changed": changed,
                                "latestPage": latest_page,
                                "latestTurns": latest_turns,
                            }),
                        );
                    }
                } else if present_ids.len() <= SESSION_HISTORY_READ_MAX_RANGE {
                    let changed: Vec<Value> = present_ids
                        .iter()
                        .filter_map(|id| by_id.get(id.as_str()).map(|v| (*v).clone()))
                        .collect();
                    res.insert(
                        "bodies".to_string(),
                        json!({
                            "changed": changed,
                            "suffix": [],
                        }),
                    );
                }
            }
            Ok(Value::Object(res))
        }
    }
}

pub fn evaluate_history_query(
    records: &[RoostRawEntryRecord],
    query: &Value,
    generation: &str,
    revision: u64,
    revision_log: Option<&SessionRevisionLog>,
) -> PortResult<EvaluatedHistoryQuery> {
    let count = records.len();
    let kind = query
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("readAll");

    match kind {
        "count" => {
            let result = if query
                .get("withCheckpoint")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                json!({ "count": count, "checkpoint": checkpoint_for_revision(generation, revision) })
            } else {
                json!(count)
            };
            Ok(EvaluatedHistoryQuery {
                result,
                page_turns: None,
            })
        }
        "readAt" => {
            let pos = query
                .get("position")
                .and_then(Value::as_u64)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "History readAt requires position",
                    )
                })? as usize;
            let result = records
                .get(pos)
                .map(|rec| turn_read_value(&rec.entry))
                .unwrap_or_else(|| json!({ "state": "missing" }));
            Ok(EvaluatedHistoryQuery {
                result,
                page_turns: None,
            })
        }
        "readTurn" => {
            let target_id = query
                .get("turnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "History readTurn requires turnId",
                    )
                })?;
            let result = records
                .iter()
                .rev()
                .find(|rec| entry_business_id(&rec.entry) == Some(target_id))
                .map(|rec| turn_read_value(&rec.entry))
                .unwrap_or_else(|| json!({ "state": "missing" }));
            Ok(EvaluatedHistoryQuery {
                result,
                page_turns: None,
            })
        }
        "readTurns" => {
            let turn_ids = query
                .get("turnIds")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "History readTurns requires turnIds array",
                    )
                })?;
            if turn_ids.len() > SESSION_HISTORY_READ_MAX_RANGE {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!(
                        "History readTurns cannot exceed {SESSION_HISTORY_READ_MAX_RANGE} items"
                    ),
                ));
            }
            let by_id: HashMap<&str, &Value> = records
                .iter()
                .filter_map(|rec| entry_business_id(&rec.entry).map(|id| (id, &rec.entry)))
                .collect();
            let mut out = Vec::with_capacity(turn_ids.len());
            for item in turn_ids {
                let tid = item
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "History readTurns entries must be non-empty strings",
                        )
                    })?;
                let read = by_id
                    .get(tid)
                    .map(|entry| turn_read_value(entry))
                    .unwrap_or_else(|| json!({ "state": "missing" }));
                out.push(read);
            }
            Ok(EvaluatedHistoryQuery {
                result: Value::Array(out),
                page_turns: None,
            })
        }
        "readRange" => {
            let (lo, hi) = evaluate_range_bounds(query, count)?;
            let slice: Vec<Value> = records[lo..hi]
                .iter()
                .map(|rec| turn_read_value(&rec.entry))
                .collect();
            Ok(EvaluatedHistoryQuery {
                result: Value::Array(slice),
                page_turns: None,
            })
        }
        "readDirectory" => {
            let (lo, hi) = evaluate_range_bounds(query, count)?;
            let rows: Vec<Value> = records[lo..hi]
                .iter()
                .enumerate()
                .map(|(offset, rec)| build_directory_row(Some(lo + offset), rec))
                .collect();
            Ok(EvaluatedHistoryQuery {
                result: Value::Array(rows),
                page_turns: None,
            })
        }
        "readTurnOutput" => {
            let target_user = query
                .get("userTurnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "History readTurnOutput requires userTurnId",
                    )
                })?;
            Ok(EvaluatedHistoryQuery {
                result: evaluate_turn_output(records, target_user),
                page_turns: None,
            })
        }
        "inputAcceptance" => {
            let entry_id = query.get("entry").and_then(entry_business_id);
            let result = if let Some(tid) = entry_id
                && records
                    .iter()
                    .any(|rec| entry_business_id(&rec.entry) == Some(tid))
            {
                json!({
                    "status": "accepted",
                    "turnId": tid,
                    "active": true,
                })
            } else {
                json!({ "status": "unobserved" })
            };
            Ok(EvaluatedHistoryQuery {
                result,
                page_turns: None,
            })
        }
        "readLatestPage" => {
            let limit = page_limit(query);
            let cursor_addressed = query
                .get("cursorAddressed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let with_checkpoint = query
                .get("withCheckpoint")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let cp = with_checkpoint.then(|| checkpoint_for_revision(generation, revision));
            let start = count.saturating_sub(limit);
            let (page, turns) =
                build_backward_page(records, start, count, cursor_addressed, cp.as_deref());
            Ok(EvaluatedHistoryQuery {
                result: page,
                page_turns: Some(turns),
            })
        }
        "readOlderPage" => {
            let cursor_str = query
                .get("cursor")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "History readOlderPage requires non-empty cursor",
                    )
                })?;
            let limit = page_limit(query);
            let cursor_addressed = query
                .get("cursorAddressed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let with_checkpoint = query
                .get("withCheckpoint")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let cp = with_checkpoint.then(|| checkpoint_for_revision(generation, revision));
            let end = if !cursor_addressed && cursor_str.bytes().all(|b| b.is_ascii_digit()) {
                cursor_str
                    .parse::<usize>()
                    .map_err(|_| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            "Roost history page cursor is stale or unknown",
                        )
                    })?
                    .min(count)
            } else {
                resolve_cursor_index(records, cursor_str).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "Roost history page cursor is stale or unknown",
                    )
                })?
            };
            let start = end.saturating_sub(limit);
            let (page, turns) =
                build_backward_page(records, start, end, cursor_addressed, cp.as_deref());
            Ok(EvaluatedHistoryQuery {
                result: page,
                page_turns: Some(turns),
            })
        }
        "readOldestPage" => {
            let limit = page_limit(query);
            let with_checkpoint = query
                .get("withCheckpoint")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let cp = with_checkpoint.then(|| checkpoint_for_revision(generation, revision));
            let end = limit.min(count);
            let (page, turns) = build_forward_page(records, 0, end, false, cp.as_deref());
            Ok(EvaluatedHistoryQuery {
                result: page,
                page_turns: Some(turns),
            })
        }
        "readNewerPage" => {
            let cursor_str = query
                .get("cursor")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        "History readNewerPage requires non-empty cursor",
                    )
                })?;
            let limit = page_limit(query);
            let with_checkpoint = query
                .get("withCheckpoint")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let cp = with_checkpoint.then(|| checkpoint_for_revision(generation, revision));
            let idx = resolve_cursor_index(records, cursor_str).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "Roost history page cursor is stale or unknown",
                )
            })?;
            let start = (idx + 1).min(count);
            let end = (start + limit).min(count);
            let (page, turns) = build_forward_page(records, start, end, true, cp.as_deref());
            Ok(EvaluatedHistoryQuery {
                result: page,
                page_turns: Some(turns),
            })
        }
        "readChanges" => {
            let result = evaluate_read_changes(records, query, generation, revision, revision_log)?;
            Ok(EvaluatedHistoryQuery {
                result,
                page_turns: None,
            })
        }
        "readAll" => Ok(EvaluatedHistoryQuery {
            result: Value::Array(records.iter().map(|rec| rec.entry.clone()).collect()),
            page_turns: None,
        }),
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unsupported session history read query: {other}"),
        )),
    }
}
