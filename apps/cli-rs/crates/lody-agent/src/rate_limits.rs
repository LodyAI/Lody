//! Isolated provider quota (`_lody/rate_limits/get`, built-in Antigravity CLI,
//! and registry `antigravity-acp` `/usage` scratch session) queries.

use crate::NoopAcpEventSink;
use crate::extensions::lody_extension_methods;
use crate::launch;
use crate::managed_runtime::InFlightRegistry;
use crate::protocol::ProtocolVersionCache;
use crate::session::ConnState;
use crate::session::handshake::{NegotiateOptions, negotiate};
use crate::session::process::{ProcessSupervisor, graceful_shutdown_standalone_child};
use crate::session::reader::{ReaderCallbacks, spawn_stdout_reader};
use crate::session::rpc::RpcChannel;
use lody_ports::{AcpBinaryProgress, AcpFailure, AgentConfigRecord, ManagedArtifactSource};
use parking_lot::{Condvar, Mutex};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

const RATE_LIMITS_QUERY_TIMEOUT: Duration = Duration::from_secs(20);
const ANTIGRAVITY_DELETE_SESSION_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_QUOTA_STDOUT_BYTES: usize = 65_536;
const FIVE_HOURS_SECONDS: u64 = 18_000;
const SEVEN_DAYS_SECONDS: u64 = 604_800;

pub(crate) fn is_antigravity_builtin(config: &AgentConfigRecord) -> bool {
    config.cli_type == "builtin" && config.agent_type == "antigravity"
}

pub(crate) fn is_antigravity_registry(config: &AgentConfigRecord) -> bool {
    config.cli_type == "registry" && config.agent_type == "antigravity-acp"
}

pub(crate) fn is_antigravity_quota_agent(config: &AgentConfigRecord) -> bool {
    is_antigravity_builtin(config) || is_antigravity_registry(config)
}

/// Extracts a validated list of JSON objects from a `rateLimits` snapshot payload.
pub(crate) fn extract_rate_limits_array(result: &Value) -> Vec<Value> {
    result
        .get("rateLimits")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|item| item.is_object())
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

/// Queries provider rate limits without ever downloading a missing managed runtime.
#[allow(clippy::too_many_arguments)]
pub(crate) fn query_acp_rate_limits(
    in_flight: &InFlightRegistry,
    version_cache: &ProtocolVersionCache,
    _source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    config: &AgentConfigRecord,
    launch_paths: &BTreeMap<String, String>,
) -> Result<Vec<Value>, AcpFailure> {
    // Never trigger a binary download during a quota refresh (matches TS session-execution-service).
    if config.cli_type == "builtin" && config.runtime_overrides.is_none() {
        let status = crate::managed_runtime::query_acp_binary_status(
            in_flight,
            install_root,
            &config.agent_type,
        );
        if status.status != "installed" && status.status != "not-applicable" {
            return Ok(Vec::new());
        }
    }

    let noop = |_p: AcpBinaryProgress| {};
    let disabled_source = ManagedArtifactSource::Disabled;
    let launch = launch::resolve(&launch::LaunchRequest::new(
        in_flight,
        &disabled_source,
        install_root,
        proxy_url,
        config,
        launch_paths,
        &noop,
    ))?;

    if is_antigravity_builtin(config) {
        return query_antigravity_cli_quota(&launch.command, &launch.env);
    }

    if is_antigravity_registry(config) {
        return query_antigravity_registry_quota(version_cache, &launch);
    }

    query_standard_acp_rate_limits(version_cache, &launch)
}

