//! Connected Convex HTTP implementation of [`loro_e2ee::E2eeBackend`] aligned with
//! `packages/cloud-api/src/e2ee-{workspaces,account-pairing,epoch-staging,device}.ts`.

use crate::cloud_link::SecretString;
use crate::convex_auth::{ConvexAuthProvider, port_err_to_backend_err};
use crate::convex_client::{
    ConvexEnvelope, build_async_http_client, build_convex_rpc_url, extract_convex_error_code,
};
use crate::e2ee_ledger_read::{
    LedgerReadError, LedgerReadFailure, LedgerReadReport, classify_ledger_read_reply,
};
use crate::parse_retry_after_ms;
use async_trait::async_trait;
use lody_core::ServerProfile;
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, envelope_routing, verify_epoch_envelope_signature,
};
use loro_e2ee::loro_e2ee_core::protocol::epoch::staging::{
    decode_candidate_envelopes_cbor, parse_epoch_publication_record,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    LedgerView, Operation, RecordBody, decode_record, hash_record_bytes, possession_digest,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::decode_pairing_request;
use loro_e2ee::loro_e2ee_core::{DeviceId, GroupId, ProtocolProfile};
use loro_e2ee::sim::decode_staged_bundle_cbor;
use loro_e2ee::{
    AccountPairingClaimReply, AccountPairingDeclineReply, AccountPairingPublishReply,
    AccountPairingPublishRequest, AccountPairingRequestRecord, AccountPairingSubmitRequest,
    AccountPairingSummary, AccountPairingWithdrawReply, AppendLedgerEventMetadata,
    AppendLedgerReceipt, BackendError, E2eeBackend, EnvelopePage, EnvelopeRecord,
    EpochStagedEnvelopeDto, EpochStagedGroupDto, EpochStagedGroupKeyDto, LedgerEventRecord,
    LedgerPage, RecoveryVaultCasOutcome, RecoveryVaultCiphertextDto, RecoveryVaultIndexCasReply,
    RecoveryVaultIndexVersionDto, SignedSnapshotRecord, StageEpochGroupReply, StageToken,
    StagedEpochBundle, from_hex, to_lower_hex,
};
use parking_lot::{Mutex, RwLock};
use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use zeroize::Zeroize as _;

const E2EE_HISTORY_MAX_PAGE_RECORDS: u32 = 129;
const E2EE_MAILBOX_FETCH_LIMIT: u32 = 100;
const E2EE_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_CACHED_HISTORY_CURSORS: usize = 64;
const MAX_CACHED_PAIRING_EVIDENCE: usize = 128;
const MAX_CACHED_STAGED_GROUPS: usize = 64;
const MAX_EPOCH_PROBE_PAGES: usize = 32;

/// Resolves an unlocked, unrevoked device credential (`64` lowercase hex chars) scoped to a
/// specific `(workspace_id, genesis_hash_opt)` without sharing credentials across workspaces.
///
/// Implementers return `Err(BackendError::NotFound)` only when the workspace is locked or has no
/// persisted custody yet, and fail closed with `BackendError::Unauthorized` /
/// `BackendError::Protocol` when revoked, wiped, upgrade-halted, missing encrypted credential,
/// or mismatched in genesis.
#[async_trait]
pub trait DeviceCredentialResolver: Send + Sync {
    async fn resolve_device_credential(
        &self,
        workspace_id: &str,
        genesis_hash: Option<&str>,
    ) -> Result<SecretString, BackendError>;
}

/// Closure-backed [`DeviceCredentialResolver`] adapter for L3 composition roots.
pub struct FnDeviceCredentialResolver<F> {
    resolve: F,
}

impl<F> FnDeviceCredentialResolver<F> {
    /// Wraps an async credential lookup closure as a [`DeviceCredentialResolver`].
    pub fn new(resolve: F) -> Self {
        Self { resolve }
    }
}

#[async_trait]
impl<F, Fut> DeviceCredentialResolver for FnDeviceCredentialResolver<F>
where
    F: Fn(String, Option<String>) -> Fut + Send + Sync,
    Fut: std::future::Future<Output = Result<SecretString, BackendError>> + Send,
{
    async fn resolve_device_credential(
        &self,
        workspace_id: &str,
        genesis_hash: Option<&str>,
    ) -> Result<SecretString, BackendError> {
        (self.resolve)(workspace_id.to_owned(), genesis_hash.map(ToOwned::to_owned)).await
    }
}

/// Maps a [`PortError`] from runtime device-credential resolution into a fail-closed
/// [`BackendError`] matching the [`DeviceCredentialResolver`] contract.
pub fn device_credential_port_error_to_backend_error(err: PortError) -> BackendError {
    match err.kind {
        PortErrorKind::NotFound | PortErrorKind::Unavailable => BackendError::NotFound,
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden => {
            BackendError::Unauthorized(err.message)
        }
        _ => BackendError::Protocol(err.message),
    }
}

/// Configuration for [`ConvexE2eeBackend`].
#[derive(Clone)]
pub struct ConvexE2eeBackendConfig {
    pub profile: ServerProfile,
    pub workspace_id: String,
    pub auth_token: Option<String>,
    pub cli_token: Option<String>,
    pub device_credential: Option<String>,
    pub clock: Arc<dyn ClockPort>,
}

impl std::fmt::Debug for ConvexE2eeBackendConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConvexE2eeBackendConfig")
            .field("server_id", &self.profile.server_id.as_str())
            .field("workspace_id", &self.workspace_id)
            .field("has_auth_token", &self.auth_token.is_some())
            .field("has_cli_token", &self.cli_token.is_some())
            .field("has_device_credential", &self.device_credential.is_some())
            .finish()
    }
}

#[derive(Clone)]
struct CachedHistoryCursor {
    cursor: String,
    checkpoint: E2eeLedgerTipDto,
}

#[derive(Clone)]
struct CachedDeviceEvidence {
    evidence_cbor: Vec<u8>,
    credential_hash: [u8; 32],
}

#[derive(Clone)]
struct CachedStagedGroup {
    key: EpochStagedGroupKeyDto,
    envelopes: Vec<EpochStagedEnvelopeDto>,
}

/// Connected Convex HTTP implementation of [`loro_e2ee::E2eeBackend`].
///
/// Maps `loro-e2ee` control-plane operations onto the Convex endpoints in
/// `packages/cloud-api/src/e2ee-{workspaces,account-pairing,epoch-staging,device}.ts`
/// and `e2eeRecoveryVault`. All returned payloads remain untrusted until verified
/// locally by `loro-e2ee` / `loro-e2ee-core`.
pub struct ConvexE2eeBackend {
    profile: ServerProfile,
    workspace_id: String,
    convex_base_url: String,
    http: reqwest::Client,
    auth_token: RwLock<Option<SecretString>>,
    auth_provider: Option<Arc<dyn ConvexAuthProvider>>,
    cli_token: RwLock<Option<SecretString>>,
    workspace_credentials: RwLock<BTreeMap<String, SecretString>>,
    credential_resolver: Option<Arc<dyn DeviceCredentialResolver>>,
    clock: Arc<dyn ClockPort>,
    protocol_profile: ProtocolProfile,
    known_max_epoch: Mutex<Option<u32>>,
    // A machine has its own backend. Its workspace lock serializes envelope syncs.
    staged_receive: Mutex<Option<(GroupId, DeviceId, EnvelopeRecord)>>,
    history_cursors: Mutex<BTreeMap<u64, CachedHistoryCursor>>,
    ledger_read: Mutex<LedgerReadReport>,
    pairing_evidence: Mutex<BTreeMap<[u8; 32], CachedDeviceEvidence>>,
    staged_groups: Mutex<BTreeMap<String, CachedStagedGroup>>,
}

impl std::fmt::Debug for ConvexE2eeBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConvexE2eeBackend")
            .field("server_id", &self.profile.server_id.as_str())
            .field("workspace_id", &self.workspace_id)
            .field("has_auth_token", &self.auth_token.read().is_some())
            .field("has_auth_provider", &self.auth_provider.is_some())
            .field("has_cli_token", &self.cli_token.read().is_some())
            .field(
                "has_credential_resolver",
                &self.credential_resolver.is_some(),
            )
            .field(
                "static_workspace_credential_count",
                &self.workspace_credentials.read().len(),
            )
            .finish()
    }
}

