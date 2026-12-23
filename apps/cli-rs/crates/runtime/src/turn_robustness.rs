//! Turn robustness parity helpers matching TypeScript `apps/cli/src/lib/message-handler.ts`,
//! `apps/cli/src/session/session-start-stage.ts`, and
//! `apps/cli/src/session/acp-error-classification.ts`:
//! - Rejected config options record a `configWarning` `agent_warning` notice and continue the turn.
//! - Quota-exhausted `chat_failed` notices map to `acp_quota_exhausted` with `resetAt` /
//!   `resetAtEpochSeconds` when present in error data or text (and never for other reasons).
//! - Session start retries ONLY on transient OS resource errors (`EAGAIN`, `EMFILE`, `ENFILE`,
//!   `ENOMEM`) with TS's 1 s / 3 s delays, stopping immediately on cancel or shutdown.

use crate::session_history_sink::LoroHistorySink;
use lody_ports::{AcpFailure, AcpSessionPort, LoroPendingUserTurn, PortError, PortResult};
use serde_json::{Map, Value, json};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// Delays before the second and third start attempts, matching TS
/// `SESSION_START_RETRY_DELAYS_MS` (`apps/cli/src/session/session-start-stage.ts:34`).
pub(crate) const SESSION_START_RETRY_DELAYS_MS: [u64; 2] = [1_000, 3_000];

/// Applies turn config options in dependency order, collecting rejected option keys instead
/// of aborting the turn. Matches TS `message-handler.ts:2338-2347`.
pub(crate) async fn apply_turn_config_options_with_warnings(
    port: &Arc<dyn AcpSessionPort>,
    turn: &LoroPendingUserTurn,
) -> Vec<String> {
    let port_for_cfg = Arc::clone(port);
    let model_opt = turn.model_id.clone();
    let mode_opt = turn.mode_id.clone();
    let extra_opts = turn.config_option_values.clone();
    tokio::task::spawn_blocking(move || {
        let mut rejected = Vec::new();
        let mut record_if_err = |key: &str, res: PortResult<()>| {
            if let Err(err) = res {
                lody_telemetry::tracing::debug!(
                    config_option = key,
                    error = %err,
                    "turn_robustness: agent rejected config option; continuing turn"
                );
                rejected.push(key.to_owned());
            }
        };

        let mut applied_preset = false;
        if let Some(preset) = extra_opts.get("agent_preset")
            && preset.as_str().is_some_and(|s| !s.trim().is_empty())
        {
            applied_preset = true;
            record_if_err(
                "agent_preset",
                port_for_cfg.set_config_option("agent_preset", preset),
            );
        }

        let mut applied_model = false;
        if let Some(model_id) = model_opt
            && !model_id.trim().is_empty()
        {
            applied_model = true;
            record_if_err(
                "model",
                port_for_cfg.set_config_option("model", &json!(model_id)),
            );
        } else if let Some(model_val) = extra_opts.get("model")
            && model_val.as_str().is_some_and(|s| !s.trim().is_empty())
        {
            applied_model = true;
            record_if_err("model", port_for_cfg.set_config_option("model", model_val));
        }

        let mut applied_mode = false;
        let mut applied_perm_mode = false;
        if let Some(mode_id) = mode_opt
            && !mode_id.trim().is_empty()
        {
            applied_mode = true;
            applied_perm_mode = true;
            record_if_err(
                "mode",
                port_for_cfg.set_config_option("mode", &json!(mode_id)),
            );
        } else if let Some(mode_val) = extra_opts.get("mode")
            && mode_val.as_str().is_some_and(|s| !s.trim().is_empty())
        {
            applied_mode = true;
            applied_perm_mode = true;
            record_if_err("mode", port_for_cfg.set_config_option("mode", mode_val));
        } else if let Some(perm_val) = extra_opts.get("permission_mode")
            && perm_val.as_str().is_some_and(|s| !s.trim().is_empty())
        {
            applied_perm_mode = true;
            record_if_err(
                "permission_mode",
                port_for_cfg.set_config_option("permission_mode", perm_val),
            );
        }

        for priority_key in ["ultracode", "fast_mode"] {
            if let Some(val) = extra_opts.get(priority_key) {
                let valid = val.is_boolean() || val.as_str().is_some_and(|s| !s.trim().is_empty());
                if valid {
                    record_if_err(
                        priority_key,
                        port_for_cfg.set_config_option(priority_key, val),
                    );
                }
            }
        }

        for (k, v) in extra_opts {
            if (k == "agent_preset" && applied_preset)
                || (k == "model" && applied_model)
                || (k == "mode" && applied_mode)
                || (k == "permission_mode" && applied_perm_mode)
                || k == "ultracode"
                || k == "fast_mode"
            {
                continue;
            }
            let valid = v.is_boolean() || v.as_str().is_some_and(|s| !s.trim().is_empty());
            if !valid {
                continue;
            }
            record_if_err(&k, port_for_cfg.set_config_option(&k, &v));
        }
        rejected
    })
    .await
    .unwrap_or_default()
}