fn query_standard_acp_rate_limits(
    version_cache: &ProtocolVersionCache,
    launch: &launch::ResolvedLaunch,
) -> Result<Vec<Value>, AcpFailure> {
    let workdir = tempfile::tempdir().map_err(|e| AcpFailure::TransportIo {
        operation: "create_quota_workdir".to_string(),
        detail: e.to_string(),
    })?;
    let (supervisor, stdout) = ProcessSupervisor::spawn(
        &launch.command,
        &launch.args,
        Some(workdir.path()),
        &launch.env,
        &launch.agent_identity_key,
    )?;
    let state = Arc::new(Mutex::new(ConnState::new(&launch.agent_identity_key)));
    let rpc = RpcChannel::new(supervisor, state, Arc::new(NoopAcpEventSink));
    drop(spawn_stdout_reader(
        stdout,
        Arc::clone(&rpc),
        ReaderCallbacks::default(),
    ));

    let negotiated = match negotiate(
        &rpc,
        &NegotiateOptions {
            include_auth_elicitation: false,
            terminal_enabled: false,
            session_hint: None,
            timeout: launch.handshake_timeout.min(RATE_LIMITS_QUERY_TIMEOUT),
        },
        Some((
            version_cache,
            &launch.agent_identity_key,
            Some(&launch.source_version),
        )),
    ) {
        Ok(n) => n,
        Err(err) => {
            rpc.shutdown();
            return Err(err);
        }
    };

    if !negotiated.rate_limits_query {
        rpc.shutdown();
        return Ok(Vec::new());
    }

    let reply = rpc.call_blocking(
        lody_extension_methods::RATE_LIMITS_GET,
        json!({}),
        RATE_LIMITS_QUERY_TIMEOUT,
    );
    rpc.shutdown();

    let result = reply?;
    Ok(extract_rate_limits_array(&result))
}

#[derive(Default)]
struct RegistryQuotaState {
    session_id: Option<String>,
    advertised_session_id: Option<String>,
    advertised_names: Vec<String>,
    commands_ready: bool,
    reading: bool,
    text: String,
    oversized: bool,
    closed: bool,
}

