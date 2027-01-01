use crate::workspace::FleetWorkspaceTable;
use lody_agent::{
    SorbetControlCommand, SorbetControlPort, SorbetControlResult, SorbetCustomProviderEdit,
    SorbetCustomProviderInput, SorbetHostSettingsUpdate, SorbetProviderAccountEdit,
    SorbetProviderAccountInput, SorbetStoreMirror, StoreMirrorSink,
};
use lody_core::{
    RPC_SECRET_V2_INFO, RpcSecretEnvelopeV2, e2ee::build_rpc_secret_v2_aad, open_xwing_sealed_box,
};
use lody_ports::{
    ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, MachineId, PortError,
    PortErrorKind, PortResult, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use zeroize::Zeroizing;

/// Renewal period for unchanged `sorbetStore` Machine Flock mirror rows (1 hour).
pub const SORBET_MIRROR_STAMP_RENEWAL_MS: u64 = 60 * 60_000;

const MAX_CONFIG_ID_BYTES: usize = 128;

const FORBIDDEN_SECRET_KEYS: [&str; 22] = [
    "apikey",
    "api_key",
    "accesstoken",
    "access_token",
    "refreshtoken",
    "refresh_token",
    "idtoken",
    "id_token",
    "secret",
    "secretkey",
    "secret_key",
    "privatekey",
    "private_key",
    "password",
    "token",
    "bearer",
    "authorization",
    "oauthtoken",
    "oauth_token",
    "credentialvalue",
    "rawcredential",
    "sealed",
];

const FORBIDDEN_SECRET_VALUE_PREFIXES: [&str; 6] =
    ["sk-ant-", "sk-proj-", "sk-live-", "ghp_", "gho_", "bearer "];

/// Builds the canonical `rpc-secret` v2 context string for `sorbet/*` sealed payloads.
pub fn sorbet_rpc_secret_context(
    workspace_id: &str,
    machine_id: &str,
    method: &str,
    request_id: &str,
) -> PortResult<String> {
    serde_json::to_string(&(
        "lody-e2ee-sorbet-secret-v2",
        workspace_id,
        machine_id,
        method,
        request_id,
    ))
    .map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("failed to build sorbet secret context: {err}"),
        )
    })
}

fn contains_secret_like_string(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    if FORBIDDEN_SECRET_VALUE_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
    {
        return true;
    }
    if let Some(after_scheme) = lower.split("://").nth(1) {
        let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
        if authority.contains('@') {
            return true;
        }
    }
    false
}

/// Recursively verifies that a serialized Flock value contains no secret key names
/// or plaintext credential/token strings.
pub fn assert_json_has_no_secret_fields(value: &Value) -> PortResult<()> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => Ok(()),
        Value::String(s) => {
            if contains_secret_like_string(s) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "sorbet store mirror refused: string value matches credential pattern",
                ));
            }
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                assert_json_has_no_secret_fields(item)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for (k, v) in map {
                let normalized = k.trim().to_ascii_lowercase();
                if FORBIDDEN_SECRET_KEYS.contains(&normalized.as_str()) {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("sorbet store mirror refused: forbidden secret field '{k}'"),
                    ));
                }
                assert_json_has_no_secret_fields(v)?;
            }
            Ok(())
        }
    }
}

/// Asserts that a [`SorbetStoreMirror`] snapshot contains only sanitized descriptor fields
/// and zero plaintext credentials/keys before writing to Machine Flock.
pub fn assert_sorbet_mirror_has_no_secrets(mirror: &SorbetStoreMirror) -> PortResult<()> {
    for cred in &mirror.credentials {
        if cred.provider_id.trim().is_empty() || cred.credential_type.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "sorbet store mirror credential descriptor missing providerId or type",
            ));
        }
        if contains_secret_like_string(&cred.provider_id)
            || contains_secret_like_string(&cred.credential_type)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "sorbet store mirror credential descriptor contains secret-like value",
            ));
        }
    }
    let val = serde_json::to_value(mirror).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("failed to serialize sorbet store mirror: {err}"),
        )
    })?;
    assert_json_has_no_secret_fields(&val)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CachedMirrorVersion {
    payload_digest: [u8; 32],
    mirrored_at_ms: u64,
}

fn mirror_payload_digest(mirror: &SorbetStoreMirror) -> PortResult<[u8; 32]> {
    let bytes = serde_json::to_vec(mirror).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("failed to canonicalize sorbet mirror: {err}"),
        )
    })?;
    Ok(Sha256::digest(&bytes).into())
}

