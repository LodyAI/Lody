//! Turn robustness parity helpers matching TypeScript `apps/cli/src/lib/message-handler.ts`,
//! `apps/cli/src/session/session-start-stage.ts`, and
//! `apps/cli/src/session/acp-error-classification.ts`:
//! - Rejected config options record a `configWarning` `agent_warning` notice and continue the turn.
//! - Quota-exhausted `chat_failed` notices map to `acp_quota_exhausted` with `resetAt` /
//!   `resetAtEpochSeconds` when present in error data or text (and never for other reasons).
//! - Session start retries ONLY on transient OS resource errors (`EAGAIN`, `EMFILE`, `ENFILE`,
//!   `ENOMEM`) with TS's 1 s / 3 s delays, stopping immediately on cancel or shutdown.

use crate::session_history_sink::LoroHistorySink;
use fancy_regex::Regex;
use lody_ports::{AcpFailure, AcpSessionPort, LoroPendingUserTurn, PortError, PortResult};
use serde_json::{Map, Value, json};
use std::future::Future;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// Delays before the second and third start attempts, matching TS
/// `SESSION_START_RETRY_DELAYS_MS` (`apps/cli/src/session/session-start-stage.ts:34`).
pub(crate) const SESSION_START_RETRY_DELAYS_MS: [u64; 2] = [1_000, 3_000];

/// Base delay before retrying once after a degraded ACP startup, matching TS
/// `DEGRADED_ACP_STARTUP_RETRY_DELAY_MS`.
pub(crate) const DEGRADED_ACP_STARTUP_RETRY_DELAY_MS: u64 = 1_500;

/// Applies turn config options in dependency order, collecting rejected option keys instead
/// of aborting the turn. Matches TS `message-handler.ts:2338-2347`.
pub(crate) async fn apply_turn_config_options_with_warnings(
    port: &Arc<dyn AcpSessionPort>,
    turn: &LoroPendingUserTurn,
) -> Vec<String> {
    apply_turn_config_options_with_warnings_fenced(port, turn, || true)
        .await
        .0
}