fn query_antigravity_registry_quota(
    version_cache: &ProtocolVersionCache,
    launch: &launch::ResolvedLaunch,
) -> Result<Vec<Value>, AcpFailure> {
    let workdir = tempfile::tempdir().map_err(|e| AcpFailure::TransportIo {
        operation: "create_quota_workdir".to_string(),
        detail: e.to_string(),
    })?;
    let (supervisor, stdout) = ProcessSupervisor::spawn(
        &launch.command,
        &launch.args,
        Some(workdir.path()),
        &launch.env,
        &launch.agent_identity_key,
    )?;
    let conn_state = Arc::new(Mutex::new(ConnState::new(&launch.agent_identity_key)));
    let rpc = RpcChannel::new(supervisor, conn_state, Arc::new(NoopAcpEventSink));

    let tracker = Arc::new((Mutex::new(RegistryQuotaState::default()), Condvar::new()));
    let tracker_cb = Arc::clone(&tracker);
    let on_update: crate::session::reader::HistoryUpdateHandler = Arc::new(move |params: Value| {
        let update_sid = params.get("sessionId").and_then(Value::as_str);
        let Some(update) = params.get("update") else {
            return;
        };
        let (lock, cv) = &*tracker_cb;
        let mut st = lock.lock();
        if let (Some(expected), Some(actual)) = (st.session_id.as_deref(), update_sid)
            && expected != actual
        {
            return;
        }
        match update.get("sessionUpdate").and_then(Value::as_str) {
            Some("available_commands_update") => {
                let names = update
                    .get("availableCommands")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|c| c.get("name").and_then(Value::as_str))
                            .map(ToOwned::to_owned)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                st.advertised_session_id = update_sid.map(ToOwned::to_owned);
                st.advertised_names = names;
                if st.session_id.is_some()
                    && st.advertised_session_id.as_deref() == st.session_id.as_deref()
                {
                    st.commands_ready = true;
                    cv.notify_all();
                }
            }
            Some("agent_message_chunk") if st.reading => {
                if update.pointer("/content/type").and_then(Value::as_str) == Some("text")
                    && let Some(chunk) = update.pointer("/content/text").and_then(Value::as_str)
                {
                    if st.text.len().saturating_add(chunk.len()) > MAX_QUOTA_STDOUT_BYTES {
                        st.oversized = true;
                    } else if !st.oversized {
                        st.text.push_str(chunk);
                    }
                }
            }
            _ => {}
        }
    });

    let reader_handle = spawn_stdout_reader(
        stdout,
        Arc::clone(&rpc),
        ReaderCallbacks {
            on_history_update: Some(on_update),
            ..ReaderCallbacks::default()
        },
    );
    let tracker_exit = Arc::clone(&tracker);
    drop(std::thread::spawn(move || {
        drop(reader_handle.join());
        let (lock, cv) = &*tracker_exit;
        lock.lock().closed = true;
        cv.notify_all();
    }));

    if let Err(err) = negotiate(
        &rpc,
        &NegotiateOptions {
            include_auth_elicitation: false,
            terminal_enabled: false,
            session_hint: None,
            timeout: launch.handshake_timeout.min(RATE_LIMITS_QUERY_TIMEOUT),
        },
        Some((
            version_cache,
            &launch.agent_identity_key,
            Some(&launch.source_version),
        )),
    ) {
        rpc.shutdown();
        return Err(err);
    }

    let new_res = rpc.call_blocking(
        "session/new",
        json!({ "cwd": workdir.path().to_string_lossy(), "mcpServers": [] }),
        RATE_LIMITS_QUERY_TIMEOUT,
    );
    let session_id = match new_res {
        Ok(val) => match val
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(sid) => sid.to_string(),
            None => {
                rpc.shutdown();
                return Ok(Vec::new());
            }
        },
        Err(err) => {
            rpc.shutdown();
            return Err(err);
        }
    };

    let outcome = (|| -> Result<Vec<Value>, AcpFailure> {
        let (lock, cv) = &*tracker;
        let has_usage = {
            let mut st = lock.lock();
            st.session_id = Some(session_id.clone());
            if st.advertised_session_id.as_deref() == Some(session_id.as_str()) {
                st.commands_ready = true;
            }
            while !st.commands_ready && !st.closed {
                if cv.wait_for(&mut st, RATE_LIMITS_QUERY_TIMEOUT).timed_out() {
                    break;
                }
            }
            st.commands_ready && st.advertised_names.iter().any(|name| name == "usage")
        };

        // Never send `/usage` unless the agent explicitly announced the command.
        if !has_usage {
            return Ok(Vec::new());
        }

        lock.lock().reading = true;
        let prompt_res = rpc.call_blocking(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": "/usage" }],
            }),
            RATE_LIMITS_QUERY_TIMEOUT,
        );
        let (text, oversized) = {
            let mut st = lock.lock();
            st.reading = false;
            (std::mem::take(&mut st.text), st.oversized)
        };
        let resp = prompt_res?;
        if resp.get("stopReason").and_then(Value::as_str) != Some("end_turn") || oversized {
            return Ok(Vec::new());
        }
        Ok(parse_antigravity_markdown_quota(&text).unwrap_or_default())
    })();

    // Best effort: the scratch session delete must never discard a successful reading.
    let _deleted = rpc.call_blocking(
        "session/delete",
        json!({ "sessionId": session_id }),
        ANTIGRAVITY_DELETE_SESSION_TIMEOUT,
    );
    rpc.shutdown();
    outcome
}

fn query_antigravity_cli_quota(
    command: &Path,
    env: &BTreeMap<String, String>,
) -> Result<Vec<Value>, AcpFailure> {
    let mut cmd = Command::new(command);
    cmd.args(["--print", "/usage", "--output-format", "json"])
        .env_clear()
        .envs(env)
        .env_remove("ELECTRON_RUN_AS_NODE")
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| AcpFailure::ProcessSpawn {
        command: command.to_string_lossy().into_owned(),
        detail: e.to_string(),
        os_errno: e.raw_os_error(),
    })?;
    let mut stdout = child.stdout.take();
    let reader = std::thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(ref mut out) = stdout {
            let mut limited = out.take((MAX_QUOTA_STDOUT_BYTES + 1) as u64);
            if limited.read_to_end(&mut buf).is_err() {
                buf.clear();
            }
        }
        buf
    });
    let status =
        crate::authentication::wait_auth_child_exit_bounded(&mut child, RATE_LIMITS_QUERY_TIMEOUT);
    if !matches!(status, Ok(Some(_))) {
        graceful_shutdown_standalone_child(child, None);
        drop(reader.join());
        return Ok(Vec::new());
    }
    let bytes = reader.join().unwrap_or_default();
    if !status?.is_some_and(|s| s.success()) || bytes.len() > MAX_QUOTA_STDOUT_BYTES {
        return Ok(Vec::new());
    }
    let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(Vec::new());
    };
    Ok(parse_antigravity_cli_quota(&parsed).unwrap_or_default())
}