fn existing_row_matches_without_stamp(
    existing: Option<&Value>,
    next_row: &Value,
    now_ms: u64,
) -> bool {
    let Some(prev_obj) = existing.and_then(Value::as_object) else {
        return false;
    };
    let Some(next_obj) = next_row.as_object() else {
        return false;
    };
    let Some(prev_stamp) = prev_obj.get("mirroredAt").and_then(Value::as_u64) else {
        return false;
    };
    if now_ms < prev_stamp || now_ms.saturating_sub(prev_stamp) >= SORBET_MIRROR_STAMP_RENEWAL_MS {
        return false;
    }
    let mut prev_stripped = prev_obj.clone();
    prev_stripped.remove("mirroredAt");
    let mut next_stripped = next_obj.clone();
    next_stripped.remove("mirroredAt");
    prev_stripped == next_stripped
}

/// Daemon [`StoreMirrorSink`] writing sanitized [`SorbetStoreMirror`] descriptors
/// (`credentials`, `providers`, `models`) into each workspace's Machine Flock with
/// debounce/version comparison and a pre-write secret-free assertion.
pub struct DaemonStoreMirrorSink {
    machine_id: MachineId,
    clock: Arc<dyn ClockPort>,
    workspaces: Arc<RwLock<FleetWorkspaceTable>>,
    extra_workspaces: RwLock<BTreeSet<WorkspaceId>>,
    data_plane: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
    push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    last_mirrored: Mutex<BTreeMap<WorkspaceId, CachedMirrorVersion>>,
}

impl DaemonStoreMirrorSink {
    /// Creates a new `DaemonStoreMirrorSink` sharing runtime workspace and data-plane handles.
    pub fn new(
        machine_id: MachineId,
        clock: Arc<dyn ClockPort>,
        workspaces: Arc<RwLock<FleetWorkspaceTable>>,
        data_plane: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
        push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    ) -> Self {
        Self {
            machine_id,
            clock,
            workspaces,
            extra_workspaces: RwLock::new(BTreeSet::new()),
            data_plane,
            push_sink,
            last_mirrored: Mutex::new(BTreeMap::new()),
        }
    }

    /// Registers an additional workspace ID to receive `sorbetStore` mirror updates.
    pub fn register_workspace(&self, workspace_id: WorkspaceId) {
        self.extra_workspaces.write().insert(workspace_id);
    }

    /// Unregisters an additional workspace ID and clears its cached mirror state.
    pub fn unregister_workspace(&self, workspace_id: &WorkspaceId) {
        self.extra_workspaces.write().remove(workspace_id);
        self.last_mirrored.lock().remove(workspace_id);
    }

    fn target_workspaces(&self) -> Vec<WorkspaceId> {
        let mut set: BTreeSet<WorkspaceId> = self
            .workspaces
            .read()
            .list_views()
            .into_iter()
            .map(|v| v.workspace_id)
            .collect();
        for ws in self.extra_workspaces.read().iter() {
            set.insert(ws.clone());
        }
        set.into_iter().collect()
    }

    /// Writes `mirror` into `workspace_id`'s Machine Flock (`{ws}:mf:{machine_id}`),
    /// returning `Ok(true)` if any row changed or renewed, `Ok(false)` if debounced.
    pub fn sync_workspace_mirror(
        &self,
        workspace_id: &WorkspaceId,
        mirror: &SorbetStoreMirror,
    ) -> PortResult<bool> {
        assert_sorbet_mirror_has_no_secrets(mirror)?;
        let Some(dp) = self.data_plane.read().as_ref().map(Arc::clone) else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "local data plane is not attached to runtime",
            ));
        };

        let now_ms = self.clock.now_epoch_ms().as_u64();
        let digest = mirror_payload_digest(mirror)?;
        {
            let cache = self.last_mirrored.lock();
            if let Some(prev) = cache.get(workspace_id)
                && prev.payload_digest == digest
                && now_ms >= prev.mirrored_at_ms
                && now_ms.saturating_sub(prev.mirrored_at_ms) < SORBET_MIRROR_STAMP_RENEWAL_MS
            {
                return Ok(false);
            }
        }

        let flock_doc_id = format!("{}:mf:{}", workspace_id.0, self.machine_id.0);
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: flock_doc_id.clone(),
        };

        let creds_row = json!({
            "v": 1,
            "mirroredAt": now_ms,
            "credentials": mirror.credentials,
        });
        let providers_row = json!({
            "v": 1,
            "mirroredAt": now_ms,
            "providers": mirror.providers,
        });
        let models_row = json!({
            "v": 1,
            "mirroredAt": now_ms,
            "models": mirror.models,
        });

        let mut rows = vec![
            ("credentials", creds_row),
            ("providers", providers_row),
            ("models", models_row),
        ];
        if let Some(accounts) = &mirror.accounts {
            rows.push((
                "accounts",
                json!({
                    "v": 1,
                    "mirroredAt": now_ms,
                    "accounts": accounts,
                }),
            ));
        }

        let mut pending_puts: Vec<([&str; 2], Value)> = Vec::new();
        for (family, row_val) in rows {
            assert_json_has_no_secret_fields(&row_val)?;
            let key = ["sorbetStore", family];
            let prev = dp.flock_get_value(workspace_id, &room, &key)?;
            if existing_row_matches_without_stamp(prev.as_ref(), &row_val, now_ms) {
                continue;
            }
            pending_puts.push((key, row_val));
        }

        let changed = !pending_puts.is_empty();
        if changed {
            let batch_refs: Vec<(&[&str], &Value)> = pending_puts
                .iter()
                .map(|(key, val)| (key.as_slice(), val))
                .collect();
            dp.flock_put_batch(workspace_id, &room, &batch_refs)?;
            if let Some(sink) = self.push_sink.read().as_ref().map(Arc::clone) {
                sink.notify_room_updated(&workspace_id.0, room);
            }
        }

        self.last_mirrored.lock().insert(
            workspace_id.clone(),
            CachedMirrorVersion {
                payload_digest: digest,
                mirrored_at_ms: now_ms,
            },
        );
        Ok(changed)
    }
}