pub(crate) fn format_config_warning_message(rejected_keys: &[String]) -> String {
    format!(
        "The agent rejected part of the requested run configuration ({}) and is using its own values instead. Reasoning effort and fast mode depend on the selected model.",
        rejected_keys.join(", ")
    )
}

/// Records one deduplicated `agent_warning` system notice (`source: "configWarning"`) when
/// the agent rejects any requested config options.
pub(crate) async fn record_config_warning_notice(
    sink: &LoroHistorySink,
    turn_id: &str,
    rejected_keys: &[String],
) {
    if rejected_keys.is_empty() {
        return;
    }
    let message = format_config_warning_message(rejected_keys);
    let dp = Arc::clone(&sink.data_plane);
    let ws = sink.workspace_id.clone();
    let sid = sink.session_id.clone();
    let is_roost = sink.is_roost;
    let msg_for_dedupe = message.clone();
    let already_exists = tokio::task::spawn_blocking(move || {
        let entries = if is_roost {
            dp.roost_read_raw_entries(&ws, &sid)
        } else {
            dp.read_loro_session_history_entries(&ws, &sid)
        };
        entries.ok().is_some_and(|list| {
            list.iter().any(|entry| {
                entry
                    .get("items")
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items.iter().any(|item| {
                            item.get("type").and_then(Value::as_str) == Some("system_notice")
                                && item.get("name").and_then(Value::as_str) == Some("agent_warning")
                                && item
                                    .get("meta")
                                    .and_then(|m| m.get("message"))
                                    .and_then(Value::as_str)
                                    == Some(msg_for_dedupe.as_str())
                        })
                    })
            })
        })
    })
    .await
    .unwrap_or(false);
    if already_exists {
        return;
    }
    let notice_id = format!("config-warning-{turn_id}");
    let entry = json!({
        "id": notice_id,
        "role": "system",
        "timestamp": sink.clock.now_iso_utc(),
        "fileDiff": [],
        "items": [{
            "type": "system_notice",
            "name": "agent_warning",
            "meta": {
                "message": message,
                "source": "configWarning",
            }
        }]
    });
    if !sink
        .upsert_system_notice_checked(notice_id, entry, None)
        .await
    {
        lody_telemetry::tracing::debug!("turn_robustness: configWarning notice write failed");
    }
}

fn read_positive_f64(obj: &Map<String, Value>, key: &str) -> Option<f64> {
    obj.get(key)
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
}

fn read_capacity_wait_meta(obj: &Map<String, Value>) -> Option<&Map<String, Value>> {
    if let Some(direct) = obj
        .get("sorbet.dev/capacityWait")
        .and_then(Value::as_object)
    {
        return Some(direct);
    }
    obj.values().find_map(|value| {
        value
            .as_object()?
            .get("sorbet.dev/capacityWait")?
            .as_object()
    })
}

