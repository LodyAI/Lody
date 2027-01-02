//! Safe local Agent configuration, capability, and session-model actions for
//! Lody Next Desktop. Reuses daemon-side validation and private-store redaction;
//! never accepts executables, arbitrary args, tokens, auth URLs, or secrets from
//! a Renderer, and never returns raw secret values or host filesystem paths.

use super::{Host, port};
use lody_agent::launch::builtin::find_builtin_spec;
use lody_app::{ApplicationService, VerifiedPrincipal};
use lody_app_protocol::next::{Error, SessionId, WorkspaceId};
use lody_ports::{
    AcpCapabilityRefreshRequest, DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind,
};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, sync::Arc};
use uuid::Uuid;

const DEFAULT_PAGE: usize = 20;
const MAX_PAGE: usize = 50;
const MAX_ID_BYTES: usize = 128;
const MAX_NAME_BYTES: usize = 128;
const MAX_TEXT_BYTES: usize = 256;
const MAX_OPTION_CHOICES: usize = 64;
const MAX_CONFIG_OPTIONS: usize = 32;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    List {
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
        after: Option<String>,
        limit: Option<u16>,
    },
    Capabilities {
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
        #[serde(rename = "configId")]
        config_id: String,
        #[serde(default)]
        kind: CapabilityKind,
        after: Option<String>,
        limit: Option<u16>,
    },
    Probe {
        #[serde(rename = "configId")]
        config_id: String,
        #[serde(default)]
        force: bool,
        #[serde(default, rename = "readModelOptions")]
        read_model_options: bool,
    },
    BinaryStatus {
        #[serde(rename = "agentType")]
        agent_type: String,
    },
    InstallBinary {
        #[serde(rename = "agentType")]
        agent_type: String,
    },
    RateLimits {
        #[serde(rename = "configId")]
        config_id: String,
    },
    Delete {
        #[serde(rename = "operationId")]
        operation_id: String,
        #[serde(rename = "configId")]
        config_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
    },
    Rename {
        #[serde(rename = "operationId")]
        operation_id: String,
        #[serde(rename = "configId")]
        config_id: String,
        #[serde(rename = "expectedRevision")]
        expected_revision: u64,
        name: String,
    },
    SelectSessionModel {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "expectedSelection")]
        expected_selection: String,
        #[serde(rename = "agentConfigId")]
        agent_config_id: Option<String>,
        #[serde(default, rename = "modelId", deserialize_with = "deserialize_nullable")]
        model_id: Option<Option<String>>,
        #[serde(default, rename = "modeId", deserialize_with = "deserialize_nullable")]
        mode_id: Option<Option<String>>,
        #[serde(rename = "configOptionValues")]
        config_option_values: Option<Map<String, Value>>,
    },
}

#[derive(Default, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum CapabilityKind {
    #[default]
    Models,
    Modes,
    Options,
}

impl CapabilityKind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Models => "models",
            Self::Modes => "modes",
            Self::Options => "options",
        }
    }
}

fn deserialize_nullable<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

fn truncate_utf8(raw: &str, max_bytes: usize) -> String {
    let end = raw.floor_char_boundary(max_bytes);
    raw.get(..end).unwrap_or("").to_string()
}

fn validate_id(raw: &str, max_bytes: usize) -> Result<&str, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > max_bytes || trimmed.chars().any(char::is_control) {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed)
}

fn validate_page(after: Option<&str>, limit: Option<u16>) -> Result<(Option<&str>, usize), Error> {
    let cursor = match after {
        Some(raw) => Some(validate_id(raw, MAX_ID_BYTES)?),
        None => None,
    };
    let size = match limit {
        None => DEFAULT_PAGE,
        Some(n) if (1..=MAX_PAGE as u16).contains(&n) => usize::from(n),
        Some(_) => return Err(Error::InvalidRequest),
    };
    Ok((cursor, size))
}

fn validate_builtin_agent_type(raw: &str, require_managed: bool) -> Result<&str, Error> {
    let agent_type = validate_id(raw, MAX_ID_BYTES)?;
    let spec = find_builtin_spec(agent_type).ok_or(Error::InvalidRequest)?;
    if require_managed && spec.runtime_name.is_none() {
        return Err(Error::Unsupported);
    }
    Ok(agent_type)
}

fn sensitive_option_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    matches!(lower.as_str(), "__proto__" | "constructor" | "prototype")
        || ["secret", "password", "token", "authorization"]
            .iter()
            .any(|word| lower.contains(word))
        || lower.match_indices("api").any(|(idx, _)| {
            lower.get(idx.saturating_add(3)..).is_some_and(|rest| {
                rest.starts_with("key") || rest.get(1..).is_some_and(|r| r.starts_with("key"))
            })
        })
}