impl ConvexE2eeBackend {
    /// Constructs a [`ConvexE2eeBackend`] from an explicit [`ConvexE2eeBackendConfig`].
    pub fn new(config: ConvexE2eeBackendConfig) -> PortResult<Self> {
        config.profile.validate()?;
        let workspace_id = config.workspace_id.trim().to_string();
        if workspace_id.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee workspace_id must not be empty",
            ));
        }
        let convex_base_url = config
            .profile
            .discovery
            .control_api_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        let http = build_async_http_client(&config.profile.network, Some(E2EE_REQUEST_TIMEOUT))?;
        let mut workspace_credentials = BTreeMap::new();
        if let Some(cred) = sanitize_secret(config.device_credential) {
            workspace_credentials.insert(workspace_id.clone(), cred);
        }
        Ok(Self {
            profile: config.profile,
            workspace_id,
            convex_base_url,
            http,
            auth_token: RwLock::new(sanitize_secret(config.auth_token)),
            auth_provider: None,
            cli_token: RwLock::new(sanitize_secret(config.cli_token)),
            workspace_credentials: RwLock::new(workspace_credentials),
            credential_resolver: None,
            clock: config.clock,
            protocol_profile: ProtocolProfile::LODY_V1,
            known_max_epoch: Mutex::new(None),
            staged_receive: Mutex::new(None),
            history_cursors: Mutex::new(BTreeMap::new()),
            ledger_read: Mutex::new(LedgerReadReport::default()),
            pairing_evidence: Mutex::new(BTreeMap::new()),
            staged_groups: Mutex::new(BTreeMap::new()),
        })
    }

    /// Convenience constructor bound to `profile` and `workspace_id`.
    pub fn from_profile(
        profile: ServerProfile,
        workspace_id: impl Into<String>,
        auth_token: Option<String>,
        device_credential: Option<String>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        Self::new(ConvexE2eeBackendConfig {
            profile,
            workspace_id: workspace_id.into(),
            auth_token,
            cli_token: None,
            device_credential,
            clock,
        })
    }

    /// Convenience constructor injecting a runtime per-workspace [`DeviceCredentialResolver`].
    pub fn from_profile_with_resolver(
        profile: ServerProfile,
        workspace_id: impl Into<String>,
        auth_token: Option<String>,
        resolver: Arc<dyn DeviceCredentialResolver>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        Ok(
            Self::from_profile(profile, workspace_id, auth_token, None, clock)?
                .with_credential_resolver(resolver),
        )
    }

    /// Attaches a per-workspace [`DeviceCredentialResolver`] for dynamic unlocked credentials.
    #[must_use]
    pub fn with_credential_resolver(mut self, resolver: Arc<dyn DeviceCredentialResolver>) -> Self {
        self.credential_resolver = Some(resolver);
        self
    }

    /// Resolves the account bearer from `provider` on every request instead of the static
    /// token, retrying a `401` once when the provider can mint a fresh bearer.
    #[must_use]
    pub fn with_auth_provider(mut self, provider: Arc<dyn ConvexAuthProvider>) -> Self {
        self.auth_provider = Some(provider);
        self
    }

    /// Configures an optional `cliToken` sent alongside `E2eeDeviceAccess` and history calls.
    #[must_use]
    pub fn with_cli_token(self, cli_token: Option<String>) -> Self {
        *self.cli_token.write() = sanitize_secret(cli_token);
        self
    }

    /// Updates the account bearer token used for `Authorization: Bearer` headers.
    pub fn set_auth_token(&self, auth_token: Option<String>) {
        *self.auth_token.write() = sanitize_secret(auth_token);
    }

    /// Updates the optional `cliToken` sent alongside `E2eeDeviceAccess` and history calls.
    pub fn set_cli_token(&self, cli_token: Option<String>) {
        *self.cli_token.write() = sanitize_secret(cli_token);
    }

    /// Updates the explicit device credential scoped solely to `self.workspace_id`.
    pub fn set_device_credential(&self, device_credential: Option<String>) {
        self.set_workspace_credential(self.workspace_id.clone(), device_credential);
    }

    /// Updates or removes an explicit per-workspace device credential for `workspace_id`.
    pub fn set_workspace_credential(
        &self,
        workspace_id: impl Into<String>,
        device_credential: Option<String>,
    ) {
        let ws = workspace_id.into();
        let mut guard = self.workspace_credentials.write();
        match sanitize_secret(device_credential) {
            Some(cred) => {
                guard.insert(ws, cred);
            }
            None => {
                guard.remove(&ws);
            }
        }
    }

    /// Returns the bound workspace ID.
    #[must_use]
    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }

    /// Calls `e2eeWorkspaces:create` to create an encrypted workspace from a prepared genesis.
    pub async fn create_workspace(
        &self,
        req: &E2eeWorkspaceCreateRequestDto,
    ) -> Result<E2eeWorkspaceCreateResultDto, BackendError> {
        let token = self.require_auth_token().await?;
        let val = self
            .call_convex(
                "action",
                "e2eeWorkspaces:create",
                serde_json::to_value(req)
                    .map_err(|e| BackendError::Protocol(format!("serialize create: {e}")))?,
                Some(token),
            )
            .await?;
        let parsed: E2eeWorkspaceCreateResultDto = serde_json::from_value(val)
            .map_err(|e| BackendError::Protocol(format!("decode create reply: {e}")))?;
        if parsed.content_mode != "e2ee"
            || parsed.content_mode_version != 1
            || parsed.activation != "control-only"
            || parsed.crypto_org_id != parsed.genesis_hash
        {
            return Err(BackendError::Protocol(
                "invalid e2eeWorkspaces:create receipt".into(),
            ));
        }
        Ok(parsed)
    }

    /// Queries `e2eeWorkspaces:describe` for the bound workspace.
    pub async fn describe_workspace(&self) -> Result<Value, BackendError> {
        let token = self.require_auth_token().await?;
        self.call_convex(
            "query",
            "e2eeWorkspaces:describe",
            json!({ "workspaceId": self.workspace_id }),
            Some(token),
        )
        .await
    }

    /// Queries `e2eeWorkspaces:ledgerHead` (untrusted refresh hint) for the bound workspace.
    pub async fn ledger_head(&self) -> Result<E2eeWorkspaceLedgerHeadDto, BackendError> {
        let token = self.require_auth_token().await?;
        let val = self
            .call_convex(
                "query",
                "e2eeWorkspaces:ledgerHead",
                json!({ "workspaceId": self.workspace_id }),
                Some(token),
            )
            .await?;
        let parsed: E2eeWorkspaceLedgerHeadDto = serde_json::from_value(val)
            .map_err(|e| BackendError::Protocol(format!("decode ledgerHead reply: {e}")))?;
        if parsed.workspace_id != self.workspace_id {
            return Err(BackendError::Protocol(
                "ledgerHead workspace mismatch".into(),
            ));
        }
        Ok(parsed)
    }

    pub(crate) async fn auth_token(&self) -> Result<Option<SecretString>, BackendError> {
        match self.auth_provider {
            Some(ref provider) => Ok(provider
                .convex_bearer()
                .await
                .map_err(port_err_to_backend_err)?
                .map(SecretString::new)),
            None => Ok(self.auth_token.read().clone()),
        }
    }

    pub(crate) fn cli_token(&self) -> Option<SecretString> {
        self.cli_token.read().clone()
    }

    pub(crate) fn redact_known_secrets(&self, mut text: String, extra: &[SecretString]) -> String {
        fn replace_and_zeroize(buf: &mut String, secret: &str) {
            if !secret.is_empty() && buf.contains(secret) {
                let next = buf.replace(secret, "[redacted]");
                buf.zeroize();
                *buf = next;
            }
        }
        if let Some(ref tok) = *self.auth_token.read() {
            replace_and_zeroize(&mut text, tok.expose_secret());
        }
        for secret in extra {
            replace_and_zeroize(&mut text, secret.expose_secret());
        }
        let static_creds: Vec<SecretString> = self
            .workspace_credentials
            .read()
            .values()
            .cloned()
            .collect();
        for cred in &static_creds {
            replace_and_zeroize(&mut text, cred.expose_secret());
        }
        if let Some(cli_tok) = self.cli_token() {
            replace_and_zeroize(&mut text, cli_tok.expose_secret());
        }
        text
    }

    pub(crate) async fn require_auth_token(&self) -> Result<SecretString, BackendError> {
        self.auth_token()
            .await?
            .ok_or_else(|| BackendError::Unauthorized("missing backend auth token".into()))
    }

    pub(crate) async fn resolve_required_credential(
        &self,
        workspace_id: &str,
        genesis_hash: Option<&str>,
    ) -> Result<SecretString, BackendError> {
        if let Some(ref resolver) = self.credential_resolver {
            return match resolver
                .resolve_device_credential(workspace_id, genesis_hash)
                .await
            {
                Ok(cred) => Ok(cred),
                Err(BackendError::NotFound) => Err(BackendError::Unauthorized(format!(
                    "missing or locked e2ee device credential for workspace '{workspace_id}'"
                ))),
                Err(other) => Err(other),
            };
        }
        self.workspace_credentials
            .read()
            .get(workspace_id)
            .cloned()
            .ok_or_else(|| {
                BackendError::Unauthorized(format!(
                    "missing e2ee device credential for workspace '{workspace_id}'"
                ))
            })
    }

    async fn resolve_optional_credential(
        &self,
        workspace_id: &str,
        genesis_hash: Option<&str>,
    ) -> Result<Option<SecretString>, BackendError> {
        if let Some(ref resolver) = self.credential_resolver {
            return match resolver
                .resolve_device_credential(workspace_id, genesis_hash)
                .await
            {
                Ok(cred) => Ok(Some(cred)),
                Err(BackendError::NotFound) => Ok(None),
                Err(other) => Err(other),
            };
        }
        Ok(self.workspace_credentials.read().get(workspace_id).cloned())
    }

    fn observe_epoch(&self, epoch: u32) {
        let mut guard = self.known_max_epoch.lock();
        match *guard {
            Some(cur) if cur >= epoch => {}
            _ => *guard = Some(epoch),
        }
    }

    fn observe_record_bytes(&self, record_bytes: &[u8]) {
        if let Ok(decoded) = decode_record(record_bytes, &self.protocol_profile)
            && let RecordBody::Ordinary { operation, .. } = decoded.body
            && let Some(epoch) = operation.published_epoch()
        {
            self.observe_epoch(epoch);
        }
    }

    fn cache_history_cursor(
        &self,
        expected_start: u64,
        cursor: String,
        checkpoint: E2eeLedgerTipDto,
    ) {
        let mut guard = self.history_cursors.lock();
        if guard.len() >= MAX_CACHED_HISTORY_CURSORS && !guard.contains_key(&expected_start) {
            guard.clear();
        }
        guard.insert(expected_start, CachedHistoryCursor { cursor, checkpoint });
    }

    fn take_history_cursor(&self, after_seq: u64) -> Option<CachedHistoryCursor> {
        self.history_cursors.lock().remove(&after_seq)
    }

    fn cache_pairing_evidence(&self, request_hex: &str) {
        let Ok(raw) = from_hex(request_hex) else {
            return;
        };
        let Ok(req) = decode_pairing_request(&raw) else {
            return;
        };
        let mut guard = self.pairing_evidence.lock();
        if guard.len() >= MAX_CACHED_PAIRING_EVIDENCE {
            guard.clear();
        }
        for row in req.rows {
            let digest = possession_digest(&row.possession_evidence, &self.protocol_profile);
            guard.insert(
                digest,
                CachedDeviceEvidence {
                    evidence_cbor: row.possession_evidence,
                    credential_hash: row.credential_hash,
                },
            );
        }
    }

    fn lookup_pairing_evidence(&self, digest: &[u8; 32]) -> Option<CachedDeviceEvidence> {
        self.pairing_evidence.lock().get(digest).cloned()
    }

    fn cache_staged_group(
        &self,
        token: &str,
        key: EpochStagedGroupKeyDto,
        envelopes: Vec<EpochStagedEnvelopeDto>,
    ) {
        let mut guard = self.staged_groups.lock();
        if guard.len() >= MAX_CACHED_STAGED_GROUPS && !guard.contains_key(token) {
            guard.clear();
        }
        guard.insert(token.to_string(), CachedStagedGroup { key, envelopes });
    }

    fn get_cached_staged_group(&self, token: &str) -> Option<CachedStagedGroup> {
        self.staged_groups.lock().get(token).cloned()
    }

    fn remove_cached_staged_group(&self, token: &str) {
        self.staged_groups.lock().remove(token);
    }

    async fn call_convex(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        bearer: Option<SecretString>,
    ) -> Result<Value, BackendError> {
        self.call_convex_with_redactions(kind, path, args, bearer, &[])
            .await
    }

    pub(crate) async fn call_convex_with_redactions(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        bearer: Option<SecretString>,
        redacted_secrets: &[SecretString],
    ) -> Result<Value, BackendError> {
        self.call_convex_classified(kind, path, args, bearer, redacted_secrets)
            .await
            .map_err(|failure| failure.error)
    }

    async fn call_convex_classified(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        bearer: Option<SecretString>,
        redacted_secrets: &[SecretString],
    ) -> Result<Value, LedgerReadError> {
        let rejected = bearer.clone();
        let result = self
            .send_convex_once(kind, path, &args, bearer, redacted_secrets)
            .await;
        if let Err(LedgerReadError {
            error: BackendError::Unauthorized(ref reason),
            ..
        }) = result
            && !lody_core::e2ee::is_e2ee_domain_authorization_refusal(reason)
            && let (Some(provider), Some(rejected)) = (&self.auth_provider, rejected)
            && provider.invalidate(rejected.expose_secret())
        {
            lody_telemetry::tracing::warn!(
                path,
                reason = %reason,
                "e2ee convex RPC returned 401 Unauthorized; cleared cached Convex JWT and retrying once"
            );
            let fresh = self.auth_token().await?;
            return self
                .send_convex_once(kind, path, &args, fresh, redacted_secrets)
                .await;
        }
        result
    }

    async fn send_convex_once(
        &self,
        kind: &str,
        path: &str,
        args: &Value,
        bearer: Option<SecretString>,
        redacted_secrets: &[SecretString],
    ) -> Result<Value, LedgerReadError> {
        let url = build_convex_rpc_url(&self.convex_base_url, kind);
        let mut req = self.http.post(&url).json(&json!({
            "path": path,
            "args": args,
            "format": "json",
        }));
        if let Some(ref tok) = bearer {
            req = req.bearer_auth(tok.expose_secret());
        }
        let resp = req.send().await.map_err(|e| {
            LedgerReadError::unanswered(BackendError::Network(format!("convex {kind} {path}: {e}")))
        })?;
        let status = resp.status();
        let retry_after_ms = parse_retry_after_ms(resp.headers());
        let mut extra: Vec<SecretString> = redacted_secrets.to_vec();
        extra.extend(bearer);
        let text = resp.text().await;
        let interrupted = text.is_err();
        let body = self.redact_known_secrets(text.unwrap_or_default(), &extra);
        decode_convex_reply(path, status, &body, retry_after_ms).map_err(|error| LedgerReadError {
            failure: classify_ledger_read_reply(status.as_u16(), &body, interrupted),
            error,
        })
    }

    async fn call_typed<Resp: DeserializeOwned>(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        bearer: Option<SecretString>,
    ) -> Result<Resp, BackendError> {
        self.call_typed_with_redactions(kind, path, args, bearer, &[])
            .await
    }

    pub(crate) async fn call_typed_with_redactions<Resp: DeserializeOwned>(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        bearer: Option<SecretString>,
        redacted_secrets: &[SecretString],
    ) -> Result<Resp, BackendError> {
        let val = self
            .call_convex_with_redactions(kind, path, args, bearer, redacted_secrets)
            .await?;
        serde_json::from_value(val)
            .map_err(|e| BackendError::Protocol(format!("{path} response decode error: {e}")))
    }

    async fn read_staged_group_from_server(
        &self,
        key: &EpochStagedGroupKeyDto,
    ) -> Result<Option<EpochStagedGroupDto>, BackendError> {
        let cred = self
            .resolve_required_credential(&self.workspace_id, Some(&key.genesis))
            .await?;
        let cli_tok = self.cli_token();
        let auth = self.auth_token().await?;
        let args = device_access_args(
            &self.workspace_id,
            &cred,
            cli_tok.as_ref(),
            json!({
                "key": key,
            }),
        );
        let val = self
            .call_convex_with_redactions(
                "query",
                "e2eeEpochStaging:readGroup",
                args,
                auth,
                std::slice::from_ref(&cred),
            )
            .await?;
        if val.is_null() {
            return Ok(None);
        }
        let group: EpochStagedGroupDto = serde_json::from_value(val)
            .map_err(|e| BackendError::Protocol(format!("decode staged group readback: {e}")))?;
        Ok(Some(group))
    }

    /// Feed the committed publication through the same receiver as mailbox deliveries.
    /// The runtime owns HPKE opening, commitment verification, storage and keyring updates.
    pub(crate) async fn receive_staged_epoch(
        &self,
        runtime: &loro_e2ee::E2eeRuntime,
        view: &LedgerView,
        epoch: u32,
        recipient: DeviceId,
    ) -> Result<bool, loro_e2ee::RuntimeError> {
        let Some(record) = view.epoch_publication_record(epoch) else {
            return Ok(false);
        };
        if view.active_device(&recipient).is_none() {
            return Ok(false);
        }
        let invalid = || BackendError::Protocol("invalid staged epoch publication".into());
        let publication = parse_epoch_publication_record(record).map_err(|_| invalid())?;
        let key = EpochStagedGroupKeyDto {
            genesis: to_lower_hex(&view.genesis()),
            epoch,
            commitment: to_lower_hex(publication.operation.commitment()),
            record_hash: to_lower_hex(&publication.record_hash),
        };
        // A slow staging service must not hold up an independent mailbox delivery.
        let Some(dto) = tokio::time::timeout(
            Duration::from_secs(5),
            self.read_staged_group_from_server(&key),
        )
        .await
        .map_err(|_| BackendError::Network("staged epoch read timed out".into()))??
        else {
            return Ok(false);
        };
        let group = dto.to_core()?;
        // Match the exact signed original already verified by ledger replay. A publisher
        // who has since left may still authenticate this historical publication.
        if group.key.genesis != view.genesis() || group.record != record {
            return Err(invalid().into());
        }
        let mut mine = None;
        let sender = publication.signer_device_id;
        let signing_key = view
            .historical_device_signing_key(&sender)
            .ok_or_else(invalid)?;
        for row in group.envelopes {
            let context = EpochEnvelopeContext {
                genesis: view.genesis(),
                epoch,
                sender_device_id: sender,
                recipient_device_id: row.recipient_device_id,
            };
            verify_epoch_envelope_signature(&context, signing_key, &row.frame)
                .map_err(|_| invalid())?;
            if row.recipient_device_id == recipient {
                mine = Some(row.frame);
            }
        }
        let Some(envelope_cbor) = mine else {
            return Ok(false);
        };
        let envelope = EnvelopeRecord {
            id: to_lower_hex(&Sha256::digest(&envelope_cbor)[..16]),
            epoch,
            envelope_cbor,
        };
        *self.staged_receive.lock() = Some((view.genesis(), recipient, envelope));
        let result = runtime.sync_envelopes().await;
        *self.staged_receive.lock() = None;
        Ok(result?.installed_epochs.contains(&epoch))
    }

    async fn append_ordinary_record(
        &self,
        group: &GroupId,
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
        metadata: AppendLedgerEventMetadata,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        let decoded = decode_record(&signed_event_cbor, &self.protocol_profile)
            .map_err(|e| BackendError::Protocol(format!("invalid ledger record: {e}")))?;

        let operation = match decoded.body {
            RecordBody::Genesis { .. } => {
                return Err(BackendError::Unsupported(
                    "e2eeWorkspaces:create_requires_metadata",
                ));
            }
            RecordBody::Ordinary { operation, .. } => operation,
        };

        let token = self.require_auth_token().await?;
        let record_hash = hash_record_bytes(&signed_event_cbor, &self.protocol_profile)
            .map_err(|e| BackendError::Protocol(format!("hash ledger record: {e}")))?;
        let request_id = to_lower_hex(&record_hash);
        let record_hex = to_lower_hex(&signed_event_cbor);

        let mut args = json!({
            "workspaceId": self.workspace_id,
            "requestId": request_id,
            "recordHex": record_hex,
        });

        if metadata.is_empty()
            && let Operation::AdmitDevice {
                possession_digest: digest,
                ..
            } = &operation
            && let Some(cached) = self.lookup_pairing_evidence(digest)
            && let Some(obj) = args.as_object_mut()
        {
            obj.insert(
                "evidenceHex".into(),
                Value::String(to_lower_hex(&cached.evidence_cbor)),
            );
            obj.insert(
                "credentialHash".into(),
                Value::String(to_lower_hex(&cached.credential_hash)),
            );
        }

        if let Some(evidence) = metadata.evidence_cbor {
            args["evidenceHex"] = Value::String(to_lower_hex(&evidence));
        }
        if let Some(hash) = metadata.credential_hash {
            args["credentialHash"] = Value::String(to_lower_hex(&hash));
        }
        // appendRecord authenticates R via signerCredential. The mailbox uses credential.
        let signer = metadata
            .signer_credential
            .map(|raw| SecretString::new(to_lower_hex(raw.as_ref())));
        if let Some(secret) = &signer {
            args["signerCredential"] = Value::String(secret.expose_secret().into());
        }
        let reply: E2eeAppendRecordReplyDto = self
            .call_typed_with_redactions(
                "action",
                "e2eeWorkspaces:appendRecord",
                args,
                Some(token),
                signer.as_slice(),
            )
            .await?;

        if reply.record_hash != request_id {
            return Err(BackendError::Protocol(
                "appendRecord reply recordHash mismatch".into(),
            ));
        }
        match reply.status.as_str() {
            "committed" => {
                if let Some(ep) = operation.published_epoch() {
                    self.observe_epoch(ep);
                }
                let seq = match reply.history_page {
                    Some(ref page)
                        if page.workspace_id == self.workspace_id
                            && page.genesis_hash == to_lower_hex(group) =>
                    {
                        for hex_rec in &page.records_hex {
                            if let Ok(raw) = from_hex(hex_rec) {
                                self.observe_record_bytes(&raw);
                            }
                        }
                        page.checkpoint.length
                    }
                    _ => expected_head_seq.saturating_add(1),
                };
                Ok(AppendLedgerReceipt {
                    seq,
                    server_time_ms: self.clock.now_epoch_ms().as_u64(),
                })
            }
            "conflict" => Err(BackendError::Conflict),
            other => Err(BackendError::Protocol(format!(
                "unexpected appendRecord status '{other}'"
            ))),
        }
    }

    async fn resolve_max_epoch_from_history(&self, group: &GroupId) -> Result<u32, BackendError> {
        let mut cursor = 0u64;
        for _ in 0..MAX_EPOCH_PROBE_PAGES {
            let page = self
                .fetch_ledger_events(group, cursor, E2EE_HISTORY_MAX_PAGE_RECORDS)
                .await?;
            let Some(last) = page.events.last() else {
                break;
            };
            cursor = last.seq;
            if !page.has_more {
                break;
            }
        }
        Ok((*self.known_max_epoch.lock()).unwrap_or(0))
    }

    async fn put_mailbox_envelope(
        &self,
        genesis_hex: &str,
        id: &str,
        frame_hex: &str,
    ) -> Result<(), BackendError> {
        let cred = self
            .resolve_required_credential(&self.workspace_id, Some(genesis_hex))
            .await?;
        let cli_tok = self.cli_token();
        let auth = self.auth_token().await?;
        let args = device_access_args(
            &self.workspace_id,
            &cred,
            cli_tok.as_ref(),
            json!({
                "id": id,
                "frameHex": frame_hex,
                "includeReceipt": true,
            }),
        );
        let val = self
            .call_convex_with_redactions(
                "mutation",
                "e2eeMailbox:put",
                args,
                auth,
                std::slice::from_ref(&cred),
            )
            .await?;
        if !val.is_null() {
            let receipt: E2eeMailboxPutReceiptDto = serde_json::from_value(val)
                .map_err(|e| BackendError::Protocol(format!("decode mailbox put receipt: {e}")))?;
            if receipt.frame_hex != frame_hex {
                return Err(BackendError::Protocol(
                    "mailbox put receipt frameHex mismatch".into(),
                ));
            }
        }
        Ok(())
    }

    async fn fetch_mailbox_page(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        cred: &SecretString,
        cursor: Option<&str>,
    ) -> Result<EnvelopePage, BackendError> {
        let expected_genesis = to_lower_hex(group);
        let cli_tok = self.cli_token();
        let auth = self.auth_token().await?;

        let (epoch, inner_cursor): (u32, Option<String>) = match cursor {
            None => {
                let cached = *self.known_max_epoch.lock();
                let max_ep = match cached {
                    Some(ep) => ep,
                    None => self.resolve_max_epoch_from_history(group).await?,
                };
                (max_ep, None)
            }
            Some(raw) => parse_envelope_cursor(raw)?,
        };

        let args = device_access_args(
            &self.workspace_id,
            cred,
            cli_tok.as_ref(),
            json!({
                "epoch": epoch,
                "cursor": inner_cursor,
                "limit": E2EE_MAILBOX_FETCH_LIMIT,
                "includeSlot": true,
            }),
        );

        let page: E2eeMailboxFetchReplyDto = self
            .call_typed_with_redactions(
                "query",
                "e2eeMailbox:fetch",
                args,
                auth,
                std::slice::from_ref(cred),
            )
            .await?;

        let expected_recipient = to_lower_hex(recipient);
        if let Some(ref slot) = page.slot
            && (slot.genesis != expected_genesis
                || slot.epoch != epoch
                || slot.recipient != expected_recipient)
        {
            return Err(BackendError::Protocol(
                "mailbox fetch slot genesis/epoch/recipient mismatch".into(),
            ));
        }

        let mut envelopes = Vec::with_capacity(page.items.len());
        for item in page.items {
            let envelope_cbor = from_hex(&item.frame_hex)?;
            let digest: [u8; 32] = Sha256::digest(&envelope_cbor).into();
            let id = to_lower_hex(&digest[..16]);
            envelopes.push(EnvelopeRecord {
                id,
                epoch,
                envelope_cbor,
            });
        }

        let next_cursor = match page.next {
            Some(next) if !next.is_empty() => Some(format!("ep:{epoch}:{next}")),
            Some(_) => {
                return Err(BackendError::Protocol(
                    "mailbox fetch returned empty next cursor".into(),
                ));
            }
            None => None,
        };

        Ok(EnvelopePage {
            envelopes,
            next_cursor,
        })
    }

    /// Starts a new report; see [`Self::ledger_read_report`].
    pub(crate) fn begin_ledger_read(&self) {
        *self.ledger_read.lock() = LedgerReadReport::default();
    }

    /// What the server said about the ledger since [`Self::begin_ledger_read`].
    pub(crate) fn ledger_read_report(&self) -> LedgerReadReport {
        self.ledger_read.lock().clone()
    }

    async fn fetch_history_page(
        &self,
        group: &GroupId,
        after_seq: u64,
        limit: u32,
    ) -> Result<LedgerPage, LedgerReadError> {
        let auth = self.auth_token().await.map_err(|error| match error {
            BackendError::Network(_) | BackendError::RateLimited => {
                LedgerReadError::unanswered(error)
            }
            other => other.into(),
        })?;
        let expected_genesis = to_lower_hex(group);
        let cred = self
            .resolve_optional_credential(&self.workspace_id, Some(&expected_genesis))
            .await?;
        let cli_tok = self.cli_token();
        if auth.is_none() && cred.is_none() && cli_tok.is_none() {
            return Err(BackendError::Unauthorized(
                "missing authentication for e2eeWorkspaces:history".into(),
            )
            .into());
        }

        let effective_limit = if limit == 0 {
            128
        } else {
            limit.min(E2EE_HISTORY_MAX_PAGE_RECORDS)
        };
        let cached_cursor = self.take_history_cursor(after_seq);
        let mut args = json!({
            "workspaceId": self.workspace_id,
            "limit": effective_limit,
        });
        if let Some(obj) = args.as_object_mut() {
            if let Some(ref c) = cred {
                obj.insert("credential".into(), Value::String(c.expose_secret().into()));
            }
            if let Some(ref ct) = cli_tok {
                obj.insert("cliToken".into(), Value::String(ct.expose_secret().into()));
            }
            if let Some(ref cached) = cached_cursor {
                obj.insert("cursor".into(), Value::String(cached.cursor.clone()));
            } else {
                obj.insert("fromIndex".into(), json!(after_seq));
            }
        }

        let redacted: Vec<SecretString> = cred.into_iter().collect();
        let page = self
            .call_convex_classified("action", "e2eeWorkspaces:history", args, auth, &redacted)
            .await?;
        let page: E2eeWorkspaceHistoryPageDto = serde_json::from_value(page).map_err(|e| {
            BackendError::Protocol(format!("e2eeWorkspaces:history response decode error: {e}"))
        })?;

        if page.workspace_id != self.workspace_id || page.genesis_hash != expected_genesis {
            return Err(BackendError::Protocol(
                "history page workspace or genesis mismatch".into(),
            )
            .into());
        }
        if let Some(ref cached) = cached_cursor
            && (page.checkpoint.head_hash != cached.checkpoint.head_hash
                || page.checkpoint.length != cached.checkpoint.length)
        {
            return Err(LedgerReadError {
                failure: if page.checkpoint.length > cached.checkpoint.length {
                    LedgerReadFailure::HeadAdvanced
                } else {
                    LedgerReadFailure::Refused
                },
                error: BackendError::Conflict,
            });
        }
        self.ledger_read.lock().checkpoint = Some(page.checkpoint.clone());

        if page.records_hex.is_empty() {
            if page.next_cursor.is_some() {
                return Err(BackendError::Protocol(
                    "history page returned nextCursor with empty recordsHex".into(),
                )
                .into());
            }
            return Ok(LedgerPage {
                events: Vec::new(),
                head_seq: page.checkpoint.length,
                has_more: false,
            });
        }

        if page.start_index != after_seq {
            return Err(BackendError::Protocol(format!(
                "history page startIndex mismatch: expected {after_seq}, got {}",
                page.start_index
            ))
            .into());
        }
        let end_index = page
            .start_index
            .checked_add(page.records_hex.len() as u64)
            .ok_or_else(|| BackendError::Protocol("history page end_index overflow".into()))?;
        if end_index > page.checkpoint.length {
            return Err(BackendError::Protocol(
                "history page exceeds advertised checkpoint length".into(),
            )
            .into());
        }
        if page.next_cursor.is_none() && end_index != page.checkpoint.length {
            return Err(BackendError::Protocol(
                "history terminal page stopped before checkpoint length".into(),
            )
            .into());
        }

        let mut events = Vec::with_capacity(page.records_hex.len());
        for (idx, rec_hex) in page.records_hex.iter().enumerate() {
            let signed_event_cbor = from_hex(rec_hex)?;
            self.observe_record_bytes(&signed_event_cbor);
            let seq = page
                .start_index
                .checked_add(idx as u64 + 1)
                .ok_or_else(|| BackendError::Protocol("history seq overflow".into()))?;
            events.push(LedgerEventRecord {
                seq,
                signed_event_cbor,
            });
        }

        let has_more = page.next_cursor.is_some();
        if let Some(next_cursor) = page.next_cursor {
            self.cache_history_cursor(end_index, next_cursor, page.checkpoint.clone());
        }

        Ok(LedgerPage {
            events,
            head_seq: page.checkpoint.length,
            has_more,
        })
    }
}