/// Applies turn config options in dependency order while checking `should_continue` before each
/// `set_config_option` RPC. Stops immediately and returns `(rejected, true)` when fenced out so
/// a mid-turn steer worker cannot mutate a warm ACP session after turn ownership ends.
pub(crate) async fn apply_turn_config_options_with_warnings_fenced<F>(
    port: &Arc<dyn AcpSessionPort>,
    turn: &LoroPendingUserTurn,
    should_continue: F,
) -> (Vec<String>, bool)
where
    F: Fn() -> bool + Send + 'static,
{
    let port_for_cfg = Arc::clone(port);
    let model_opt = turn.model_id.clone();
    let mode_opt = turn.mode_id.clone();
    let extra_opts = turn.config_option_values.clone();
    tokio::task::spawn_blocking(move || {
        let mut rejected = Vec::new();
        let mut try_set = |key: &str, value: &Value| -> bool {
            if !should_continue() {
                return false;
            }
            if let Err(err) = port_for_cfg.set_config_option(key, value) {
                lody_telemetry::tracing::debug!(
                    config_option = key,
                    error = %err,
                    "turn_robustness: agent rejected config option; continuing turn"
                );
                rejected.push(key.to_owned());
            }
            true
        };

        let mut applied_preset = false;
        if let Some(preset) = extra_opts.get("agent_preset")
            && preset.as_str().is_some_and(|s| !s.trim().is_empty())
        {
            applied_preset = true;
            if !try_set("agent_preset", preset) {
                return (rejected, true);
            }
        }

        let mut applied_model = false;
        if let Some(model_id) = model_opt
            && !model_id.trim().is_empty()
        {
            applied_model = true;
            if !try_set("model", &json!(model_id)) {
                return (rejected, true);
            }
        } else if let Some(model_val) = extra_opts.get("model")
            && model_val.as_str().is_some_and(|s| !s.trim().is_empty())
        {
            applied_model = true;
            if !try_set("model", model_val) {
                return (rejected, true);
            }
        }

        let mut applied_mode = false;
        let mut applied_perm_mode = false;
        if let Some(mode_id) = mode_opt
            && !mode_id.trim().is_empty()
        {
            applied_mode = true;
            applied_perm_mode = true;
            if !try_set("mode", &json!(mode_id)) {
                return (rejected, true);
            }
        } else if let Some(mode_val) = extra_opts.get("mode")
            && mode_val.as_str().is_some_and(|s| !s.trim().is_empty())
        {
            applied_mode = true;
            applied_perm_mode = true;
            if !try_set("mode", mode_val) {
                return (rejected, true);
            }
        } else if let Some(perm_val) = extra_opts.get("permission_mode")
            && perm_val.as_str().is_some_and(|s| !s.trim().is_empty())
        {
            applied_perm_mode = true;
            if !try_set("permission_mode", perm_val) {
                return (rejected, true);
            }
        }

        for priority_key in ["ultracode", "fast_mode"] {
            if let Some(val) = extra_opts.get(priority_key) {
                let valid = val.is_boolean() || val.as_str().is_some_and(|s| !s.trim().is_empty());
                if valid && !try_set(priority_key, val) {
                    return (rejected, true);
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
            if !try_set(&k, &v) {
                return (rejected, true);
            }
        }
        (rejected, false)
    })
    .await
    .unwrap_or_else(|_| (Vec::new(), true))
}

pub(crate) fn format_config_warning_message(rejected_keys: &[String]) -> String {
    format!(
        "The agent rejected part of the requested run configuration ({}) and is using its own values instead. Reasoning effort and fast mode depend on the selected model.",
        rejected_keys.join(", ")
    )
}

fn suppresses_known_run_config_warnings(agent_type: &str) -> bool {
    matches!(
        agent_type.trim().to_ascii_lowercase().as_str(),
        "codex" | "claude" | "sorbet"
    )
}

fn is_known_run_config_option_key(config_id: &str) -> bool {
    matches!(
        config_id,
        "thought_level"
            | "reasoning_effort"
            | "effort"
            | "thinking"
            | "fast_mode"
            | "fast-mode"
            | "fast"
            | "plan_mode"
            | "behavior:plan"
            | "collaboration_mode"
    )
}

/// Filters rejected config keys down to those that warrant a user-visible `configWarning`
/// system notice, matching TS `applyAcpSessionRunConfig` (`acp-session-config-applier.ts`).
pub(crate) fn filter_user_visible_config_warnings(
    agent_type: &str,
    turn: &LoroPendingUserTurn,
    rejected_keys: &[String],
) -> Vec<String> {
    if !suppresses_known_run_config_warnings(agent_type) {
        return rejected_keys.to_vec();
    }
    let requested_mode = turn
        .mode_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            turn.config_option_values
                .get("mode")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        });
    rejected_keys
        .iter()
        .filter(|key| {
            if is_known_run_config_option_key(key.as_str()) {
                return false;
            }
            if key.as_str() == "mode" && requested_mode == Some("plan") {
                return false;
            }
            true
        })
        .cloned()
        .collect()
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
        let entries = dp.read_history_entries(&ws, &sid, is_roost);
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

fn compile_patterns(patterns: &[&str]) -> Vec<Regex> {
    patterns
        .iter()
        .filter_map(|p| match Regex::new(p) {
            Ok(re) => Some(re),
            Err(err) => {
                lody_telemetry::tracing::error!(pattern = *p, error = %err, "invalid static regex");
                None
            }
        })
        .collect()
}

fn compile_pattern(pattern: &str) -> Option<Regex> {
    match Regex::new(pattern) {
        Ok(re) => Some(re),
        Err(err) => {
            lody_telemetry::tracing::error!(pattern, error = %err, "invalid static regex");
            None
        }
    }
}

// Exact TS patterns from `apps/cli/src/session/acp-error-classification.ts:210-223`.
static BILLING_EXHAUSTION_REGEXES: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    compile_patterns(&[
        r"(?i)\b402\b[\s\S]{0,120}\b(?:payment|billing|balance|credits?|deposit)",
        r"(?i)\b(?:payment|billing|balance|credits?)\b[\s\S]{0,120}\b402\b",
        r"(?i)\binsufficient\b[\s\S]{0,40}\b(?:quota|credits?|balance|funds?)\b",
        r"(?i)\b(?:available|current|remaining)\s+balance\b[\s\S]{0,120}\binsufficient\b",
        r"(?i)\b(?:out of|exceeded?)\b[\s\S]{0,40}\bbudget\b",
        r"(?i)\bbilling\b[\s\S]{0,80}\b(?:limit|required)\b",
    ])
});

static QUOTA_EXHAUSTION_REGEXES: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    compile_patterns(&[
        r"(?i)\bquota\b[\s\S]{0,60}\b(?:exhausted|exceeded|depleted)\b",
        r"(?i)\b(?:exhausted|exceeded|depleted)\b[\s\S]{0,60}\b(?:usage |monthly |daily )?quota\b",
        r"(?i)\busage limit\b[\s\S]{0,80}\b(?:exceeded|reached)\b",
    ])
});

