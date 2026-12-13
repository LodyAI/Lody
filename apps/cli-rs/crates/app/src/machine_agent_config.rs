//! Strict TS-aligned schema validation and caller authorization for `machine/agent-config` RPCs.

use lody_ports::{PortError, PortErrorKind, PortResult, VerifiedPrincipal, WorkspaceId};
use serde_json::{Map, Value};
use url::Url;
use uuid::Uuid;

const MAX_ID_LEN: usize = 256;
const MAX_NAME_LEN: usize = 512;
const MAX_DESCRIPTION_LEN: usize = 8192;
const MAX_PROMPT_LEN: usize = 65_536;
const MAX_ENV_NAME_LEN: usize = 256;
const MAX_ENV_VALUE_LEN: usize = 65_536;
const MAX_URL_LEN: usize = 2048;
const MAX_MAGPIE_URL_LEN: usize = 256;
const PI_EXTENSION_PATH_MAX_LENGTH: usize = 4096;
const PI_EXTENSIONS_MAX_SELECTIONS: usize = 32;
const XWING_PUBLIC_KEY_BASE64URL_LEN: usize = 1622;
const MIN_SEALED_CHARS: usize = 1579;
const MAX_SEALED_CHARS: usize = 8 * 1024 * 1024;
const MAX_KEY_ID_LEN: usize = 128;

const AGENT_BRAND_IDS: &[&str] = &["deepseek", "mimo", "minimax", "glm"];
const CLI_TYPES: &[&str] = &["builtin", "registry", "custom"];
const RUNTIME_OVERRIDE_STR_KEYS: &[&str] = &[
    "antigravityPath",
    "codexPath",
    "claudeCodeExecutable",
    "kimiPath",
    "grokPath",
    "devinPath",
    "piPath",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedMachineAgentConfigRpc {
    /// E2EE sealed `prepare` / `execute` exchange (refused on unencrypted local `/machine-rpc`).
    Exchange { action: String },
    /// Plain `AgentConfigControlOperation` validated against TS `AgentConfigControlOperationSchema`.
    Operation {
        action: String,
        normalized: Value,
        setup_requested: bool,
    },
}

fn invalid(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg)
}

/// Enforces `machine/agent-config` caller and workspace-target invariants before dispatch.
pub fn authorize_machine_agent_config_caller(
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
) -> PortResult<()> {
    if !caller.has_local_host_authority() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "machine/agent-config requires local host authority",
        ));
    }
    let ws = workspace_id.0.trim();
    if ws.is_empty() || ws == "*" {
        return Err(invalid(
            "machine/agent-config requires a concrete workspaceId",
        ));
    }
    Ok(())
}