#[async_trait]
impl E2eeBackend for ConvexE2eeBackend {
    async fn fetch_ledger_events(
        &self,
        group: &GroupId,
        after_seq: u64,
        limit: u32,
    ) -> Result<LedgerPage, BackendError> {
        let result = self.fetch_history_page(group, after_seq, limit).await;
        self.ledger_read.lock().failure = result.as_ref().err().map(|failed| failed.failure);
        result.map_err(|failed| failed.error)
    }

    async fn append_ledger_event(
        &self,
        group: &GroupId,
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        self.append_ordinary_record(
            group,
            expected_head_seq,
            signed_event_cbor,
            AppendLedgerEventMetadata::default(),
        )
        .await
    }

    async fn append_ledger_event_with_metadata(
        &self,
        group: &GroupId,
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
        metadata: AppendLedgerEventMetadata,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        self.append_ordinary_record(group, expected_head_seq, signed_event_cbor, metadata)
            .await
    }

    async fn fetch_latest_snapshot(
        &self,
        _group: &GroupId,
    ) -> Result<Option<SignedSnapshotRecord>, BackendError> {
        Err(BackendError::Unsupported(
            "fetch_latest_snapshot_by_group_requires_state_digest",
        ))
    }

    async fn publish_snapshot(
        &self,
        _group: &GroupId,
        _snapshot: SignedSnapshotRecord,
    ) -> Result<(), BackendError> {
        Err(BackendError::Unsupported("publish_snapshot_server_owned"))
    }