// Exact TS patterns from `packages/shared/src/session-failure.ts:158-218`.
static ISO_RESET_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_pattern(
        r"\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))\b",
    )
});
static UTC_ZONE_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| compile_pattern(r"(?i)^\s*(?:\((?:UTC|GMT)\)|(?:UTC|GMT)\b)"));
static MERIDIEM_RESET_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile_pattern(
        r"(?i)\b(?:resets?|reset|try again)(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b",
    )
});
static CLOCK_RESET_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| compile_pattern(r"(?i)\b(?:resets?|reset)(?:\s+at)?\s+(\d{1,2}):(\d{2})\b"));

fn next_utc_time(reference_ms: i64, hours: u32, minutes: u32) -> Option<(String, Option<u64>)> {
    if hours > 23 || minutes > 59 {
        return None;
    }
    let reference = chrono::DateTime::from_timestamp_millis(reference_ms)?;
    let date = reference.date_naive();
    let naive = date.and_hms_opt(hours, minutes, 0)?;
    let mut ts_ms = naive.and_utc().timestamp_millis();
    // Provider copy names the next occurrence of that wall-clock time.
    if ts_ms <= reference_ms {
        ts_ms += 24 * 60 * 60 * 1_000;
    }
    let iso = chrono::DateTime::from_timestamp_millis(ts_ms)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))?;
    Some((iso, u64::try_from(ts_ms / 1_000).ok()))
}

fn parse_failure_reset_at_text(message: &str, reference_ms: i64) -> Option<(String, Option<u64>)> {
    if let Some(re) = ISO_RESET_RE.as_ref()
        && let Ok(Some(caps)) = re.captures(message)
        && let Some(raw) = caps.get(1).map(|m| m.as_str())
        && let Ok(dt) = chrono::DateTime::parse_from_rfc3339(raw)
    {
        let utc = dt.with_timezone(&chrono::Utc);
        let iso = utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        return Some((iso, u64::try_from(utc.timestamp()).ok()));
    }
    let utc_re = UTC_ZONE_RE.as_ref()?;
    if let Some(re) = MERIDIEM_RESET_RE.as_ref()
        && let Ok(Some(caps)) = re.captures(message)
        && let Some(whole) = caps.get(0)
        && let Some(raw_h) = caps.get(1).and_then(|m| m.as_str().parse::<u32>().ok())
        && let Some(meridiem) = caps.get(3).map(|m| m.as_str())
    {
        let rest = &message[whole.end()..];
        if !utc_re.is_match(rest).unwrap_or(false) {
            return None;
        }
        let minutes = caps
            .get(2)
            .and_then(|m| m.as_str().parse::<u32>().ok())
            .unwrap_or(0);
        let is_pm = meridiem.eq_ignore_ascii_case("pm");
        let hours = (raw_h % 12) + if is_pm { 12 } else { 0 };
        return next_utc_time(reference_ms, hours, minutes);
    }
    if let Some(re) = CLOCK_RESET_RE.as_ref()
        && let Ok(Some(caps)) = re.captures(message)
        && let Some(whole) = caps.get(0)
        && let Some(hours) = caps.get(1).and_then(|m| m.as_str().parse::<u32>().ok())
        && let Some(minutes) = caps.get(2).and_then(|m| m.as_str().parse::<u32>().ok())
    {
        let rest = &message[whole.end()..];
        if !utc_re.is_match(rest).unwrap_or(false) {
            return None;
        }
        return next_utc_time(reference_ms, hours, minutes);
    }
    None
}

/// Extracts `(resetAt ISO-8601 UTC, optional resetAtEpochSeconds)` matching TS
/// `extractCapacityResetAt` (`acp-error-classification.ts:308-325`).
pub(crate) fn extract_failure_reset_at(
    message: &str,
    failure: Option<&AcpFailure>,
    reference_ms: i64,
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
    parse_failure_reset_at_text(message, reference_ms)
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
    BILLING_EXHAUSTION_REGEXES
        .iter()
        .any(|re| re.is_match(message).unwrap_or(false))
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
        if obj
            .get("errorKind")
            .and_then(Value::as_str)
            .is_some_and(|c| c == "rate_limit")
            && (read_positive_f64(obj, "resetAtEpochSeconds").is_some()
                || read_positive_f64(obj, "resetsAtEpochSeconds").is_some()
                || read_capacity_wait_meta(obj)
                    .and_then(|cw| read_positive_f64(cw, "resumeAtEpochMs"))
                    .is_some())
        {
            return true;
        }
    }
    QUOTA_EXHAUSTION_REGEXES
        .iter()
        .any(|re| re.is_match(message).unwrap_or(false))
}

