use lody_ports::{AgentConfigRecord, ErrorCode, PortError, PortErrorKind, PortResult};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

/// Resolves the saved provider for a session without choosing an implicit fallback.
pub(crate) fn resolve_loro_session_config(
    config_id: Option<&str>,
    cli_type: &str,
    agent_type: &str,
    configs: &[AgentConfigRecord],
) -> PortResult<AgentConfigRecord> {
    if let Some(config_id) = config_id {
        let Some(config) = configs.iter().find(|config| config.id == config_id) else {
            return Err(PortError::with_code(
                ErrorCode::NotFound,
                format!(
                    "agent configuration '{config_id}' is unavailable on this machine; it may have been deleted or its migration is incomplete"
                ),
            ));
        };
        if config.cli_type != cli_type || config.agent_type != agent_type {
            return Err(PortError::with_code(
                ErrorCode::InvalidInput,
                format!(
                    "agent configuration '{config_id}' is {}/{}, but the session requires {cli_type}/{agent_type}",
                    config.cli_type, config.agent_type
                ),
            ));
        }
        return Ok(config.clone());
    }

    let mut matches = configs
        .iter()
        .filter(|config| config.cli_type == cli_type && config.agent_type == agent_type);
    let Some(config) = matches.next() else {
        return Err(PortError::with_code(
            ErrorCode::NotFound,
            format!(
                "no machine agent configuration matches legacy session provider {cli_type}/{agent_type}"
            ),
        ));
    };
    if matches.next().is_some() {
        return Err(PortError::with_code(
            ErrorCode::Conflict,
            format!(
                "multiple machine agent configurations match legacy session provider {cli_type}/{agent_type}; choose an explicit agentConfigId"
            ),
        ));
    }
    Ok(config.clone())
}

/// Reads published Machine Flock agent-config rows from an exported Flock bundle.
pub(crate) fn machine_flock_agent_configs(bundle: &Value) -> PortResult<BTreeMap<String, Value>> {
    let mut configs = BTreeMap::new();
    for (key, value) in export_entries(bundle)? {
        if key.len() != 2
            || key[0] != "agentConfig"
            || !value.is_object()
            || value.get("needsReview").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let config_id = key[1].trim();
        if !config_id.is_empty() {
            configs.insert(config_id.to_string(), value);
        }
    }
    Ok(configs)
}

/// Reads all live Machine Flock provider rows (`agentConfig` including `needsReview`
/// plus pending `providerSetup` rows) for managed-profile reconciliation.
#[allow(dead_code)]
pub(crate) fn machine_flock_live_provider_configs(
    bundle: &Value,
) -> PortResult<BTreeMap<String, Value>> {
    let mut configs = BTreeMap::new();
    let mut setups = BTreeMap::new();
    for (key, value) in export_entries(bundle)? {
        if key.len() != 2 {
            continue;
        }
        let config_id = key[1].trim();
        if config_id.is_empty() {
            continue;
        }
        match key[0].as_str() {
            "agentConfig" if value.is_object() => {
                configs.insert(config_id.to_string(), value);
            }
            "providerSetup" => {
                if let Some(cfg) = value.get("config").filter(|v| v.is_object()) {
                    setups.insert(config_id.to_string(), cfg.clone());
                }
            }
            _ => {}
        }
    }
    for (id, cfg) in setups {
        configs.entry(id).or_insert(cfg);
    }
    Ok(configs)
}

/// Reads active legacy `agent-*` metadata rows, excluding deleted documents.
pub(crate) fn legacy_meta_agent_configs(bundle: &Value) -> PortResult<BTreeMap<String, Value>> {
    let mut active_doc_ids = BTreeSet::new();
    let mut records: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    for (key, value) in export_entries(bundle)? {
        if key.len() == 2 && key[0] == "e" && key[1].starts_with("agent-") {
            if value.as_bool() == Some(true) {
                active_doc_ids.insert(key[1].clone());
            }
            continue;
        }
        if key.len() == 2 && key[0] == "m" && key[1].starts_with("agent-") {
            if let Some(fields) = value.as_object() {
                records
                    .entry(key[1].clone())
                    .or_default()
                    .extend(fields.clone());
            }
            continue;
        }
        if key.len() == 3 && key[0] == "m" && key[1].starts_with("agent-") {
            records
                .entry(key[1].clone())
                .or_default()
                .insert(key[2].clone(), value);
        }
    }

    let mut configs = BTreeMap::new();
    for doc_id in active_doc_ids {
        let Some(config_id) = doc_id.strip_prefix("agent-") else {
            continue;
        };
        if !config_id.is_empty()
            && let Some(fields) = records.remove(&doc_id)
            && fields.get("needsReview").and_then(Value::as_bool) != Some(true)
        {
            configs.insert(config_id.to_string(), Value::Object(fields));
        }
    }
    Ok(configs)
}

fn export_entries(bundle: &Value) -> PortResult<Vec<(Vec<String>, Value)>> {
    let Some(entries) = bundle.get("entries").and_then(Value::as_object) else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Flock export is missing its entries object",
        ));
    };
    let mut rows = Vec::with_capacity(entries.len());
    for (serialized_key, record) in entries {
        let key_values: Vec<Value> = serde_json::from_str(serialized_key).map_err(|error| {
            PortError::from_source(
                PortErrorKind::Internal,
                "Flock export contains an invalid key".to_string(),
                error,
            )
        })?;
        let Some(key) = key_values
            .iter()
            .map(Value::as_str)
            .collect::<Option<Vec<_>>>()
        else {
            continue;
        };
        let Some(value) = record.get("d").filter(|value| !value.is_null()) else {
            continue;
        };
        rows.push((key.into_iter().map(str::to_string).collect(), value.clone()));
    }
    Ok(rows)
}
