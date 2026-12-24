use lody_ports::{
    BackendPort, ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, EnginePort,
    LoroSessionDocMutation, PortError, PortErrorKind, SessionUsageReport, WorkspaceId,
    WorkspaceSecurityMode,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

/// Matches `MessageHandler.CONTEXT_WINDOW_USAGE_THROTTLE_MS`.
pub(crate) const CONTEXT_WINDOW_USAGE_THROTTLE_MS: u64 = 10_000;

const BUILTIN_AGENT_TYPES: &[&str] = &[
    "antigravity",
    "kimi",
    "devin",
    "grok",
    "claude",
    "codex",
    "pi",
    "deepseek",
    "bub",
    "dimcode",
    "minimax",
    "sorbet",
];

#[derive(Clone, Copy)]
struct ModelPrice {
    input: f64,
    output: f64,
    cache_read: f64,
}

/// Legacy price table mirrored from `apps/cli/src/lib/usage/price.ts`.
fn lookup_price(model_name: &str) -> Option<ModelPrice> {
    let (input, cache_read, output) = match model_name {
        "gpt-6.3-astra" | "gpt-6.2-astra" => (8e-6, 4e-7, 4e-5),
        "gpt-6.2-sol" | "gpt-6.1-sol" => (2e-6, 1e-7, 1e-5),
        "gpt-6-astra" => (1e-5, 1e-6, 5e-5),
        "gpt-6-sol" => (2e-6, 2e-7, 1e-5),
        "gpt-6-luna" => (1e-7, 1e-8, 5e-7),
        "gpt-5.6" | "gpt-5.6-sol" | "gpt-5.5" => (5e-6, 5e-7, 3e-5),
        "gpt-5.6-terra" | "gpt-5.4" => (2.5e-6, 2.5e-7, 1.5e-5),
        "gpt-5.6-luna" => (1e-6, 1e-7, 6e-6),
        "gpt-5.3-codex-spark" | "gpt-5.3-codex" | "gpt-5.2-codex" | "gpt-5.2" => {
            (1.75e-6, 1.75e-7, 1.4e-5)
        }
        "gpt-5.1-codex" | "gpt-5.1-codex-max" => (1.25e-6, 1.25e-7, 1e-5),
        "gpt-5.1-codex-mini" => (2.5e-7, 2.5e-8, 2e-6),
        "kimi-for-coding" => (0.95e-6, 0.19e-6, 4e-6),
        "kimi-for-coding-highspeed" => (0.95e-6, 0.19e-6, 8e-6),
        _ => return None,
    };
    Some(ModelPrice {
        input,
        output,
        cache_read,
    })
}

fn non_empty_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn count_u64(v: Option<&Value>) -> u64 {
    match v.and_then(Value::as_f64) {
        Some(n) if n.is_finite() && n >= 0.0 => n.round() as u64,
        _ => 0,
    }
}

fn optional_finite_nonneg(v: Option<&Value>) -> Option<f64> {
    match v.and_then(Value::as_f64) {
        Some(n) if n.is_finite() && n >= 0.0 => Some(n),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ContextWindowUsage {
    pub size: f64,
    pub used: f64,
}

impl ContextWindowUsage {
    fn from_raw(size: f64, used: f64) -> Option<Self> {
        (size.is_finite() && used.is_finite() && size >= 0.0 && used >= 0.0)
            .then_some(Self { size, used })
    }
}

#[derive(Debug, Default)]
struct ContextWindowState {
    buffer: Option<ContextWindowUsage>,
    last_queued: Option<ContextWindowUsage>,
    last_queued_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct TurnUsageDelta {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
    pub reasoning_output_tokens: u64,
    pub cost_usd: Option<f64>,
}

impl TurnUsageDelta {
    fn is_empty(&self) -> bool {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_input_tokens)
            .saturating_add(self.cache_creation_input_tokens)
            .saturating_add(self.reasoning_output_tokens)
            == 0
            && self.cost_usd.is_none()
    }

    fn merge(&mut self, delta: &Self) {
        self.input_tokens = self.input_tokens.saturating_add(delta.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(delta.output_tokens);
        self.cache_read_input_tokens = self
            .cache_read_input_tokens
            .saturating_add(delta.cache_read_input_tokens);
        self.cache_creation_input_tokens = self
            .cache_creation_input_tokens
            .saturating_add(delta.cache_creation_input_tokens);
        self.reasoning_output_tokens = self
            .reasoning_output_tokens
            .saturating_add(delta.reasoning_output_tokens);
        self.cost_usd = match (self.cost_usd, delta.cost_usd) {
            (Some(a), Some(b)) => Some(a + b),
            _ => None,
        };
    }

    fn to_json(&self) -> Value {
        json!({
            "inputTokens": self.input_tokens,
            "outputTokens": self.output_tokens,
            "cacheReadInputTokens": self.cache_read_input_tokens,
            "cacheCreationInputTokens": self.cache_creation_input_tokens,
            "reasoningOutputTokens": self.reasoning_output_tokens,
            "costUSD": self.cost_usd,
        })
    }
}

/// Exact port of `turnTokenUsageFromUpdate`: only `delta.usage` is used, never
/// cumulative `usage`.
pub(crate) fn turn_token_usage_from_update(payload: &Value) -> Option<TurnUsageDelta> {
    let delta = payload.pointer("/delta/usage")?.as_object()?;
    let usage = TurnUsageDelta {
        input_tokens: count_u64(delta.get("inputTokens")),
        output_tokens: count_u64(delta.get("outputTokens")),
        cache_read_input_tokens: count_u64(delta.get("cacheReadInputTokens")),
        cache_creation_input_tokens: count_u64(delta.get("cacheCreationInputTokens")),
        reasoning_output_tokens: count_u64(delta.get("reasoningOutputTokens")),
        cost_usd: optional_finite_nonneg(delta.get("costUSD")),
    };
    (!usage.is_empty()).then_some(usage)
}

fn persisted_counters(raw: &Map<String, Value>, include_context_window: bool) -> Value {
    let mut out = Map::new();
    out.insert(
        "inputTokens".to_owned(),
        json!(count_u64(raw.get("inputTokens"))),
    );
    out.insert(
        "outputTokens".to_owned(),
        json!(count_u64(raw.get("outputTokens"))),
    );
    out.insert(
        "cacheReadInputTokens".to_owned(),
        json!(count_u64(raw.get("cacheReadInputTokens"))),
    );
    for key in ["cacheCreationInputTokens", "reasoningOutputTokens"] {
        if raw.contains_key(key) {
            out.insert(key.to_owned(), json!(count_u64(raw.get(key))));
        }
    }
    if let Some(cost) = optional_finite_nonneg(raw.get("costUSD")) {
        out.insert("costUSD".to_owned(), json!(cost));
    }
    if include_context_window && let Some(cw) = optional_finite_nonneg(raw.get("contextWindow")) {
        out.insert("contextWindow".to_owned(), json!(cw));
    }
    Value::Object(out)
}

fn calculate_model_usage_prices(model_usage: &mut Map<String, Value>, cli_type: &str) {
    if !matches!(cli_type, "codex" | "kimi") {
        return;
    }
    for (model, entry) in model_usage.iter_mut() {
        let Some(obj) = entry.as_object_mut() else {
            continue;
        };
        if obj.get("costUSD").is_some_and(|v| !v.is_null()) {
            continue;
        }
        let cache_creation = count_u64(obj.get("cacheCreationInputTokens"));
        if cache_creation > 0 {
            continue;
        }
        let Some(model_name) = model.split('/').next().filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(price) = lookup_price(model_name) else {
            continue;
        };
        let input = count_u64(obj.get("inputTokens")) as f64;
        let output = count_u64(obj.get("outputTokens")) as f64;
        let reasoning = count_u64(obj.get("reasoningOutputTokens")) as f64;
        let cache_read = count_u64(obj.get("cacheReadInputTokens")) as f64;
        let cost = input * price.input
            + (output + reasoning) * price.output
            + (cache_read + cache_creation as f64) * price.cache_read;
        obj.insert("costUSD".to_owned(), json!(cost));
    }
}

fn resolve_cli_type(meta: &Map<String, Value>) -> Option<String> {
    match non_empty_str(meta.get("cliType")) {
        Some("custom") => Some("custom".to_owned()),
        Some("builtin") => non_empty_str(meta.get("agentType"))
            .filter(|t| BUILTIN_AGENT_TYPES.contains(t))
            .map(ToOwned::to_owned),
        _ => None,
    }
}

fn resolve_user_id_from_history(history: &[Value]) -> Option<String> {
    let latest_assistant = history
        .iter()
        .rev()
        .find(|e| e.get("role").and_then(Value::as_str) == Some("assistant"))
        .and_then(|e| non_empty_str(e.get("userId")));
    if let Some(uid) = latest_assistant {
        return Some(uid.to_owned());
    }
    history
        .iter()
        .rev()
        .find_map(|e| non_empty_str(e.get("userId")))
        .map(ToOwned::to_owned)
}

#[derive(Debug, Default)]
struct PendingCloudUsage {
    staged: Option<SessionUsageReport>,
    /// Exact payload left at the head across transient failures so retries send
    /// it ahead of newer coalesced updates.
    unacknowledged: Option<SessionUsageReport>,
}

type SessionKey = (String, String);

#[derive(Default)]
struct UsageState {
    context_window: HashMap<SessionKey, ContextWindowState>,
    turn_tokens: HashMap<(String, String, String), TurnUsageDelta>,
    cloud_pending: HashMap<String, PendingCloudUsage>,
    session_cloud_keys: HashMap<SessionKey, Vec<String>>,
    /// Pending keys with an active background cloud send (matches TS `state.inFlight`).
    in_flight_cloud_keys: HashSet<String>,
    /// In-flight local staging tasks per session so turn-end flush waits for them
    /// before triggering background cloud sends.
    staging_tasks: HashMap<SessionKey, Vec<tokio::task::JoinHandle<()>>>,
    last_assistant: HashMap<SessionKey, String>,
}

/// Manages context-window meter throttling, per-turn token usage accumulation,
/// and non-blocking cloud usage reporting for `LoroSessionRunner`.
pub(crate) struct SessionUsageCoordinator {
    state: Mutex<UsageState>,
}

impl Default for SessionUsageCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionUsageCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(UsageState::default()),
        }
    }

    pub(crate) fn track_staging(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        handle: tokio::task::JoinHandle<()>,
    ) {
        let mut st = self.state.lock();
        let list = st
            .staging_tasks
            .entry((workspace_id.0.clone(), session_id.to_owned()))
            .or_default();
        list.retain(|h| !h.is_finished());
        list.push(handle);
    }

    async fn await_staging(&self, workspace_id: &WorkspaceId, session_id: &str) {
        let handles = self
            .state
            .lock()
            .staging_tasks
            .remove(&(workspace_id.0.clone(), session_id.to_owned()))
            .unwrap_or_default();
        for handle in handles {
            drop(handle.await);
        }
    }

    pub(crate) fn record_active_assistant(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        assistant_id: &str,
    ) {
        self.state.lock().last_assistant.insert(
            (workspace_id.0.clone(), session_id.to_owned()),
            assistant_id.to_owned(),
        );
    }

    /// Applies TS throttling (`10s` + `max(1024, size * 0.01)` delta gate).
    /// Returns a snapshot to persist immediately when due.
    pub(crate) fn enqueue_context_window_usage(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        size: f64,
        used: f64,
        now_ms: u64,
    ) -> Option<ContextWindowUsage> {
        let usage = ContextWindowUsage::from_raw(size, used)?;
        let key = (workspace_id.0.clone(), session_id.to_owned());
        let mut st = self.state.lock();
        let entry = st.context_window.entry(key).or_default();
        entry.buffer = Some(usage);
        if let Some(prev) = &entry.last_queued {
            if now_ms.saturating_sub(entry.last_queued_at_ms) < CONTEXT_WINDOW_USAGE_THROTTLE_MS {
                return None;
            }
            let latest = entry.buffer.as_ref()?;
            let threshold = (latest.size * 0.01).max(1024.0);
            if latest.size == prev.size && (latest.used - prev.used).abs() < threshold {
                return None;
            }
        }
        let next = entry.buffer.take()?;
        entry.last_queued = Some(next.clone());
        entry.last_queued_at_ms = now_ms;
        Some(next)
    }

    /// Clears `last_queued` when the failed snapshot is still the most recent queued one,
    /// matching TS `persistContextWindowUsage` catch handling.
    pub(crate) fn rollback_context_window_on_failure(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        failed: &ContextWindowUsage,
    ) {
        let key = (workspace_id.0.clone(), session_id.to_owned());
        let mut st = self.state.lock();
        if let Some(entry) = st.context_window.get_mut(&key)
            && entry.last_queued.as_ref() == Some(failed)
        {
            entry.last_queued = None;
        }
    }

    /// Returns a buffered context-window update when the 10s throttle window has
    /// elapsed and the delta exceeds `max(1024, size * 0.01)`.
    pub(crate) fn take_due_context_window(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        now_ms: u64,
    ) -> Option<ContextWindowUsage> {
        let key = (workspace_id.0.clone(), session_id.to_owned());
        let mut st = self.state.lock();
        let entry = st.context_window.get_mut(&key)?;
        let latest = entry.buffer.as_ref()?;
        if let Some(prev) = &entry.last_queued {
            if now_ms.saturating_sub(entry.last_queued_at_ms) < CONTEXT_WINDOW_USAGE_THROTTLE_MS {
                return None;
            }
            let threshold = (latest.size * 0.01).max(1024.0);
            if latest.size == prev.size && (latest.used - prev.used).abs() < threshold {
                return None;
            }
        }
        let next = entry.buffer.take()?;
        entry.last_queued = Some(next.clone());
        entry.last_queued_at_ms = now_ms;
        Some(next)
    }

    pub(crate) fn take_buffered_context_window(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        now_ms: u64,
    ) -> Option<ContextWindowUsage> {
        let key = (workspace_id.0.clone(), session_id.to_owned());
        let mut st = self.state.lock();
        let entry = st.context_window.get_mut(&key)?;
        let next = entry.buffer.take()?;
        entry.last_queued = Some(next.clone());
        entry.last_queued_at_ms = now_ms;
        Some(next)
    }

    pub(crate) fn persist_context_window_usage(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        push_sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
        workspace_id: &WorkspaceId,
        session_id: &str,
        usage: &ContextWindowUsage,
    ) -> bool {
        let Ok(current) = data_plane.read_session_meta_fields_map(workspace_id, session_id) else {
            self.rollback_context_window_on_failure(workspace_id, session_id, usage);
            return false;
        };
        if let Some(meta) = current.as_ref()
            && let Some(existing) = meta.get("contextWindowUsage").and_then(Value::as_object)
            && existing.get("size").and_then(Value::as_f64) == Some(usage.size)
            && existing.get("used").and_then(Value::as_f64) == Some(usage.used)
        {
            return true;
        }
        let mut patch = BTreeMap::new();
        patch.insert(
            "contextWindowUsage".to_owned(),
            json!({ "size": usage.size, "used": usage.used }),
        );
        match data_plane.update_loro_session_meta_fields(workspace_id, session_id, &patch) {
            Ok(()) => {
                if let Some(sink) = push_sink.read().clone() {
                    sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
                }
                true
            }
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    session_id = %session_id,
                    error = %err,
                    "session_usage.context_window_write_failed"
                );
                self.rollback_context_window_on_failure(workspace_id, session_id, usage);
                false
            }
        }
    }

    pub(crate) fn record_turn_delta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        assistant_id: &str,
        payload: &Value,
    ) -> bool {
        let Some(delta) = turn_token_usage_from_update(payload) else {
            return false;
        };
        let key = (
            workspace_id.0.clone(),
            session_id.to_owned(),
            assistant_id.to_owned(),
        );
        let mut st = self.state.lock();
        if let Some(existing) = st.turn_tokens.get_mut(&key) {
            existing.merge(&delta);
        } else {
            st.turn_tokens.insert(key, delta);
        }
        true
    }

    pub(crate) fn last_assistant_id(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<String> {
        self.state
            .lock()
            .last_assistant
            .get(&(workspace_id.0.clone(), session_id.to_owned()))
            .cloned()
    }

    pub(crate) fn flush_turn_tokens(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        push_sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        assistant_id: Option<&str>,
    ) {
        let to_flush: Vec<(String, TurnUsageDelta)> = {
            let mut st = self.state.lock();
            let keys: Vec<(String, String, String)> = st
                .turn_tokens
                .keys()
                .filter(|(ws, sid, aid)| {
                    ws == &workspace_id.0
                        && sid == session_id
                        && assistant_id.is_none_or(|target| target == aid)
                })
                .cloned()
                .collect();
            keys.into_iter()
                .filter_map(|k| st.turn_tokens.remove(&k).map(|d| (k.2, d)))
                .collect()
        };
        for (aid, delta) in to_flush {
            let mutation = LoroSessionDocMutation::AddAssistantTokenUsage {
                assistant_id: aid.clone(),
                add: delta.to_json(),
            };
            match data_plane.mutate_loro_session_doc(workspace_id, session_id, is_roost, &mutation)
            {
                Ok(_) => {
                    if let Some(sink) = push_sink.read().clone() {
                        sink.notify_room_updated(
                            &workspace_id.0,
                            DataPlaneRoom::Doc {
                                doc_id: format!("session-{session_id}"),
                            },
                        );
                    }
                }
                Err(err) => {
                    lody_telemetry::tracing::debug!(
                        session_id = %session_id,
                        assistant_id = %aid,
                        error = %err,
                        "session_usage.turn_tokens_write_failed"
                    );
                    let key = (workspace_id.0.clone(), session_id.to_owned(), aid);
                    let mut st = self.state.lock();
                    if let Some(existing) = st.turn_tokens.get_mut(&key) {
                        existing.merge(&delta);
                    } else {
                        st.turn_tokens.insert(key, delta);
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn stage_cloud_usage_update(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        engine: &Arc<dyn EnginePort>,
        backend: Option<&Arc<dyn BackendPort>>,
        machine_id: &str,
        workspace_id: &WorkspaceId,
        session_id: &str,
        acp_session_id: &str,
        is_roost: bool,
        payload: &Value,
    ) -> Option<String> {
        let backend = backend?;
        backend.usage_reporting()?;
        let Ok(Some(meta)) = data_plane.read_session_meta_fields_map(workspace_id, session_id)
        else {
            return None;
        };
        let cli_type = resolve_cli_type(&meta)?;
        let user_id = if is_roost {
            data_plane
                .roost_read_raw_entries(workspace_id, session_id)
                .ok()
                .and_then(|rows| resolve_user_id_from_history(&rows))
        } else {
            data_plane
                .read_session_doc_snapshot_fields(workspace_id, session_id)
                .ok()
                .flatten()
                .and_then(|snap| resolve_user_id_from_history(&snap.history))
        };
        let Some(user_id) = user_id else {
            lody_telemetry::tracing::debug!(
                session_id = %session_id,
                "session_usage.skip_missing_user_id"
            );
            return None;
        };

        // Fail closed when workspace security mode cannot be confirmed plaintext.
        let is_encrypted = match engine.read_workspace_security_mode(workspace_id) {
            Ok(WorkspaceSecurityMode::Plaintext) => false,
            Ok(WorkspaceSecurityMode::Encrypted { .. }) => true,
            Ok(WorkspaceSecurityMode::Unknown) | Err(_) => return None,
        };
        if is_encrypted {
            let signed_in = backend
                .control_plane()
                .authenticated_user_id()
                .ok()
                .flatten()
                .map(|u| u.0);
            if signed_in.as_deref() != Some(user_id.as_str()) {
                return None;
            }
        }

        let raw_usage = payload.get("usage").and_then(Value::as_object)?;
        let raw_model_usage = payload.get("modelUsage").and_then(Value::as_object)?;
        if raw_model_usage.is_empty() {
            return None;
        }

        let mut priced_model_usage = Map::new();
        for (model, val) in raw_model_usage {
            if let Some(obj) = val.as_object() {
                priced_model_usage.insert(model.clone(), persisted_counters(obj, false));
            }
        }
        if priced_model_usage.is_empty() {
            return None;
        }
        calculate_model_usage_prices(&mut priced_model_usage, &cli_type);
        let usage = persisted_counters(raw_usage, true);
        let effective_acp_sid = non_empty_str(payload.get("sessionId")).unwrap_or(acp_session_id);
        let report = SessionUsageReport {
            workspace_id: workspace_id.0.clone(),
            session_id: session_id.to_owned(),
            acp_session_id: effective_acp_sid.to_owned(),
            user_id: user_id.clone(),
            machine_id: machine_id.to_owned(),
            cli_type,
            usage,
            model_usage: priced_model_usage,
        };
        let pending_key = format!(
            "{}:{}:{}:{}",
            report.workspace_id, report.session_id, report.acp_session_id, report.user_id
        );
        let mut st = self.state.lock();
        st.cloud_pending
            .entry(pending_key.clone())
            .or_default()
            .staged = Some(report);
        let list = st
            .session_cloud_keys
            .entry((workspace_id.0.clone(), session_id.to_owned()))
            .or_default();
        if !list.contains(&pending_key) {
            list.push(pending_key.clone());
        }
        Some(pending_key)
    }

    /// Spawns a tracked background send for one pending key unless one is already
    /// in flight for that key. Never blocks the caller or other sessions.
    pub(crate) fn spawn_cloud_flush_key(
        self: &Arc<Self>,
        backend: Option<&Arc<dyn BackendPort>>,
        workspace_id: &WorkspaceId,
        session_id: &str,
        key: String,
    ) {
        let Some(backend_arc) = backend.filter(|b| b.usage_reporting().is_some()) else {
            return;
        };
        {
            let mut st = self.state.lock();
            if !st.cloud_pending.contains_key(&key) || !st.in_flight_cloud_keys.insert(key.clone())
            {
                return;
            }
        }
        let this = Arc::clone(self);
        let backend_owned = Arc::clone(backend_arc);
        let ws_key = workspace_id.0.clone();
        let sid_owned = session_id.to_owned();
        drop(tokio::spawn(async move {
            this.drain_cloud_key(&backend_owned, &ws_key, &sid_owned, &key)
                .await;
        }));
    }

    /// Retries any unacknowledged or staged cloud usage reports for `workspace_id`
    /// (called when Streams transitions back online). Keys already in flight are skipped
    /// so no report is ever double-sent concurrently.
    pub(crate) fn flush_workspace_pending(
        self: &Arc<Self>,
        backend: Option<&Arc<dyn BackendPort>>,
        workspace_id: &WorkspaceId,
    ) {
        if !backend.is_some_and(|b| b.usage_reporting().is_some()) {
            return;
        }
        let pending: Vec<(String, String)> = {
            let st = self.state.lock();
            st.session_cloud_keys
                .iter()
                .filter(|((ws, _), _)| ws == &workspace_id.0)
                .flat_map(|((_, sid), keys)| {
                    keys.iter()
                        .filter(|k| {
                            st.cloud_pending.contains_key(*k)
                                && !st.in_flight_cloud_keys.contains(*k)
                        })
                        .map(|k| (sid.clone(), k.clone()))
                })
                .collect()
        };
        for (sid, key) in pending {
            self.spawn_cloud_flush_key(backend, workspace_id, &sid, key);
        }
    }

    /// Best-effort bounded flush of all pending cloud usage reports during daemon shutdown.
    /// Claims keys via `in_flight_cloud_keys` to avoid concurrent duplicate sends.
    pub(crate) async fn flush_all_pending_bounded(
        self: &Arc<Self>,
        backend: Option<&Arc<dyn BackendPort>>,
        budget: std::time::Duration,
    ) {
        let Some(backend_arc) = backend.filter(|b| b.usage_reporting().is_some()) else {
            return;
        };
        let claimed: Vec<(String, String, String)> = {
            let mut st = self.state.lock();
            let mut out = Vec::new();
            let pairs: Vec<(String, String, String)> = st
                .session_cloud_keys
                .iter()
                .flat_map(|((ws, sid), keys)| {
                    keys.iter().map(|k| (ws.clone(), sid.clone(), k.clone()))
                })
                .collect();
            for (ws, sid, key) in pairs {
                if st.cloud_pending.contains_key(&key)
                    && st.in_flight_cloud_keys.insert(key.clone())
                {
                    out.push((ws, sid, key));
                }
            }
            out
        };
        if claimed.is_empty() {
            return;
        }
        let futs = claimed.into_iter().map(|(ws, sid, key)| {
            let this = Arc::clone(self);
            let backend_owned = Arc::clone(backend_arc);
            async move {
                this.drain_cloud_key(&backend_owned, &ws, &sid, &key).await;
            }
        });
        if tokio::time::timeout(budget, futures_util::future::join_all(futs))
            .await
            .is_err()
        {
            lody_telemetry::tracing::debug!("session_usage.shutdown_flush_timed_out");
        }
    }

    async fn drain_cloud_key(
        &self,
        backend_arc: &Arc<dyn BackendPort>,
        workspace_id: &str,
        session_id: &str,
        key: &str,
    ) {
        loop {
            let next_payload = {
                let mut st = self.state.lock();
                let Some(entry) = st.cloud_pending.get_mut(key) else {
                    break;
                };
                if entry.unacknowledged.is_none() {
                    entry.unacknowledged = entry.staged.take();
                }
                match &entry.unacknowledged {
                    Some(r) => r.clone(),
                    None => {
                        st.cloud_pending.remove(key);
                        break;
                    }
                }
            };
            let b_send = Arc::clone(backend_arc);
            let payload_send = next_payload.clone();
            let res = tokio::task::spawn_blocking(move || {
                b_send
                    .usage_reporting()
                    .ok_or_else(|| PortError::capability_unavailable("usage_reporting"))?
                    .upsert_session_usage(&payload_send)
            })
            .await
            .unwrap_or_else(|e| Err(PortError::new(PortErrorKind::Internal, e.to_string())));
            match res {
                Ok(true) => {
                    let mut st = self.state.lock();
                    if let Some(entry) = st.cloud_pending.get_mut(key) {
                        entry.unacknowledged = None;
                        if entry.staged.is_none() {
                            st.cloud_pending.remove(key);
                            break;
                        }
                    } else {
                        break;
                    }
                }
                Ok(false) | Err(_) => {
                    lody_telemetry::tracing::debug!(
                        session_id = %session_id,
                        key = %key,
                        "session_usage.cloud_flush_failed"
                    );
                    break;
                }
            }
        }
        let mut st = self.state.lock();
        st.in_flight_cloud_keys.remove(key);
        let sk = (workspace_id.to_owned(), session_id.to_owned());
        if let Some(mut list) = st.session_cloud_keys.remove(&sk) {
            list.retain(|k| st.cloud_pending.contains_key(k));
            if !list.is_empty() {
                st.session_cloud_keys.insert(sk, list);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn flush_session(
        self: &Arc<Self>,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        push_sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
        backend: Option<&Arc<dyn BackendPort>>,
        clock: &Arc<dyn ClockPort>,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
    ) {
        // Wait for any already-started local staging tasks so the last usage update
        // of the turn is visible before we persist locally and kick off background sends.
        self.await_staging(workspace_id, session_id).await;

        let now_ms = clock.now_epoch_ms().as_u64();
        if let Some(cw) = self.take_buffered_context_window(workspace_id, session_id, now_ms) {
            let this = Arc::clone(self);
            let dp = Arc::clone(data_plane);
            let ps = Arc::clone(push_sink);
            let ws = workspace_id.clone();
            let sid = session_id.to_owned();
            drop(
                tokio::task::spawn_blocking(move || {
                    this.persist_context_window_usage_inner(&dp, &ps, &ws, &sid, &cw)
                })
                .await,
            );
        }
        // Flush any remaining turn tokens for this session before settling.
        let dp_t = Arc::clone(data_plane);
        let ps_t = Arc::clone(push_sink);
        let ws_t = workspace_id.clone();
        let sid_t = session_id.to_owned();
        let to_flush = self.take_all_turn_tokens(workspace_id, session_id);
        if !to_flush.is_empty() {
            let failed = tokio::task::spawn_blocking(move || {
                flush_turn_tokens_blocking(&dp_t, &ps_t, &ws_t, &sid_t, is_roost, to_flush)
            })
            .await
            .unwrap_or_default();
            if !failed.is_empty() {
                self.restore_turn_tokens(workspace_id, session_id, failed);
            }
        }

        // Dispatch cloud sends in the background per pending key; never wait for them.
        let keys = self
            .state
            .lock()
            .session_cloud_keys
            .get(&(workspace_id.0.clone(), session_id.to_owned()))
            .cloned()
            .unwrap_or_default();
        for key in keys {
            self.spawn_cloud_flush_key(backend, workspace_id, session_id, key);
        }
    }

    fn persist_context_window_usage_inner(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        push_sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
        workspace_id: &WorkspaceId,
        session_id: &str,
        usage: &ContextWindowUsage,
    ) -> bool {
        self.persist_context_window_usage(data_plane, push_sink, workspace_id, session_id, usage)
    }

    fn take_all_turn_tokens(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Vec<(String, TurnUsageDelta)> {
        let mut st = self.state.lock();
        let keys: Vec<(String, String, String)> = st
            .turn_tokens
            .keys()
            .filter(|(ws, sid, _)| ws == &workspace_id.0 && sid == session_id)
            .cloned()
            .collect();
        keys.into_iter()
            .filter_map(|k| st.turn_tokens.remove(&k).map(|d| (k.2, d)))
            .collect()
    }

    fn restore_turn_tokens(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        failed: Vec<(String, TurnUsageDelta)>,
    ) {
        let mut st = self.state.lock();
        for (aid, delta) in failed {
            let key = (workspace_id.0.clone(), session_id.to_owned(), aid);
            if let Some(existing) = st.turn_tokens.get_mut(&key) {
                existing.merge(&delta);
            } else {
                st.turn_tokens.insert(key, delta);
            }
        }
    }
}

fn flush_turn_tokens_blocking(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    push_sink: &Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    items: Vec<(String, TurnUsageDelta)>,
) -> Vec<(String, TurnUsageDelta)> {
    let mut failed = Vec::new();
    for (aid, delta) in items {
        let mutation = LoroSessionDocMutation::AddAssistantTokenUsage {
            assistant_id: aid.clone(),
            add: delta.to_json(),
        };
        match data_plane.mutate_loro_session_doc(workspace_id, session_id, is_roost, &mutation) {
            Ok(_) => {
                if let Some(sink) = push_sink.read().clone() {
                    sink.notify_room_updated(
                        &workspace_id.0,
                        DataPlaneRoom::Doc {
                            doc_id: format!("session-{session_id}"),
                        },
                    );
                }
            }
            Err(_) => failed.push((aid, delta)),
        }
    }
    failed
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendProfile, CapabilitySet,
        ControlPlanePort, DataPlaneDelta, DataPlaneSyncResult, MachineAccessCheck,
        MachineAccessDecision, PortResult, ProfileId, SessionId, SessionMetaSnapshot,
        UsageReportingPort, UserId, VirtualClock, WellKnownDiscoveryDocument,
    };
    use std::sync::atomic::{AtomicBool, Ordering};

    struct MockUsageDataPlane {
        metas: Mutex<HashMap<(String, String), Map<String, Value>>>,
        history: Mutex<Vec<Value>>,
        meta_writes: Mutex<Vec<BTreeMap<String, Value>>>,
        mutations: Mutex<Vec<LoroSessionDocMutation>>,
        fail_meta_write: AtomicBool,
    }

    impl Default for MockUsageDataPlane {
        fn default() -> Self {
            Self {
                metas: Mutex::new(HashMap::new()),
                history: Mutex::new(Vec::new()),
                meta_writes: Mutex::new(Vec::new()),
                mutations: Mutex::new(Vec::new()),
                fail_meta_write: AtomicBool::new(false),
            }
        }
    }

    impl DataPlaneSyncPort for MockUsageDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn read_session_meta_fields_map(
            &self,
            ws: &WorkspaceId,
            sid: &str,
        ) -> PortResult<Option<Map<String, Value>>> {
            Ok(self
                .metas
                .lock()
                .get(&(ws.0.clone(), sid.to_owned()))
                .cloned())
        }
        fn update_loro_session_meta_fields(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            fields: &BTreeMap<String, Value>,
        ) -> PortResult<()> {
            if self.fail_meta_write.load(Ordering::SeqCst) {
                return Err(PortError::new(PortErrorKind::Unavailable, "write failed"));
            }
            self.meta_writes.lock().push(fields.clone());
            let mut guard = self.metas.lock();
            let entry = guard.entry((ws.0.clone(), sid.to_owned())).or_default();
            for (k, v) in fields {
                entry.insert(k.clone(), v.clone());
            }
            Ok(())
        }
        fn read_session_doc_snapshot_fields(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<lody_ports::SessionDocReadSnapshot>> {
            Ok(Some(lody_ports::SessionDocReadSnapshot {
                history: self.history.lock().clone(),
                queued_count: 0,
            }))
        }
        fn mutate_loro_session_doc(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: bool,
            mutation: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            self.mutations.lock().push(mutation.clone());
            Ok(Some("ok".to_owned()))
        }
    }

    struct MockEngine(WorkspaceSecurityMode);
    impl EnginePort for MockEngine {
        fn is_connected(&self) -> bool {
            false
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(self.0.clone())
        }
        fn read_session_meta(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(None)
        }
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn promote_next_queued_draft(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<lody_ports::QueuedDraftItem>> {
            Ok(None)
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
        fn install_workspace_epoch_keys(
            &self,
            _: &WorkspaceId,
            _: &[lody_ports::EpochKeyMaterial],
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct MockBackend {
        profile: BackendProfile,
        signed_in_user: Option<UserId>,
        sent: Mutex<Vec<SessionUsageReport>>,
        fail_next: AtomicBool,
    }

    impl MockBackend {
        fn new(signed_in_user: Option<&str>) -> Self {
            Self {
                profile: BackendProfile {
                    profile_id: ProfileId("test".to_owned()),
                    server_origin: "http://127.0.0.1".to_owned(),
                    discovery: WellKnownDiscoveryDocument {
                        schema_version: 1,
                        instance_id: "test".to_owned(),
                        control_api_url: "http://127.0.0.1".to_owned(),
                        auth_issuer_url: "http://127.0.0.1".to_owned(),
                        site_origin: None,
                        auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                        streams_sync_url: None,
                        blob_service_url: None,
                        artifact_mirror_url: None,
                        preview_tunnel_url: None,
                        iroh_relays: None,
                        capabilities: CapabilitySet::default(),
                    },
                    network: BackendNetworkPolicy::default(),
                },
                signed_in_user: signed_in_user.map(|s| UserId(s.to_owned())),
                sent: Mutex::new(Vec::new()),
                fail_next: AtomicBool::new(false),
            }
        }
    }

    impl ControlPlanePort for MockBackend {
        fn register_machine(&self, _: &WorkspaceId, _: &lody_ports::MachineId) -> PortResult<()> {
            Ok(())
        }
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn mint_streams_sync_token(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<lody_ports::StreamsSyncToken> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &lody_ports::MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(false)
        }
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(self.signed_in_user.clone())
        }
    }

    impl UsageReportingPort for MockBackend {
        fn upsert_session_usage(&self, report: &SessionUsageReport) -> PortResult<bool> {
            if self.fail_next.swap(false, Ordering::SeqCst) {
                return Err(PortError::new(PortErrorKind::Unavailable, "offline"));
            }
            self.sent.lock().push(report.clone());
            Ok(true)
        }
    }

    impl BackendPort for MockBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
        fn usage_reporting(&self) -> Option<&dyn UsageReportingPort> {
            Some(self)
        }
    }

    #[tokio::test]
    async fn context_window_throttle_delta_gate_flush_and_failure_rollback() {
        let coord = SessionUsageCoordinator::new();
        let ws = WorkspaceId("ws-1".to_owned());
        let dp = Arc::new(MockUsageDataPlane::default());
        let dp_dyn: Arc<dyn DataPlaneSyncPort> = dp.clone();
        let ps: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>> = Arc::new(RwLock::new(None));

        // Invalid values rejected.
        assert!(
            coord
                .enqueue_context_window_usage(&ws, "s-1", f64::NAN, 100.0, 1_000)
                .is_none()
        );
        assert!(
            coord
                .enqueue_context_window_usage(&ws, "s-1", 100_000.0, -1.0, 1_000)
                .is_none()
        );

        // First valid update publishes immediately.
        let first = coord
            .enqueue_context_window_usage(&ws, "s-1", 200_000.0, 10_000.0, 1_000)
            .expect("first publishes immediately");
        assert!(coord.persist_context_window_usage(&dp_dyn, &ps, &ws, "s-1", &first));
        assert_eq!(dp.meta_writes.lock().len(), 1);

        // Within 10s window: buffered, not emitted.
        assert!(
            coord
                .enqueue_context_window_usage(&ws, "s-1", 200_000.0, 15_000.0, 5_000)
                .is_none()
        );

        // After 10s, small delta (< max(1024, 1% = 2000)) stays buffered.
        assert!(
            coord
                .enqueue_context_window_usage(&ws, "s-1", 200_000.0, 11_000.0, 12_000)
                .is_none()
        );

        // Exact boundary flush writes the buffered value even if under delta gate.
        let flushed = coord
            .take_buffered_context_window(&ws, "s-1", 12_500)
            .expect("buffered value flushed");
        assert_eq!(flushed.used, 11_000.0);
        assert!(coord.persist_context_window_usage(&dp_dyn, &ps, &ws, "s-1", &flushed));
        assert_eq!(dp.meta_writes.lock().len(), 2);

        // Unchanged meta skips DB write.
        assert!(coord.persist_context_window_usage(&dp_dyn, &ps, &ws, "s-1", &flushed));
        assert_eq!(dp.meta_writes.lock().len(), 2);

        // Write failure clears last_queued so the next update publishes immediately.
        dp.fail_meta_write.store(true, Ordering::SeqCst);
        let next = coord
            .enqueue_context_window_usage(&ws, "s-1", 200_000.0, 20_000.0, 25_000)
            .expect("large delta after 10s");
        assert!(!coord.persist_context_window_usage(&dp_dyn, &ps, &ws, "s-1", &next));
        dp.fail_meta_write.store(false, Ordering::SeqCst);
        assert!(
            coord
                .enqueue_context_window_usage(&ws, "s-1", 200_000.0, 20_000.0, 25_100)
                .is_some()
        );
    }

    #[test]
    fn turn_token_usage_uses_delta_only_and_accumulates_with_cost_poisoning() {
        // Cumulative-only payload contributes nothing.
        let cumulative_only = json!({ "usage": { "inputTokens": 500, "outputTokens": 100 } });
        assert!(turn_token_usage_from_update(&cumulative_only).is_none());

        let coord = SessionUsageCoordinator::new();
        let ws = WorkspaceId("ws-1".to_owned());
        let dp = Arc::new(MockUsageDataPlane::default());
        let dp_dyn: Arc<dyn DataPlaneSyncPort> = dp.clone();
        let ps: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>> = Arc::new(RwLock::new(None));

        // First delta has known cost; second has missing cost -> poisons to null.
        assert!(coord.record_turn_delta(
            &ws,
            "s-1",
            "a-1",
            &json!({ "delta": { "usage": { "inputTokens": 10, "outputTokens": 5, "costUSD": 0.01 } } })
        ));
        assert!(coord.record_turn_delta(
            &ws,
            "s-1",
            "a-1",
            &json!({ "delta": { "usage": { "inputTokens": 20, "outputTokens": 10 } } })
        ));
        coord.flush_turn_tokens(&dp_dyn, &ps, &ws, "s-1", false, Some("a-1"));
        let muts = dp.mutations.lock();
        assert_eq!(muts.len(), 1);
        match &muts[0] {
            LoroSessionDocMutation::AddAssistantTokenUsage { assistant_id, add } => {
                assert_eq!(assistant_id, "a-1");
                assert_eq!(add["inputTokens"], json!(30));
                assert_eq!(add["outputTokens"], json!(15));
                assert_eq!(add["costUSD"], Value::Null);
            }
            other => panic!("unexpected mutation: {other:?}"),
        }
    }

    #[tokio::test]
    async fn cloud_usage_respects_e2ee_user_gate_prices_codex_and_retries_unacknowledged() {
        let coord = Arc::new(SessionUsageCoordinator::new());
        let ws = WorkspaceId("ws-e2ee".to_owned());
        let dp = Arc::new(MockUsageDataPlane::default());
        dp.metas.lock().insert(
            (ws.0.clone(), "s-1".to_owned()),
            json!({ "cliType": "builtin", "agentType": "codex" })
                .as_object()
                .unwrap()
                .clone(),
        );
        let dp_dyn: Arc<dyn DataPlaneSyncPort> = dp.clone();
        let engine: Arc<dyn EnginePort> = Arc::new(MockEngine(WorkspaceSecurityMode::Encrypted {
            genesis_hash: "0xabc".to_owned(),
        }));
        let backend = Arc::new(MockBackend::new(Some("u-self")));
        let backend_dyn: Arc<Arc<dyn BackendPort>> =
            Arc::new(backend.clone() as Arc<dyn BackendPort>);

        // Other user in encrypted workspace is skipped.
        *dp.history.lock() = vec![json!({ "role": "assistant", "userId": "u-other" })];
        assert!(
            coord
                .stage_cloud_usage_update(
                    &dp_dyn,
                    &engine,
                    Some(backend_dyn.as_ref()),
                    "m-1",
                    &ws,
                    "s-1",
                    "acp-1",
                    false,
                    &json!({
                        "usage": { "inputTokens": 100, "outputTokens": 50, "cacheReadInputTokens": 0 },
                        "modelUsage": { "gpt-5.3-codex": { "inputTokens": 100, "outputTokens": 50, "cacheReadInputTokens": 0 } }
                    }),
                )
                .is_none()
        );

        // Same user succeeds; codex price is computed and unknown fields stripped.
        *dp.history.lock() = vec![json!({ "role": "assistant", "userId": "u-self" })];
        assert!(
            coord
                .stage_cloud_usage_update(
                    &dp_dyn,
                    &engine,
                    Some(backend_dyn.as_ref()),
                    "m-1",
                    &ws,
                    "s-1",
                    "acp-1",
                    false,
                    &json!({
                        "usage": { "inputTokens": 1000, "outputTokens": 100, "cacheReadInputTokens": 0, "extraIgnored": 99 },
                        "modelUsage": { "gpt-5.3-codex/high": { "inputTokens": 1000, "outputTokens": 100, "cacheReadInputTokens": 0, "extraIgnored": 99 } }
                    }),
                )
                .is_some()
        );
        // Fail first flush -> retained as unacknowledged; newer update stages separately.
        backend.fail_next.store(true, Ordering::SeqCst);
        let key = format!("{}:{}:{}:{}", ws.0, "s-1", "acp-1", "u-self");
        coord
            .drain_cloud_key(backend_dyn.as_ref(), &ws.0, "s-1", &key)
            .await;
        assert!(backend.sent.lock().is_empty());

        assert!(
            coord
                .stage_cloud_usage_update(
                    &dp_dyn,
                    &engine,
                    Some(backend_dyn.as_ref()),
                    "m-1",
                    &ws,
                    "s-1",
                    "acp-1",
                    false,
                    &json!({
                        "usage": { "inputTokens": 2000, "outputTokens": 200, "cacheReadInputTokens": 0 },
                        "modelUsage": { "gpt-5.3-codex": { "inputTokens": 2000, "outputTokens": 200, "cacheReadInputTokens": 0 } }
                    }),
                )
                .is_some()
        );
        coord
            .drain_cloud_key(backend_dyn.as_ref(), &ws.0, "s-1", &key)
            .await;
        let sent = backend.sent.lock();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0].usage["inputTokens"], json!(1000));
        assert!(sent[0].usage.get("extraIgnored").is_none());
        let expected_cost = 1000.0 * 1.75e-6 + 100.0 * 1.4e-5;
        let got_cost = sent[0].model_usage["gpt-5.3-codex/high"]["costUSD"]
            .as_f64()
            .expect("computed codex price");
        assert!((got_cost - expected_cost).abs() < 1e-12);
        assert_eq!(sent[1].usage["inputTokens"], json!(2000));
    }

    #[tokio::test]
    async fn flush_returns_while_cloud_send_blocks_and_waits_for_inflight_staging() {
        use tokio::sync::watch;

        struct BlockingBackend {
            profile: BackendProfile,
            entered_tx: watch::Sender<bool>,
            done_tx: watch::Sender<bool>,
            release_rx: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
            sent: Mutex<Vec<SessionUsageReport>>,
        }

        impl ControlPlanePort for BlockingBackend {
            fn register_machine(
                &self,
                _: &WorkspaceId,
                _: &lody_ports::MachineId,
            ) -> PortResult<()> {
                Ok(())
            }
            fn verify_machine_access(
                &self,
                _: &MachineAccessCheck,
            ) -> PortResult<MachineAccessDecision> {
                Ok(MachineAccessDecision::Allowed)
            }
            fn mint_streams_sync_token(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<lody_ports::StreamsSyncToken> {
                Err(PortError::new(PortErrorKind::Unavailable, "unused"))
            }
            fn verify_session_history_read(
                &self,
                _: &WorkspaceId,
                _: &lody_ports::MachineId,
                _: &SessionId,
                _: &str,
            ) -> PortResult<bool> {
                Ok(false)
            }
        }

        impl UsageReportingPort for BlockingBackend {
            fn upsert_session_usage(&self, report: &SessionUsageReport) -> PortResult<bool> {
                self.entered_tx.send(true).expect("entered");
                if let Some(rx) = self.release_rx.lock().take() {
                    rx.recv().expect("release");
                }
                self.sent.lock().push(report.clone());
                self.done_tx.send(true).expect("done");
                Ok(true)
            }
        }

        impl BackendPort for BlockingBackend {
            fn profile(&self) -> &BackendProfile {
                &self.profile
            }
            fn control_plane(&self) -> &dyn ControlPlanePort {
                self
            }
            fn usage_reporting(&self) -> Option<&dyn UsageReportingPort> {
                Some(self)
            }
        }

        struct FailingModeEngine;
        impl EnginePort for FailingModeEngine {
            fn is_connected(&self) -> bool {
                false
            }
            fn read_workspace_security_mode(
                &self,
                _: &WorkspaceId,
            ) -> PortResult<WorkspaceSecurityMode> {
                Err(PortError::new(PortErrorKind::Unavailable, "mode unknown"))
            }
            fn read_session_meta(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
            ) -> PortResult<Option<SessionMetaSnapshot>> {
                Ok(None)
            }
            fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
                Ok(())
            }
            fn promote_next_queued_draft(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
            ) -> PortResult<Option<lody_ports::QueuedDraftItem>> {
                Ok(None)
            }
            fn set_message_queue_paused(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
                _: bool,
            ) -> PortResult<()> {
                Ok(())
            }
            fn install_workspace_epoch_keys(
                &self,
                _: &WorkspaceId,
                _: &[lody_ports::EpochKeyMaterial],
            ) -> PortResult<()> {
                Ok(())
            }
        }

        let coord = Arc::new(SessionUsageCoordinator::new());
        let ws = WorkspaceId("ws-plain".to_owned());
        let dp = Arc::new(MockUsageDataPlane::default());
        dp.metas.lock().insert(
            (ws.0.clone(), "s-1".to_owned()),
            json!({ "cliType": "builtin", "agentType": "claude", "userId": "user-1" })
                .as_object()
                .unwrap()
                .clone(),
        );
        *dp.history.lock() = vec![json!({ "role": "assistant", "userId": "user-1" })];
        *dp.history.lock() = vec![json!({ "role": "assistant", "userId": "u-1" })];
        let dp_dyn: Arc<dyn DataPlaneSyncPort> = dp.clone();
        let ps: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>> = Arc::new(RwLock::new(None));
        let (entered_tx, mut entered_rx) = watch::channel(false);
        let (done_tx, mut done_rx) = watch::channel(false);
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let blocking = Arc::new(BlockingBackend {
            profile: MockBackend::new(Some("u-1")).profile,
            entered_tx,
            done_tx,
            release_rx: Mutex::new(Some(release_rx)),
            sent: Mutex::new(Vec::new()),
        });
        let backend_dyn: Arc<dyn BackendPort> = blocking.clone();
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));

        // Security-mode error fails closed and skips reporting.
        let fail_engine: Arc<dyn EnginePort> = Arc::new(FailingModeEngine);
        assert!(
            coord
                .stage_cloud_usage_update(
                    &dp_dyn,
                    &fail_engine,
                    Some(&backend_dyn),
                    "m-1",
                    &ws,
                    "s-1",
                    "acp-1",
                    false,
                    &json!({
                        "usage": { "inputTokens": 10, "outputTokens": 5, "cacheReadInputTokens": 0 },
                        "modelUsage": { "claude": { "inputTokens": 10, "outputTokens": 5, "cacheReadInputTokens": 0 } }
                    }),
                )
                .is_none()
        );

        // Stage behind an explicit barrier, mimicking an update arriving right before turn end.
        let (stage_go_tx, stage_go_rx) = std::sync::mpsc::channel();
        let engine_ok: Arc<dyn EnginePort> = Arc::new(MockEngine(WorkspaceSecurityMode::Plaintext));
        let c_s = Arc::clone(&coord);
        let dp_s = Arc::clone(&dp_dyn);
        let b_s = Arc::clone(&backend_dyn);
        let ws_s = ws.clone();
        let stage_handle = tokio::task::spawn_blocking(move || {
            stage_go_rx.recv().expect("stage_go");
            drop(c_s.stage_cloud_usage_update(
                &dp_s,
                &engine_ok,
                Some(&b_s),
                "m-1",
                &ws_s,
                "s-1",
                "acp-1",
                false,
                &json!({
                    "usage": { "inputTokens": 77, "outputTokens": 33, "cacheReadInputTokens": 0 },
                    "modelUsage": { "claude": { "inputTokens": 77, "outputTokens": 33, "cacheReadInputTokens": 0 } }
                }),
            ));
        });
        coord.track_staging(&ws, "s-1", stage_handle);

        let c_f = Arc::clone(&coord);
        let dp_f = Arc::clone(&dp_dyn);
        let ps_f = Arc::clone(&ps);
        let b_f = Arc::clone(&backend_dyn);
        let clk_f = Arc::clone(&clock);
        let ws_f = ws.clone();
        let flush_task = tokio::spawn(async move {
            c_f.flush_session(&dp_f, &ps_f, Some(&b_f), &clk_f, &ws_f, "s-1", false)
                .await;
        });

        stage_go_tx.send(()).expect("stage_go");
        // flush_session finishes while the blocking backend call is still pending.
        flush_task.await.unwrap();
        drop(entered_rx.wait_for(|v| *v).await);
        assert!(blocking.sent.lock().is_empty());

        // Release the backend call: the update is delivered with no second turn.
        release_tx.send(()).expect("release");
        drop(done_rx.wait_for(|v| *v).await);
        assert_eq!(blocking.sent.lock().len(), 1);
        assert_eq!(blocking.sent.lock()[0].usage["inputTokens"], json!(77));
    }

    #[tokio::test]
    async fn flush_workspace_pending_retries_unsent_usage_on_reconnect_without_double_counting() {
        let ws = WorkspaceId("ws-online".to_string());
        let dp = Arc::new(MockUsageDataPlane::default());
        dp.metas.lock().insert(
            (ws.0.clone(), "s-1".to_owned()),
            json!({ "cliType": "builtin", "agentType": "claude", "userId": "user-1" })
                .as_object()
                .unwrap()
                .clone(),
        );
        *dp.history.lock() = vec![json!({ "role": "assistant", "userId": "user-1" })];
        let dp_dyn: Arc<dyn DataPlaneSyncPort> = dp;
        let engine: Arc<dyn EnginePort> = Arc::new(MockEngine(WorkspaceSecurityMode::Plaintext));
        let backend = Arc::new(MockBackend::new(Some("user-1")));
        let backend_dyn: Arc<dyn BackendPort> = Arc::clone(&backend) as Arc<dyn BackendPort>;
        let coord = Arc::new(SessionUsageCoordinator::new());

        // Offline: first attempt fails, keeping the report queued.
        backend
            .fail_next
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let key = coord
            .stage_cloud_usage_update(
                &dp_dyn,
                &engine,
                Some(&backend_dyn),
                "m-1",
                &ws,
                "s-1",
                "acp-1",
                false,
                &json!({
                    "usage": { "inputTokens": 42, "outputTokens": 12, "cacheReadInputTokens": 0 },
                    "modelUsage": { "claude": { "inputTokens": 42, "outputTokens": 12, "cacheReadInputTokens": 0 } }
                }),
            )
            .expect("staged");
        coord.spawn_cloud_flush_key(Some(&backend_dyn), &ws, "s-1", key);
        // Wait for the failed attempt to finish and clear in_flight_cloud_keys.
        tokio::task::yield_now().await;
        for _ in 0..50 {
            if coord.state.lock().in_flight_cloud_keys.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(backend.sent.lock().is_empty());
        assert_eq!(coord.state.lock().cloud_pending.len(), 1);

        // Streams comes back online -> flush_workspace_pending delivers exactly once.
        coord.flush_workspace_pending(Some(&backend_dyn), &ws);
        for _ in 0..50 {
            if coord.state.lock().cloud_pending.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(backend.sent.lock().len(), 1);
        assert_eq!(backend.sent.lock()[0].usage["inputTokens"], json!(42));

        // Second reconnect flush sends nothing (no double counting).
        coord.flush_workspace_pending(Some(&backend_dyn), &ws);
        tokio::task::yield_now().await;
        assert_eq!(backend.sent.lock().len(), 1);
    }

    #[tokio::test]
    async fn flush_all_pending_bounded_drains_on_shutdown_and_respects_budget() {
        let ws = WorkspaceId("ws-shutdown".to_string());
        let dp = Arc::new(MockUsageDataPlane::default());
        dp.metas.lock().insert(
            (ws.0.clone(), "s-1".to_owned()),
            json!({ "cliType": "builtin", "agentType": "claude", "userId": "user-1" })
                .as_object()
                .unwrap()
                .clone(),
        );
        *dp.history.lock() = vec![json!({ "role": "assistant", "userId": "user-1" })];
        let dp_dyn: Arc<dyn DataPlaneSyncPort> = dp;
        let engine: Arc<dyn EnginePort> = Arc::new(MockEngine(WorkspaceSecurityMode::Plaintext));
        let backend = Arc::new(MockBackend::new(Some("user-1")));
        let backend_dyn: Arc<dyn BackendPort> = Arc::clone(&backend) as Arc<dyn BackendPort>;
        let coord = Arc::new(SessionUsageCoordinator::new());

        let _key = coord
            .stage_cloud_usage_update(
                &dp_dyn,
                &engine,
                Some(&backend_dyn),
                "m-1",
                &ws,
                "s-1",
                "acp-1",
                false,
                &json!({
                    "usage": { "inputTokens": 99, "outputTokens": 11, "cacheReadInputTokens": 0 },
                    "modelUsage": { "claude": { "inputTokens": 99, "outputTokens": 11, "cacheReadInputTokens": 0 } }
                }),
            )
            .expect("staged");

        coord
            .flush_all_pending_bounded(Some(&backend_dyn), std::time::Duration::from_secs(2))
            .await;
        assert_eq!(backend.sent.lock().len(), 1);
        assert_eq!(backend.sent.lock()[0].usage["inputTokens"], json!(99));
        assert!(coord.state.lock().cloud_pending.is_empty());
    }
}