    async fn fetch_envelopes(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        cursor: Option<&str>,
    ) -> Result<EnvelopePage, BackendError> {
        let cred = self
            .resolve_required_credential(&self.workspace_id, Some(&to_lower_hex(group)))
            .await?;
        if cursor.is_none()
            && let Some((genesis, device, envelope)) = self.staged_receive.lock().take()
            && genesis == *group
            && device == *recipient
        {
            return Ok(EnvelopePage {
                envelopes: vec![envelope],
                next_cursor: None,
            });
        }
        self.fetch_mailbox_page(group, recipient, &cred, cursor)
            .await
    }

    /// Reads the mailbox of Recovery Device `R` with `R`'s own derived access credential;
    /// a cold device has no local device credential for this workspace yet.
    async fn fetch_recovery_envelopes(
        &self,
        group: &GroupId,
        recovery_device_id: &DeviceId,
        access_credential: &[u8; 32],
        cursor: Option<&str>,
    ) -> Result<EnvelopePage, BackendError> {
        let cred = SecretString::new(to_lower_hex(access_credential));
        self.fetch_mailbox_page(group, recovery_device_id, &cred, cursor)
            .await
    }

    /// Delivers one signed epoch envelope (for example to a freshly admitted Recovery Device
    /// `R`) under the same delivery id the staged-epoch commit path uses.
    async fn deliver_envelope(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        epoch: u32,
        envelope_cbor: Vec<u8>,
    ) -> Result<(), BackendError> {
        let routing = envelope_routing(&envelope_cbor)
            .map_err(|e| BackendError::Protocol(format!("invalid envelope: {e}")))?;
        if routing.genesis != *group
            || routing.recipient_device_id != *recipient
            || routing.epoch != epoch
        {
            return Err(BackendError::Protocol(
                "envelope routing does not match group/recipient/epoch".into(),
            ));
        }
        let delivery_id = compute_epoch_delivery_id(&routing)?;
        self.put_mailbox_envelope(
            &to_lower_hex(group),
            &delivery_id,
            &to_lower_hex(&envelope_cbor),
        )
        .await
    }