/// Validates and normalizes `params` for `method: "machine/agent-config"`.
pub fn parse_machine_agent_config_rpc_params(
    params: &Value,
) -> PortResult<ParsedMachineAgentConfigRpc> {
    let obj = params
        .as_object()
        .ok_or_else(|| invalid("params must be a JSON object"))?;
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("params.action must be a string"))?;

    match action {
        "prepare" => {
            reject_unknown_keys(obj, &["action", "exchangeId"], "params")?;
            let _exchange_id = require_uuid(obj, "exchangeId", "params")?;
            Ok(ParsedMachineAgentConfigRpc::Exchange {
                action: "prepare".to_string(),
            })
        }
        "execute" => {
            reject_unknown_keys(
                obj,
                &["action", "exchangeId", "operationEnvelope", "responseKey"],
                "params",
            )?;
            let _exchange_id = require_uuid(obj, "exchangeId", "params")?;
            validate_secret_envelope(
                obj.get("operationEnvelope")
                    .ok_or_else(|| invalid("missing params.operationEnvelope"))?,
                "params.operationEnvelope",
            )?;
            validate_public_key_v2(
                obj.get("responseKey")
                    .ok_or_else(|| invalid("missing params.responseKey"))?,
                "params.responseKey",
            )?;
            Ok(ParsedMachineAgentConfigRpc::Exchange {
                action: "execute".to_string(),
            })
        }
        "list" => {
            reject_unknown_keys(obj, &["action"], "params")?;
            Ok(ParsedMachineAgentConfigRpc::Operation {
                action: "list".to_string(),
                normalized: Value::Object(obj.clone()),
                setup_requested: false,
            })
        }
        "approvals" => {
            reject_unknown_keys(obj, &["action"], "params")?;
            Ok(ParsedMachineAgentConfigRpc::Operation {
                action: "approvals".to_string(),
                normalized: Value::Object(obj.clone()),
                setup_requested: false,
            })
        }
        "approve" | "revoke" => {
            reject_unknown_keys(obj, &["action", "operationId", "hash"], "params")?;
            let op_id = require_uuid(obj, "operationId", "params")?;
            let hash = require_sha256_hex(obj, "hash", "params")?;
            let mut out = Map::new();
            out.insert("action".to_string(), Value::String(action.to_string()));
            out.insert("operationId".to_string(), Value::String(op_id));
            out.insert("hash".to_string(), Value::String(hash));
            Ok(ParsedMachineAgentConfigRpc::Operation {
                action: action.to_string(),
                normalized: Value::Object(out),
                setup_requested: false,
            })
        }
        "delete" => {
            reject_unknown_keys(
                obj,
                &["action", "operationId", "id", "expectedRevision"],
                "params",
            )?;
            let op_id = require_uuid(obj, "operationId", "params")?;
            let id = require_trimmed_str(obj, "id", 1, MAX_ID_LEN, "params")?;
            let rev = require_positive_revision(
                obj.get("expectedRevision")
                    .ok_or_else(|| invalid("missing params.expectedRevision"))?,
                "params.expectedRevision",
            )?;
            let mut out = Map::new();
            out.insert("action".to_string(), Value::String("delete".to_string()));
            out.insert("operationId".to_string(), Value::String(op_id));
            out.insert("id".to_string(), Value::String(id));
            out.insert("expectedRevision".to_string(), Value::from(rev));
            Ok(ParsedMachineAgentConfigRpc::Operation {
                action: "delete".to_string(),
                normalized: Value::Object(out),
                setup_requested: false,
            })
        }
        "setup-retry" | "setup-cancel" => {
            reject_unknown_keys(obj, &["action", "operationId", "id"], "params")?;
            let op_id = require_uuid(obj, "operationId", "params")?;
            let id = require_trimmed_str(obj, "id", 1, MAX_ID_LEN, "params")?;
            let mut out = Map::new();
            out.insert("action".to_string(), Value::String(action.to_string()));
            out.insert("operationId".to_string(), Value::String(op_id));
            out.insert("id".to_string(), Value::String(id));
            Ok(ParsedMachineAgentConfigRpc::Operation {
                action: action.to_string(),
                normalized: Value::Object(out),
                setup_requested: false,
            })
        }
        "review" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "operationId",
                    "id",
                    "expectedRevision",
                    "decision",
                ],
                "params",
            )?;
            let op_id = require_uuid(obj, "operationId", "params")?;
            let id = require_trimmed_str(obj, "id", 1, MAX_ID_LEN, "params")?;
            let rev = require_positive_revision(
                obj.get("expectedRevision")
                    .ok_or_else(|| invalid("missing params.expectedRevision"))?,
                "params.expectedRevision",
            )?;
            let decision = obj
                .get("decision")
                .and_then(Value::as_str)
                .filter(|d| matches!(*d, "keep" | "remove"))
                .ok_or_else(|| invalid("params.decision must be 'keep' or 'remove'"))?;
            let mut out = Map::new();
            out.insert("action".to_string(), Value::String("review".to_string()));
            out.insert("operationId".to_string(), Value::String(op_id));
            out.insert("id".to_string(), Value::String(id));
            out.insert("expectedRevision".to_string(), Value::from(rev));
            out.insert("decision".to_string(), Value::String(decision.to_string()));
            Ok(ParsedMachineAgentConfigRpc::Operation {
                action: "review".to_string(),
                normalized: Value::Object(out),
                setup_requested: false,
            })
        }
        "save" => {
            reject_unknown_keys(
                obj,
                &[
                    "action",
                    "operationId",
                    "expectedRevision",
                    "config",
                    "setup",
                ],
                "params",
            )?;
            let op_id = require_uuid(obj, "operationId", "params")?;
            let expected_rev_val = obj
                .get("expectedRevision")
                .ok_or_else(|| invalid("missing params.expectedRevision"))?;
            let expected_rev = if expected_rev_val.is_null() {
                Value::Null
            } else {
                Value::from(require_positive_revision(
                    expected_rev_val,
                    "params.expectedRevision",
                )?)
            };
            let setup = match obj.get("setup") {
                None => None,
                Some(Value::Bool(b)) => Some(*b),
                Some(_) => return Err(invalid("params.setup must be a boolean")),
            };
            let raw_cfg = obj
                .get("config")
                .ok_or_else(|| invalid("missing params.config"))?;
            let normalized_cfg = validate_and_normalize_draft(raw_cfg)?;
            let mut out = Map::new();
            out.insert("action".to_string(), Value::String("save".to_string()));
            out.insert("operationId".to_string(), Value::String(op_id));
            out.insert("expectedRevision".to_string(), expected_rev);
            out.insert("config".to_string(), normalized_cfg);
            if let Some(s) = setup {
                out.insert("setup".to_string(), Value::Bool(s));
            }
            Ok(ParsedMachineAgentConfigRpc::Operation {
                action: "save".to_string(),
                normalized: Value::Object(out),
                setup_requested: setup == Some(true),
            })
        }
        other => Err(invalid(format!(
            "unsupported machine/agent-config action '{other}'"
        ))),
    }
}