/// Ports `parseAntigravityCliQuota` from `apps/cli/src/agent/antigravity-quota.ts`.
pub(crate) fn parse_antigravity_cli_quota(raw: &Value) -> Option<Vec<Value>> {
    if raw.get("status").and_then(Value::as_str) != Some("SUCCESS") {
        return None;
    }
    if raw.get("num_turns").and_then(Value::as_u64) != Some(0) {
        return None;
    }
    let cmd = raw.get("command")?.as_object()?;
    if cmd.get("name").and_then(Value::as_str) != Some("usage") {
        return None;
    }
    let groups = cmd.get("data")?.get("groups")?.as_array()?;
    if groups.is_empty() || groups.len() > 32 {
        return None;
    }

    let mut windows = Vec::new();
    for group in groups {
        let name = group.get("name")?.as_str()?;
        if name.is_empty() || name.len() > 160 {
            return None;
        }
        let buckets = group.get("buckets")?.as_array()?;
        if buckets.is_empty() || buckets.len() > 16 {
            return None;
        }
        for bucket in buckets {
            let id = bucket.get("id")?.as_str()?;
            if id.is_empty() || id.len() > 160 {
                return None;
            }
            let duration = match bucket.get("window")?.as_str()? {
                "weekly" => SEVEN_DAYS_SECONDS,
                "5h" => FIVE_HOURS_SECONDS,
                _ => return None,
            };
            let remaining = bucket.get("remaining_fraction")?.as_f64()?;
            if !remaining.is_finite() || !(0.0..=1.0).contains(&remaining) {
                return None;
            }
            let resets = match bucket.get("reset_time") {
                None | Some(Value::Null) => Value::Null,
                Some(Value::String(ts)) => {
                    let secs = parse_rfc3339_offset_epoch_seconds(ts)?;
                    json!(secs)
                }
                Some(_) => return None,
            };
            windows.push(json!({
                "label": name,
                "usedPercent": (1.0 - remaining) * 100.0,
                "windowDurationSeconds": duration,
                "resetsAtEpochSeconds": resets,
            }));
        }
    }

    if windows.is_empty() {
        return None;
    }
    Some(vec![json!({
        "limitId": "antigravity",
        "scope": { "providerId": "antigravity" },
        "windows": windows,
    })])
}

/// Ports `parseQuota` from `apps/cli/src/agent/antigravity-quota.ts` for registry `antigravity-acp`.
pub(crate) fn parse_antigravity_markdown_quota(text: &str) -> Option<Vec<Value>> {
    let mut windows = Vec::new();
    let mut group: Option<String> = None;
    let mut in_quota = false;

    for raw_line in text.lines() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line == "### Quota Limits" {
            in_quota = true;
            continue;
        }
        if !in_quota {
            continue;
        }
        if line.starts_with("### ") {
            break;
        }
        if let Some(rest) = line.strip_prefix("- **").and_then(|s| s.strip_suffix("**"))
            && !rest.is_empty()
            && rest.len() <= 160
        {
            group = Some(rest.to_string());
            continue;
        }
        let Some(ref group_name) = group else {
            continue;
        };
        let trimmed = line.trim_start();
        if trimmed.len() == line.len() {
            continue;
        }
        let (duration, after_prefix) =
            if let Some(r) = trimmed.strip_prefix("- **Weekly Limit Remaining:** ") {
                (SEVEN_DAYS_SECONDS, r)
            } else if let Some(r) = trimmed.strip_prefix("- **Five Hour Limit Remaining:** ") {
                (FIVE_HOURS_SECONDS, r)
            } else {
                continue;
            };
        let Some((pct_str, tail)) = after_prefix.split_once("% remaining") else {
            continue;
        };
        let pct: f64 = pct_str.parse().ok()?;
        if !pct.is_finite() || !(0.0..=100.0).contains(&pct) {
            return None;
        }
        let reset_secs = if tail.is_empty() {
            None
        } else if let Some(inner) = tail
            .strip_prefix(" (resets ")
            .and_then(|s| s.strip_suffix(')'))
        {
            // Only interpret explicit UTC timestamps; never interpret unzoned dates locally.
            parse_utc_reset_epoch_seconds(inner)
        } else {
            continue;
        };
        windows.push(json!({
            "label": group_name,
            "usedPercent": 100.0 - pct,
            "windowDurationSeconds": duration,
            "resetsAtEpochSeconds": reset_secs.map(|s| json!(s)).unwrap_or(Value::Null),
        }));
    }

    if windows.is_empty() {
        return None;
    }
    Some(vec![json!({
        "limitId": "antigravity-acp",
        "scope": { "providerId": "antigravity" },
        "windows": windows,
    })])
}