fn non_empty_trimmed(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn paginate_map(
    entries: BTreeMap<String, Value>,
    after: Option<&str>,
    limit: usize,
) -> (Vec<Value>, Option<String>, usize) {
    let total = entries.len();
    let mut rows: Vec<(String, Value)> = entries
        .into_iter()
        .filter(|(id, _)| after.is_none_or(|cursor| id.as_str() > cursor))
        .take(limit + 1)
        .collect();
    let more = rows.len() > limit;
    rows.truncate(limit);
    let next = more
        .then(|| rows.last().map(|(id, _)| id.clone()))
        .flatten();
    let items = rows.into_iter().map(|(_, item)| item).collect();
    (items, next, total)
}

fn sanitize_option_values(raw: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(obj) = raw.as_object() else {
        return out;
    };
    for (key, value) in obj {
        if out.len() >= MAX_CONFIG_OPTIONS {
            break;
        }
        let Ok(key) = validate_id(key, MAX_ID_BYTES) else {
            continue;
        };
        if sensitive_option_id(key) {
            continue;
        }
        match value {
            Value::Bool(b) => {
                out.insert(key.to_string(), Value::Bool(*b));
            }
            Value::String(s) if s.len() <= MAX_ID_BYTES && !s.chars().any(char::is_control) => {
                out.insert(key.to_string(), Value::String(s.clone()));
            }
            _ => {}
        }
    }
    out
}

fn sanitize_session_defaults(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    let mut out = Map::new();
    if let Some(model_id) = non_empty_trimmed(obj.get("modelId")) {
        out.insert(
            "modelId".to_string(),
            json!(truncate_utf8(model_id, MAX_ID_BYTES)),
        );
    }
    if let Some(mode_id) = non_empty_trimmed(obj.get("modeId")) {
        out.insert(
            "modeId".to_string(),
            json!(truncate_utf8(mode_id, MAX_ID_BYTES)),
        );
    }
    if let Some(opts) = obj.get("configOptionValues") {
        let clean = sanitize_option_values(opts);
        if !clean.is_empty() {
            out.insert("configOptionValues".to_string(), Value::Object(clean));
        }
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

/// Projects only safe, non-secret configuration fields for the owning machine.
/// Explicitly excludes `customAcp` commands/args, `runtimeOverrides` paths,
/// `env` values, `magpieGatewayUrl`, `codexAuth.baseUrl`, and account details.
fn project_config(cfg: &Value, machine_id: &str) -> Option<(String, Value)> {
    let obj = cfg.as_object()?;
    if non_empty_trimmed(obj.get("machineId")) != Some(machine_id) {
        return None;
    }
    let id = validate_id(non_empty_trimmed(obj.get("id"))?, MAX_ID_BYTES).ok()?;
    let cli_type = non_empty_trimmed(obj.get("cliType"))?;
    let agent_type = non_empty_trimmed(obj.get("agentType"))?;
    let name = non_empty_trimmed(obj.get("name")).unwrap_or(id);
    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let needs_review = obj
        .get("needsReview")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let revision = obj.get("revision").and_then(Value::as_u64).unwrap_or(1);
    let env_key_count = obj
        .get("env")
        .and_then(Value::as_object)
        .map_or(0, Map::len);

    let mut out = Map::new();
    out.insert("id".to_string(), json!(id));
    out.insert(
        "name".to_string(),
        json!(truncate_utf8(name, MAX_NAME_BYTES)),
    );
    out.insert(
        "cliType".to_string(),
        json!(truncate_utf8(cli_type, MAX_ID_BYTES)),
    );
    out.insert(
        "agentType".to_string(),
        json!(truncate_utf8(agent_type, MAX_ID_BYTES)),
    );
    out.insert("revision".to_string(), json!(revision));
    out.insert("enabled".to_string(), json!(enabled));
    out.insert("needsReview".to_string(), json!(needs_review));
    out.insert("hasCustomLaunch".to_string(), json!(cli_type == "custom"));
    out.insert("envKeyCount".to_string(), json!(env_key_count));
    if let Some(desc) = non_empty_trimmed(obj.get("description")) {
        out.insert(
            "description".to_string(),
            json!(truncate_utf8(desc, MAX_TEXT_BYTES)),
        );
    }
    if let Some(brand) = non_empty_trimmed(obj.get("brandId")) {
        out.insert(
            "brandId".to_string(),
            json!(truncate_utf8(brand, MAX_ID_BYTES)),
        );
    }
    if let Some(defaults) = sanitize_session_defaults(obj.get("sessionDefaults")) {
        out.insert("sessionDefaults".to_string(), defaults);
    }
    Some((id.to_string(), Value::Object(out)))
}

fn project_choices(raw: &Value, id_key: &str) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    let Some(items) = raw.as_array() else {
        return out;
    };
    for item in items {
        let Some(id) = item
            .get(id_key)
            .and_then(Value::as_str)
            .or_else(|| item.get("value").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= MAX_ID_BYTES)
        else {
            continue;
        };
        let name = non_empty_trimmed(item.get("name"))
            .or_else(|| non_empty_trimmed(item.get("label")))
            .unwrap_or(id);
        let mut row = Map::new();
        row.insert("id".to_string(), json!(id));
        row.insert(
            "name".to_string(),
            json!(truncate_utf8(name, MAX_NAME_BYTES)),
        );
        if let Some(desc) = non_empty_trimmed(item.get("description")) {
            row.insert(
                "description".to_string(),
                json!(truncate_utf8(desc, MAX_TEXT_BYTES)),
            );
        }
        out.insert(id.to_string(), Value::Object(row));
    }
    out
}

fn extract_option_choices(raw: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let Some(items) = raw.as_array() else {
        return out;
    };
    for item in items {
        let nested = item.get("options").and_then(Value::as_array);
        let iter: &[Value] = nested.map_or(std::slice::from_ref(item), Vec::as_slice);
        for choice in iter {
            if out.len() >= MAX_OPTION_CHOICES {
                return out;
            }
            let Some(val) = choice
                .get("value")
                .and_then(Value::as_str)
                .or_else(|| choice.get("id").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= MAX_ID_BYTES)
            else {
                continue;
            };
            let name = non_empty_trimmed(choice.get("name"))
                .or_else(|| non_empty_trimmed(choice.get("label")))
                .unwrap_or(val);
            out.push(json!({
                "value": val,
                "name": truncate_utf8(name, MAX_NAME_BYTES),
            }));
        }
    }
    out
}

fn project_options(raw: &Value) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    let Some(items) = raw.as_array() else {
        return out;
    };
    for opt in items {
        let Some(id) = non_empty_trimmed(opt.get("id"))
            .filter(|s| s.len() <= MAX_ID_BYTES && !sensitive_option_id(s))
        else {
            continue;
        };
        let opt_type = if opt.get("type").and_then(Value::as_str) == Some("boolean") {
            "boolean"
        } else {
            "select"
        };
        let name = non_empty_trimmed(opt.get("name")).unwrap_or(id);
        let mut row = Map::new();
        row.insert("id".to_string(), json!(id));
        row.insert(
            "name".to_string(),
            json!(truncate_utf8(name, MAX_NAME_BYTES)),
        );
        row.insert("type".to_string(), json!(opt_type));
        if opt_type == "select" {
            let choices = extract_option_choices(&opt["options"]);
            row.insert("choices".to_string(), Value::Array(choices));
        }
        out.insert(id.to_string(), Value::Object(row));
    }
    out
}

fn project_capabilities(
    config_id: &str,
    raw: Option<&Value>,
    kind: CapabilityKind,
    after: Option<&str>,
    limit: usize,
) -> Value {
    let Some(raw) = raw else {
        return json!({
            "configId": config_id,
            "kind": kind.as_str(),
            "available": false,
            "items": [],
            "next": Value::Null,
            "total": 0,
        });
    };
    let entries = match kind {
        CapabilityKind::Models => project_choices(&raw["models"], "modelId"),
        CapabilityKind::Modes => project_choices(&raw["modes"], "id"),
        CapabilityKind::Options => project_options(&raw["configOptions"]),
    };
    let (items, next, total) = paginate_map(entries, after, limit);
    let mut out = Map::new();
    out.insert("configId".to_string(), json!(config_id));
    out.insert("kind".to_string(), json!(kind.as_str()));
    out.insert("available".to_string(), json!(true));
    if let Some(ver) = non_empty_trimmed(raw.get("sourceVersion")) {
        out.insert(
            "sourceVersion".to_string(),
            json!(truncate_utf8(ver, MAX_ID_BYTES)),
        );
    }
    if let Some(ts) = raw.get("fetchedAt").and_then(Value::as_u64) {
        out.insert("fetchedAt".to_string(), json!(ts));
    }
    if let Some(flag) = raw.get("sessionTitle").and_then(Value::as_bool) {
        out.insert("sessionTitle".to_string(), json!(flag));
    }
    if let Some(flag) = raw.get("sessionFork").and_then(Value::as_bool) {
        out.insert("sessionFork".to_string(), json!(flag));
    }
    if let Some(flag) = raw.get("sessionForkWorktree").and_then(Value::as_bool) {
        out.insert("sessionForkWorktree".to_string(), json!(flag));
    }
    out.insert("items".to_string(), Value::Array(items));
    out.insert("next".to_string(), json!(next));
    out.insert("total".to_string(), json!(total));
    Value::Object(out)
}

fn project_binary_status(status: lody_ports::AcpBinaryStatus) -> Value {
    let mut out = Map::new();
    out.insert("agentType".to_string(), json!(status.agent_type));
    out.insert("status".to_string(), json!(status.status));
    if let Some(version) = status.version {
        out.insert("version".to_string(), json!(version));
    }
    if let Some(current) = status.current {
        out.insert("current".to_string(), json!(current));
    }
    if let Some(required) = status.required {
        out.insert("required".to_string(), json!(required));
    }
    if let Some(error) = status.error {
        out.insert(
            "error".to_string(),
            json!(truncate_utf8(&error, MAX_TEXT_BYTES)),
        );
    }
    Value::Object(out)
}

fn project_binary_install(outcome: lody_ports::AcpBinaryInstallOutcome) -> Value {
    let mut out = Map::new();
    out.insert("agentType".to_string(), json!(outcome.agent_type));
    out.insert("success".to_string(), json!(outcome.success));
    if let Some(version) = outcome.version {
        out.insert("version".to_string(), json!(version));
    }
    if let Some(error) = outcome.error {
        out.insert(
            "error".to_string(),
            json!(truncate_utf8(&error, MAX_TEXT_BYTES)),
        );
    }
    Value::Object(out)
}

fn project_probe_outcome(outcome: lody_ports::AcpCapabilityRefreshOutcome) -> Value {
    let mut out = Map::new();
    out.insert("configId".to_string(), json!(outcome.config_id));
    out.insert("cliType".to_string(), json!(outcome.cli_type));
    out.insert("agentType".to_string(), json!(outcome.agent_type));
    out.insert("success".to_string(), json!(outcome.success));
    out.insert("authRequired".to_string(), json!(outcome.auth_required));
    out.insert(
        "sourceVersion".to_string(),
        json!(truncate_utf8(&outcome.source_version, MAX_ID_BYTES)),
    );
    out.insert("modelCount".to_string(), json!(outcome.models.len()));
    out.insert("modeCount".to_string(), json!(outcome.modes.len()));
    let safe_options = outcome
        .config_options
        .iter()
        .filter(|o| !sensitive_option_id(&o.id))
        .count();
    out.insert("optionCount".to_string(), json!(safe_options));
    out.insert("sessionFork".to_string(), json!(outcome.session_fork));
    out.insert("sessionTitle".to_string(), json!(outcome.session_title));
    out.insert(
        "acknowledgedSteer".to_string(),
        json!(outcome.acknowledged_steer),
    );
    out.insert(
        "rateLimitsQuery".to_string(),
        json!(outcome.rate_limits_query),
    );
    if let Some(error) = outcome.error {
        out.insert(
            "error".to_string(),
            json!(truncate_utf8(&error, MAX_TEXT_BYTES)),
        );
    }
    Value::Object(out)
}

fn has_native_session(meta: &Map<String, Value>) -> bool {
    meta.get("acpSessionId")
        .is_some_and(|id| !id.is_null() && id.as_str().is_none_or(|s| !s.trim().is_empty()))
}

fn same_binding(meta: &Map<String, Value>, cfg: &Value) -> bool {
    non_empty_trimmed(meta.get("agentConfigId")) == cfg["id"].as_str()
        && ["agentType", "cliType"].iter().all(|key| {
            meta.get(*key)
                .is_none_or(|old| old.is_null() || old == &cfg[*key])
        })
}

// Bind a pick to the exact session settings and provider catalog the user
// saw. Other sessions' edits and unrelated fields do not invalidate a pick.
fn selection_token(
    sid: &str,
    meta: &Map<String, Value>,
    cfg: &Value,
    cap: Option<&Value>,
) -> Result<String, Error> {
    let fields = [
        "agentConfigId",
        "cliType",
        "agentType",
        "modelId",
        "modeId",
        "configOptionValues",
        "acpSessionId",
    ]
    .map(|key| meta.get(key));
    let target = [
        "id",
        "machineId",
        "agentType",
        "cliType",
        "revision",
        "enabled",
        "needsReview",
    ]
    .map(|key| cfg.get(key));
    let bytes = serde_json::to_vec(&(sid, fields, target, cap)).map_err(|_| Error::Unconfirmed)?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn selection_view(
    sid: &str,
    meta: &Map<String, Value>,
    cfg: &Value,
    cap: Option<&Value>,
) -> Result<Value, Error> {
    let current = non_empty_trimmed(meta.get("agentConfigId"));
    let same = same_binding(meta, cfg);
    let current = current.filter(|id| same || Some(*id) != cfg["id"].as_str());
    let mut view = json!({
        "sessionId":sid, "agentConfigId":current,
        "token":selection_token(sid, meta, cfg, cap)?,
        "requiresNewSession":!same && has_native_session(meta),
        "archived":lody_app::local_roost::archived(meta),
    });
    if same {
        for key in ["modelId", "modeId"] {
            if let Some(value) =
                non_empty_trimmed(meta.get(key)).filter(|v| validate_id(v, MAX_ID_BYTES).is_ok())
                && let Some(obj) = view.as_object_mut()
            {
                obj.insert(key.to_owned(), json!(value));
            }
        }
        if let (Some(cap), Some(raw)) = (cap, meta.get("configOptionValues")) {
            let options = project_options(cap.get("configOptions").unwrap_or(&Value::Null));
            let mut values = sanitize_option_values(raw);
            values.retain(|key, _| options.contains_key(key));
            if let Some(obj) = view.as_object_mut() {
                obj.insert("configOptionValues".to_owned(), Value::Object(values));
            }
        }
    }
    Ok(view)
}

struct SessionModelSelection<'a> {
    agent_config_id: Option<&'a str>,
    model_id: Option<Option<&'a str>>,
    mode_id: Option<Option<&'a str>>,
    config_option_values: Option<&'a Map<String, Value>>,
}

struct SessionModelPatch {
    patch: Map<String, Value>,
    clear: Vec<String>,
}

fn build_session_model_patch(
    session_meta: &Map<String, Value>,
    target_cfg: &Value,
    capability: Option<&Value>,
    req: SessionModelSelection<'_>,
) -> Result<SessionModelPatch, Error> {
    if req.agent_config_id.is_none()
        && req.model_id.is_none()
        && req.mode_id.is_none()
        && req.config_option_values.is_none()
    {
        return Err(Error::InvalidRequest);
    }
    let cfg_id = non_empty_trimmed(target_cfg.get("id")).ok_or(Error::InvalidRequest)?;
    let cli_type = non_empty_trimmed(target_cfg.get("cliType")).ok_or(Error::InvalidRequest)?;
    let agent_type = non_empty_trimmed(target_cfg.get("agentType")).ok_or(Error::InvalidRequest)?;
    if target_cfg.get("enabled").and_then(Value::as_bool) == Some(false)
        || target_cfg.get("needsReview").and_then(Value::as_bool) == Some(true)
    {
        return Err(Error::InvalidRequest);
    }

    let models = capability.map(|c| project_choices(&c["models"], "modelId"));
    let modes = capability.map(|c| project_choices(&c["modes"], "id"));
    let options = capability.map(|c| project_options(&c["configOptions"]));

    let mut patch = Map::new();
    let mut clear = Vec::new();

    let switching = !same_binding(session_meta, target_cfg);
    if req.agent_config_id.is_some_and(|id| id != cfg_id)
        || (switching && req.agent_config_id.is_none())
    {
        return Err(Error::InvalidRequest);
    }
    if switching {
        if has_native_session(session_meta) {
            return Err(Error::Unsupported);
        }
        patch.insert("agentConfigId".to_string(), json!(cfg_id));
        patch.insert("cliType".to_string(), json!(cli_type));
        patch.insert("agentType".to_string(), json!(agent_type));
        if req.model_id.is_none() {
            clear.push("modelId".to_string());
        }
        if req.mode_id.is_none() {
            clear.push("modeId".to_string());
        }
        if req.config_option_values.is_none() {
            clear.push("configOptionValues".to_string());
        }
    }

    if let Some(model_update) = req.model_id {
        match model_update {
            None => clear.push("modelId".to_string()),
            Some(raw) => {
                let model_id = validate_id(raw, MAX_ID_BYTES)?;
                let Some(catalog) = &models else {
                    return Err(Error::Unsupported);
                };
                if catalog.is_empty() || !catalog.contains_key(model_id) {
                    return Err(Error::InvalidRequest);
                }
                patch.insert("modelId".to_string(), json!(model_id));
            }
        }
    }

    if let Some(mode_update) = req.mode_id {
        match mode_update {
            None => clear.push("modeId".to_string()),
            Some(raw) => {
                let mode_id = validate_id(raw, MAX_ID_BYTES)?;
                let Some(catalog) = &modes else {
                    return Err(Error::Unsupported);
                };
                if catalog.is_empty() || !catalog.contains_key(mode_id) {
                    return Err(Error::InvalidRequest);
                }
                patch.insert("modeId".to_string(), json!(mode_id));
            }
        }
    }

    // The sanitized view is for display only. In-place edits must retain
    // options outside the current page and unknown keys from newer clients.
    let mut merged = if switching {
        Map::new()
    } else {
        match session_meta.get("configOptionValues") {
            None | Some(Value::Null) => Map::new(),
            Some(Value::Object(values)) => values.clone(),
            _ => return Err(Error::InvalidRequest),
        }
    };
    let dropped_model = req.model_id.is_some() && merged.remove("model").is_some();
    let dropped_mode = req.mode_id.is_some() && merged.remove("mode").is_some();
    if let Some(updates) = req.config_option_values {
        if updates.is_empty() || updates.len() > MAX_CONFIG_OPTIONS {
            return Err(Error::InvalidRequest);
        }
        for (raw_key, value) in updates {
            let key = validate_id(raw_key, MAX_ID_BYTES)?;
            if key != raw_key
                || sensitive_option_id(key)
                || (key == "model" && req.model_id.is_some())
                || (key == "mode" && req.mode_id.is_some())
            {
                return Err(Error::InvalidRequest);
            }
            // An older scalar takes precedence over its generic ACP option.
            if !switching && !value.is_null() && matches!(key, "model" | "mode") {
                clear.push(format!("{key}Id"));
            }
            if value.is_null() {
                if !options.as_ref().is_some_and(|opts| opts.contains_key(key)) {
                    return Err(Error::InvalidRequest);
                }
                merged.remove(key);
                continue;
            }
            let normalized = match value {
                Value::Bool(b) => Value::Bool(*b),
                Value::String(s) => Value::String(validate_id(s, MAX_ID_BYTES)?.to_string()),
                _ => return Err(Error::InvalidRequest),
            };
            if let Some(opt_spec) = options.as_ref().and_then(|map| map.get(key)) {
                let opt_type = opt_spec.get("type").and_then(Value::as_str);
                match (opt_type, &normalized) {
                    (Some("boolean"), Value::Bool(_)) => {}
                    (Some("select"), Value::String(chosen)) => {
                        let choices = opt_spec.get("choices").and_then(Value::as_array);
                        if !choices.is_some_and(|list| {
                            !list.is_empty()
                                && list.iter().any(|c| {
                                    c.get("value").and_then(Value::as_str) == Some(chosen.as_str())
                                })
                        }) {
                            return Err(Error::InvalidRequest);
                        }
                    }
                    _ => return Err(Error::InvalidRequest),
                }
            } else if key == "model" {
                let Some(catalog) = &models else {
                    return Err(Error::Unsupported);
                };
                let Some(chosen) = normalized.as_str() else {
                    return Err(Error::InvalidRequest);
                };
                if catalog.is_empty() || !catalog.contains_key(chosen) {
                    return Err(Error::InvalidRequest);
                }
            } else if key == "mode" {
                let Some(catalog) = &modes else {
                    return Err(Error::Unsupported);
                };
                let Some(chosen) = normalized.as_str() else {
                    return Err(Error::InvalidRequest);
                };
                if catalog.is_empty() || !catalog.contains_key(chosen) {
                    return Err(Error::InvalidRequest);
                }
            } else if capability.is_none() {
                return Err(Error::Unsupported);
            } else {
                return Err(Error::InvalidRequest);
            }
            merged.insert(key.to_string(), normalized);
        }
    }
    if req.config_option_values.is_some() || dropped_model || dropped_mode {
        if merged.is_empty() {
            clear.push("configOptionValues".to_string());
        } else {
            patch.insert("configOptionValues".to_string(), Value::Object(merged));
        }
    }

    Ok(SessionModelPatch { patch, clear })
}

fn check_control_list_response(outcome: Value) -> Result<Value, Error> {
    if outcome.get("ok").and_then(Value::as_bool) != Some(true) {
        return match outcome.get("code").and_then(Value::as_str) {
            Some("unavailable") => Err(Error::Busy),
            Some("invalid") => Err(Error::InvalidRequest),
            _ => Err(Error::Unconfirmed),
        };
    }
    Ok(outcome)
}

fn list_owner_agent_configs(
    runtime: &lody_runtime::DaemonRuntime,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
) -> Result<(Vec<Value>, usize, usize), Error> {
    let outcome = check_control_list_response(
        runtime
            .control_machine_agent_config(caller, ws, json!({ "action": "list" }))
            .map_err(port)?,
    )?;
    let configs = outcome
        .get("configs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let preparing = outcome
        .get("preparing")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let pending_review = outcome
        .get("pendingReview")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    Ok((configs, preparing, pending_review))
}

fn read_cached_capability(
    hub: Option<&lody_engine::LoroEngineHub>,
    ws: &WorkspaceId,
    machine_id: &str,
    config_id: &str,
) -> Result<Option<Value>, Error> {
    let Some(hub) = hub else {
        return Err(Error::Unsupported);
    };
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{machine_id}", ws.0),
    };
    hub.flock_get_value(ws, &mf_room, &["acpCapability", config_id])
        .map_err(port)
}

enum AgentMutation {
    Delete,
    Rename(String),
}

fn validate_agent_mutation(
    operation_id: &str,
    config_id: &str,
    expected_revision: u64,
) -> Result<(String, String), Error> {
    let op_id = operation_id.trim().to_string();
    if op_id.len() != 36 || Uuid::parse_str(&op_id).is_err() {
        return Err(Error::InvalidRequest);
    }
    let cfg_id = validate_id(config_id, MAX_ID_BYTES)?.to_string();
    if expected_revision == 0 {
        return Err(Error::InvalidRequest);
    }
    Ok((op_id, cfg_id))
}

fn project_mutation_outcome(outcome: &Value, include_error: bool) -> Value {
    let mut out = Map::new();
    out.insert(
        "ok".to_string(),
        json!(outcome.get("ok").and_then(Value::as_bool) == Some(true)),
    );
    if let Some(code) = non_empty_trimmed(outcome.get("code")) {
        out.insert("code".to_string(), json!(truncate_utf8(code, MAX_ID_BYTES)));
    }
    if let Some(error) = non_empty_trimmed(outcome.get("error")).filter(|_| include_error) {
        out.insert(
            "error".to_string(),
            json!(truncate_utf8(error, MAX_TEXT_BYTES)),
        );
    }
    if let Some(rev) = outcome.get("revision").and_then(Value::as_u64) {
        out.insert("revision".to_string(), json!(rev));
    }
    Value::Object(out)
}

fn require_owner_config(
    runtime: &lody_runtime::DaemonRuntime,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    machine_id: &str,
    config_id: &str,
) -> Result<Value, Error> {
    let (configs, _, _) = list_owner_agent_configs(runtime, caller, ws)?;
    configs
        .into_iter()
        .find(|cfg| {
            non_empty_trimmed(cfg.get("id")) == Some(config_id)
                && non_empty_trimmed(cfg.get("machineId")) == Some(machine_id)
        })
        .ok_or(Error::Unauthorized)
}

impl Host {
    async fn run_agent_mutation(
        &self,
        runtime: Arc<lody_runtime::DaemonRuntime>,
        operation_id: &str,
        config_id: &str,
        expected_revision: u64,
        mutation: AgentMutation,
    ) -> Result<Value, Error> {
        let (operation_id, config_id) =
            validate_agent_mutation(operation_id, config_id, expected_revision)?;
        let caller = self.caller();
        let ws = self.owner.ws.clone();
        let machine_id = self.owner.machine.0.clone();
        let cancel = self.cancel.clone();
        let include_error = matches!(mutation, AgentMutation::Delete);
        let outcome = tokio::task::spawn_blocking(move || {
            if cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            let _cfg = require_owner_config(&runtime, &caller, &ws, &machine_id, &config_id)?;
            let res = match mutation {
                AgentMutation::Delete => runtime.control_machine_agent_config(
                    &caller,
                    &ws,
                    json!({
                        "action": "delete",
                        "operationId": operation_id,
                        "id": config_id,
                        "expectedRevision": expected_revision,
                    }),
                ),
                AgentMutation::Rename(name) => runtime.rename_local_machine_agent(
                    &caller,
                    &ws,
                    &operation_id,
                    &config_id,
                    expected_revision,
                    &name,
                ),
            };
            res.map_err(|err| {
                if err.kind == PortErrorKind::Conflict {
                    Error::Stale
                } else {
                    port(err)
                }
            })
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;
        self.verify().await?;
        Ok(project_mutation_outcome(&outcome, include_error))
    }

    /// Handles safe, owner-scoped local Agent configuration, capability, and
    /// session-model selection operations for Desktop Next.
    pub(super) async fn agents(&self, data: Value) -> Result<Value, Error> {
        self.verify().await?;
        let req: Request = serde_json::from_value(data).map_err(|_| Error::InvalidRequest)?;
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let caller = self.caller();
        let ws = self.owner.ws.clone();
        let machine_id = self.owner.machine.0.clone();
        let hub = self.server.owned_engine_hub.clone();
        let cancel = self.cancel.clone();

        match req {
            Request::List {
                session_id,
                after,
                limit,
            } => {
                let current_agent_id = if let Some(sid) = session_id {
                    let meta =
                        self.session(&SessionId(validate_id(&sid, MAX_ID_BYTES)?.to_owned()))?;
                    non_empty_trimmed(meta.get("agentConfigId")).map(str::to_owned)
                } else {
                    None
                };
                let (cursor, page_size) = validate_page(after.as_deref(), limit)?;
                let cursor = cursor.map(str::to_owned);
                let result = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    let (configs, preparing_count, pending_review_count) =
                        list_owner_agent_configs(&runtime, &caller, &ws)?;
                    let entries = configs
                        .iter()
                        .filter_map(|cfg| project_config(cfg, &machine_id))
                        .collect();
                    let (mut items, next, total) =
                        paginate_map(entries, cursor.as_deref(), page_size);
                    for row in &mut items {
                        if let Some(id) = row["id"].as_str()
                            && let Ok(Some(cap)) =
                                read_cached_capability(hub.as_deref(), &ws, &machine_id, id)
                        {
                            row["hasCapabilities"] = json!(true);
                            row["modelCount"] = json!(
                                project_choices(
                                    cap.get("models").unwrap_or(&Value::Null),
                                    "modelId"
                                )
                                .len()
                            );
                            if let Some(ts) = cap.get("fetchedAt").and_then(Value::as_u64) {
                                row["capabilitiesFetchedAt"] = json!(ts);
                            }
                        }
                    }
                    Ok(json!({
                        "currentAgentId": current_agent_id,
                        "items": items,
                        "next": next,
                        "total": total,
                        "preparingCount": preparing_count,
                        "pendingReviewCount": pending_review_count,
                    }))
                })
                .await
                .map_err(|_| Error::Unconfirmed)??;
                self.verify().await?;
                Ok(result)
            }
            Request::Capabilities {
                session_id,
                config_id,
                kind,
                after,
                limit,
            } => {
                let context = if let Some(sid) = session_id {
                    let session = SessionId(validate_id(&sid, MAX_ID_BYTES)?.to_owned());
                    let meta = self.session(&session)?;
                    Some((session, meta))
                } else {
                    None
                };
                let config_id = validate_id(&config_id, MAX_ID_BYTES)?.to_string();
                let (cursor, page_size) = validate_page(after.as_deref(), limit)?;
                let cursor = cursor.map(str::to_owned);
                let result = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    let cfg =
                        require_owner_config(&runtime, &caller, &ws, &machine_id, &config_id)?;
                    let raw = read_cached_capability(hub.as_deref(), &ws, &machine_id, &config_id)?;
                    let mut page = project_capabilities(
                        &config_id,
                        raw.as_ref(),
                        kind,
                        cursor.as_deref(),
                        page_size,
                    );
                    if let Some((sid, meta)) = context
                        && let Some(obj) = page.as_object_mut()
                    {
                        obj.insert(
                            "selection".to_owned(),
                            selection_view(&sid.0, &meta, &cfg, raw.as_ref())?,
                        );
                    }
                    Ok(page)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??;
                self.verify().await?;
                Ok(result)
            }
            Request::Probe {
                config_id,
                force,
                read_model_options,
            } => {
                let config_id = validate_id(&config_id, MAX_ID_BYTES)?.to_string();
                let outcome = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    let _cfg =
                        require_owner_config(&runtime, &caller, &ws, &machine_id, &config_id)?;
                    runtime
                        .refresh_acp_capabilities(
                            &caller,
                            &AcpCapabilityRefreshRequest {
                                workspace_id: ws,
                                config_id,
                                force,
                                read_model_options,
                            },
                            &|_| {},
                        )
                        .map_err(port)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??;
                self.verify().await?;
                Ok(project_probe_outcome(outcome))
            }
            Request::BinaryStatus { agent_type } => {
                let agent_type = validate_builtin_agent_type(&agent_type, false)?.to_string();
                let status = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    runtime
                        .acp_binary_status(&caller, &agent_type)
                        .map_err(port)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??;
                self.verify().await?;
                Ok(project_binary_status(status))
            }
            Request::InstallBinary { agent_type } => {
                let agent_type = validate_builtin_agent_type(&agent_type, true)?.to_string();
                let outcome = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    runtime
                        .install_acp_binary(&caller, &agent_type, &|_| {})
                        .map_err(port)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??;
                self.verify().await?;
                Ok(project_binary_install(outcome))
            }
            Request::RateLimits { config_id } => {
                let config_id = validate_id(&config_id, MAX_ID_BYTES)?.to_string();
                let (config_id, updated) = tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    let _cfg =
                        require_owner_config(&runtime, &caller, &ws, &machine_id, &config_id)?;
                    let updated = runtime
                        .refresh_provider_rate_limits(&caller, &ws, &config_id)
                        .map_err(port)?;
                    Ok((config_id, updated))
                })
                .await
                .map_err(|_| Error::Unconfirmed)??;
                self.verify().await?;
                Ok(json!({ "configId": config_id, "updated": updated }))
            }
            Request::Delete {
                operation_id,
                config_id,
                expected_revision,
            } => {
                self.run_agent_mutation(
                    runtime,
                    &operation_id,
                    &config_id,
                    expected_revision,
                    AgentMutation::Delete,
                )
                .await
            }
            Request::Rename {
                operation_id,
                config_id,
                expected_revision,
                name,
            } => {
                let name = validate_id(&name, MAX_NAME_BYTES)?.to_owned();
                self.run_agent_mutation(
                    runtime,
                    &operation_id,
                    &config_id,
                    expected_revision,
                    AgentMutation::Rename(name),
                )
                .await
            }
            Request::SelectSessionModel {
                session_id,
                expected_selection,
                agent_config_id,
                model_id,
                mode_id,
                config_option_values,
            } => {
                let sid = SessionId(validate_id(&session_id, MAX_ID_BYTES)?.to_owned());
                if expected_selection.len() != 64
                    || !expected_selection.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return Err(Error::InvalidRequest);
                }
                let header = self.session(&sid)?;
                let explicit = agent_config_id
                    .as_deref()
                    .map(|id| validate_id(id, MAX_ID_BYTES))
                    .transpose()?;
                let target = explicit
                    .or_else(|| non_empty_trimmed(header.get("agentConfigId")))
                    .ok_or(Error::InvalidRequest)?;
                let submission = runtime.local_roost_submission(&ws, &sid).await;
                let result = self
                    .window
                    .next_edit_session_model(&ws, &sid.0, || async {
                        let edit = runtime
                            .prepare_local_session_edit(
                                self.caller(),
                                self.owner.machine.clone(),
                                ws.clone(),
                                sid.clone(),
                                false,
                            )
                            .await?;
                        let changed =
                            || PortError::new(PortErrorKind::Conflict, "session model changed");
                        let meta = edit.sessions.get(&sid.0).ok_or_else(changed)?;
                        if lody_app::local_roost::archived(meta) {
                            return Err(changed());
                        }
                        if meta.get("status").is_some_and(|s| {
                            !s.is_null()
                                && !lody_app::local_roost::status_str(Some(s)).is_some_and(|s| {
                                    matches!(
                                        s.to_ascii_lowercase().as_str(),
                                        "idle" | "failed" | "error"
                                    )
                                })
                        }) || meta.get("awaitingUserSince").is_some_and(Value::is_number)
                            || non_empty_trimmed(meta.get("processingUserMsgId"))
                                .or_else(|| non_empty_trimmed(meta.get("processingOwnedInputId")))
                                .is_some_and(|id| {
                                    Some(id) != non_empty_trimmed(meta.get("lastHandledUserMsgId"))
                                })
                        {
                            return Err(PortError::new(
                                PortErrorKind::Unavailable,
                                "session is active",
                            ));
                        }
                        if self.verify().await.is_err() {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "local owner changed",
                            ));
                        }
                        let (rt, caller, ws, machine, hub, config_id) = (
                            runtime.clone(),
                            caller.clone(),
                            ws.clone(),
                            machine_id.clone(),
                            hub.clone(),
                            target.to_owned(),
                        );
                        let (cfg, cap) = tokio::task::spawn_blocking(move || {
                            let cfg =
                                require_owner_config(&rt, &caller, &ws, &machine, &config_id)?;
                            let cap =
                                read_cached_capability(hub.as_deref(), &ws, &machine, &config_id)?;
                            Ok::<_, Error>((cfg, cap))
                        })
                        .await
                        .map_err(|_| PortError::new(PortErrorKind::Internal, "agent read failed"))?
                        .map_err(|_| changed())?;
                        let cap = cap.as_ref().ok_or_else(changed)?;
                        if selection_token(&sid.0, meta, &cfg, Some(cap)).map_err(|_| changed())?
                            != expected_selection
                        {
                            return Err(changed());
                        }
                        let selection = build_session_model_patch(
                            meta,
                            &cfg,
                            Some(cap),
                            SessionModelSelection {
                                agent_config_id: explicit,
                                model_id: model_id.as_ref().map(Option::as_deref),
                                mode_id: mode_id.as_ref().map(Option::as_deref),
                                config_option_values: config_option_values.as_ref(),
                            },
                        )
                        .map_err(|_| {
                            PortError::new(PortErrorKind::InvalidInput, "invalid model selection")
                        })?;
                        let mut patch = selection.patch;
                        for key in selection.clear {
                            patch.insert(key, Value::Null);
                        }
                        patch.retain(|key, value| {
                            if value.is_null() {
                                meta.contains_key(key)
                            } else {
                                meta.get(key) != Some(value)
                            }
                        });
                        if cancel.is_cancelled()
                            || !self
                                .server
                                .agent_subsystem
                                .active_runtime()
                                .is_some_and(|active| Arc::ptr_eq(&active, &runtime))
                        {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "local runtime changed",
                            ));
                        }
                        Ok((patch, edit))
                    })
                    .await;
                drop(submission);
                result.map_err(|err| {
                    if err.kind == PortErrorKind::Conflict {
                        Error::Stale
                    } else {
                        port(err)
                    }
                })?;
                self.verify().await?;
                self.session(&sid)?;
                Ok(json!({"sessionId":sid, "agentConfigId":target, "capabilityVerified":true}))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_rejects_untrusted_fields_paths_secrets_and_bad_bounds() {
        for forbidden in [
            json!({ "action": "list", "command": "/bin/sh" }),
            json!({ "action": "list", "args": ["-c", "id"] }),
            json!({ "action": "list", "token": "secret" }),
            json!({ "action": "list", "authUrl": "https://evil.example" }),
            json!({ "action": "list", "apiKey": "sk-123" }),
            json!({ "action": "list", "env": { "FOO": "bar" } }),
            json!({ "action": "list", "customAcp": { "command": "/tmp/x" } }),
            json!({ "action": "list", "runtimeOverrides": { "codexPath": "/tmp/x" } }),
            json!({ "action": "list", "baseUrl": "https://api.example" }),
            json!({ "action": "save", "config": {} }),
            json!({ "action": "authenticate", "code": "123456" }),
            json!({ "action": "selectSessionModel", "sessionId":"s", "modelId":"old" }),
            json!({
                "action": "rename",
                "operationId": "11111111-1111-4111-8111-111111111111",
                "configId": "cfg-1",
                "expectedRevision": 1,
                "name": "Ok",
                "env": { "SECRET": "x" }
            }),
        ] {
            assert!(
                serde_json::from_value::<Request>(forbidden.clone()).is_err(),
                "must reject {forbidden}"
            );
        }
        assert!(
            serde_json::from_value::<Request>(json!({
                "action": "rename",
                "operationId": "11111111-1111-4111-8111-111111111111",
                "configId": "cfg-1",
                "expectedRevision": 1,
                "name": "Renamed"
            }))
            .is_ok()
        );
        assert_eq!(
            validate_agent_mutation("not-a-uuid", "cfg-1", 1).err(),
            Some(Error::InvalidRequest)
        );
        assert_eq!(
            validate_agent_mutation("11111111-1111-4111-8111-111111111111", "cfg-1", 0).err(),
            Some(Error::InvalidRequest)
        );
        assert_eq!(
            validate_id("  New Name  ", MAX_NAME_BYTES).ok(),
            Some("New Name")
        );
        assert_eq!(
            validate_id(&"a".repeat(MAX_NAME_BYTES), MAX_NAME_BYTES)
                .ok()
                .map(str::len),
            Some(MAX_NAME_BYTES)
        );
        for bad in [
            "",
            "   ",
            "bad\nname",
            "bad\0name",
            "bad\tname",
            &"a".repeat(MAX_NAME_BYTES + 1),
            &"好".repeat(43),
        ] {
            assert_eq!(
                validate_id(bad, MAX_NAME_BYTES).err(),
                Some(Error::InvalidRequest),
                "must reject {bad:?}"
            );
        }
        let raw_outcome = json!({
            "ok": true,
            "revision": 3,
            "code": "conflict",
            "error": "sensitive detail",
            "config": { "env": { "API_KEY": "secret" } },
            "command": "/usr/local/bin/agent"
        });
        assert_eq!(
            project_mutation_outcome(&raw_outcome, false),
            json!({ "ok": true, "code": "conflict", "revision": 3 })
        );
        assert_eq!(
            project_mutation_outcome(&raw_outcome, true),
            json!({
                "ok": true,
                "code": "conflict",
                "error": "sensitive detail",
                "revision": 3
            })
        );
        assert_eq!(
            validate_page(None, Some(0)).err(),
            Some(Error::InvalidRequest)
        );
        assert_eq!(
            validate_page(None, Some(MAX_PAGE as u16 + 1)).err(),
            Some(Error::InvalidRequest)
        );
        assert_eq!(
            validate_page(Some("   "), None).err(),
            Some(Error::InvalidRequest)
        );
        assert_eq!(
            validate_page(Some("bad\nid"), None).err(),
            Some(Error::InvalidRequest)
        );
        assert_eq!(
            validate_builtin_agent_type("/usr/bin/sh", false).err(),
            Some(Error::InvalidRequest)
        );
    }

    #[test]
    fn config_and_binary_projections_strip_secrets_and_host_paths() {
        let cfg = json!({
            "id": "cfg-1",
            "machineId": "m-1",
            "name": "Local Agent",
            "cliType": "custom",
            "agentType": "custom-acp",
            "revision": 4,
            "enabled": true,
            "customAcp": { "command": "/opt/secret/bin", "args": ["--token=xyz"] },
            "runtimeOverrides": { "codexPath": "/Users/alice/bin/codex" },
            "magpieGatewayUrl": "http://127.0.0.1:9999",
            "codexAuth": { "mode": "api-key", "baseUrl": "https://secret.example" },
            "env": { "OPENAI_API_KEY": "sk-live", "CUSTOM_TOKEN": "tok" },
            "sessionDefaults": {
                "modelId": "m-fast",
                "modeId": "agent",
                "configOptionValues": {
                    "effort": "high",
                    "apiKey": "must-drop",
                    "auth_token": "must-drop",
                    "fast": true
                }
            }
        });
        assert!(project_config(&cfg, "m-other").is_none());
        let (id, view) = project_config(&cfg, "m-1").expect("projected");
        assert_eq!(id, "cfg-1");
        let serialized = view.to_string();
        for leaked in [
            "/opt/secret/bin",
            "--token=xyz",
            "/Users/alice/bin/codex",
            "127.0.0.1:9999",
            "secret.example",
            "sk-live",
            "must-drop",
            "OPENAI_API_KEY",
        ] {
            assert!(!serialized.contains(leaked), "leaked {leaked}");
        }
        assert_eq!(view["hasCustomLaunch"], true);
        assert_eq!(view["envKeyCount"], 2);
        assert_eq!(
            view["sessionDefaults"]["configOptionValues"]["effort"],
            "high"
        );
        assert_eq!(view["sessionDefaults"]["configOptionValues"]["fast"], true);

        let bin = project_binary_status(lody_ports::AcpBinaryStatus {
            agent_type: "codex".to_string(),
            status: "installed".to_string(),
            command: Some("/Users/alice/.lody/bin/codex".to_string()),
            install_path: Some("/Users/alice/.lody/runtimes/codex".to_string()),
            platform_arch: Some("darwin-arm64".to_string()),
            version: Some("1.2.3".to_string()),
            runtime_update: None,
            current: Some("1.2.3".to_string()),
            required: Some("1.2.0".to_string()),
            error: None,
        });
        assert!(!bin.to_string().contains("/Users/alice"));
        assert_eq!(bin["status"], "installed");
        assert_eq!(bin["version"], "1.2.3");

        let install = project_binary_install(lody_ports::AcpBinaryInstallOutcome {
            agent_type: "codex".to_string(),
            success: true,
            command: Some("/Users/alice/.lody/bin/codex".to_string()),
            install_path: Some("/Users/alice/.lody/runtimes/codex".to_string()),
            version: Some("1.2.3".to_string()),
            error: None,
        });
        assert!(!install.to_string().contains("/Users/alice"));
        assert_eq!(install["success"], true);
    }

    #[test]
    fn capabilities_paginate_and_filter_sensitive_options() {
        let cap = json!({
            "sourceVersion": "2.0.0",
            "fetchedAt": 1234,
            "sessionTitle": true,
            "sessionFork": false,
            "models": [
                { "modelId": "m-b", "name": "B" },
                { "modelId": "m-a", "name": "A" },
                { "modelId": "m-c", "name": "C" }
            ],
            "modes": [
                { "id": "plan", "name": "Plan" },
                { "id": "code", "name": "Code" }
            ],
            "configOptions": [
                { "id": "api_key", "name": "Key", "type": "select", "options": [] },
                { "id": "authToken", "name": "Token", "type": "select", "options": [] },
                {
                    "id": "effort",
                    "name": "Effort",
                    "type": "select",
                    "currentValue": "medium",
                    "options": [{ "options": [
                        { "value": "low", "name": "Low" },
                        { "value": "medium", "name": "Medium" }
                    ]}]
                },
                { "id": "fast", "name": "Fast", "type": "boolean", "currentValue": true }
            ]
        });

        let page1 = project_capabilities("cfg-1", Some(&cap), CapabilityKind::Models, None, 2);
        assert_eq!(page1["available"], true);
        assert_eq!(page1["total"], 3);
        assert_eq!(page1["items"][0]["id"], "m-a");
        assert_eq!(page1["items"][1]["id"], "m-b");
        assert_eq!(page1["next"], "m-b");

        let page2 =
            project_capabilities("cfg-1", Some(&cap), CapabilityKind::Models, Some("m-b"), 2);
        assert_eq!(page2["items"].as_array().map(Vec::len), Some(1));
        assert_eq!(page2["items"][0]["id"], "m-c");
        assert_eq!(page2["next"], Value::Null);

        let opts = project_capabilities("cfg-1", Some(&cap), CapabilityKind::Options, None, 10);
        assert_eq!(opts["total"], 2);
        assert_eq!(opts["items"][0]["id"], "effort");
        assert_eq!(
            opts["items"][0]["choices"].as_array().map(Vec::len),
            Some(2)
        );
        assert_eq!(opts["items"][1]["id"], "fast");

        let unprobed = project_capabilities("cfg-1", None, CapabilityKind::Models, None, 10);
        assert_eq!(unprobed["available"], false);
        assert_eq!(unprobed["total"], 0);
        assert_eq!(unprobed["items"], json!([]));
    }

    #[test]
    fn select_session_model_validates_catalog_merges_options_and_clears_nulls() {
        let mut session_meta = Map::new();
        session_meta.insert("agentConfigId".to_string(), json!("cfg-1"));
        session_meta.insert(
            "configOptionValues".to_string(),
            json!({ "keep": "yes", "effort": "low", "apiKey": "legacy-drop" }),
        );
        let cfg = json!({
            "id": "cfg-2",
            "machineId": "m-1",
            "cliType": "builtin",
            "agentType": "codex",
            "enabled": true
        });
        let cap = json!({
            "models": [{ "modelId": "gpt-a", "name": "A" }],
            "modes": [{ "id": "agent", "name": "Agent" }],
            "configOptions": [
                {
                    "id": "effort",
                    "type": "select",
                    "options": [{ "value": "high", "name": "High" }]
                },
                { "id": "fast", "type": "boolean" }
            ]
        });

        let mut updates = Map::new();
        updates.insert("effort".to_string(), json!("high"));
        updates.insert("fast".to_string(), json!(true));
        let built = build_session_model_patch(
            &session_meta,
            &cfg,
            Some(&cap),
            SessionModelSelection {
                agent_config_id: Some("cfg-2"),
                model_id: Some(Some("gpt-a")),
                mode_id: Some(None),
                config_option_values: Some(&updates),
            },
        )
        .expect("valid selection");
        assert_eq!(built.patch["agentConfigId"], "cfg-2");
        assert_eq!(built.patch["cliType"], "builtin");
        assert_eq!(built.patch["agentType"], "codex");
        assert_eq!(built.patch["modelId"], "gpt-a");
        assert_eq!(built.clear, vec!["modeId".to_string()]);
        assert!(built.patch["configOptionValues"].get("keep").is_none());
        assert_eq!(built.patch["configOptionValues"]["effort"], "high");
        assert_eq!(built.patch["configOptionValues"]["fast"], true);
        assert!(built.patch["configOptionValues"].get("apiKey").is_none());

        let switch = || SessionModelSelection {
            agent_config_id: Some("cfg-2"),
            model_id: None,
            mode_id: None,
            config_option_values: None,
        };
        let clean = build_session_model_patch(&session_meta, &cfg, Some(&cap), switch()).unwrap();
        assert_eq!(clean.clear, ["modelId", "modeId", "configOptionValues"]);
        session_meta.insert("acpSessionId".into(), json!("native"));
        assert_eq!(
            build_session_model_patch(&session_meta, &cfg, Some(&cap), switch()).err(),
            Some(Error::Unsupported)
        );
        let locked = selection_view("s", &session_meta, &cfg, Some(&cap)).unwrap();
        assert_eq!(locked["requiresNewSession"], true);
        assert!(locked.get("configOptionValues").is_none());
        let mut replaced = cfg.clone();
        replaced["id"] = json!("cfg-1");
        session_meta.insert("agentType".into(), json!("other-agent"));
        assert_eq!(
            selection_view("s", &session_meta, &replaced, Some(&cap)).unwrap()["requiresNewSession"],
            true
        );
        session_meta.insert("agentType".into(), json!("codex"));

        session_meta.insert("agentConfigId".to_string(), json!("cfg-2"));
        let in_place = build_session_model_patch(
            &session_meta,
            &cfg,
            Some(&cap),
            SessionModelSelection {
                agent_config_id: None,
                model_id: None,
                mode_id: None,
                config_option_values: Some(&updates),
            },
        )
        .unwrap();
        assert_eq!(in_place.patch["configOptionValues"]["keep"], "yes");
        assert_eq!(
            in_place.patch["configOptionValues"]["apiKey"],
            "legacy-drop"
        );
        let view = selection_view("s", &session_meta, &cfg, Some(&cap)).unwrap();
        assert_eq!(view["configOptionValues"], json!({"effort":"low"}));
        assert_eq!(view["requiresNewSession"], false);
        let hidden = json!({"keep":null});
        assert_eq!(
            build_session_model_patch(
                &session_meta,
                &cfg,
                Some(&cap),
                SessionModelSelection {
                    agent_config_id: None,
                    model_id: None,
                    mode_id: None,
                    config_option_values: hidden.as_object(),
                }
            )
            .err(),
            Some(Error::InvalidRequest)
        );

        assert_eq!(
            build_session_model_patch(
                &session_meta,
                &cfg,
                Some(&cap),
                SessionModelSelection {
                    agent_config_id: None,
                    model_id: Some(Some("unknown")),
                    mode_id: None,
                    config_option_values: None,
                },
            )
            .err(),
            Some(Error::InvalidRequest)
        );
        assert_eq!(
            build_session_model_patch(
                &session_meta,
                &cfg,
                Some(&cap),
                SessionModelSelection {
                    agent_config_id: None,
                    model_id: None,
                    mode_id: None,
                    config_option_values: Some(
                        json!({ "fast": "not-bool" }).as_object().expect("obj")
                    ),
                },
            )
            .err(),
            Some(Error::InvalidRequest)
        );
        assert_eq!(
            build_session_model_patch(
                &session_meta,
                &cfg,
                Some(&cap),
                SessionModelSelection {
                    agent_config_id: None,
                    model_id: None,
                    mode_id: None,
                    config_option_values: Some(
                        json!({ "api_key": "sk-1" }).as_object().expect("obj")
                    ),
                },
            )
            .err(),
            Some(Error::InvalidRequest)
        );
        assert_eq!(
            build_session_model_patch(
                &session_meta,
                &cfg,
                Some(&cap),
                SessionModelSelection {
                    agent_config_id: None,
                    model_id: None,
                    mode_id: None,
                    config_option_values: Some(
                        json!({ "model": "unknown" }).as_object().expect("obj")
                    ),
                },
            )
            .err(),
            Some(Error::InvalidRequest)
        );

        assert_eq!(
            build_session_model_patch(
                &session_meta,
                &cfg,
                None,
                SessionModelSelection {
                    agent_config_id: None,
                    model_id: Some(Some("preselect")),
                    mode_id: None,
                    config_option_values: None,
                },
            )
            .err(),
            Some(Error::Unsupported)
        );
        assert_eq!(
            build_session_model_patch(
                &session_meta,
                &cfg,
                Some(&cap),
                SessionModelSelection {
                    agent_config_id: None,
                    model_id: None,
                    mode_id: None,
                    config_option_values: Some(
                        json!({ "unprobed": "value" }).as_object().expect("obj")
                    ),
                },
            )
            .err(),
            Some(Error::InvalidRequest)
        );
        let empty_choices_cap = json!({
            "configOptions": [{ "id": "effort", "type": "select", "options": [] }]
        });
        assert_eq!(
            build_session_model_patch(
                &session_meta,
                &cfg,
                Some(&empty_choices_cap),
                SessionModelSelection {
                    agent_config_id: None,
                    model_id: None,
                    mode_id: None,
                    config_option_values: Some(
                        json!({ "effort": "anything" }).as_object().expect("obj")
                    ),
                },
            )
            .err(),
            Some(Error::InvalidRequest)
        );
        let cleared_unprobed = build_session_model_patch(
            &session_meta,
            &cfg,
            None,
            SessionModelSelection {
                agent_config_id: Some("cfg-2"),
                model_id: Some(None),
                mode_id: None,
                config_option_values: None,
            },
        )
        .expect("clearing override without unverified write is allowed");
        assert_eq!(cleared_unprobed.clear, vec!["modelId".to_string()]);
    }

    #[test]
    fn model_pick_tracks_only_its_session_settings_target_and_catalog() {
        let mut session =
            json!({"agentConfigId":"one","modeId":"plan","configOptionValues":{"fast":true}});
        let mut target = json!({"id":"one","revision":2,"agentType":"codex","cliType":"builtin"});
        let cap = json!({"models":[{"modelId":"x"}]});
        let token = |sid: &str, s: &Value, cfg: &Value, c: &Value| {
            selection_token(sid, s.as_object().unwrap(), cfg, Some(c)).unwrap()
        };
        let before = token("s", &session, &target, &cap);
        session["title"] = json!("new title");
        assert_eq!(before, token("s", &session, &target, &cap));
        assert_ne!(before, token("other", &session, &target, &cap));
        assert_ne!(before, token("s", &session, &target, &json!({"models":[]})));
        target["revision"] = json!(3);
        assert_ne!(before, token("s", &session, &target, &cap));
        target["revision"] = json!(2);
        session["configOptionValues"]["fast"] = json!(false);
        assert_ne!(before, token("s", &session, &target, &cap));
    }
}