fn extract_iso_utc_timestamp(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    for i in 0..bytes.len() {
        if i + 20 > bytes.len() {
            break;
        }
        if bytes[i].is_ascii_digit()
            && bytes[i + 4] == b'-'
            && bytes[i + 7] == b'-'
            && (bytes[i + 10] == b'T' || bytes[i + 10] == b' ')
        {
            let rest = &text[i..];
            let end = rest
                .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | ':' | '.' | '+')))
                .unwrap_or(rest.len());
            let candidate = &rest[..end];
            let normalized = if bytes[i + 10] == b' ' {
                candidate.replacen(' ', "T", 1)
            } else {
                candidate.to_owned()
            };
            if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&normalized) {
                return Some(
                    dt.with_timezone(&chrono::Utc)
                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                );
            }
        }
    }
    None
}

/// Extracts `(resetAt ISO-8601 UTC, optional resetAtEpochSeconds)` matching TS
/// `extractCapacityResetAt` (`acp-error-classification.ts:308-325`).
pub(crate) fn extract_failure_reset_at(
    message: &str,
    failure: Option<&AcpFailure>,
) -> Option<(String, Option<u64>)> {
    if let Some(AcpFailure::AgentRpc {
        data: Some(Value::Object(obj)),
        ..
    }) = failure
    {
        if let Some(sec) = read_positive_f64(obj, "resetAtEpochSeconds")
            .or_else(|| read_positive_f64(obj, "resetsAtEpochSeconds"))
        {
            let secs = sec as i64;
            let iso = chrono::DateTime::from_timestamp(secs, 0)
                .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))?;
            return Some((iso, u64::try_from(secs).ok()));
        }
        if let Some(resume_ms) =
            read_capacity_wait_meta(obj).and_then(|cw| read_positive_f64(cw, "resumeAtEpochMs"))
        {
            let ms = resume_ms as i64;
            let iso = chrono::DateTime::from_timestamp_millis(ms)
                .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))?;
            return Some((iso, u64::try_from(ms / 1_000).ok()));
        }
    }
    let iso = extract_iso_utc_timestamp(message)?;
    let epoch = chrono::DateTime::parse_from_rfc3339(&iso)
        .ok()
        .and_then(|dt| u64::try_from(dt.timestamp()).ok());
    Some((iso, epoch))
}

fn is_word_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn find_word_boundary(haystack: &str, needle: &str, from: usize) -> Option<(usize, usize)> {
    let bytes = haystack.as_bytes();
    let mut offset = from;
    while let Some(rel) = haystack[offset..].find(needle) {
        let start = offset + rel;
        let end = start + needle.len();
        let left_ok = start == 0 || !is_word_char(bytes[start - 1]);
        let right_ok = end == bytes.len() || !is_word_char(bytes[end]);
        if left_ok && right_ok {
            return Some((start, end));
        }
        offset = start + 1;
    }
    None
}

fn has_word_pair_within(lower: &str, firsts: &[&str], max_gap: usize, seconds: &[&str]) -> bool {
    for first in firsts {
        let mut search_from = 0;
        while let Some((_s, end)) = find_word_boundary(lower, first, search_from) {
            let window_end = lower.len().min(end + max_gap + 64);
            let tail = &lower[end..window_end];
            for second in seconds {
                if let Some((sec_start, _)) = find_word_boundary(tail, second, 0)
                    && sec_start <= max_gap
                {
                    return true;
                }
            }
            search_from = end;
        }
    }
    false
}