fn reject_unknown_keys(obj: &Map<String, Value>, allowed: &[&str], path: &str) -> PortResult<()> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(invalid(format!("unexpected key '{key}' in {path}")));
        }
    }
    Ok(())
}

fn is_base64url(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn require_uuid(obj: &Map<String, Value>, key: &str, path: &str) -> PortResult<String> {
    let raw = obj
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{path}.{key} must be a UUID string")))?;
    if raw.len() != 36 || Uuid::parse_str(raw).is_err() {
        return Err(invalid(format!("{path}.{key} must be a valid UUID")));
    }
    Ok(raw.to_string())
}

fn require_sha256_hex(obj: &Map<String, Value>, key: &str, path: &str) -> PortResult<String> {
    let raw = obj
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{path}.{key} must be a hex digest")))?;
    if raw.len() != 64 || !raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(invalid(format!(
            "{path}.{key} must be a 64-char lowercase hex string"
        )));
    }
    Ok(raw.to_string())
}

fn require_trimmed_str(
    obj: &Map<String, Value>,
    key: &str,
    min_len: usize,
    max_len: usize,
    path: &str,
) -> PortResult<String> {
    let raw = obj
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{path}.{key} must be a string")))?;
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if len < min_len || len > max_len {
        return Err(invalid(format!(
            "{path}.{key} length must be within {min_len}..={max_len}"
        )));
    }
    Ok(trimmed.to_string())
}

fn require_positive_revision(val: &Value, path: &str) -> PortResult<u64> {
    let Some(n) = val.as_u64() else {
        return Err(invalid(format!("{path} must be a positive integer")));
    };
    if n == 0 {
        return Err(invalid(format!("{path} must be a positive integer")));
    }
    Ok(n)
}

fn validate_secret_envelope(val: &Value, path: &str) -> PortResult<()> {
    let obj = val
        .as_object()
        .ok_or_else(|| invalid(format!("{path} must be an object")))?;
    reject_unknown_keys(obj, &["type", "algorithm", "keyId", "sealed"], path)?;
    if obj.get("type").and_then(Value::as_str) != Some("rpc-secret-envelope-v2") {
        return Err(invalid(format!("{path}.type is invalid")));
    }
    if obj.get("algorithm").and_then(Value::as_str) != Some("XWING-HPKE-CHACHA20POLY1305") {
        return Err(invalid(format!("{path}.algorithm is invalid")));
    }
    let key_id = require_trimmed_str(obj, "keyId", 1, MAX_KEY_ID_LEN, path)?;
    if !is_base64url(&key_id) {
        return Err(invalid(format!("{path}.keyId must be base64url")));
    }
    let sealed = obj
        .get("sealed")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{path}.sealed must be a string")))?;
    if !(MIN_SEALED_CHARS..=MAX_SEALED_CHARS).contains(&sealed.len()) || !is_base64url(sealed) {
        return Err(invalid(format!("{path}.sealed is invalid")));
    }
    Ok(())
}