/// Converts a proleptic Gregorian UTC date-time into Unix epoch seconds.
fn civil_utc_to_epoch(
    year: i64,
    month: u32,
    day: u32,
    hour: u32,
    min: u32,
    sec: u32,
) -> Option<i64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 59 {
        return None;
    }
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + u64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    Some(days * 86_400 + i64::from(hour) * 3_600 + i64::from(min) * 60 + i64::from(sec))
}

/// Parses RFC 3339 datetime with explicit offset (`Z` or `+HH:MM`/`-HH:MM`).
fn parse_rfc3339_offset_epoch_seconds(ts: &str) -> Option<i64> {
    let bytes = ts.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    let sep = bytes[10];
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    if bytes[4] != b'-' || bytes[7] != b'-' || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year: i64 = ts[0..4].parse().ok()?;
    let month: u32 = ts[5..7].parse().ok()?;
    let day: u32 = ts[8..10].parse().ok()?;
    let hour: u32 = ts[11..13].parse().ok()?;
    let min: u32 = ts[14..16].parse().ok()?;
    let sec: u32 = ts[17..19].parse().ok()?;

    let mut rest = &ts[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        rest = &after_dot[digits..];
    }
    let offset_secs: i64 = if rest == "Z" || rest == "z" {
        0
    } else if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) {
        let sign = if rest.starts_with('+') { 1i64 } else { -1i64 };
        if rest.as_bytes()[3] != b':' {
            return None;
        }
        let oh: i64 = rest[1..3].parse().ok()?;
        let om: i64 = rest[4..6].parse().ok()?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };

    let utc = civil_utc_to_epoch(year, month, day, hour, min, sec)?;
    Some(utc - offset_secs)
}