/// Matches TS `BILLING_EXHAUSTION_PATTERNS` (`acp-error-classification.ts:210-217`).
pub(crate) fn is_billing_exhausted(message: &str, failure: Option<&AcpFailure>) -> bool {
    if let Some(AcpFailure::AgentRpc {
        data: Some(Value::Object(obj)),
        ..
    }) = failure
        && obj
            .get("code")
            .and_then(Value::as_str)
            .is_some_and(|c| c.eq_ignore_ascii_case("billing_exhausted"))
    {
        return true;
    }
    let lower = message.to_ascii_lowercase();
    has_word_pair_within(
        &lower,
        &["402"],
        120,
        &[
            "payment", "billing", "balance", "credit", "credits", "deposit",
        ],
    ) || has_word_pair_within(
        &lower,
        &["payment", "billing", "balance", "credit", "credits"],
        120,
        &["402"],
    ) || has_word_pair_within(
        &lower,
        &["insufficient"],
        40,
        &["quota", "credit", "credits", "balance", "fund", "funds"],
    ) || has_word_pair_within(
        &lower,
        &["available balance", "current balance", "remaining balance"],
        120,
        &["insufficient"],
    ) || has_word_pair_within(&lower, &["out of", "exceed", "exceeded"], 40, &["budget"])
        || has_word_pair_within(&lower, &["billing"], 80, &["limit", "required"])
}

/// Matches TS `isQuotaExhaustedACPError` and `QUOTA_EXHAUSTION_PATTERNS`
/// (`acp-error-classification.ts:219-223,262-278`).
pub(crate) fn is_quota_exhausted(message: &str, failure: Option<&AcpFailure>) -> bool {
    if let Some(AcpFailure::AgentRpc {
        data: Some(Value::Object(obj)),
        ..
    }) = failure
    {
        if obj
            .get("code")
            .and_then(Value::as_str)
            .is_some_and(|c| c.eq_ignore_ascii_case("quota_exhausted"))
        {
            return true;
        }
        if obj
            .get("codexErrorInfo")
            .and_then(Value::as_str)
            .is_some_and(|c| c == "usageLimitExceeded" || c == "usage_limit_exceeded")
        {
            return true;
        }
        if obj
            .get("errorKind")
            .and_then(Value::as_str)
            .is_some_and(|c| c == "quota_exceeded")
        {
            return true;
        }
    }
    let lower = message.to_ascii_lowercase();
    has_word_pair_within(
        &lower,
        &["quota"],
        60,
        &["exhausted", "exceeded", "depleted"],
    ) || has_word_pair_within(
        &lower,
        &["exhausted", "exceeded", "depleted"],
        60,
        &["quota", "usage quota", "monthly quota", "daily quota"],
    ) || has_word_pair_within(&lower, &["usage limit"], 80, &["exceeded", "reached"])
}

/// Builds the `items[0].meta` JSON for a `chat_failed` system notice, mapping billing/quota
/// exhaustion and attaching `resetAt` / `resetAtEpochSeconds` ONLY for `acp_quota_exhausted`.
pub(crate) fn build_chat_failed_meta_with_quota_reset(
    reason: &str,
    message: &str,
    failure: Option<&AcpFailure>,
) -> Value {
    let mapped_reason = if is_billing_exhausted(message, failure) {
        "acp_billing_exhausted"
    } else if is_quota_exhausted(message, failure) {
        "acp_quota_exhausted"
    } else {
        reason
    };
    let mut obj = Map::new();
    obj.insert("reason".to_owned(), json!(mapped_reason));
    obj.insert("message".to_owned(), json!(message));
    if mapped_reason == "acp_quota_exhausted"
        && let Some((reset_at, epoch_sec)) = extract_failure_reset_at(message, failure)
    {
        obj.insert("resetAt".to_owned(), json!(reset_at));
        if let Some(sec) = epoch_sec {
            obj.insert("resetAtEpochSeconds".to_owned(), json!(sec));
        }
    }
    Value::Object(obj)
}