    async fn ack_envelopes(
        &self,
        _group: &GroupId,
        _recipient: &DeviceId,
        _ids: &[String],
    ) -> Result<(), BackendError> {
        // Convex e2eeMailbox retains frames and exposes no delete/ack endpoint
        // (`packages/cloud-api/src/e2ee-device.ts`); `loro_e2ee::E2eeRuntime::sync_envelopes`
        // deduplicates installed epochs locally via `seen_epochs` and requires ack `Ok(())`
        // before running `session.apply_keyring()`. Signed `e2eeMailbox:report` remains
        // separate until `E2eeBackend` surfaces a signed `InstallationReportV2`.
        Ok(())
    }

    async fn stage_epoch(
        &self,
        group: &GroupId,
        staged: StagedEpochBundle,
    ) -> Result<StageToken, BackendError> {
        let (record_cbor, envelopes_cbor) = decode_staged_bundle_cbor(&staged.staged_cbor)?;
        let parsed = parse_epoch_publication_record(&record_cbor)
            .map_err(|e| BackendError::Protocol(format!("invalid staged epoch record: {e}")))?;
        if parsed.operation.epoch() != staged.epoch {
            return Err(BackendError::Protocol("staged epoch mismatch".into()));
        }
        let envelopes = decode_candidate_envelopes_cbor(&envelopes_cbor)
            .map_err(|e| BackendError::Protocol(format!("invalid staged envelopes: {e}")))?;

        let dto = EpochStagedGroupDto {
            genesis: to_lower_hex(group),
            epoch: parsed.operation.epoch(),
            commitment: to_lower_hex(parsed.operation.commitment()),
            record_hash: to_lower_hex(&parsed.record_hash),
            record_hex: to_lower_hex(&record_cbor),
            envelopes: envelopes
                .into_iter()
                .map(|env| EpochStagedEnvelopeDto {
                    recipient: to_lower_hex(&env.recipient_device_id),
                    frame_hex: to_lower_hex(&env.frame),
                })
                .collect(),
        };
        self.stage_epoch_group(group, dto).await
    }