fn validate_public_key_v2(val: &Value, path: &str) -> PortResult<()> {
    let obj = val
        .as_object()
        .ok_or_else(|| invalid(format!("{path} must be an object")))?;
    reject_unknown_keys(obj, &["type", "algorithm", "keyId", "publicKey"], path)?;
    if obj.get("type").and_then(Value::as_str) != Some("rpc-secret-public-key-v2") {
        return Err(invalid(format!("{path}.type is invalid")));
    }
    if obj.get("algorithm").and_then(Value::as_str) != Some("XWING-HPKE-CHACHA20POLY1305") {
        return Err(invalid(format!("{path}.algorithm is invalid")));
    }
    let key_id = require_trimmed_str(obj, "keyId", 1, MAX_KEY_ID_LEN, path)?;
    if !is_base64url(&key_id) {
        return Err(invalid(format!("{path}.keyId must be base64url")));
    }
    let pk = obj
        .get("publicKey")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid(format!("{path}.publicKey must be a string")))?;
    if pk.len() != XWING_PUBLIC_KEY_BASE64URL_LEN || !is_base64url(pk) {
        return Err(invalid(format!("{path}.publicKey is invalid")));
    }
    Ok(())
}

fn validate_and_normalize_draft(raw: &Value) -> PortResult<Value> {
    let obj = raw
        .as_object()
        .ok_or_else(|| invalid("params.config must be an object"))?;
    reject_unknown_keys(
        obj,
        &[
            "id",
            "machineId",
            "name",
            "description",
            "cliType",
            "agentType",
            "customAcp",
            "runtimeOverrides",
            "magpieGatewayUrl",
            "prompt",
            "titleGeneration",
            "sessionDefaults",
            "brandId",
            "codexAuth",
            "accountProfile",
            "profileSharedAssets",
            "env",
        ],
        "params.config",
    )?;

    let id = require_trimmed_str(obj, "id", 1, MAX_ID_LEN, "params.config")?;
    let machine_id = require_trimmed_str(obj, "machineId", 1, MAX_ID_LEN, "params.config")?;
    let name = require_trimmed_str(obj, "name", 1, MAX_NAME_LEN, "params.config")?;
    let cli_type = obj
        .get("cliType")
        .and_then(Value::as_str)
        .filter(|v| CLI_TYPES.contains(v))
        .ok_or_else(|| invalid("params.config.cliType must be builtin, registry, or custom"))?;
    let agent_type = require_trimmed_str(obj, "agentType", 1, MAX_ID_LEN, "params.config")?;

    let mut out = Map::new();
    out.insert("id".to_string(), Value::String(id));
    out.insert("machineId".to_string(), Value::String(machine_id));
    out.insert("name".to_string(), Value::String(name));
    out.insert("cliType".to_string(), Value::String(cli_type.to_string()));
    out.insert("agentType".to_string(), Value::String(agent_type));

    if let Some(val) = obj.get("description") {
        let s = val
            .as_str()
            .ok_or_else(|| invalid("params.config.description must be a string"))?;
        if s.chars().count() > MAX_DESCRIPTION_LEN {
            return Err(invalid("params.config.description exceeds maximum length"));
        }
        out.insert("description".to_string(), Value::String(s.to_string()));
    }

    match (cli_type, obj.get("customAcp")) {
        ("custom", Some(raw_custom)) => {
            out.insert(
                "customAcp".to_string(),
                validate_and_normalize_custom_acp(raw_custom)?,
            );
        }
        ("custom", None) => {
            return Err(invalid("custom agent requires customAcp launch spec"));
        }
        (_, Some(_)) => {
            return Err(invalid("only custom agents may carry customAcp"));
        }
        (_, None) => {}
    }

    if let Some(val) = obj.get("runtimeOverrides") {
        out.insert(
            "runtimeOverrides".to_string(),
            validate_and_normalize_runtime_overrides(val)?,
        );
    }

    if let Some(val) = obj.get("magpieGatewayUrl") {
        let s = val
            .as_str()
            .ok_or_else(|| invalid("params.config.magpieGatewayUrl must be a string"))?;
        if !is_valid_magpie_gateway_url(s) {
            return Err(invalid("params.config.magpieGatewayUrl is invalid"));
        }
        out.insert("magpieGatewayUrl".to_string(), Value::String(s.to_string()));
    }

    if let Some(val) = obj.get("prompt") {
        let s = val
            .as_str()
            .ok_or_else(|| invalid("params.config.prompt must be a string"))?;
        if s.chars().count() > MAX_PROMPT_LEN {
            return Err(invalid("params.config.prompt exceeds maximum length"));
        }
        out.insert("prompt".to_string(), Value::String(s.to_string()));
    }

    if let Some(val) = obj.get("titleGeneration") {
        out.insert(
            "titleGeneration".to_string(),
            validate_title_generation(val)?,
        );
    }

    if let Some(val) = obj.get("sessionDefaults") {
        out.insert(
            "sessionDefaults".to_string(),
            validate_session_defaults(val)?,
        );
    }

    if let Some(val) = obj.get("brandId") {
        let b = val
            .as_str()
            .filter(|s| AGENT_BRAND_IDS.contains(s))
            .ok_or_else(|| invalid("params.config.brandId is invalid"))?;
        out.insert("brandId".to_string(), Value::String(b.to_string()));
    }

    if let Some(val) = obj.get("codexAuth") {
        out.insert(
            "codexAuth".to_string(),
            validate_and_normalize_codex_auth(val)?,
        );
    }

    if let Some(val) = obj.get("accountProfile") {
        out.insert("accountProfile".to_string(), validate_account_profile(val)?);
    }

    if let Some(val) = obj.get("profileSharedAssets") {
        let b = val
            .as_bool()
            .ok_or_else(|| invalid("params.config.profileSharedAssets must be a boolean"))?;
        out.insert("profileSharedAssets".to_string(), Value::Bool(b));
    }

    let raw_env = obj
        .get("env")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("params.config.env must be an object"))?;
    let mut env_out = Map::new();
    for (k, v) in raw_env {
        let k_len = k.chars().count();
        if k_len == 0 || k_len > MAX_ENV_NAME_LEN || k.contains(['=', '\0']) {
            return Err(invalid(format!("invalid env key '{k}'")));
        }
        match v {
            Value::Null => {
                env_out.insert(k.clone(), Value::Null);
            }
            Value::String(s) => {
                if s.chars().count() > MAX_ENV_VALUE_LEN || s.contains('\0') {
                    return Err(invalid(format!("invalid env value for '{k}'")));
                }
                env_out.insert(k.clone(), Value::String(s.clone()));
            }
            _ => {
                return Err(invalid(format!(
                    "params.config.env.{k} must be a string or null"
                )));
            }
        }
    }
    out.insert("env".to_string(), Value::Object(env_out));

    Ok(Value::Object(out))
}

