use crate::current_epoch_ms_u64;
use lody_app::CustomCommandSpec;
use lody_ports::{AcpAuthMethodSummary, AcpCapabilityRefreshOutcome, AgentConfigRecord};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;

const ACP_CAPABILITY_CACHE_VERSION: u64 = 14;

fn normalize_cli_and_agent_type(
    raw_cli: Option<&str>,
    raw_agent: Option<&str>,
) -> (String, String) {
    let cli = raw_cli.map(str::trim).unwrap_or("");
    let agent = raw_agent.map(str::trim).unwrap_or("");
    if matches!(cli, "builtin" | "registry" | "custom") && !agent.is_empty() {
        return (cli.to_string(), agent.to_string());
    }
    if cli.is_empty() && matches!(agent, "claude" | "codex") {
        return ("builtin".to_string(), agent.to_string());
    }
    if matches!(cli, "claude" | "codex") {
        let resolved_agent = if agent.is_empty() { cli } else { agent };
        return ("builtin".to_string(), resolved_agent.to_string());
    }
    let resolved_cli = if matches!(cli, "builtin" | "registry" | "custom") {
        cli.to_string()
    } else {
        "builtin".to_string()
    };
    let resolved_agent = if !agent.is_empty() {
        agent.to_string()
    } else if !cli.is_empty() {
        cli.to_string()
    } else {
        "custom".to_string()
    };
    (resolved_cli, resolved_agent)
}

pub(crate) fn parse_agent_config_record(config_id: &str, raw: &Value) -> AgentConfigRecord {
    let (cli_type, agent_type) = normalize_cli_and_agent_type(
        raw.get("cliType").and_then(Value::as_str),
        raw.get("agentType").and_then(Value::as_str),
    );
    let id = raw
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(config_id)
        .to_string();
    let name = raw
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(agent_type.as_str())
        .to_string();
    let mut env = BTreeMap::new();
    if let Some(obj) = raw.get("env").and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                env.insert(k.clone(), s.to_string());
            }
        }
    }
    let custom_acp = raw.get("customAcp").and_then(|c| {
        let cmd = c
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let args = c
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        Some(CustomCommandSpec {
            command: PathBuf::from(cmd),
            args,
        })
    });
    let runtime_overrides = raw.get("runtimeOverrides").cloned();
    AgentConfigRecord {
        id,
        cli_type,
        agent_type,
        name,
        env,
        custom_acp,
        runtime_overrides,
    }
}

pub(crate) fn normalize_auth_methods_json(methods: &[AcpAuthMethodSummary]) -> Vec<Value> {
    methods
        .iter()
        .map(|m| {
            let mut obj = serde_json::Map::new();
            let method_type = match m.method_type.as_deref() {
                Some("env_var") => "env_var",
                Some("terminal") => "terminal",
                _ => "agent",
            };
            obj.insert("type".to_string(), json!(method_type));
            if !m.id.trim().is_empty() {
                obj.insert("id".to_string(), json!(m.id));
            }
            if !m.name.trim().is_empty() {
                obj.insert("name".to_string(), json!(m.name));
            }
            if let Some(desc) = &m.description
                && !desc.trim().is_empty()
            {
                obj.insert("description".to_string(), json!(desc));
            }
            if let Some(args) = &m.args {
                obj.insert("args".to_string(), json!(args));
            }
            Value::Object(obj)
        })
        .collect()
}

pub(crate) fn build_acp_capability_cache_entry(outcome: &AcpCapabilityRefreshOutcome) -> Value {
    let mut entry = serde_json::Map::new();
    entry.insert("cliType".to_string(), json!(outcome.cli_type));
    entry.insert("agentType".to_string(), json!(outcome.agent_type));
    entry.insert(
        "cacheVersion".to_string(),
        json!(ACP_CAPABILITY_CACHE_VERSION),
    );
    entry.insert("provenance".to_string(), json!("runtime"));
    if !outcome.source_version.trim().is_empty() {
        entry.insert("sourceVersion".to_string(), json!(outcome.source_version));
    }
    entry.insert("modes".to_string(), json!(outcome.modes));
    entry.insert("models".to_string(), json!(outcome.models));
    if !outcome.config_options.is_empty() {
        entry.insert("configOptions".to_string(), json!(outcome.config_options));
    }
    entry.insert(
        "availableCommands".to_string(),
        json!(outcome.available_commands),
    );
    if !outcome.auth_methods.is_empty() {
        entry.insert(
            "authMethods".to_string(),
            Value::Array(normalize_auth_methods_json(&outcome.auth_methods)),
        );
    }
    if outcome.session_fork {
        entry.insert("sessionFork".to_string(), json!(true));
    }
    if outcome.session_title {
        entry.insert("sessionTitle".to_string(), json!(true));
    }
    if outcome.acknowledged_steer {
        entry.insert("acknowledgedSteer".to_string(), json!(true));
    }
    if !outcome.goal_actions.is_empty() {
        entry.insert("goalActions".to_string(), json!(outcome.goal_actions));
    }
    entry.insert("fetchedAt".to_string(), json!(current_epoch_ms_u64()));
    Value::Object(entry)
}