impl StoreMirrorSink for DaemonStoreMirrorSink {
    fn on_store_mirror_changed(&self, mirror: SorbetStoreMirror) {
        if let Err(err) = assert_sorbet_mirror_has_no_secrets(&mirror) {
            lody_telemetry::tracing::error!(
                machine_id = %self.machine_id.0,
                error = %err.message,
                "refused sorbet store mirror update containing secret-like fields"
            );
            return;
        }
        for workspace_id in self.target_workspaces() {
            self.sync_workspace_mirror(&workspace_id, &mirror)
                .log_warn_if_err("sorbet_bridge.sync_workspace_mirror");
        }
    }
}

/// Validates whether `method` requires `configId` and checks `config_id` in Machine Flock
/// for validity, existence, machine ownership, and `builtin/sorbet` identity.
pub fn validate_sorbet_config_in_flock(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    method: &str,
    params: &Value,
) -> PortResult<Option<String>> {
    let config_required = matches!(
        method,
        "sorbet/credentials-logout"
            | "sorbet/providers-list"
            | "sorbet/providers-create"
            | "sorbet/providers-update"
            | "sorbet/providers-delete"
            | "sorbet/provider-accounts-list"
            | "sorbet/provider-accounts-create"
            | "sorbet/provider-accounts-update"
            | "sorbet/provider-accounts-delete"
            | "sorbet/providers-refresh"
            | "sorbet/models-list"
    );

    let raw_config_id = params
        .get("configId")
        .or_else(|| params.get("config_id"))
        .and_then(Value::as_str);

    let config_id = match raw_config_id {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty()
                || trimmed != raw
                || trimmed.len() > MAX_CONFIG_ID_BYTES
                || trimmed.contains('/')
                || trimmed.contains('\\')
                || trimmed.contains("..")
                || trimmed
                    .bytes()
                    .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
            {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid sorbet config_id format",
                ));
            }
            trimmed.to_string()
        }
        None => {
            if config_required {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("sorbet method '{method}' requires configId"),
                ));
            }
            return Ok(None);
        }
    };

    let Some(cfg) = data_plane.read_agent_config(workspace_id, &machine_id.0, &config_id)? else {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("sorbet agent config '{config_id}' not found in machine flock"),
        ));
    };

    if let Some(id_val) = cfg.get("id").and_then(Value::as_str)
        && id_val != config_id
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "sorbet agent config id mismatch in machine flock",
        ));
    }
    let owner_machine = cfg.get("machineId").and_then(Value::as_str).unwrap_or("");
    if owner_machine != machine_id.0 {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "sorbet agent config does not belong to target machine",
        ));
    }
    let cli_type = cfg.get("cliType").and_then(Value::as_str).unwrap_or("");
    let agent_type = cfg.get("agentType").and_then(Value::as_str).unwrap_or("");
    if cli_type != "builtin" || agent_type != "sorbet" {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "sorbet RPC target config must be builtin sorbet",
        ));
    }

    Ok(Some(config_id))
}