fn validate_and_normalize_custom_acp(raw: &Value) -> PortResult<Value> {
    let obj = raw
        .as_object()
        .ok_or_else(|| invalid("params.config.customAcp must be an object"))?;
    reject_unknown_keys(obj, &["command", "args"], "params.config.customAcp")?;
    let command =
        require_trimmed_str(obj, "command", 1, MAX_PROMPT_LEN, "params.config.customAcp")?;
    let mut out = Map::new();
    out.insert("command".to_string(), Value::String(command));
    if let Some(args_val) = obj.get("args") {
        let arr = args_val
            .as_array()
            .ok_or_else(|| invalid("params.config.customAcp.args must be an array"))?;
        let mut args_out = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item
                .as_str()
                .ok_or_else(|| invalid("params.config.customAcp.args items must be strings"))?;
            args_out.push(Value::String(s.to_string()));
        }
        out.insert("args".to_string(), Value::Array(args_out));
    }
    Ok(Value::Object(out))
}

fn validate_and_normalize_runtime_overrides(raw: &Value) -> PortResult<Value> {
    let obj = raw
        .as_object()
        .ok_or_else(|| invalid("params.config.runtimeOverrides must be an object"))?;
    let mut allowed = Vec::with_capacity(RUNTIME_OVERRIDE_STR_KEYS.len() + 2);
    allowed.extend_from_slice(RUNTIME_OVERRIDE_STR_KEYS);
    allowed.push("piExtensions");
    allowed.push("antigravitySkipPermissions");
    reject_unknown_keys(obj, &allowed, "params.config.runtimeOverrides")?;

    let mut out = Map::new();
    for key in RUNTIME_OVERRIDE_STR_KEYS {
        if let Some(val) = obj.get(*key) {
            let s = val.as_str().ok_or_else(|| {
                invalid(format!(
                    "params.config.runtimeOverrides.{key} must be a string"
                ))
            })?;
            out.insert((*key).to_string(), Value::String(s.to_string()));
        }
    }
    if let Some(val) = obj.get("piExtensions") {
        let arr = val.as_array().ok_or_else(|| {
            invalid("params.config.runtimeOverrides.piExtensions must be an array")
        })?;
        if arr.len() > PI_EXTENSIONS_MAX_SELECTIONS {
            return Err(invalid(
                "params.config.runtimeOverrides.piExtensions exceeds maximum count",
            ));
        }
        let mut exts = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.chars().count() <= PI_EXTENSION_PATH_MAX_LENGTH)
                .ok_or_else(|| {
                    invalid("params.config.runtimeOverrides.piExtensions contains invalid entry")
                })?;
            exts.push(Value::String(s.to_string()));
        }
        out.insert("piExtensions".to_string(), Value::Array(exts));
    }
    if let Some(val) = obj.get("antigravitySkipPermissions") {
        let b = val.as_bool().ok_or_else(|| {
            invalid("params.config.runtimeOverrides.antigravitySkipPermissions must be a boolean")
        })?;
        out.insert("antigravitySkipPermissions".to_string(), Value::Bool(b));
    }
    Ok(Value::Object(out))
}