    async fn stage_epoch_group(
        &self,
        group: &GroupId,
        staged: EpochStagedGroupDto,
    ) -> Result<StageToken, BackendError> {
        let core_group = staged.to_core()?;
        if &core_group.key.genesis != group {
            return Err(BackendError::Protocol("staged genesis mismatch".into()));
        }
        let cred = self
            .resolve_required_credential(&self.workspace_id, Some(&staged.genesis))
            .await?;
        let cli_tok = self.cli_token();
        let auth = self.auth_token().await?;

        self.observe_epoch(core_group.key.epoch);

        let key = EpochStagedGroupKeyDto {
            genesis: staged.genesis.clone(),
            epoch: staged.epoch,
            commitment: staged.commitment.clone(),
            record_hash: staged.record_hash.clone(),
        };

        let args = device_access_args(
            &self.workspace_id,
            &cred,
            cli_tok.as_ref(),
            json!({
                "group": &staged,
                "includeReadback": true,
            }),
        );

        let reply: StageEpochGroupReply = self
            .call_typed_with_redactions(
                "mutation",
                "e2eeEpochStaging:stageGroup",
                args,
                auth,
                std::slice::from_ref(&cred),
            )
            .await?;
        if !reply.ok {
            return Err(BackendError::Protocol(
                "e2eeEpochStaging:stageGroup returned ok=false".into(),
            ));
        }

        let readback = match reply.group {
            Some(rb) => rb,
            None => self
                .read_staged_group_from_server(&key)
                .await?
                .ok_or_else(|| BackendError::Protocol("staged group readback missing".into()))?,
        };
        if readback != staged {
            return Err(BackendError::Protocol(
                "staged group readback does not match uploaded bundle".into(),
            ));
        }

        let token = format_stage_token(&key);
        self.cache_staged_group(&token, key, staged.envelopes);
        Ok(StageToken(token))
    }

    async fn commit_staged_epoch(
        &self,
        group: &GroupId,
        stage_token: &StageToken,
        signed_commit_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        let key = parse_stage_token(&stage_token.0)?;
        if key.genesis != to_lower_hex(group) {
            return Err(BackendError::Protocol(
                "stage_token genesis mismatch".into(),
            ));
        }
        let parsed_commit = parse_epoch_publication_record(&signed_commit_event_cbor)
            .map_err(|e| BackendError::Protocol(format!("invalid staged commit event: {e}")))?;
        let commit_hash_hex = to_lower_hex(&parsed_commit.record_hash);
        if commit_hash_hex != key.record_hash
            || parsed_commit.operation.epoch() != key.epoch
            || to_lower_hex(parsed_commit.operation.commitment()) != key.commitment
        {
            return Err(BackendError::Protocol(
                "commit event does not match staged group key".into(),
            ));
        }

        let envelopes = match self.get_cached_staged_group(&stage_token.0) {
            Some(cached) => {
                if cached.key != key {
                    return Err(BackendError::Protocol(
                        "cached staged group key mismatch".into(),
                    ));
                }
                cached.envelopes
            }
            None => {
                let server_group = self
                    .read_staged_group_from_server(&key)
                    .await?
                    .ok_or(BackendError::NotFound)?;
                let core_group = server_group.to_core()?;
                if core_group.record != signed_commit_event_cbor {
                    return Err(BackendError::Protocol(
                        "server staged record mismatch".into(),
                    ));
                }
                server_group.envelopes
            }
        };

        let receipt = self
            .append_ledger_event(group, 0, signed_commit_event_cbor)
            .await?;

        for env in &envelopes {
            let frame = from_hex(&env.frame_hex)?;
            let routing = envelope_routing(&frame)
                .map_err(|e| BackendError::Protocol(format!("invalid staged envelope: {e}")))?;
            let delivery_id = compute_epoch_delivery_id(&routing)?;
            let genesis_hex = to_lower_hex(&routing.genesis);
            self.put_mailbox_envelope(&genesis_hex, &delivery_id, &env.frame_hex)
                .await?;
        }

        self.remove_cached_staged_group(&stage_token.0);
        Ok(receipt)
    }

    async fn abort_staged_epoch(
        &self,
        _group: &GroupId,
        stage_token: &StageToken,
    ) -> Result<(), BackendError> {
        self.remove_cached_staged_group(&stage_token.0);
        Err(BackendError::Unsupported(
            "e2eeEpochStaging:deleteGroup_requires_occupied_slot",
        ))
    }

    async fn pairing_submit(
        &self,
        req: AccountPairingSubmitRequest,
    ) -> Result<AccountPairingSummary, BackendError> {
        let token = self.require_auth_token().await?;
        let args = serde_json::to_value(req)
            .map_err(|e| BackendError::Protocol(format!("serialize pairing_submit: {e}")))?;
        self.call_typed("mutation", "e2eeAccountPairing:submit", args, Some(token))
            .await
    }

    async fn pairing_list_pending(&self) -> Result<Vec<AccountPairingSummary>, BackendError> {
        let token = self.require_auth_token().await?;
        self.call_typed(
            "query",
            "e2eeAccountPairing:pending",
            json!({}),
            Some(token),
        )
        .await
    }