/// Returns `true` ONLY when process spawn failed with one of TS's four transient OS resource
/// exhaustion errors (`EAGAIN`, `EMFILE`, `ENFILE`, `ENOMEM`). Timeouts, crashes, and RPC
/// errors stay final. Matches TS `isTransientSessionStartError`
/// (`apps/cli/src/session/session-start-stage.ts:41-54`).
#[cfg(unix)]
pub(crate) fn is_transient_start_error(err: &PortError) -> bool {
    use rustix::io::Errno;
    let Some(AcpFailure::ProcessSpawn {
        os_errno: Some(raw),
        ..
    }) = err.acp_failure()
    else {
        return false;
    };
    let errno = Errno::from_raw_os_error(*raw);
    matches!(
        errno,
        Errno::AGAIN | Errno::MFILE | Errno::NFILE | Errno::NOMEM
    )
}

#[cfg(not(unix))]
pub(crate) fn is_transient_start_error(_err: &PortError) -> bool {
    false
}

/// Runs `op` and retries only on TS's four transient OS spawn errors after 1 s then 3 s,
/// aborting the wait immediately when `turn_cancel` or `shutdown_token` fires.
pub(crate) async fn retry_transient_start<T, F, Fut>(
    turn_cancel: &CancellationToken,
    shutdown_token: &CancellationToken,
    mut op: F,
) -> PortResult<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = PortResult<T>>,
{
    let mut attempt = 0usize;
    loop {
        match op().await {
            Ok(val) => return Ok(val),
            Err(err) => {
                let Some(delay_ms) = SESSION_START_RETRY_DELAYS_MS.get(attempt).copied() else {
                    return Err(err);
                };
                if !is_transient_start_error(&err)
                    || turn_cancel.is_cancelled()
                    || shutdown_token.is_cancelled()
                {
                    return Err(err);
                }
                attempt += 1;
                tokio::select! {
                    () = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
                    () = turn_cancel.cancelled() => return Err(err),
                    () = shutdown_token.cancelled() => return Err(err),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_history_sink::LoroHistorySink;
    use lody_ports::{
        AcpPromptBlock, DataPlaneRoom, DataPlaneSyncPort, LoroSessionDocMutation,
        PermissionDecision, PortErrorKind, SteerVerdict, WorkspaceId,
    };
    use parking_lot::Mutex;
    use std::collections::BTreeMap;

    struct RejectingEffortPort {
        calls: Mutex<Vec<String>>,
    }

    impl AcpSessionPort for RejectingEffortPort {
        fn acp_session_id(&self) -> &str {
            "s-1"
        }
        fn set_config_option(&self, config_id: &str, _value: &Value) -> PortResult<()> {
            self.calls.lock().push(config_id.to_owned());
            if config_id == "reasoning_effort" {
                return Err(PortError::new(PortErrorKind::InvalidInput, "unsupported"));
            }
            Ok(())
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn send_prompt_blocks(&self, _: &[AcpPromptBlock]) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::NotApplied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn rejected_config_option_records_key_and_continues_applying_rest() {
        let port_raw = Arc::new(RejectingEffortPort {
            calls: Mutex::new(Vec::new()),
        });
        let port: Arc<dyn AcpSessionPort> = port_raw.clone();
        let mut opts = BTreeMap::new();
        opts.insert("reasoning_effort".to_owned(), json!("high"));
        opts.insert("fast_mode".to_owned(), json!(true));
        let turn = LoroPendingUserTurn {
            turn_id: "t-1".to_owned(),
            user_id: None,
            prompt: "hi".to_owned(),
            input_blocks: Vec::new(),
            mcp_server_ids: Vec::new(),
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: Some("auto".to_owned()),
            model_id: Some("m-1".to_owned()),
            config_option_values: opts,
            status: "pending".to_owned(),
        };
        let rejected = apply_turn_config_options_with_warnings(&port, &turn).await;
        assert_eq!(rejected, vec!["reasoning_effort".to_owned()]);
        assert_eq!(
            *port_raw.calls.lock(),
            vec![
                "model".to_owned(),
                "mode".to_owned(),
                "fast_mode".to_owned(),
                "reasoning_effort".to_owned(),
            ]
        );
    }

    #[tokio::test]
    async fn record_chat_failed_notice_uses_structured_quota_signals_and_sorbet_capacity_wait() {
        struct RecordingDp {
            mutations: Mutex<Vec<LoroSessionDocMutation>>,
        }
        impl DataPlaneSyncPort for RecordingDp {
            fn export_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: Option<&str>,
            ) -> PortResult<lody_ports::DataPlaneSyncResult> {
                Err(PortError::new(PortErrorKind::Internal, "unused"))
            }
            fn import_room_delta(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                _: lody_ports::DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }
            fn mutate_loro_session_doc(
                &self,
                _ws: &WorkspaceId,
                _sid: &str,
                _is_roost: bool,
                mutation: &LoroSessionDocMutation,
            ) -> PortResult<Option<String>> {
                self.mutations.lock().push(mutation.clone());
                Ok(Some("ok".to_owned()))
            }
        }
        let dp_raw = Arc::new(RecordingDp {
            mutations: Mutex::new(Vec::new()),
        });
        let sink = LoroHistorySink {
            data_plane: dp_raw.clone(),
            push_sink: Arc::new(parking_lot::RwLock::new(None)),
            roost_mutated: Arc::new(parking_lot::RwLock::new(None)),
            clock: Arc::new(lody_ports::VirtualClock::new(1_700_000_000_000)),
            workspace_id: WorkspaceId("ws-1".to_owned()),
            session_id: "s-1".to_owned(),
            is_roost: false,
            writer: None,
            unconfirmed_write_error: Arc::new(Mutex::new(None)),
        };

        // Structured sorbet.dev/capacityWait (nested one level down) + codexErrorInfo signal.
        let structured = AcpFailure::AgentRpc {
            method: "session/prompt".to_owned(),
            code: -32603,
            message: "Upstream error".to_owned(),
            data: Some(json!({
                "codexErrorInfo": "usageLimitExceeded",
                "nested": {
                    "sorbet.dev/capacityWait": { "resumeAtEpochMs": 1_766_500_000_000_i64 }
                }
            })),
        };
        assert!(
            crate::session_history_sink::SessionHistorySink::record_chat_failed_notice(
                &sink,
                "turn-1",
                "assistant-1",
                "notice-1",
                "session_chat_failed",
                "Upstream error",
                Some(&structured),
            )
            .await
        );
        // Non-quota error containing a timestamp must NOT get resetAt.
        assert!(
            crate::session_history_sink::SessionHistorySink::record_chat_failed_notice(
                &sink,
                "turn-2",
                "assistant-2",
                "notice-2",
                "session_chat_failed",
                "Rate limit exceeded; retry at 2026-12-23T15:00:00Z",
                None,
            )
            .await
        );
        // Plain "billing" word must NOT classify as billing exhaustion.
        assert!(!is_billing_exhausted("Check billing docs", None));
        assert!(is_billing_exhausted("billing limit reached", None));

        let muts = dp_raw.mutations.lock();
        let meta1 = match &muts[0] {
            LoroSessionDocMutation::UpsertTurnSystemNotice { meta, .. } => meta,
            other => panic!("expected UpsertTurnSystemNotice, got {other:?}"),
        };
        assert_eq!(meta1["reason"], "acp_quota_exhausted");
        assert_eq!(meta1["resetAtEpochSeconds"], 1_766_500_000);
        assert!(
            meta1["resetAt"]
                .as_str()
                .unwrap()
                .starts_with("2025-12-23T")
        );

        let meta2 = match &muts[1] {
            LoroSessionDocMutation::UpsertTurnSystemNotice { meta, .. } => meta,
            other => panic!("expected UpsertTurnSystemNotice, got {other:?}"),
        };
        assert_eq!(meta2["reason"], "session_chat_failed");
        assert!(meta2.get("resetAt").is_none());
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn retry_transient_start_retries_only_os_resource_errors_with_ts_delays_and_cancel() {
        use rustix::io::Errno;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let cancel = CancellationToken::new();
        let shutdown = CancellationToken::new();
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_c = Arc::clone(&attempts);
        let cancel_c = cancel.clone();
        let shutdown_c = shutdown.clone();
        let handle = tokio::spawn(async move {
            retry_transient_start(&cancel_c, &shutdown_c, || {
                let n = attempts_c.fetch_add(1, Ordering::SeqCst) + 1;
                async move {
                    if n < 3 {
                        Err(PortError::new(PortErrorKind::Unavailable, "spawn EAGAIN")
                            .with_acp_failure(AcpFailure::ProcessSpawn {
                                command: "node".to_owned(),
                                detail: "Resource temporarily unavailable".to_owned(),
                                os_errno: Some(Errno::AGAIN.raw_os_error()),
                            }))
                    } else {
                        Ok(42)
                    }
                }
            })
            .await
        });

        tokio::task::yield_now().await;
        assert_eq!(attempts.load(Ordering::SeqCst), 1);

        // Must wait 1 s before attempt 2.
        tokio::time::advance(Duration::from_millis(999)).await;
        tokio::task::yield_now().await;
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        tokio::time::advance(Duration::from_millis(1)).await;
        tokio::task::yield_now().await;
        assert_eq!(attempts.load(Ordering::SeqCst), 2);

        // Must wait 3 s before attempt 3.
        tokio::time::advance(Duration::from_millis(2_999)).await;
        tokio::task::yield_now().await;
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(handle.await.expect("join").expect("ok after 2 retries"), 42);
        assert_eq!(attempts.load(Ordering::SeqCst), 3);

        // Timeout, crash, and -32603 stay final (1 attempt).
        for non_retry in [
            AcpFailure::Timeout {
                operation: "session/new".to_owned(),
                timeout_ms: 1000,
            },
            AcpFailure::ProcessCrashed {
                exit: Some(1),
                phase: lody_ports::AcpPhase::SessionOpen,
                stderr_tail: String::new(),
            },
            AcpFailure::AgentRpc {
                method: "session/new".to_owned(),
                code: -32603,
                message: "internal".to_owned(),
                data: None,
            },
        ] {
            let mut n = 0usize;
            let res = retry_transient_start(&cancel, &shutdown, || {
                n += 1;
                let f = non_retry.clone();
                async move {
                    Err::<(), _>(
                        PortError::new(PortErrorKind::Internal, "fail").with_acp_failure(f),
                    )
                }
            })
            .await;
            assert!(res.is_err());
            assert_eq!(n, 1);
        }

        // Cancelling during the backoff sleep aborts immediately without retrying.
        let cancel2 = CancellationToken::new();
        let cancel2_c = cancel2.clone();
        let c_attempts = Arc::new(AtomicUsize::new(0));
        let c_attempts_c = Arc::clone(&c_attempts);
        let h2 = tokio::spawn(async move {
            retry_transient_start(&cancel2_c, &shutdown, || {
                c_attempts_c.fetch_add(1, Ordering::SeqCst);
                async move {
                    Err::<(), _>(
                        PortError::new(PortErrorKind::Unavailable, "spawn EMFILE")
                            .with_acp_failure(AcpFailure::ProcessSpawn {
                                command: "node".to_owned(),
                                detail: "Too many open files".to_owned(),
                                os_errno: Some(Errno::MFILE.raw_os_error()),
                            }),
                    )
                }
            })
            .await
        });
        tokio::task::yield_now().await;
        assert_eq!(c_attempts.load(Ordering::SeqCst), 1);
        cancel2.cancel();
        assert!(h2.await.expect("join").is_err());
        assert_eq!(c_attempts.load(Ordering::SeqCst), 1);
    }
}