fn validate_option_values(val: &Value, path: &str) -> PortResult<Value> {
    let obj = val
        .as_object()
        .ok_or_else(|| invalid(format!("{path} must be an object")))?;
    let mut out = Map::new();
    for (k, v) in obj {
        if !(v.is_string() || v.is_boolean()) {
            return Err(invalid(format!("{path}.{k} must be a string or boolean")));
        }
        out.insert(k.clone(), v.clone());
    }
    Ok(Value::Object(out))
}

fn validate_title_generation(raw: &Value) -> PortResult<Value> {
    let obj = raw
        .as_object()
        .ok_or_else(|| invalid("params.config.titleGeneration must be an object"))?;
    reject_unknown_keys(
        obj,
        &["configOptionValues"],
        "params.config.titleGeneration",
    )?;
    let mut out = Map::new();
    if let Some(val) = obj.get("configOptionValues") {
        out.insert(
            "configOptionValues".to_string(),
            validate_option_values(val, "params.config.titleGeneration.configOptionValues")?,
        );
    }
    Ok(Value::Object(out))
}

fn validate_session_defaults(raw: &Value) -> PortResult<Value> {
    let obj = raw
        .as_object()
        .ok_or_else(|| invalid("params.config.sessionDefaults must be an object"))?;
    reject_unknown_keys(
        obj,
        &[
            "modelId",
            "modeId",
            "configOptionValues",
            "modelConfigOptionValues",
        ],
        "params.config.sessionDefaults",
    )?;
    let mut out = Map::new();
    for key in ["modelId", "modeId"] {
        if let Some(val) = obj.get(key) {
            let s = val.as_str().ok_or_else(|| {
                invalid(format!(
                    "params.config.sessionDefaults.{key} must be a string"
                ))
            })?;
            out.insert(key.to_string(), Value::String(s.to_string()));
        }
    }
    let cfg_opts = obj
        .get("configOptionValues")
        .ok_or_else(|| invalid("missing params.config.sessionDefaults.configOptionValues"))?;
    out.insert(
        "configOptionValues".to_string(),
        validate_option_values(cfg_opts, "params.config.sessionDefaults.configOptionValues")?,
    );
    if let Some(model_opts) = obj.get("modelConfigOptionValues") {
        let map = model_opts.as_object().ok_or_else(|| {
            invalid("params.config.sessionDefaults.modelConfigOptionValues must be an object")
        })?;
        let mut model_out = Map::new();
        for (model_id, opts) in map {
            model_out.insert(
                model_id.clone(),
                validate_option_values(
                    opts,
                    &format!("params.config.sessionDefaults.modelConfigOptionValues.{model_id}"),
                )?,
            );
        }
        out.insert(
            "modelConfigOptionValues".to_string(),
            Value::Object(model_out),
        );
    }
    Ok(Value::Object(out))
}