    async fn pairing_read(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingRequestRecord>, BackendError> {
        let token = self.require_auth_token().await?;
        let rec: Option<AccountPairingRequestRecord> = self
            .call_typed(
                "query",
                "e2eeAccountPairing:read",
                json!({ "lookupId": lookup_id }),
                Some(token),
            )
            .await?;
        if let Some(ref found) = rec {
            self.cache_pairing_evidence(&found.request_hex);
        }
        Ok(rec)
    }

    async fn pairing_withdraw(
        &self,
        _lookup_id: &str,
    ) -> Result<AccountPairingWithdrawReply, BackendError> {
        Err(BackendError::Unsupported("e2eeAccountPairing:withdraw"))
    }

    async fn pairing_decline(
        &self,
        request_id: &str,
    ) -> Result<AccountPairingDeclineReply, BackendError> {
        let token = self.require_auth_token().await?;
        self.call_typed(
            "mutation",
            "e2eeAccountPairing:decline",
            json!({ "requestId": request_id }),
            Some(token),
        )
        .await
    }

    async fn pairing_publish(
        &self,
        req: AccountPairingPublishRequest,
    ) -> Result<AccountPairingPublishReply, BackendError> {
        let token = self.require_auth_token().await?;
        let cli_tok = self.cli_token();

        let mut invitations = Vec::with_capacity(req.invitations.len());
        let mut redacted_creds = Vec::with_capacity(req.invitations.len());
        for inv in req.invitations {
            let cred = self
                .resolve_required_credential(&inv.workspace_id, Some(&inv.genesis_hash))
                .await?;
            // The pairing runtime identifies the admission by its 32-byte record
            // hash. Convex mailbox puts use the same 16-byte slot as key rounds.
            let delivery = if let Some(d) = inv.delivery {
                let routing = envelope_routing(&from_hex(&d.frame_hex)?).map_err(|e| {
                    BackendError::Protocol(format!("invalid pairing envelope: {e}"))
                })?;
                if to_lower_hex(&routing.genesis) != inv.genesis_hash {
                    return Err(BackendError::Protocol(
                        "pairing envelope genesis mismatch".into(),
                    ));
                }
                Some(CloudPublishDelivery {
                    id: compute_epoch_delivery_id(&routing)?,
                    frame_hex: d.frame_hex,
                })
            } else {
                None
            };
            invitations.push(CloudPublishInvitation {
                workspace_id: inv.workspace_id,
                credential: cred.expose_secret().to_string(),
                cli_token: cli_tok.as_ref().map(|t| t.expose_secret().to_string()),
                genesis_hash: inv.genesis_hash,
                admission_record_hex: inv.admission_record_hex,
                delivery,
            });
            redacted_creds.push(cred);
        }

        let body = CloudPublishRequest {
            lookup_id: req.lookup_id,
            approval_hex: req.approval_hex,
            approval_tag_hex: req.approval_tag_hex,
            invitations,
        };
        let args = serde_json::to_value(body)
            .map_err(|e| BackendError::Protocol(format!("serialize pairing_publish: {e}")))?;
        self.call_typed_with_redactions(
            "mutation",
            "e2eeAccountPairing:publish",
            args,
            Some(token),
            &redacted_creds,
        )
        .await
    }

    async fn pairing_claim(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingClaimReply>, BackendError> {
        let token = self.require_auth_token().await?;
        self.call_typed(
            "query",
            "e2eeAccountPairing:claim",
            json!({ "lookupId": lookup_id }),
            Some(token),
        )
        .await
    }

    async fn vault_put_entry(
        &self,
        vault_id: &str,
        entry: RecoveryVaultCiphertextDto,
    ) -> Result<(), BackendError> {
        let token = self.require_auth_token().await?;
        validate_vault_hex_32(vault_id, "vault_id")?;
        drop(entry.to_core()?);
        let reply: OkReplyDto = self
            .call_typed(
                "mutation",
                "e2eeRecoveryVault:putImmutable",
                json!({ "vaultId": vault_id, "entry": entry }),
                Some(token),
            )
            .await?;
        if !reply.ok {
            return Err(BackendError::Protocol(
                "e2eeRecoveryVault:putImmutable returned ok=false".into(),
            ));
        }
        Ok(())
    }

    async fn vault_read_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        let token = self.require_auth_token().await?;
        validate_vault_hex_32(vault_id, "vault_id")?;
        validate_vault_hex_32(entry_id, "entry_id")?;
        self.call_typed(
            "query",
            "e2eeRecoveryVault:readEntry",
            json!({ "vaultId": vault_id, "entryId": entry_id }),
            Some(token),
        )
        .await
    }

    async fn vault_read_index(
        &self,
        vault_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        let token = self.require_auth_token().await?;
        validate_vault_hex_32(vault_id, "vault_id")?;
        self.call_typed(
            "query",
            "e2eeRecoveryVault:readIndex",
            json!({ "vaultId": vault_id }),
            Some(token),
        )
        .await
    }

    async fn vault_cas_index(
        &self,
        vault_id: &str,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<RecoveryVaultCasOutcome, BackendError> {
        let token = self.require_auth_token().await?;
        validate_vault_hex_32(vault_id, "vault_id")?;
        drop(next.digest_hex()?);
        if let Some(ref exp) = expected {
            validate_vault_hex_32(&exp.digest, "expected.digest")?;
        }
        for ref_id in &referenced_entry_ids {
            validate_vault_hex_32(ref_id, "referenced_entry_id")?;
        }
        let reply: RecoveryVaultIndexCasReply = self
            .call_typed(
                "mutation",
                "e2eeRecoveryVault:compareAndSwapIndex",
                json!({
                    "vaultId": vault_id,
                    "expected": expected,
                    "next": next,
                    "referencedEntryIds": referenced_entry_ids,
                }),
                Some(token),
            )
            .await?;
        Ok(reply.outcome)
    }

    async fn vault_delete_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
        expected_index: RecoveryVaultIndexVersionDto,
    ) -> Result<(), BackendError> {
        let token = self.require_auth_token().await?;
        validate_vault_hex_32(vault_id, "vault_id")?;
        validate_vault_hex_32(entry_id, "entry_id")?;
        validate_vault_hex_32(&expected_index.digest, "expected_index.digest")?;
        let reply: OkReplyDto = self
            .call_typed(
                "mutation",
                "e2eeRecoveryVault:deleteUnreferenced",
                json!({
                    "vaultId": vault_id,
                    "entryId": entry_id,
                    "expectedIndex": expected_index,
                }),
                Some(token),
            )
            .await?;
        if !reply.ok {
            return Err(BackendError::Protocol(
                "e2eeRecoveryVault:deleteUnreferenced returned ok=false".into(),
            ));
        }
        Ok(())
    }
}

fn validate_vault_hex_32(value: &str, label: &str) -> Result<(), BackendError> {
    loro_e2ee::loro_e2ee_core::protocol::vault::decode_hex_exact::<32>(value)
        .map(|_| ())
        .map_err(|_| {
            BackendError::Protocol(format!("invalid {label}: expected 64 lowercase hex chars"))
        })
}

/// Request DTO matching `packages/cloud-api/src/e2ee-workspaces.ts#E2eeWorkspaceCreateRequest`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeWorkspaceCreateRequestDto {
    pub account_id: String,
    pub name: String,
    pub slug: String,
    pub request_id: String,
    pub genesis_record_hex: String,
    pub device_credential_hash: String,
    pub developer_mode: bool,
}

/// Result DTO matching `packages/cloud-api/src/e2ee-workspaces.ts#E2eeWorkspaceCreateResult`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeWorkspaceCreateResultDto {
    pub workspace_id: String,
    pub content_mode: String,
    pub content_mode_version: u64,
    pub crypto_org_id: String,
    pub genesis_hash: String,
    pub activation: String,
    pub name: String,
    pub slug: String,
}

/// Ledger tip DTO matching `packages/cloud-api/src/e2ee-workspaces.ts#E2eeLedgerTip`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeLedgerTipDto {
    pub head_hash: String,
    pub length: u64,
}

