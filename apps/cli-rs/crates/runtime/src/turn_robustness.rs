//! Turn robustness parity helpers matching TypeScript `apps/cli/src/lib/message-handler.ts`:
//! - Rejected config options record a `configWarning` `agent_warning` notice and continue the turn.
//! - Quota-exhausted `chat_failed` notices map to `acp_quota_exhausted` with `resetAt` /
//!   `resetAtEpochSeconds` when present in error data or text.
//! - Transient ACP start errors retry once (bounded to 2 total attempts) when not cancelled.

use crate::session_history_sink::LoroHistorySink;
use lody_ports::{
    AcpFailure, AcpPhase, AcpSessionPort, LoroPendingUserTurn, PortError, PortResult,
};
use serde_json::{Map, Value, json};
use std::future::Future;
use std::sync::Arc;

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

fn extract_iso_utc_timestamp(text: &str) -> Option<String> {
    // Scan for RFC-3339 timestamps such as `2026-12-23T15:00:00Z` or `...00.000Z`.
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
/// `extractFailureResetAt` (`acp-error-classification.ts:305-325`).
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
        if let Some(resume_ms) = obj
            .get("capacityWait")
            .and_then(Value::as_object)
            .and_then(|cw| read_positive_f64(cw, "resumeAtEpochMs"))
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

pub(crate) fn is_quota_exhausted_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("quota exceeded")
        || lower.contains("quota exhausted")
        || lower.contains("usage limit reached")
        || lower.contains("rate limit exceeded")
}

/// Builds the `items[0].meta` JSON for a `chat_failed` system notice, mapping quota
/// exhaustion to `acp_quota_exhausted` and attaching `resetAt` / `resetAtEpochSeconds`.
pub(crate) fn build_chat_failed_meta_with_quota_reset(
    reason: &str,
    message: &str,
    failure: Option<&AcpFailure>,
) -> Value {
    let mapped_reason = if is_quota_exhausted_message(message) {
        "acp_quota_exhausted"
    } else {
        reason
    };
    let mut obj = Map::new();
    obj.insert("reason".to_owned(), json!(mapped_reason));
    obj.insert("message".to_owned(), json!(message));
    if let Some((reset_at, epoch_sec)) = extract_failure_reset_at(message, failure) {
        obj.insert("resetAt".to_owned(), json!(reset_at));
        if let Some(sec) = epoch_sec {
            obj.insert("resetAtEpochSeconds".to_owned(), json!(sec));
        }
    }
    Value::Object(obj)
}

/// Returns `true` only for transient ACP start/open errors eligible for a single retry.
/// Auth failures, missing-session errors, and cancellations are never retried.
pub(crate) fn is_transient_start_error(err: &PortError) -> bool {
    match err.acp_failure() {
        Some(
            AcpFailure::TransportIo { .. }
            | AcpFailure::Timeout { .. }
            | AcpFailure::ProcessCrashed {
                phase: AcpPhase::Initialize | AcpPhase::SessionOpen,
                ..
            },
        ) => true,
        Some(AcpFailure::AgentRpc {
            code: -32603,
            message,
            data,
            ..
        }) => {
            let lower = message.to_ascii_lowercase();
            !lower.contains("auth")
                && !lower.contains("session not found")
                && !data
                    .as_ref()
                    .and_then(Value::as_object)
                    .is_some_and(|o| o.get("authRequired").and_then(Value::as_bool) == Some(true))
        }
        _ => false,
    }
}

/// Runs `op` once and retries at most once on a transient start error while not cancelled.
pub(crate) async fn retry_start_once<T, F, Fut, C>(is_cancelled: C, mut op: F) -> PortResult<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = PortResult<T>>,
    C: Fn() -> bool,
{
    match op().await {
        Ok(val) => Ok(val),
        Err(err) if is_transient_start_error(&err) && !is_cancelled() => op().await,
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{AcpPromptBlock, PermissionDecision, PortErrorKind, SteerVerdict};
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
            vec!["model", "mode", "fast_mode", "reasoning_effort"]
        );
        assert!(format_config_warning_message(&rejected).contains("(reasoning_effort)"));
    }

    #[test]
    fn quota_exhausted_notice_attaches_reset_at_from_data_or_text() {
        let rpc_failure = AcpFailure::AgentRpc {
            method: "session/prompt".to_owned(),
            code: -32603,
            message: "Quota exceeded".to_owned(),
            data: Some(json!({ "resetAtEpochSeconds": 1_700_000_000 })),
        };
        let meta = build_chat_failed_meta_with_quota_reset(
            "session_chat_failed",
            "Quota exceeded",
            Some(&rpc_failure),
        );
        assert_eq!(meta["reason"], "acp_quota_exhausted");
        assert_eq!(meta["resetAtEpochSeconds"], 1_700_000_000);
        assert!(meta["resetAt"].as_str().unwrap().starts_with("2023-11-14T"));

        let from_text = build_chat_failed_meta_with_quota_reset(
            "session_chat_failed",
            "Usage limit reached; resets at 2026-12-23T15:00:00Z",
            None,
        );
        assert_eq!(from_text["reason"], "acp_quota_exhausted");
        assert_eq!(from_text["resetAt"], "2026-12-23T15:00:00.000Z");
    }

    #[tokio::test]
    async fn retry_start_once_retries_transient_only_and_respects_cancel() {
        let mut attempts = 0usize;
        let ok = retry_start_once(
            || false,
            || {
                attempts += 1;
                async move {
                    if attempts == 1 {
                        Err(PortError::new(PortErrorKind::Unavailable, "broken pipe")
                            .with_acp_failure(AcpFailure::TransportIo {
                                operation: "session/new".to_owned(),
                                detail: "broken pipe".to_owned(),
                            }))
                    } else {
                        Ok(42)
                    }
                }
            },
        )
        .await
        .expect("transient start error retries once");
        assert_eq!(ok, 42);
        assert_eq!(attempts, 2);

        // Auth failure never retries.
        let mut auth_attempts = 0usize;
        let err = retry_start_once(
            || false,
            || {
                auth_attempts += 1;
                async move {
                    Err::<(), _>(
                        PortError::new(PortErrorKind::Unauthorized, "sign in").with_acp_failure(
                            AcpFailure::AuthRequired {
                                method_hint: None,
                                detail: "sign in".to_owned(),
                            },
                        ),
                    )
                }
            },
        )
        .await
        .expect_err("auth error must not retry");
        assert_eq!(auth_attempts, 1);
        assert!(!is_transient_start_error(&err));

        // Cancelled transient failure never retries.
        let mut cancel_attempts = 0usize;
        let cancel_err = retry_start_once(
            || true,
            || {
                cancel_attempts += 1;
                async move {
                    Err::<(), _>(
                        PortError::new(PortErrorKind::Timeout, "timeout").with_acp_failure(
                            AcpFailure::Timeout {
                                operation: "session/new".to_owned(),
                                timeout_ms: 5_000,
                            },
                        ),
                    )
                }
            },
        )
        .await
        .expect_err("cancelled transient start must return error");
        assert!(is_transient_start_error(&cancel_err));
        assert_eq!(cancel_attempts, 1);
    }
}