fn is_valid_magpie_gateway_url(raw: &str) -> bool {
    if raw.len() > MAX_MAGPIE_URL_LEN || raw.contains('?') || raw.contains('#') {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    if url.scheme() != "http"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "" | "/")
    {
        return false;
    }
    let host_ok = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if !host_ok {
        return false;
    }
    let origin = url.origin().ascii_serialization();
    origin == raw
}

fn validate_and_normalize_codex_auth(raw: &Value) -> PortResult<Value> {
    let obj = raw
        .as_object()
        .ok_or_else(|| invalid("params.config.codexAuth must be an object"))?;
    let mode = obj
        .get("mode")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("params.config.codexAuth.mode must be a string"))?;
    match mode {
        "chatgpt" => {
            reject_unknown_keys(obj, &["mode", "profileId"], "params.config.codexAuth")?;
            let profile_id = require_uuid(obj, "profileId", "params.config.codexAuth")?;
            let mut out = Map::new();
            out.insert("mode".to_string(), Value::String("chatgpt".to_string()));
            out.insert("profileId".to_string(), Value::String(profile_id));
            Ok(Value::Object(out))
        }
        "api-key" => {
            reject_unknown_keys(
                obj,
                &["mode", "profileId", "baseUrl"],
                "params.config.codexAuth",
            )?;
            let profile_id = require_uuid(obj, "profileId", "params.config.codexAuth")?;
            let raw_base = obj
                .get("baseUrl")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid("params.config.codexAuth.baseUrl must be a string"))?;
            if raw_base.chars().count() > MAX_URL_LEN {
                return Err(invalid(
                    "params.config.codexAuth.baseUrl exceeds maximum length",
                ));
            }
            let normalized_url = normalize_codex_endpoint(raw_base)?;
            let mut out = Map::new();
            out.insert("mode".to_string(), Value::String("api-key".to_string()));
            out.insert("profileId".to_string(), Value::String(profile_id));
            out.insert("baseUrl".to_string(), Value::String(normalized_url));
            Ok(Value::Object(out))
        }
        _ => Err(invalid("params.config.codexAuth.mode is invalid")),
    }
}

fn normalize_codex_endpoint(raw: &str) -> PortResult<String> {
    let endpoint = Url::parse(raw.trim())
        .map_err(|_| invalid("params.config.codexAuth.baseUrl is invalid"))?;
    let host = endpoint.host_str().unwrap_or("");
    let is_loopback = host == "localhost"
        || host == "[::1]"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.octets()[0] == 127);
    if !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
        || (endpoint.scheme() != "https" && !(endpoint.scheme() == "http" && is_loopback))
    {
        return Err(invalid("params.config.codexAuth.baseUrl is invalid"));
    }
    Ok(endpoint.as_str().trim_end_matches('/').to_string())
}