/// Parses UTC reset strings reported by Antigravity `/usage` (must end with ` UTC`).
fn parse_utc_reset_epoch_seconds(raw: &str) -> Option<i64> {
    let body = raw.strip_suffix(" UTC")?.trim();
    // Accept ISO-like `YYYY-MM-DD HH:MM(:SS)?` or `YYYY-MM-DDTHH:MM(:SS)?`.
    if body.len() >= 16 && body.as_bytes()[4] == b'-' && body.as_bytes()[7] == b'-' {
        let normalized = if body.len() == 16 {
            format!("{body}:00Z")
        } else {
            format!("{body}Z")
        };
        let secs = parse_rfc3339_offset_epoch_seconds(&normalized)?;
        return (secs > 0).then_some(secs);
    }
    // Accept English month formats like `Dec 23, 2026 15:30` or `Dec 23, 2026, 15:30:00`.
    let cleaned = body.replace(',', " ");
    let parts: Vec<&str> = cleaned.split_whitespace().collect();
    if parts.len() == 4 {
        let month = match parts[0].to_ascii_lowercase().as_str() {
            "jan" | "january" => 1,
            "feb" | "february" => 2,
            "mar" | "march" => 3,
            "apr" | "april" => 4,
            "may" => 5,
            "jun" | "june" => 6,
            "jul" | "july" => 7,
            "aug" | "august" => 8,
            "sep" | "september" => 9,
            "oct" | "october" => 10,
            "nov" | "november" => 11,
            "dec" | "december" => 12,
            _ => return None,
        };
        let day: u32 = parts[1].parse().ok()?;
        let year: i64 = parts[2].parse().ok()?;
        let time_parts: Vec<&str> = parts[3].split(':').collect();
        if time_parts.len() == 2 || time_parts.len() == 3 {
            let hour: u32 = time_parts[0].parse().ok()?;
            let min: u32 = time_parts[1].parse().ok()?;
            let sec: u32 = if time_parts.len() == 3 {
                time_parts[2].parse().ok()?
            } else {
                0
            };
            let secs = civil_utc_to_epoch(year, month, day, hour, min, sec)?;
            return (secs > 0).then_some(secs);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_antigravity_cli_quota_matches_ts_schema_and_rejects_guessed_shapes() {
        let real = json!({
            "status": "SUCCESS",
            "num_turns": 0,
            "command": {
                "name": "usage",
                "data": {
                    "groups": [{
                        "name": "Claude",
                        "buckets": [
                            {
                                "id": "b-5h",
                                "window": "5h",
                                "remaining_fraction": 0.25,
                                "reset_time": "2026-12-23T15:00:00Z"
                            },
                            {
                                "id": "b-wk",
                                "window": "weekly",
                                "remaining_fraction": 0.8
                            }
                        ]
                    }]
                }
            }
        });
        let parsed = parse_antigravity_cli_quota(&real).expect("valid antigravity cli quota");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["limitId"], "antigravity");
        assert_eq!(parsed[0]["scope"]["providerId"], "antigravity");
        let windows = parsed[0]["windows"].as_array().expect("windows");
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0]["label"], "Claude");
        assert_eq!(windows[0]["usedPercent"], 75.0);
        assert_eq!(windows[0]["windowDurationSeconds"], 18_000);
        assert_eq!(windows[0]["resetsAtEpochSeconds"], 1_798_038_000);
        assert_eq!(windows[1]["windowDurationSeconds"], 604_800);
        assert!(windows[1]["resetsAtEpochSeconds"].is_null());

        // Old guessed top-level buckets/windows formats must be rejected.
        assert!(parse_antigravity_cli_quota(&json!({ "buckets": [{ "id": "x" }] })).is_none());
        assert!(
            parse_antigravity_cli_quota(&json!({ "windows": [{ "usedPercent": 10 }] })).is_none()
        );
    }

    #[test]
    fn parse_antigravity_markdown_quota_parses_utc_and_ignores_unzoned_reset() {
        let md = "\
### Quota Limits
- **Gemini Pro**
  - **Five Hour Limit Remaining:** 60% remaining (resets 2026-12-23 15:00 UTC)
  - **Weekly Limit Remaining:** 85.5% remaining (resets 2026-12-30 15:00)
### Other
- **Ignored**
";
        let parsed = parse_antigravity_markdown_quota(md).expect("parsed markdown quota");
        assert_eq!(parsed[0]["limitId"], "antigravity-acp");
        assert_eq!(parsed[0]["scope"]["providerId"], "antigravity");
        let windows = parsed[0]["windows"].as_array().expect("windows");
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0]["label"], "Gemini Pro");
        assert_eq!(windows[0]["usedPercent"], 40.0);
        assert_eq!(windows[0]["windowDurationSeconds"], 18_000);
        assert_eq!(windows[0]["resetsAtEpochSeconds"], 1_798_038_000);
        assert_eq!(windows[1]["usedPercent"], 14.5);
        assert_eq!(windows[1]["windowDurationSeconds"], 604_800);
        assert!(windows[1]["resetsAtEpochSeconds"].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn query_acp_rate_limits_reads_extension_and_shuts_down_cleanly() {
        let dir = tempfile::tempdir().expect("tempdir");
        let script = dir.path().join("mock-quota-acp.mjs");
        std::fs::write(
            &script,
            r#"
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { _meta: { lody: { rateLimits: { version: 1, query: true } } } },
        agentInfo: { name: 'mock-quota', version: '1.0' }
      }
    });
  } else if (msg.method === '_lody/rate_limits/get') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        rateLimits: [
          { limitId: 'primary', scope: { providerId: 'custom' }, windows: [{ usedPercent: 25, windowDurationSeconds: 18000, resetsAtEpochSeconds: 1800000000 }] }
        ]
      }
    });
  }
});
"#,
        )
        .expect("write script");

        let cfg = AgentConfigRecord {
            id: "cfg-q".to_string(),
            cli_type: "custom".to_string(),
            agent_type: "custom".to_string(),
            name: "Mock Quota".to_string(),
            env: BTreeMap::new(),
            custom_acp: Some(lody_ports::CustomCommandSpec {
                command: std::path::PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
            }),
            runtime_overrides: None,
        };
        let limits = query_acp_rate_limits(
            &InFlightRegistry::default(),
            &ProtocolVersionCache::default(),
            &ManagedArtifactSource::Disabled,
            dir.path(),
            None,
            &cfg,
            &BTreeMap::new(),
        )
        .expect("query limits");
        assert_eq!(limits.len(), 1);
        assert_eq!(limits[0]["limitId"], "primary");
        assert_eq!(limits[0]["windows"][0]["usedPercent"], 25);
    }

    #[cfg(unix)]
    #[test]
    fn registry_antigravity_usage_scratch_session_waits_parses_and_deletes_session() {
        let dir = tempfile::tempdir().expect("tempdir");
        let deleted_marker = dir.path().join("deleted.txt");
        let script = dir.path().join("mock-ag-registry.mjs");
        std::fs::write(
            &script,
            format!(
                r#"
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({{ input: process.stdin }});
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
rl.on('line', (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ protocolVersion: 1, agentCapabilities: {{}}, agentInfo: {{ name: 'ag-reg', version: '1.0' }} }} }});
  }} else if (msg.method === 'session/new') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ sessionId: 'scratch-1' }} }});
    send({{ jsonrpc: '2.0', method: 'session/update', params: {{ sessionId: 'scratch-1', update: {{ sessionUpdate: 'available_commands_update', availableCommands: [{{ name: 'usage' }}] }} }} }});
  }} else if (msg.method === 'session/prompt') {{
    send({{ jsonrpc: '2.0', method: 'session/update', params: {{ sessionId: 'scratch-1', update: {{ sessionUpdate: 'agent_message_chunk', content: {{ type: 'text', text: '### Quota Limits\n- **Pro**\n  - **Five Hour Limit Remaining:** 30% remaining (resets 2026-12-23 15:00 UTC)\n' }} }} }} }});
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ stopReason: 'end_turn' }} }});
  }} else if (msg.method === 'session/delete') {{
    fs.writeFileSync({:?}, msg.params.sessionId, 'utf8');
    send({{ jsonrpc: '2.0', id: msg.id, result: {{}} }});
  }}
}});
"#,
                deleted_marker.to_string_lossy()
            ),
        )
        .expect("write mock ag registry script");

        let launch = launch::ResolvedLaunch {
            command: std::path::PathBuf::from("node"),
            args: vec![script.to_string_lossy().into_owned()],
            env: BTreeMap::new(),
            source_version: "antigravity-acp@1.0".to_string(),
            agent_identity_key: "registry:antigravity-acp".to_string(),
            handshake_timeout: Duration::from_secs(10),
            is_npx: false,
            npx_package_spec: None,
        };
        let limits = query_antigravity_registry_quota(&ProtocolVersionCache::default(), &launch)
            .expect("registry antigravity quota");
        assert_eq!(limits.len(), 1);
        assert_eq!(limits[0]["limitId"], "antigravity-acp");
        assert_eq!(limits[0]["scope"]["providerId"], "antigravity");
        assert_eq!(limits[0]["windows"][0]["usedPercent"], 70.0);
        assert_eq!(
            std::fs::read_to_string(&deleted_marker).expect("delete marker"),
            "scratch-1"
        );
    }

    #[test]
    fn builtin_quota_refresh_returns_empty_without_downloading_when_not_installed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg = AgentConfigRecord {
            id: "cfg-claude".to_string(),
            cli_type: "builtin".to_string(),
            agent_type: "claude".to_string(),
            name: "Claude".to_string(),
            env: BTreeMap::new(),
            custom_acp: None,
            runtime_overrides: None,
        };
        let limits = query_acp_rate_limits(
            &InFlightRegistry::default(),
            &ProtocolVersionCache::default(),
            &ManagedArtifactSource::OfflineBundle {
                bundle_dir: dir.path().join("nonexistent"),
            },
            dir.path(),
            None,
            &cfg,
            &BTreeMap::new(),
        )
        .expect("missing builtin binary must return empty without downloading");
        assert!(limits.is_empty());
    }
}