/// Strictly unseals any `rpc-secret v2` sensitive fields (such as `apiKey` / `api_key` /
/// `apiKeyEnvelope` / `provider.apiKey`) into `Zeroizing<String>` memory plaintext.
///
/// Rejects plaintext secret strings and legacy v1 P-256 envelopes with zero fallback.
pub fn unseal_sorbet_rpc_secrets<F>(
    workspace_id: &WorkspaceId,
    machine_id: &MachineId,
    method: &str,
    request_id: &str,
    params: &Value,
    seed_lookup: F,
) -> PortResult<BTreeMap<String, Zeroizing<String>>>
where
    F: Fn(&str) -> PortResult<Option<Zeroizing<[u8; 32]>>>,
{
    let mut candidates: Vec<(&str, &Value)> = Vec::new();
    for key in [
        "apiKey",
        "api_key",
        "apiKeyEnvelope",
        "secret",
        "secretEnvelope",
    ] {
        if let Some(val) = params.get(key)
            && !val.is_null()
        {
            candidates.push((key, val));
        }
    }
    if let Some(provider) = params.get("provider") {
        for key in ["apiKey", "api_key", "apiKeyEnvelope"] {
            if let Some(val) = provider.get(key)
                && !val.is_null()
            {
                candidates.push((key, val));
            }
        }
    }

    let mut unsealed = BTreeMap::new();
    if candidates.is_empty() {
        return Ok(unsealed);
    }

    let context = sorbet_rpc_secret_context(&workspace_id.0, &machine_id.0, method, request_id)?;
    for (field_name, raw_val) in candidates {
        let envelope: RpcSecretEnvelopeV2 = match raw_val {
            Value::Object(_) => serde_json::from_value(raw_val.clone()).map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("invalid rpc-secret v2 envelope for '{field_name}': {err}"),
                )
            })?,
            Value::String(s) if s.trim_start().starts_with('{') => {
                RpcSecretEnvelopeV2::from_json_str(s)?
            }
            _ => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!(
                        "sensitive field '{field_name}' must be a valid rpc-secret-envelope-v2"
                    ),
                ));
            }
        };

        let sealed_bytes = envelope.validate()?;
        let seed = seed_lookup(&envelope.key_id)?.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                format!("unknown rpc-secret v2 keyId '{}'", envelope.key_id),
            )
        })?;
        let aad = build_rpc_secret_v2_aad(&envelope.key_id, &context);
        let mut plaintext = open_xwing_sealed_box(&seed, RPC_SECRET_V2_INFO, &aad, &sealed_bytes)?;
        let raw_vec = std::mem::take(&mut *plaintext);
        let secret = Zeroizing::new(String::from_utf8(raw_vec).map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "unsealed rpc-secret v2 payload is not valid UTF-8",
            )
        })?);
        if secret.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsealed '{field_name}' payload must not be empty"),
            ));
        }
        unsealed.insert(field_name.to_string(), secret);
    }
    Ok(unsealed)
}

fn required_non_empty_str(params: &Value, key: &str, method: &str) -> PortResult<String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("sorbet method '{method}' requires non-empty params.{key}"),
            )
        })
}

fn optional_non_empty_str(params: &Value, key: &str) -> Option<String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn strip_secret_and_config_keys(val: &Value) -> Value {
    let Some(obj) = val.as_object() else {
        return val.clone();
    };
    let mut clean = serde_json::Map::with_capacity(obj.len());
    for (k, v) in obj {
        if matches!(
            k.as_str(),
            "configId"
                | "config_id"
                | "apiKey"
                | "api_key"
                | "apiKeyEnvelope"
                | "secret"
                | "secretEnvelope"
        ) {
            continue;
        }
        clean.insert(k.clone(), v.clone());
    }
    Value::Object(clean)
}

/// Plugin settings are not part of the published store mirror, so none of these refresh it.
fn plugin_command(method: &str, params: &Value) -> PortResult<SorbetControlCommand> {
    let mut command = params.as_object().cloned().unwrap_or_default();
    command.insert("method".into(), method.into());
    // The decode error may quote plugin configuration, so it stays out of the message.
    serde_json::from_value(Value::Object(command))
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid Sorbet plugin request"))
}