/// Returns `true` when structured RPC `data.errorKind` signals provider overload or a
/// transient rate-limit without a quota-reset window, matching TS `acp-error-classification.ts`.
pub(crate) fn is_structured_provider_overloaded(failure: Option<&AcpFailure>) -> bool {
    let Some(AcpFailure::AgentRpc {
        data: Some(Value::Object(obj)),
        ..
    }) = failure
    else {
        return false;
    };
    match obj.get("errorKind").and_then(Value::as_str) {
        Some("overloaded") => true,
        Some("rate_limit") => {
            read_positive_f64(obj, "resetAtEpochSeconds").is_none()
                && read_positive_f64(obj, "resetsAtEpochSeconds").is_none()
                && read_capacity_wait_meta(obj)
                    .and_then(|cw| read_positive_f64(cw, "resumeAtEpochMs"))
                    .is_none()
        }
        _ => false,
    }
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
#[expect(clippy::disallowed_methods, reason = "test helper task")]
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
            pending_tool_details: Default::default(),
            worktree: None,
            data_dir: None,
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
        // Multi-byte UTF-8 text (~180 bytes of Chinese) after "billing" must never panic.
        let cjk = format!("billing {}", "计费错误请检查账户余额".repeat(6));
        assert!(!is_billing_exhausted(&cjk, None));

        // Wall-clock UTC reset copy (`parseFailureResetAt` parity) uses injected clock.
        let ref_ms = 1_700_000_000_000_i64; // 2023-11-14T22:13:20.000Z
        assert_eq!(
            extract_failure_reset_at("quota exhausted; resets 6am (UTC)", None, ref_ms)
                .map(|p| p.0),
            Some("2023-11-15T06:00:00.000Z".to_owned())
        );
        assert_eq!(
            extract_failure_reset_at("quota exhausted; try again at 7:20 AM UTC", None, ref_ms)
                .map(|p| p.0),
            Some("2023-11-15T07:20:00.000Z".to_owned())
        );
        assert_eq!(
            extract_failure_reset_at("quota exhausted; resets 18:30 UTC", None, ref_ms)
                .map(|p| p.0),
            Some("2023-11-15T18:30:00.000Z".to_owned())
        );
        // Without a named UTC/GMT zone, no resetAt is invented.
        assert_eq!(
            extract_failure_reset_at("quota exhausted; resets 6am", None, ref_ms),
            None
        );
        // ISO timestamp with offset normalizes to UTC.
        assert_eq!(
            extract_failure_reset_at(
                "quota exhausted; retry at 2026-12-23T17:00:00+02:00",
                None,
                ref_ms
            )
            .map(|p| p.0),
            Some("2026-12-23T15:00:00.000Z".to_owned())
        );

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

        // Sorbet structured rate_limit with resetsAtEpochSeconds maps to acp_quota_exhausted + resetAt.
        let sorbet_rate_limit_quota = AcpFailure::AgentRpc {
            method: "session/prompt".to_owned(),
            code: -32603,
            message: "HTTP 429 rate limited".to_owned(),
            data: Some(json!({
                "code": "model_error",
                "errorKind": "rate_limit",
                "resetsAtEpochSeconds": 1_766_500_000_i64,
            })),
        };
        assert!(is_quota_exhausted(
            "HTTP 429 rate limited",
            Some(&sorbet_rate_limit_quota)
        ));
        assert!(!is_structured_provider_overloaded(Some(
            &sorbet_rate_limit_quota
        )));

        // Sorbet structured rate_limit without reset maps to provider overloaded, not quota exhausted.
        let sorbet_rate_limit_transient = AcpFailure::AgentRpc {
            method: "session/prompt".to_owned(),
            code: -32603,
            message: "HTTP 429 Too Many Requests".to_owned(),
            data: Some(json!({
                "code": "model_error",
                "errorKind": "rate_limit",
            })),
        };
        assert!(!is_quota_exhausted(
            "HTTP 429 Too Many Requests",
            Some(&sorbet_rate_limit_transient)
        ));
        assert!(is_structured_provider_overloaded(Some(
            &sorbet_rate_limit_transient
        )));

        // Known run-config warnings (including thought_level) are suppressed for sorbet/codex/claude.
        let sample_turn = LoroPendingUserTurn {
            turn_id: "t-warn".to_owned(),
            user_id: None,
            prompt: "hi".to_owned(),
            input_blocks: Vec::new(),
            mcp_server_ids: Vec::new(),
            agent_config_id: None,
            cli_type: Some("builtin".to_owned()),
            agent_type: Some("sorbet".to_owned()),
            mode_id: Some("plan".to_owned()),
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_owned(),
        };
        let rejected = vec![
            "model".to_owned(),
            "thought_level".to_owned(),
            "fast_mode".to_owned(),
            "plan_mode".to_owned(),
            "mode".to_owned(),
        ];
        assert_eq!(
            filter_user_visible_config_warnings("sorbet", &sample_turn, &rejected),
            vec!["model".to_owned()]
        );
        assert_eq!(
            filter_user_visible_config_warnings("custom", &sample_turn, &rejected),
            rejected
        );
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
