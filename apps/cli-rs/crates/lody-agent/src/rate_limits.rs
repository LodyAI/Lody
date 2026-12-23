//! Standalone ACP provider quota queries (`_lody/rate_limits/get` and builtin Antigravity `/usage`).

use crate::NoopAcpEventSink;
use crate::extensions::lody_extension_methods;
use crate::launch::{LaunchRequest, resolve as resolve_acp_launch};
use crate::managed_runtime::InFlightRegistry;
use crate::protocol::ProtocolVersionCache;
use crate::session::ConnState;
use crate::session::handshake::{NegotiateOptions, negotiate};
use crate::session::process::{ProcessSupervisor, graceful_shutdown_standalone_child};
use crate::session::reader::{ReaderCallbacks, spawn_stdout_reader};
use crate::session::rpc::RpcChannel;
use lody_ports::{AcpFailure, AgentConfigRecord, ManagedArtifactSource};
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

/// Spawns an isolated short-lived ACP process, checks `rateLimits.query`, queries
/// `_lody/rate_limits/get` without creating a session, and shuts down the process tree.
#[allow(clippy::too_many_arguments)]
pub(crate) fn query_acp_rate_limits(
    in_flight: &InFlightRegistry,
    version_cache: &ProtocolVersionCache,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    config: &AgentConfigRecord,
    launch_paths: &BTreeMap<String, String>,
) -> Result<Vec<Value>, AcpFailure> {
    let noop = |_| {};
    let launch = resolve_acp_launch(&LaunchRequest::new(
        in_flight,
        source,
        install_root,
        proxy_url,
        config,
        launch_paths,
        &noop,
    ))?;

    if config.cli_type == "builtin" && config.agent_type == "antigravity" {
        return query_antigravity_cli_quota(&launch.command, &launch.env);
    }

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

fn extract_rate_limits_array(result: &Value) -> Vec<Value> {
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
    Ok(parse_antigravity_cli_quota(&parsed))
}

fn parse_antigravity_cli_quota(raw: &Value) -> Vec<Value> {
    if let Some(arr) = raw.get("rateLimits").and_then(Value::as_array) {
        return arr.iter().filter(|v| v.is_object()).cloned().collect();
    }
    // Antigravity `/usage --output-format json` emits `{ buckets: [...] }` or `{ windows: [...] }`.
    let mut out = Vec::new();
    let buckets = raw
        .get("buckets")
        .or_else(|| raw.get("windows"))
        .and_then(Value::as_array);
    if let Some(items) = buckets {
        for (idx, item) in items.iter().enumerate() {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let limit_id = obj
                .get("limitId")
                .or_else(|| obj.get("id"))
                .or_else(|| obj.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("antigravity-{idx}"));
            let mut entry = obj.clone();
            entry.insert("limitId".to_string(), json!(limit_id));
            out.push(Value::Object(entry));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn query_acp_rate_limits_reads_extension_and_shuts_down_cleanly() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("mock-quota-acp.mjs");
        std::fs::write(
            &script,
            r#"
import readline from "node:readline";
const send = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send(req.id, {
      result: {
        protocolVersion: 1,
        agentCapabilities: { _meta: { lody: { rateLimits: { version: 1, query: true } } } },
        agentInfo: { name: "mock-quota", version: "1.0" }
      }
    });
  } else if (req.method === "_lody/rate_limits/get") {
    send(req.id, {
      result: {
        rateLimits: [
          { limitId: "primary", primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1800000000 } }
        ]
      }
    });
  }
});
"#,
        )
        .unwrap();

        let cfg = AgentConfigRecord {
            id: "cfg-quota".to_string(),
            name: "Mock Quota".to_string(),
            cli_type: "custom".to_string(),
            agent_type: "custom".to_string(),
            env: BTreeMap::new(),
            runtime_overrides: None,
            custom_acp: Some(lody_ports::CustomCommandSpec {
                command: std::path::PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
            }),
        };
        let limits = query_acp_rate_limits(
            &InFlightRegistry::default(),
            &ProtocolVersionCache::default(),
            &ManagedArtifactSource::Disabled,
            temp.path(),
            None,
            &cfg,
            &BTreeMap::new(),
        )
        .expect("quota query succeeds");
        assert_eq!(limits.len(), 1);
        assert_eq!(limits[0]["limitId"], "primary");
        assert_eq!(limits[0]["primary"]["usedPercent"], 42);
    }
}