/// Constructs a pure machine-level, `config_id`-free [`SorbetControlCommand`] across all
/// 14 closed `sorbet/*` variants, returning `(command, is_mutating)`.
pub fn build_sorbet_control_command(
    method: &str,
    params: &Value,
) -> PortResult<(SorbetControlCommand, bool)> {
    let flag = |key: &str| params.get(key).and_then(Value::as_bool).unwrap_or(false);
    let (cmd, mutating) = match method {
        "sorbet/credentials-list" => (SorbetControlCommand::CredentialsList, false),
        "sorbet/credentials-logout" => (
            SorbetControlCommand::CredentialsLogout {
                provider_id: required_non_empty_str(params, "providerId", method)?,
            },
            true,
        ),
        "sorbet/providers-list" => (SorbetControlCommand::ProvidersList, false),
        "sorbet/providers-create" => {
            let raw_provider = params.get("provider").ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "sorbet/providers-create requires params.provider",
                )
            })?;
            let sanitized_provider = strip_secret_and_config_keys(raw_provider);
            let provider: SorbetCustomProviderInput = serde_json::from_value(sanitized_provider)
                .map_err(|err| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid sorbet provider input: {err}"),
                    )
                })?;
            (SorbetControlCommand::ProvidersCreate { provider }, true)
        }
        "sorbet/providers-update" => {
            let provider_id = required_non_empty_str(params, "providerId", method)?;
            let raw_provider = params.get("provider").ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "sorbet/providers-update requires params.provider",
                )
            })?;
            let sanitized_provider = strip_secret_and_config_keys(raw_provider);
            let provider: SorbetCustomProviderEdit = serde_json::from_value(sanitized_provider)
                .map_err(|err| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid sorbet provider edit: {err}"),
                    )
                })?;
            (
                SorbetControlCommand::ProvidersUpdate {
                    provider_id,
                    provider,
                },
                true,
            )
        }
        "sorbet/providers-delete" => (
            SorbetControlCommand::ProvidersDelete {
                provider_id: required_non_empty_str(params, "providerId", method)?,
            },
            true,
        ),
        "sorbet/provider-accounts-list" => (SorbetControlCommand::ProviderAccountsList, false),
        "sorbet/provider-accounts-create" => {
            let raw_account = params.get("account").ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "sorbet/provider-accounts-create requires params.account",
                )
            })?;
            let sanitized_account = strip_secret_and_config_keys(raw_account);
            let account: SorbetProviderAccountInput = serde_json::from_value(sanitized_account)
                .map_err(|err| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid sorbet provider account input: {err}"),
                    )
                })?;
            (
                SorbetControlCommand::ProviderAccountsCreate { account },
                true,
            )
        }
        "sorbet/provider-accounts-update" => {
            let provider_id = required_non_empty_str(params, "providerId", method)?;
            let raw_account = params.get("account").ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "sorbet/provider-accounts-update requires params.account",
                )
            })?;
            let sanitized_account = strip_secret_and_config_keys(raw_account);
            let account: SorbetProviderAccountEdit = serde_json::from_value(sanitized_account)
                .map_err(|err| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid sorbet provider account edit: {err}"),
                    )
                })?;
            (
                SorbetControlCommand::ProviderAccountsUpdate {
                    provider_id,
                    account,
                },
                true,
            )
        }
        "sorbet/provider-accounts-delete" => (
            SorbetControlCommand::ProviderAccountsDelete {
                provider_id: required_non_empty_str(params, "providerId", method)?,
            },
            true,
        ),
        "sorbet/providers-refresh" => (
            SorbetControlCommand::ProvidersRefresh {
                provider_id: optional_non_empty_str(params, "providerId"),
            },
            true,
        ),
        "sorbet/models-list" => (
            SorbetControlCommand::ModelsList {
                provider_id: optional_non_empty_str(params, "providerId"),
            },
            false,
        ),
        "sorbet/provider-endpoints-list" => (SorbetControlCommand::ProviderEndpointsList, false),
        "sorbet/provider-endpoints-set" => (
            SorbetControlCommand::ProviderEndpointsSet {
                provider_id: required_non_empty_str(params, "providerId", method)?,
                api_type: required_non_empty_str(params, "apiType", method)?,
                base_url: required_non_empty_str(params, "baseUrl", method)?,
            },
            true,
        ),
        "sorbet/provider-endpoints-reset" => (
            SorbetControlCommand::ProviderEndpointsReset {
                provider_id: required_non_empty_str(params, "providerId", method)?,
            },
            true,
        ),
        "sorbet/local-providers-probe" => (SorbetControlCommand::LocalProvidersProbe, false),
        "sorbet/host-settings-get" => (
            SorbetControlCommand::HostSettingsGet {
                include_harness_feedback: flag("includeHarnessFeedback"),
                include_locale: flag("includeLocale"),
            },
            false,
        ),
        "sorbet/host-settings-update" => {
            let raw_patch = params.get("patch").ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "sorbet/host-settings-update requires params.patch",
                )
            })?;
            let patch: SorbetHostSettingsUpdate = serde_json::from_value(raw_patch.clone())
                .map_err(|err| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid sorbet host settings patch: {err}"),
                    )
                })?;
            (
                SorbetControlCommand::HostSettingsUpdate {
                    patch,
                    include_locale: flag("includeLocale"),
                },
                true,
            )
        }
        "sorbet/plugins-scan"
        | "sorbet/plugins-config-get"
        | "sorbet/plugins-config-update"
        | "sorbet/plugins-entry-configure" => (plugin_command(method, params)?, false),
        other => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("unsupported sorbet RPC method '{other}'"),
            ));
        }
    };

    Ok((cmd, mutating))
}