/// Ledger head hint DTO matching `packages/cloud-api/src/e2ee-workspaces.ts#E2eeWorkspaceLedgerHead`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eeWorkspaceLedgerHeadDto {
    pub workspace_id: String,
    pub genesis_hash: String,
    pub checkpoint: E2eeLedgerTipDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eeWorkspaceHistoryPageDto {
    workspace_id: String,
    genesis_hash: String,
    checkpoint: E2eeLedgerTipDto,
    start_index: u64,
    #[serde(default)]
    records_hex: Vec<String>,
    #[serde(default)]
    #[allow(dead_code)]
    position: String,
    #[serde(default)]
    next_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eeAppendRecordReplyDto {
    status: String,
    record_hash: String,
    #[serde(default)]
    history_page: Option<E2eeWorkspaceHistoryPageDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eeMailboxSlotDto {
    genesis: String,
    epoch: u32,
    recipient: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eeMailboxItemDto {
    #[allow(dead_code)]
    sender: String,
    frame_hex: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eeMailboxFetchReplyDto {
    #[serde(default)]
    items: Vec<E2eeMailboxItemDto>,
    #[serde(default)]
    next: Option<String>,
    #[serde(default)]
    slot: Option<E2eeMailboxSlotDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eeMailboxPutReceiptDto {
    frame_hex: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudPublishDelivery {
    id: String,
    frame_hex: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudPublishInvitation {
    workspace_id: String,
    credential: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    cli_token: Option<String>,
    genesis_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    admission_record_hex: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delivery: Option<CloudPublishDelivery>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudPublishRequest {
    lookup_id: String,
    approval_hex: String,
    approval_tag_hex: String,
    invitations: Vec<CloudPublishInvitation>,
}

#[derive(Debug, Deserialize)]
struct OkReplyDto {
    #[serde(default)]
    ok: bool,
}

/// Builds Convex device-access arguments: `workspaceId`, `credential`, optional `cliToken`, plus `extra`.
fn device_access_args(
    workspace_id: &str,
    credential: &SecretString,
    cli_token: Option<&SecretString>,
    extra: Value,
) -> Value {
    let mut args = json!({
        "workspaceId": workspace_id,
        "credential": credential.expose_secret(),
    });
    if let (Some(obj), Value::Object(extra)) = (args.as_object_mut(), extra) {
        obj.extend(extra);
        if let Some(ct) = cli_token {
            obj.insert("cliToken".into(), Value::String(ct.expose_secret().into()));
        }
    }
    args
}

fn sanitize_secret(raw: Option<String>) -> Option<SecretString> {
    raw.map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(SecretString::new)
}

fn format_stage_token(key: &EpochStagedGroupKeyDto) -> String {
    format!(
        "{}:{}:{}:{}",
        key.genesis, key.epoch, key.commitment, key.record_hash
    )
}

fn parse_stage_token(token: &str) -> Result<EpochStagedGroupKeyDto, BackendError> {
    let mut parts = token.split(':');
    let Some(genesis) = parts.next() else {
        return Err(BackendError::Protocol("empty stage_token".into()));
    };
    let Some(epoch_raw) = parts.next() else {
        return Err(BackendError::Protocol(
            "malformed stage_token (missing epoch)".into(),
        ));
    };
    let Some(commitment) = parts.next() else {
        return Err(BackendError::Protocol(
            "malformed stage_token (missing commitment)".into(),
        ));
    };
    let Some(record_hash) = parts.next() else {
        return Err(BackendError::Protocol(
            "malformed stage_token (missing record_hash)".into(),
        ));
    };
    if parts.next().is_some() {
        return Err(BackendError::Protocol(
            "malformed stage_token (extra fields)".into(),
        ));
    }
    let epoch = epoch_raw
        .parse::<u32>()
        .map_err(|_| BackendError::Protocol("malformed stage_token epoch".into()))?;
    Ok(EpochStagedGroupKeyDto {
        genesis: genesis.to_string(),
        epoch,
        commitment: commitment.to_string(),
        record_hash: record_hash.to_string(),
    })
}

fn parse_envelope_cursor(raw: &str) -> Result<(u32, Option<String>), BackendError> {
    let Some(rest) = raw.strip_prefix("ep:") else {
        return Err(BackendError::Protocol(
            "invalid mailbox pagination cursor".into(),
        ));
    };
    let Some((ep_str, inner)) = rest.split_once(':') else {
        return Err(BackendError::Protocol(
            "invalid mailbox pagination cursor format".into(),
        ));
    };
    let epoch = ep_str
        .parse::<u32>()
        .map_err(|_| BackendError::Protocol("invalid mailbox cursor epoch".into()))?;
    let inner_opt = (!inner.is_empty()).then(|| inner.to_string());
    Ok((epoch, inner_opt))
}

fn compute_epoch_delivery_id(context: &EpochEnvelopeContext) -> Result<String, BackendError> {
    lody_core::e2ee::epoch_delivery_id(context)
        .map_err(|e| BackendError::Protocol(format!("encode delivery id: {e}")))
}

fn decode_convex_reply(
    path: &str,
    status: StatusCode,
    body: &str,
    retry_after_ms: Option<u64>,
) -> Result<Value, BackendError> {
    if status.as_u16() == 560 {
        let env: ConvexEnvelope = serde_json::from_str(body)
            .map_err(|e| BackendError::Protocol(format!("convex 560 decode {path}: {e}")))?;
        return Err(classify_convex_envelope(path, Some(status), &env));
    }

    if !status.is_success() {
        if let Ok(env) = serde_json::from_str::<ConvexEnvelope>(body)
            && (env.error_code.is_some()
                || env.code.is_some()
                || env.error_data.is_some()
                || env.error_message.is_some())
        {
            return Err(classify_convex_envelope(path, Some(status), &env));
        }
        return Err(classify_http_status(path, status, body, retry_after_ms));
    }

    let env: ConvexEnvelope = serde_json::from_str(body)
        .map_err(|e| BackendError::Protocol(format!("convex json decode {path}: {e}")))?;
    if env.status != "success" {
        return Err(classify_convex_envelope(path, None, &env));
    }
    Ok(env.value.unwrap_or(Value::Null))
}

fn classify_convex_envelope(
    path: &str,
    http_status: Option<StatusCode>,
    env: &ConvexEnvelope,
) -> BackendError {
    let msg = env
        .error_message
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("request rejected");

    if let Some(code) = extract_convex_error_code(env) {
        if let Some(err) = classify_e2ee_code(code) {
            return err;
        }
        match code.to_ascii_uppercase().as_str() {
            "UNAUTHORIZED" | "INVALID_TOKEN" | "AUTH_EXPIRED" | "AUTH_REVOKED"
            | "TOKEN_EXPIRED" | "FORBIDDEN" | "NOT_A_MEMBER" => {
                return BackendError::Unauthorized(format!("{path}: {code}"));
            }
            "CONFLICT" => return BackendError::Conflict,
            "NOT_FOUND" => return BackendError::NotFound,
            "RATE_LIMITED" | "CAPACITY_EXHAUSTED" => return BackendError::RateLimited,
            "INVALID_INPUT" => return BackendError::Protocol(format!("{path}: {code}")),
            _ => {}
        }
        if code.starts_with("e2ee_") {
            return BackendError::Network(format!("{path}: {code}"));
        }
    }

    if let Some(status) = http_status
        && status.as_u16() != 560
        && status.as_u16() != 200
    {
        return classify_http_status(path, status, msg, None);
    }

    let lower = msg.to_ascii_lowercase();
    if lower.contains("unauthorized")
        || lower.contains("invalid token")
        || lower.contains("not authenticated")
    {
        return BackendError::Unauthorized(format!("{path}: {msg}"));
    }
    BackendError::Network(format!("{path}: {msg}"))
}

fn classify_e2ee_code(code: &str) -> Option<BackendError> {
    if lody_core::e2ee::is_e2ee_domain_authorization_refusal(code)
        || matches!(
            code,
            "e2ee_device_revoked"
                | "e2ee_device_unauthorized"
                | "e2ee_member_removed"
                | "e2ee_unauthorized"
                | "e2ee_account_mismatch"
                | "e2ee_not_authenticated"
                | "e2ee_invalid_credential"
                | "e2ee_pairing_key_revoked"
                | "e2ee_pairing_mac_invalid"
                | "e2ee_pairing_forbidden"
        )
    {
        return Some(BackendError::Unauthorized(code.to_string()));
    }
    if code.ends_with("_conflict")
        || matches!(
            code,
            "e2ee_pairing_claimed_by_another_machine" | "e2ee_pairing_conflict_create_new_command"
        )
    {
        return Some(BackendError::Conflict);
    }
    if matches!(
        code,
        "e2ee_pairing_expired_create_new_command"
            | "e2ee_pairing_cancelled_create_new_command"
            | "e2ee_pairing_superseded_create_new_command"
            | "e2ee_pairing_invalid_command"
    ) {
        return Some(BackendError::Protocol(code.to_string()));
    }
    if matches!(
        code,
        "e2ee_self_service_rate_limited" | "e2ee_account_pairing_rate_limited"
    ) {
        return Some(BackendError::RateLimited);
    }
    if code == "e2ee_not_found" {
        return Some(BackendError::NotFound);
    }
    if lody_core::e2ee::is_e2ee_staging_protocol_refusal(code) {
        return Some(BackendError::Protocol(code.to_string()));
    }
    if code == "e2ee_account_pairing_disabled" {
        return Some(BackendError::Unsupported("e2ee_account_pairing_disabled"));
    }
    if code == "e2ee_recovery_vault_disabled" {
        return Some(BackendError::Unsupported("e2ee_recovery_vault_disabled"));
    }
    None
}

fn classify_http_status(
    path: &str,
    status: StatusCode,
    body: &str,
    retry_after_ms: Option<u64>,
) -> BackendError {
    let bounded: String = body.trim().chars().take(200).collect();
    match status.as_u16() {
        401 | 403 => BackendError::Unauthorized(format!("{path} HTTP {status}")),
        404 => BackendError::NotFound,
        409 => BackendError::Conflict,
        429 => BackendError::RateLimited,
        400 | 422 => BackendError::Protocol(format!("{path} HTTP {status}: {bounded}")),
        _ => BackendError::Network(format!(
            "{path} HTTP {status} (retry_after_ms={retry_after_ms:?}): {bounded}"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn e2ee_device_unauthorized_classifies_as_unauthorized() {
        assert_eq!(
            classify_e2ee_code("e2ee_device_unauthorized"),
            Some(BackendError::Unauthorized(
                "e2ee_device_unauthorized".to_string()
            ))
        );
    }
}
