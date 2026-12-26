//! Isolated provider quota (`_lody/rate_limits/get` and built-in Antigravity CLI) queries.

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
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

const RATE_LIMITS_QUERY_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_QUOTA_STDOUT_BYTES: usize = 65_536;
const FIVE_HOURS_SECONDS: u64 = 18_000;
const SEVEN_DAYS_SECONDS: u64 = 604_800;

pub(crate) fn is_antigravity_builtin(config: &AgentConfigRecord) -> bool {
    config.cli_type == "builtin" && config.agent_type == "antigravity"
}

pub(crate) fn is_antigravity_quota_agent(config: &AgentConfigRecord) -> bool {
    is_antigravity_builtin(config)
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