/// Executes a validated `sorbet/*` command through [`SorbetControlPort`], syncs
/// `DaemonStoreMirrorSink` on mutations, and drops all `Zeroizing` plaintext secrets.
pub async fn execute_sorbet_control_command(
    sorbet: Arc<dyn SorbetControlPort>,
    mirror_sink: &DaemonStoreMirrorSink,
    workspace_id: &WorkspaceId,
    method: &str,
    params: &Value,
    unsealed_secrets: BTreeMap<String, Zeroizing<String>>,
) -> PortResult<Value> {
    let (cmd, is_mutating) = build_sorbet_control_command(method, params)?;
    let mut result: SorbetControlResult =
        sorbet.execute_with_secrets(cmd, unsealed_secrets).await?;
    // Before a config exists the caller may read the sign-in catalog, not stored credentials.
    if params.get("configId").is_none()
        && let SorbetControlResult::CredentialsList { credentials, .. } = &mut result
    {
        credentials.clear();
    }
    if is_mutating && let Ok(Some(mirror)) = sorbet.read_store_mirror().await {
        mirror_sink
            .sync_workspace_mirror(workspace_id, &mirror)
            .log_warn_if_err("sorbet_bridge.post_mutation_mirror_sync");
    }
    serde_json::to_value(&result).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("failed to serialize sorbet control result: {err}"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use lody_agent::{SorbetCustomProvider, StoreMirrorSubscription};
    use lody_core::{RpcSecretRecipientV2, encrypt_rpc_secret_v2};
    use lody_ports::VirtualClock;

    #[derive(Default)]
    struct CapturingSorbetControl {
        commands: Mutex<Vec<SorbetControlCommand>>,
        secrets: Mutex<Vec<BTreeMap<String, String>>>,
    }

    #[async_trait]
    impl SorbetControlPort for CapturingSorbetControl {
        async fn execute(&self, command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
            self.execute_with_secrets(command, BTreeMap::new()).await
        }

        async fn execute_with_secrets(
            &self,
            command: SorbetControlCommand,
            secrets: BTreeMap<String, Zeroizing<String>>,
        ) -> PortResult<SorbetControlResult> {
            self.commands.lock().push(command.clone());
            self.secrets.lock().push(
                secrets
                    .iter()
                    .map(|(k, v)| (k.clone(), v.as_str().to_string()))
                    .collect(),
            );
            match command {
                SorbetControlCommand::ProvidersCreate { provider } => {
                    Ok(SorbetControlResult::ProvidersCreate {
                        provider: SorbetCustomProvider {
                            id: "custom-1".to_string(),
                            name: provider.name,
                            protocol: provider.protocol,
                            base_url: provider.base_url,
                            auth_mode: provider.auth_mode,
                            kind: provider.kind,
                            preset_id: provider.preset_id,
                            models: provider.models,
                        },
                    })
                }
                _ => Ok(SorbetControlResult::ProvidersRefresh),
            }
        }

        async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>> {
            Ok(None)
        }

        async fn subscribe_store_mirror(
            &self,
            _sink: Arc<dyn StoreMirrorSink>,
        ) -> PortResult<StoreMirrorSubscription> {
            Ok(StoreMirrorSubscription::noop())
        }
    }

    #[tokio::test]
    async fn unsealed_rpc_secret_reaches_sorbet_control_port_without_config_id() {
        let ws = WorkspaceId("ws-sorbet-1".to_string());
        let machine = MachineId("m-sorbet-1".to_string());
        let req_id = "req-1";
        let method = "sorbet/providers-create";
        let seed = [0x31u8; 32];
        let recipient =
            RpcSecretRecipientV2::from_seed_and_key_id(seed, "k-1".to_string()).expect("recipient");
        let ctx = sorbet_rpc_secret_context(&ws.0, &machine.0, method, req_id).expect("ctx");
        let sealed = encrypt_rpc_secret_v2(
            recipient.public_key(),
            "sk-synthetic-sorbet-secret-77",
            &ctx,
        )
        .expect("encrypt");
        let params = json!({
            "configId": "cfg-1",
            "provider": {
                "name": "Local Proxy",
                "protocol": "openai-responses",
                "baseUrl": "http://127.0.0.1:4000/v1",
                "models": []
            },
            "apiKey": sealed,
        });
        let unsealed = unseal_sorbet_rpc_secrets(&ws, &machine, method, req_id, &params, |id| {
            Ok((id == "k-1").then(|| Zeroizing::new(seed)))
        })
        .expect("unseal");
        assert_eq!(
            unsealed.get("apiKey").map(|s| s.as_str()),
            Some("sk-synthetic-sorbet-secret-77")
        );

        let sorbet = Arc::new(CapturingSorbetControl::default());
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let sink = DaemonStoreMirrorSink::new(
            machine,
            clock,
            Arc::new(RwLock::new(FleetWorkspaceTable::default())),
            Arc::new(RwLock::new(None)),
            Arc::new(RwLock::new(None)),
        );
        let out = execute_sorbet_control_command(
            Arc::clone(&sorbet) as Arc<dyn SorbetControlPort>,
            &sink,
            &ws,
            method,
            &params,
            unsealed,
        )
        .await
        .expect("execute sorbet command");
        assert_eq!(out["type"], "sorbet/providers-create");

        let commands = sorbet.commands.lock();
        assert_eq!(commands.len(), 1);
        let cmd_json = serde_json::to_string(&commands[0]).expect("serialize cmd");
        assert!(!cmd_json.contains("configId"));
        assert!(!cmd_json.contains("sk-synthetic-sorbet-secret-77"));
        let received_secrets = sorbet.secrets.lock();
        assert_eq!(received_secrets.len(), 1);
        assert_eq!(
            received_secrets[0].get("apiKey").map(String::as_str),
            Some("sk-synthetic-sorbet-secret-77")
        );
    }

    type RecordedBatch = Vec<(Vec<String>, Value)>;

    #[derive(Default)]
    struct RecordingMachineFlockDataPlane {
        entries: Mutex<BTreeMap<Vec<String>, Value>>,
        export_calls: Mutex<usize>,
        import_calls: Mutex<usize>,
        get_calls: Mutex<Vec<Vec<String>>>,
        batch_calls: Mutex<Vec<RecordedBatch>>,
    }

    impl DataPlaneSyncPort for RecordingMachineFlockDataPlane {
        fn export_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
        ) -> PortResult<lody_ports::DataPlaneSyncResult> {
            *self.export_calls.lock() += 1;
            panic!("sync_workspace_mirror must not export entire machine flock room");
        }

        fn import_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _payload: lody_ports::DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            *self.import_calls.lock() += 1;
            panic!("sync_workspace_mirror must not import entire machine flock bundle");
        }

        fn flock_get_value(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            key: &[&str],
        ) -> PortResult<Option<Value>> {
            let owned: Vec<String> = key.iter().map(|s| (*s).to_string()).collect();
            self.get_calls.lock().push(owned.clone());
            Ok(self.entries.lock().get(&owned).cloned())
        }

        fn flock_put_batch(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            entries: &[(&[&str], &Value)],
        ) -> PortResult<()> {
            let mut batch_log = Vec::with_capacity(entries.len());
            let mut store = self.entries.lock();
            for (key, val) in entries {
                let owned: Vec<String> = key.iter().map(|s| (*s).to_string()).collect();
                batch_log.push((owned.clone(), (*val).clone()));
                store.insert(owned, (*val).clone());
            }
            self.batch_calls.lock().push(batch_log);
            Ok(())
        }
    }

    #[test]
    fn sync_workspace_mirror_writes_only_three_sorbet_keys_without_full_room_roundtrip() {
        use lody_agent::{
            SorbetAvailableModel, SorbetCredentialSummary, SorbetCustomProvider,
            SorbetCustomProviderProtocol,
        };
        use lody_ports::VirtualClock;

        let ws = WorkspaceId("ws-mirror-3key".to_string());
        let machine = MachineId("m-mirror-3key".to_string());
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let dp = Arc::new(RecordingMachineFlockDataPlane::default());
        dp.entries.lock().insert(
            vec!["localProject".to_string(), "proj-1".to_string()],
            json!({"id": "proj-1", "rootPath": "/tmp/keep-me"}),
        );

        let sink = DaemonStoreMirrorSink::new(
            machine,
            clock.clone(),
            Arc::new(RwLock::new(FleetWorkspaceTable::default())),
            Arc::new(RwLock::new(Some(dp.clone() as Arc<dyn DataPlaneSyncPort>))),
            Arc::new(RwLock::new(None)),
        );

        let mirror1 = SorbetStoreMirror {
            credentials: vec![SorbetCredentialSummary {
                provider_id: "anthropic".to_string(),
                credential_type: "oauth".to_string(),
            }],
            providers: vec![SorbetCustomProvider {
                id: "p1".to_string(),
                name: "P1".to_string(),
                protocol: SorbetCustomProviderProtocol::AnthropicMessages,
                base_url: "http://127.0.0.1:4000".to_string(),
                auth_mode: None,
                kind: None,
                preset_id: None,
                models: Vec::new(),
            }],
            models: vec![SorbetAvailableModel {
                selector: "p1/m1".to_string(),
                provider_id: "p1".to_string(),
                model_id: "m1".to_string(),
                display_name: "M1".to_string(),
            }],
            accounts: None,
        };

        assert!(
            sink.sync_workspace_mirror(&ws, &mirror1)
                .expect("first sync")
        );
        assert_eq!(*dp.export_calls.lock(), 0);
        assert_eq!(*dp.import_calls.lock(), 0);
        assert_eq!(dp.get_calls.lock().len(), 3);
        {
            let batches = dp.batch_calls.lock();
            assert_eq!(batches.len(), 1);
            let written_keys: Vec<&[String]> =
                batches[0].iter().map(|(k, _)| k.as_slice()).collect();
            assert_eq!(
                written_keys,
                vec![
                    vec!["sorbetStore".to_string(), "credentials".to_string()],
                    vec!["sorbetStore".to_string(), "providers".to_string()],
                    vec!["sorbetStore".to_string(), "models".to_string()],
                ]
            );
        }
        assert_eq!(
            dp.entries
                .lock()
                .get(&vec!["localProject".to_string(), "proj-1".to_string()]),
            Some(&json!({"id": "proj-1", "rootPath": "/tmp/keep-me"}))
        );

        // Changing only models within the renewal window updates only the 1 changed key.
        clock.advance_ms(1_000);
        let mirror2 = SorbetStoreMirror {
            models: vec![SorbetAvailableModel {
                selector: "p1/m2".to_string(),
                provider_id: "p1".to_string(),
                model_id: "m2".to_string(),
                display_name: "M2".to_string(),
            }],
            ..mirror1
        };
        assert!(
            sink.sync_workspace_mirror(&ws, &mirror2)
                .expect("second sync")
        );
        let batches = dp.batch_calls.lock();
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[1].len(), 1);
        assert_eq!(
            batches[1][0].0,
            vec!["sorbetStore".to_string(), "models".to_string()]
        );
        assert_eq!(
            dp.entries
                .lock()
                .get(&vec!["localProject".to_string(), "proj-1".to_string()]),
            Some(&json!({"id": "proj-1", "rootPath": "/tmp/keep-me"}))
        );
    }

    #[test]
    fn builds_sorbet_provider_accounts_commands_without_config_id() {
        let (list_cmd, list_mut) = build_sorbet_control_command(
            "sorbet/provider-accounts-list",
            &json!({ "configId": "cfg-1" }),
        )
        .expect("provider-accounts-list");
        assert!(!list_mut);
        assert_eq!(
            serde_json::to_value(&list_cmd).expect("serialize list"),
            json!({ "method": "sorbet/provider-accounts-list" })
        );

        let (create_cmd, create_mut) = build_sorbet_control_command(
            "sorbet/provider-accounts-create",
            &json!({
                "configId": "cfg-1",
                "account": {
                    "baseProviderId": "openai-codex",
                    "name": "OpenAI Codex · Work"
                }
            }),
        )
        .expect("provider-accounts-create");
        assert!(create_mut);
        assert_eq!(
            serde_json::to_value(&create_cmd).expect("serialize create"),
            json!({
                "method": "sorbet/provider-accounts-create",
                "account": {
                    "baseProviderId": "openai-codex",
                    "name": "OpenAI Codex · Work"
                }
            })
        );

        let (update_cmd, update_mut) = build_sorbet_control_command(
            "sorbet/provider-accounts-update",
            &json!({
                "configId": "cfg-1",
                "providerId": "openai-codex--00000000-0000-4000-8000-000000000001",
                "account": { "name": "OpenAI Codex · Enterprise" }
            }),
        )
        .expect("provider-accounts-update");
        assert!(update_mut);
        assert_eq!(
            serde_json::to_value(&update_cmd).expect("serialize update"),
            json!({
                "method": "sorbet/provider-accounts-update",
                "providerId": "openai-codex--00000000-0000-4000-8000-000000000001",
                "account": { "name": "OpenAI Codex · Enterprise" }
            })
        );

        let (delete_cmd, delete_mut) = build_sorbet_control_command(
            "sorbet/provider-accounts-delete",
            &json!({
                "configId": "cfg-1",
                "providerId": "openai-codex--00000000-0000-4000-8000-000000000001"
            }),
        )
        .expect("provider-accounts-delete");
        assert!(delete_mut);
        assert_eq!(
            serde_json::to_value(&delete_cmd).expect("serialize delete"),
            json!({
                "method": "sorbet/provider-accounts-delete",
                "providerId": "openai-codex--00000000-0000-4000-8000-000000000001"
            })
        );
    }

    #[test]
    fn sync_workspace_mirror_writes_fourth_accounts_key_when_present() {
        use lody_agent::SorbetProviderAccount;
        use lody_ports::VirtualClock;

        let ws = WorkspaceId("ws-mirror-accounts".to_string());
        let machine = MachineId("m-mirror-accounts".to_string());
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let dp = Arc::new(RecordingMachineFlockDataPlane::default());
        let sink = DaemonStoreMirrorSink::new(
            machine,
            clock,
            Arc::new(RwLock::new(FleetWorkspaceTable::default())),
            Arc::new(RwLock::new(Some(dp.clone() as Arc<dyn DataPlaneSyncPort>))),
            Arc::new(RwLock::new(None)),
        );

        let mirror = SorbetStoreMirror {
            credentials: Vec::new(),
            providers: Vec::new(),
            models: Vec::new(),
            accounts: Some(vec![SorbetProviderAccount {
                id: "openai-codex--00000000-0000-4000-8000-000000000001".to_string(),
                base_provider_id: "openai-codex".to_string(),
                name: "OpenAI Codex · Work".to_string(),
            }]),
        };

        assert!(
            sink.sync_workspace_mirror(&ws, &mirror)
                .expect("sync accounts")
        );
        let batches = dp.batch_calls.lock();
        assert_eq!(batches.len(), 1);
        let written_keys: Vec<&[String]> = batches[0].iter().map(|(k, _)| k.as_slice()).collect();
        assert_eq!(
            written_keys,
            vec![
                vec!["sorbetStore".to_string(), "credentials".to_string()],
                vec!["sorbetStore".to_string(), "providers".to_string()],
                vec!["sorbetStore".to_string(), "models".to_string()],
                vec!["sorbetStore".to_string(), "accounts".to_string()],
            ]
        );
        assert_eq!(
            dp.entries
                .lock()
                .get(&vec!["sorbetStore".to_string(), "accounts".to_string()])
                .expect("accounts row")["accounts"][0]["name"],
            "OpenAI Codex · Work"
        );
    }
}