fn validate_account_profile(raw: &Value) -> PortResult<Value> {
    let obj = raw
        .as_object()
        .ok_or_else(|| invalid("params.config.accountProfile must be an object"))?;
    reject_unknown_keys(obj, &["mode", "profileId"], "params.config.accountProfile")?;
    if obj.get("mode").and_then(Value::as_str) != Some("oauth") {
        return Err(invalid("params.config.accountProfile.mode must be 'oauth'"));
    }
    let profile_id = require_uuid(obj, "profileId", "params.config.accountProfile")?;
    let mut out = Map::new();
    out.insert("mode".to_string(), Value::String("oauth".to_string()));
    out.insert("profileId".to_string(), Value::String(profile_id));
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{MachineId, ProfileId, SessionId, UserId};
    use serde_json::json;

    #[test]
    fn caller_policy_only_admits_local_host_and_concrete_workspace() {
        let local = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("local:owner".to_string())),
        };
        assert!(
            authorize_machine_agent_config_caller(&local, &WorkspaceId("local".into())).is_ok()
        );
        assert_eq!(
            authorize_machine_agent_config_caller(&local, &WorkspaceId("*".into()))
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            authorize_machine_agent_config_caller(&local, &WorkspaceId("  ".into()))
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );

        let agent = VerifiedPrincipal::AgentSession {
            workspace_id: WorkspaceId("local".into()),
            session_id: SessionId("sess-1".into()),
            machine_id: MachineId("m-1".into()),
            account_id: None,
        };
        let remote = VerifiedPrincipal::ConnectedMember {
            profile_id: ProfileId("p".into()),
            user_id: UserId("u".into()),
        };
        for denied in [&agent, &remote] {
            assert_eq!(
                authorize_machine_agent_config_caller(denied, &WorkspaceId("local".into()))
                    .unwrap_err()
                    .kind,
                PortErrorKind::Forbidden
            );
        }
    }

    #[test]
    fn schema_validation_matches_ts_strict_rules_and_trims() {
        let valid = json!({
            "action": "save",
            "operationId": "00000000-0000-4000-8000-000000000001",
            "expectedRevision": null,
            "config": {
                "id": "  cfg-1  ",
                "machineId": "  m-1  ",
                "name": "  Claude  ",
                "cliType": "builtin",
                "agentType": "  claude  ",
                "brandId": "deepseek",
                "env": {
                    "ANTHROPIC_API_KEY": "synthetic",
                    "ANTHROPIC_BASE_URL": null
                }
            }
        });
        let ParsedMachineAgentConfigRpc::Operation {
            action,
            normalized,
            setup_requested,
        } = parse_machine_agent_config_rpc_params(&valid).unwrap()
        else {
            panic!("expected operation");
        };
        assert_eq!(action, "save");
        assert!(!setup_requested);
        assert_eq!(normalized["config"]["id"], "cfg-1");
        assert_eq!(normalized["config"]["machineId"], "m-1");
        assert_eq!(normalized["config"]["name"], "Claude");
        assert_eq!(normalized["config"]["agentType"], "claude");

        let invalid_cases = [
            json!({"action": "list", "extra": true}),
            json!({"action": "_settle", "id": "cfg-1"}),
            json!({"action": "save", "operationId": "not-a-uuid", "expectedRevision": null, "config": {"id": "a", "machineId": "m", "name": "n", "cliType": "builtin", "agentType": "claude", "env": {}}}),
            json!({"action": "delete", "operationId": "00000000-0000-4000-8000-000000000001", "id": "a", "expectedRevision": 0}),
            json!({"action": "save", "operationId": "00000000-0000-4000-8000-000000000001", "expectedRevision": null, "config": {"id": "a", "machineId": "m", "name": "n", "cliType": "builtin", "agentType": "claude", "customAcp": {"command": "x"}, "env": {}}}),
            json!({"action": "save", "operationId": "00000000-0000-4000-8000-000000000001", "expectedRevision": null, "config": {"id": "a", "machineId": "m", "name": "n", "cliType": "custom", "agentType": "x", "env": {}}}),
            json!({"action": "save", "operationId": "00000000-0000-4000-8000-000000000001", "expectedRevision": null, "config": {"id": "a", "machineId": "m", "name": "n", "cliType": "builtin", "agentType": "claude", "description": null, "env": {}}}),
            json!({"action": "save", "operationId": "00000000-0000-4000-8000-000000000001", "expectedRevision": null, "config": {"id": "a", "machineId": "m", "name": "n", "cliType": "builtin", "agentType": "claude", "env": {"BAD=KEY": "1"}}}),
        ];
        for bad in invalid_cases {
            assert_eq!(
                parse_machine_agent_config_rpc_params(&bad)
                    .unwrap_err()
                    .kind,
                PortErrorKind::InvalidInput,
                "expected InvalidInput for {bad}"
            );
        }
    }
}
