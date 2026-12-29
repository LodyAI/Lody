//! Connected async HTTP/Convex client for `e2eeMachinePairing:*`, `e2eeMachineSharing:*`,
//! and encrypted attachment chunked relay routes.
//!
//! Aligned 1:1 on the wire with:
//! - `packages/cloud-api/src/index.ts`
//! - `packages/cloud-api/src/e2ee-machine-pairing.ts`
//! - `packages/cloud-api/src/e2ee-machine-sharing.ts`
//! - `packages/shared/src/encrypted-attachment.ts` & `packages/shared/src/session-file.ts`
//! - `apps/cli-rs/parity-e2ee/fake-e2ee-cloud.mts`

use crate::cloud_link::SecretString;
use crate::convex_client::{
    ConvexEnvelope, build_async_http_client, build_async_http_client_with_redirect,
    build_convex_rpc_url, classify_convex_envelope_error, classify_non_success_convex_response,
    extract_convex_error_code,
};
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_core::ServerProfile;
use lody_core::e2ee::encrypted_attachment::{
    AttachmentContext, ENCRYPTED_ATTACHMENT_CHUNK_BYTES, ENCRYPTED_ATTACHMENT_TAG_BYTES,
    EncryptedAttachmentDecryptor, EncryptedAttachmentEncryptor, EncryptedAttachmentKind,
    EncryptedAttachmentManifest,
};
use lody_core::e2ee::machine_pairing::{
    E2eeMachineBootstrapReply, E2eeMachinePairingClaimRequest, E2eeMachinePairingCompleteReply,
    E2eeMachinePairingDescribeRequest, RemoteMachineDescribeResponse, RemoteMachineOfferV2,
    RemoteMachineStatusV2,
};
use lody_core::e2ee::machine_sharing::{
    MACHINE_SHARING_V4_VERSION, MachineSharingHead, MachineSharingHeadStatus,
    MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4,
};
use lody_ports::{
    ErrorCode, ErrorDisposition, MachineId, PortError, PortErrorKind, PortResult, WorkspaceId,
};
use parking_lot::RwLock;
use reqwest::StatusCode;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt;
use std::io::{Read, Write};
use std::time::Duration;
use zeroize::Zeroizing;

#[path = "e2ee_today_assets.rs"]
mod today_assets;

const DEFAULT_MACHINE_BACKEND_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES: usize =
    ENCRYPTED_ATTACHMENT_CHUNK_BYTES + ENCRYPTED_ATTACHMENT_TAG_BYTES;
const MAX_PATH_SEGMENT_LEN: usize = 128;

/// Configuration for [`E2eeMachineBackend`].
#[derive(Clone)]
pub struct E2eeMachineBackendConfig {
    pub profile: ServerProfile,
    pub auth_token: Option<String>,
    pub cli_token: Option<String>,
    pub request_timeout: Option<Duration>,
}

impl fmt::Debug for E2eeMachineBackendConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeMachineBackendConfig")
            .field("server_id", &self.profile.server_id.as_str())
            .field("control_api_url", &self.profile.discovery.control_api_url)
            .field(
                "auth_token",
                &self.auth_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("cli_token", &self.cli_token.as_ref().map(|_| "[REDACTED]"))
            .field("request_timeout", &self.request_timeout)
            .finish()
    }
}

/// Device-scoped access credentials attached to `e2eeMachinePairing:*`, `e2eeMachineSharing:*`,
/// and `e2eeContent:contentStreamsToken` calls (`E2eeDeviceAccess` in `e2ee-device.ts`).
#[derive(Clone)]
pub struct E2eeDeviceAccessArgs {
    pub workspace_id: String,
    pub credential: SecretString,
    pub cli_token: Option<SecretString>,
}

impl E2eeDeviceAccessArgs {
    pub fn new(workspace_id: impl Into<String>, credential: SecretString) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            credential,
            cli_token: None,
        }
    }

    #[must_use]
    pub fn with_cli_token(mut self, cli_token: Option<SecretString>) -> Self {
        self.cli_token = cli_token;
        self
    }

    fn validate(&self) -> PortResult<()> {
        if self.workspace_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee workspaceId must not be empty",
            ));
        }
        if self.credential.expose_secret().trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee device credential must not be empty",
            ));
        }
        Ok(())
    }

    fn to_json_with_extra(&self, extra: Value) -> Value {
        let mut args = json!({
            "workspaceId": self.workspace_id,
            "credential": self.credential.expose_secret(),
        });
        if let (Some(obj), Value::Object(extra_map)) = (args.as_object_mut(), extra) {
            obj.extend(extra_map);
            if let Some(ref cli_tok) = self.cli_token {
                obj.insert(
                    "cliToken".into(),
                    Value::String(cli_tok.expose_secret().into()),
                );
            }
        }
        args
    }
}

impl fmt::Debug for E2eeDeviceAccessArgs {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeDeviceAccessArgs")
            .field("workspace_id", &self.workspace_id)
            .field("credential", &"[REDACTED]")
            .field("cli_token", &self.cli_token.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

/// Reply returned by `e2eeMachinePairing:workspaceEntitlement`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum E2eeWorkspaceEntitlementReply {
    Valid {
        effective_plan_tier: String,
        checkout_pending: bool,
    },
    Invalid {
        reason: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceEntitlementWire {
    valid: bool,
    #[serde(default)]
    effective_plan_tier: Option<String>,
    #[serde(default)]
    checkout_pending: Option<bool>,
    #[serde(default)]
    reason: Option<String>,
}

/// Invalidation hint returned by `e2eeMachineSharing:listVersions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSharingVersionHint {
    pub machine_id: String,
    pub generation: String,
    pub revision: u64,
}

/// Result returned by `e2eeMachineSharing:readVersion` and `e2eeMachineSharing:readRequest`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MachineSharingReadResult {
    Missing,
    Removed(MachineSharingHead),
    Version(MachineSharingV4),
}

/// Request payload for `e2eeMachineSharing:commit`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineSharingCommitRequest {
    pub scope: MachineSharingScope,
    pub expected_head: Option<MachineSharingHead>,
    pub revision: u64,
    pub previous_digest: Option<String>,
    pub request_id: String,
    pub frame_hex: String,
}

/// Reply returned by `e2eeMachineSharing:commit`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MachineSharingCommitReply {
    Committed(MachineSharingV4),
    Conflict(Option<MachineSharingHead>),
    Removed(MachineSharingHead),
}

/// Reply returned by `e2eeContent:contentStreamsToken` (`E2eeContentToken`).
#[derive(Clone, PartialEq, Eq)]
pub struct E2eeContentTokenReply {
    pub token: SecretString,
    pub attachment_token: Option<SecretString>,
    pub bucket_id: String,
    pub gateway_base_url: String,
    pub shard_host_suffix: Option<String>,
    pub route_candidates: Vec<String>,
    pub expires_in: u64,
    pub expires_at: u64,
}

impl fmt::Debug for E2eeContentTokenReply {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeContentTokenReply")
            .field("token", &"[REDACTED]")
            .field(
                "attachment_token",
                &self.attachment_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("bucket_id", &self.bucket_id)
            .field("gateway_base_url", &self.gateway_base_url)
            .field("expires_in", &self.expires_in)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContentTokenWire {
    token: String,
    #[serde(default)]
    attachment_token: Option<String>,
    bucket_id: String,
    gateway_base_url: String,
    #[serde(default)]
    shard_host_suffix: Option<String>,
    #[serde(default)]
    route_candidates: Option<Vec<String>>,
    expires_in: u64,
    expires_at: u64,
}

/// Upload receipt returned by `POST /api/workspaces/{ws}/session-encrypted-{files|images}/upload`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncryptedAttachmentUploadReceipt {
    pub file_id: String,
    pub size_bytes: u64,
    pub sha256: Option<String>,
    pub transport: String,
    pub uploaded_at: u64,
}

#[derive(Deserialize)]
struct UploadAttachmentEnvelopeWire {
    file: UploadAttachmentFileWire,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadAttachmentFileWire {
    #[serde(rename = "type")]
    kind: String,
    file_id: String,
    size_bytes: u64,
    #[serde(default)]
    sha256: Option<String>,
    transport: String,
    uploaded_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineSharingVersionWire {
    workspace_id: String,
    genesis_hash: String,
    machine_id: String,
    owner_membership_id: String,
    generation: String,
    revision: u64,
    digest: String,
    previous_digest: Option<String>,
    request_id: String,
    frame_hex: String,
}

impl MachineSharingVersionWire {
    fn into_core_v4(self) -> PortResult<MachineSharingV4> {
        let record = MachineSharingV4 {
            version: MACHINE_SHARING_V4_VERSION,
            scope: MachineSharingScope {
                workspace_id: WorkspaceId(self.workspace_id),
                genesis_hash: self.genesis_hash,
                machine_id: MachineId(self.machine_id),
                owner_membership_id: self.owner_membership_id,
                generation: self.generation,
            },
            revision: self.revision,
            digest: self.digest,
            previous_digest: self.previous_digest,
            request_id: self.request_id,
            frame_hex: self.frame_hex,
        };
        let _digest = record.validate()?;
        Ok(record)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineSharingHeadWire {
    workspace_id: String,
    genesis_hash: String,
    machine_id: String,
    owner_membership_id: String,
    generation: String,
    status: MachineSharingHeadStatus,
    revision: u64,
    digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<MachineSharingVersionWire>,
}

impl MachineSharingHeadWire {
    fn from_core_head(head: &MachineSharingHead) -> PortResult<Self> {
        head.validate()?;
        Ok(Self {
            workspace_id: head.scope.workspace_id.0.clone(),
            genesis_hash: head.scope.genesis_hash.clone(),
            machine_id: head.scope.machine_id.0.clone(),
            owner_membership_id: head.scope.owner_membership_id.clone(),
            generation: head.scope.generation.clone(),
            status: head.status,
            revision: head.revision,
            digest: head.digest.clone(),
            version: None,
        })
    }

    fn into_core_head(self) -> PortResult<MachineSharingHead> {
        let head = MachineSharingHead {
            scope: MachineSharingScope {
                workspace_id: WorkspaceId(self.workspace_id),
                genesis_hash: self.genesis_hash,
                machine_id: MachineId(self.machine_id),
                owner_membership_id: self.owner_membership_id,
                generation: self.generation,
            },
            status: self.status,
            revision: self.revision,
            digest: self.digest,
        };
        head.validate()?;
        Ok(head)
    }
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum MachineSharingCommitWire {
    Committed {
        version: MachineSharingVersionWire,
    },
    Conflict {
        head: Option<MachineSharingHeadWire>,
    },
    Removed {
        head: MachineSharingHeadWire,
    },
}

#[derive(Deserialize)]
struct ClaimErrorCodeWire {
    code: Option<String>,
}

/// The relay can advertise its encrypted content route without changing the
/// strict v2 JSON consumed by older CLIs. This hint never grants access.
pub(crate) struct PairingPreflight {
    pub display: RemoteMachineDescribeResponse,
    pub compatible_storage: Option<bool>,
}

/// Async HTTP/Convex client covering Machine Pairing v2, Machine Sharing v4, and
/// Encrypted Attachment chunked transfers.
pub struct E2eeMachineBackend {
    profile: ServerProfile,
    convex_base_url: String,
    http: reqwest::Client,
    http_no_redirect: reqwest::Client,
    auth_token: RwLock<Option<SecretString>>,
    cli_token: RwLock<Option<SecretString>>,
}

impl fmt::Debug for E2eeMachineBackend {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("E2eeMachineBackend")
            .field("server_id", &self.profile.server_id.as_str())
            .field("convex_base_url", &self.convex_base_url)
            .field(
                "auth_token",
                &self.auth_token.read().as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "cli_token",
                &self.cli_token.read().as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

impl E2eeMachineBackend {
    /// Constructs a new [`E2eeMachineBackend`] from `config`, reusing the shared proxy & CA policy.
    pub fn new(config: E2eeMachineBackendConfig) -> PortResult<Self> {
        config.profile.validate()?;
        let timeout = config
            .request_timeout
            .unwrap_or(DEFAULT_MACHINE_BACKEND_TIMEOUT);
        let convex_base_url = config
            .profile
            .discovery
            .control_api_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        let http = build_async_http_client(&config.profile.network, Some(timeout))?;
        let http_no_redirect =
            build_async_http_client_with_redirect(&config.profile.network, Some(timeout), false)?;
        Ok(Self {
            profile: config.profile,
            convex_base_url,
            http,
            http_no_redirect,
            auth_token: RwLock::new(sanitize_secret(config.auth_token)),
            cli_token: RwLock::new(sanitize_secret(config.cli_token)),
        })
    }

    pub fn set_auth_token(&self, auth_token: Option<String>) {
        *self.auth_token.write() = sanitize_secret(auth_token);
    }

    pub fn set_cli_token(&self, cli_token: Option<String>) {
        *self.cli_token.write() = sanitize_secret(cli_token);
    }

    /// Returns the configured Convex control base URL.
    #[must_use]
    pub fn convex_base_url(&self) -> &str {
        &self.convex_base_url
    }

    /// Reads the Worker clock from the validated server origin, independent of Convex and Streams.
    pub async fn fetch_server_time_ms(&self) -> Option<u64> {
        crate::server_clock::probe_server_time_ms(
            &self.http_no_redirect,
            &self.profile.server_origin,
        )
        .await
    }

    /// Resolves the default attachment HTTP base URL from `blob_service_url`,
    /// `streams_sync_url`, or `control_api_url`.
    #[must_use]
    pub fn default_attachment_base_url(&self) -> &str {
        self.profile
            .discovery
            .blob_service_url
            .as_deref()
            .or(self.profile.discovery.streams_sync_url.as_deref())
            .map(|s| s.trim().trim_end_matches('/'))
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.convex_base_url)
    }

    fn redact_text(&self, mut text: String, extra: &[&str]) -> String {
        fn redact_one(buf: &mut String, secret: &str) {
            if !secret.is_empty() && buf.contains(secret) {
                *buf = buf.replace(secret, "[REDACTED]");
            }
        }
        if let Some(ref tok) = *self.auth_token.read() {
            redact_one(&mut text, tok.expose_secret());
        }
        if let Some(ref tok) = *self.cli_token.read() {
            redact_one(&mut text, tok.expose_secret());
        }
        for secret in extra {
            redact_one(&mut text, secret);
        }
        text
    }

    fn build_access_args(&self, access: &E2eeDeviceAccessArgs, extra: Value) -> PortResult<Value> {
        access.validate()?;
        if access.cli_token.is_some() {
            return Ok(access.to_json_with_extra(extra));
        }
        let default_cli = self.cli_token.read().clone();
        let mut args = json!({
            "workspaceId": access.workspace_id,
            "credential": access.credential.expose_secret(),
        });
        if let (Some(obj), Value::Object(extra_map)) = (args.as_object_mut(), extra) {
            obj.extend(extra_map);
            if let Some(ref tok) = default_cli {
                obj.insert("cliToken".into(), Value::String(tok.expose_secret().into()));
            }
        }
        Ok(args)
    }

    async fn call_convex_value_with_optional_field(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        fallback_args: Option<Value>,
        optional_field: Option<&str>,
        extra_secrets: &[&str],
    ) -> PortResult<Value> {
        let url = build_convex_rpc_url(&self.convex_base_url, kind);
        let context = format!("convex {kind} {path}");
        let mut current_args = args;
        let mut retried = false;

        loop {
            let bearer = self.auth_token.read().clone();
            let mut req = self.http.post(&url).json(&json!({
                "path": path,
                "args": current_args,
                "format": "json",
            }));
            if let Some(ref tok) = bearer {
                req = req.bearer_auth(tok.expose_secret());
            }
            let resp = req
                .send()
                .await
                .map_err(|e| classify_transport_error(&context, e))?;
            let status = resp.status();
            let retry_after = parse_retry_after_ms(resp.headers());
            let raw_body = resp.text().await.unwrap_or_default();

            if !retried
                && let (Some(field), Some(next_args)) = (optional_field, fallback_args.as_ref())
                && envelope_rejects_optional_field(&raw_body, field)
            {
                retried = true;
                current_args = next_args.clone();
                continue;
            }

            if !status.is_success() {
                let body = self.redact_text(raw_body, extra_secrets);
                return Err(classify_non_success_convex_response(
                    &context,
                    status,
                    &body,
                    retry_after,
                ));
            }
            let env: ConvexEnvelope = serde_json::from_str(&raw_body).map_err(|e| {
                PortError::from_source(PortErrorKind::Internal, format!("{context} json: {e}"), e)
            })?;
            if env.status != "success" {
                let redacted_env = ConvexEnvelope {
                    status: env.status,
                    value: env.value,
                    error_message: env
                        .error_message
                        .map(|m| self.redact_text(m, extra_secrets)),
                    error_data: env.error_data,
                    error_code: env.error_code,
                    code: env.code,
                };
                return Err(classify_convex_envelope_error(
                    &context,
                    None,
                    retry_after,
                    &redacted_env,
                    ErrorCode::UpstreamUnavailable,
                ));
            }
            return Ok(env.value.unwrap_or(Value::Null));
        }
    }

    async fn call_convex_value(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        extra_secrets: &[&str],
    ) -> PortResult<Value> {
        self.call_convex_value_with_optional_field(kind, path, args, None, None, extra_secrets)
            .await
    }

    async fn call_convex_typed<Resp: DeserializeOwned>(
        &self,
        kind: &str,
        path: &str,
        args: Value,
        extra_secrets: &[&str],
    ) -> PortResult<Resp> {
        let val = self
            .call_convex_value(kind, path, args, extra_secrets)
            .await?;
        serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("{path} response decode error: {e}"),
                e,
            )
        })
    }

    // -------------------------------------------------------------------------
    // Machine Pairing v2 (`e2eeMachinePairing:*` + `/api/e2ee/machine-pairing/claim`)
    // -------------------------------------------------------------------------

    /// `mutation` `e2eeMachinePairing:begin`: registers a signed `RemoteMachineOfferV2` on the relay.
    pub async fn pairing_begin(
        &self,
        access: &E2eeDeviceAccessArgs,
        offer: &RemoteMachineOfferV2,
    ) -> PortResult<RemoteMachineStatusV2> {
        offer.verify_signature()?;
        if offer.workspace_id != access.workspace_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_binding_conflict: offer workspaceId mismatch",
            ));
        }
        let offer_val = serde_json::to_value(offer).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("serialize RemoteMachineOfferV2: {e}"),
            )
        })?;
        let args = self.build_access_args(access, json!({ "offer": offer_val }))?;
        let offer_token_hex = Zeroizing::new(hex::encode(offer.token));
        self.call_convex_typed(
            "mutation",
            "e2eeMachinePairing:begin",
            args,
            &[access.credential.expose_secret(), offer_token_hex.as_str()],
        )
        .await
    }

    /// `query` `e2eeMachinePairing:inspect`: retrieves current status for a pairing session.
    pub async fn pairing_inspect(
        &self,
        access: &E2eeDeviceAccessArgs,
        pairing_session_id: [u8; 16],
    ) -> PortResult<RemoteMachineStatusV2> {
        let args = self.build_access_args(
            access,
            json!({ "pairingSessionId": hex::encode(pairing_session_id) }),
        )?;
        self.call_convex_typed(
            "query",
            "e2eeMachinePairing:inspect",
            args,
            &[access.credential.expose_secret()],
        )
        .await
    }

    /// `mutation` `e2eeMachinePairing:authorizeExisting`: admits an already-enrolled device
    /// credential for a claimed pairing session without appending a duplicate ledger record.
    pub async fn pairing_authorize_existing(
        &self,
        access: &E2eeDeviceAccessArgs,
        pairing_session_id: [u8; 16],
    ) -> PortResult<RemoteMachineStatusV2> {
        let args = self.build_access_args(
            access,
            json!({ "pairingSessionId": hex::encode(pairing_session_id) }),
        )?;
        self.call_convex_typed(
            "mutation",
            "e2eeMachinePairing:authorizeExisting",
            args,
            &[access.credential.expose_secret()],
        )
        .await
    }

    /// `mutation` `e2eeMachinePairing:cancel`: cancels a pending/claimed pairing session.
    pub async fn pairing_cancel(
        &self,
        access: &E2eeDeviceAccessArgs,
        pairing_session_id: [u8; 16],
    ) -> PortResult<RemoteMachineStatusV2> {
        let args = self.build_access_args(
            access,
            json!({ "pairingSessionId": hex::encode(pairing_session_id) }),
        )?;
        self.call_convex_typed(
            "mutation",
            "e2eeMachinePairing:cancel",
            args,
            &[access.credential.expose_secret()],
        )
        .await
    }

    /// Best-effort `POST {ingress_url}/api/e2ee/machine-pairing/describe` for display metadata
    /// (workspace name & account email). Returns `None` on any error or unsupported relay.
    pub async fn pairing_describe(
        &self,
        ingress_url: &str,
        request: &E2eeMachinePairingDescribeRequest,
    ) -> Option<RemoteMachineDescribeResponse> {
        self.pairing_preflight(ingress_url, request)
            .await
            .map(|p| p.display)
    }

    pub(crate) async fn pairing_preflight(
        &self,
        ingress_url: &str,
        request: &E2eeMachinePairingDescribeRequest,
    ) -> Option<PairingPreflight> {
        let base = ingress_url.trim().trim_end_matches('/');
        if base.is_empty() {
            return None;
        }
        let url = format!("{base}/api/e2ee/machine-pairing/describe");
        let resp = self
            .http_no_redirect
            .post(&url)
            .timeout(std::time::Duration::from_secs(5))
            .json(request)
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let compatible_storage = resp
            .headers()
            .get("x-lody-e2ee-content-bucket")
            .map(|bucket| bucket == crate::loro_streams::LORO_STREAMS_E2EE_BUCKET_ID);
        let raw_body = resp.text().await.ok()?;
        let parsed: RemoteMachineDescribeResponse = serde_json::from_str(&raw_body).ok()?;
        if parsed.pairing_session_id != request.pairing_session_id {
            return None;
        }
        Some(PairingPreflight {
            display: parsed,
            compatible_storage,
        })
    }

    /// `POST {ingress_url}/api/e2ee/machine-pairing/claim` with `redirect: Policy::none()`.
    pub async fn pairing_claim(
        &self,
        ingress_url: &str,
        request: &E2eeMachinePairingClaimRequest,
    ) -> PortResult<RemoteMachineStatusV2> {
        let base = ingress_url.trim().trim_end_matches('/');
        if base.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "pairing claim ingress_url must not be empty",
            ));
        }
        let url = format!("{base}/api/e2ee/machine-pairing/claim");
        let token_hex = Zeroizing::new(hex::encode(request.token));
        let mac_hex = request.claim_mac.map(|m| Zeroizing::new(hex::encode(m)));
        let mut secrets: Vec<&str> = vec![token_hex.as_str()];
        if let Some(ref m) = mac_hex {
            secrets.push(m.as_str());
        }

        let resp = self
            .http_no_redirect
            .post(&url)
            .json(request)
            .send()
            .await
            .map_err(|e| classify_transport_error("machine pairing claim failed", e))?;
        let status = resp.status();
        let retry_after = parse_retry_after_ms(resp.headers());
        let raw_body = resp.text().await.unwrap_or_default();

        if !status.is_success() {
            let body = self.redact_text(raw_body, &secrets);
            let code = serde_json::from_str::<ClaimErrorCodeWire>(&body)
                .ok()
                .and_then(|w| w.code);
            if let Some(ref err_code) = code {
                return Err(classify_claim_error_code(
                    status,
                    err_code,
                    retry_after,
                    &body,
                ));
            }
            return Err(classify_http_status_error(
                "machine pairing claim",
                status,
                &body,
                retry_after,
            ));
        }

        let parsed: RemoteMachineStatusV2 = serde_json::from_str(&raw_body).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("machine pairing claim decode: {e}"),
                e,
            )
        })?;
        if parsed.pairing_session_id != request.pairing_session_id {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_pairing_conflict: claim response pairingSessionId mismatch",
            ));
        }
        Ok(parsed)
    }

    /// `mutation` `e2eeMachinePairing:complete`: transitions `Admitted -> Ready` and optionally
    /// inlines the machine's `E2eeMachineBootstrapReply` (falling back if the server predates
    /// `includeBootstrap`).
    pub async fn pairing_complete(
        &self,
        access: &E2eeDeviceAccessArgs,
        pairing_session_id: [u8; 16],
        include_bootstrap: bool,
    ) -> PortResult<E2eeMachinePairingCompleteReply> {
        let psid_hex = hex::encode(pairing_session_id);
        let secrets = [access.credential.expose_secret()];
        let plain_args = self.build_access_args(access, json!({ "pairingSessionId": psid_hex }))?;
        let val = if include_bootstrap {
            let args = self.build_access_args(
                access,
                json!({
                    "pairingSessionId": psid_hex,
                    "includeBootstrap": true,
                }),
            )?;
            self.call_convex_value_with_optional_field(
                "mutation",
                "e2eeMachinePairing:complete",
                args,
                Some(plain_args),
                Some("includeBootstrap"),
                &secrets,
            )
            .await?
        } else {
            self.call_convex_value(
                "mutation",
                "e2eeMachinePairing:complete",
                plain_args,
                &secrets,
            )
            .await?
        };
        serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("e2eeMachinePairing:complete response decode error: {e}"),
                e,
            )
        })
    }

    pub(super) async fn private_query(
        &self,
        access: &E2eeDeviceAccessArgs,
        after_or_session: &str,
        directory: bool,
    ) -> PortResult<Value> {
        let (name, extra) = if directory {
            (
                "e2eePrivateKeys:directory",
                json!({"after":after_or_session}),
            )
        } else {
            (
                "e2eePrivateKeys:policy",
                json!({"session":after_or_session}),
            )
        };
        let args = self.build_access_args(access, extra)?;
        self.call_convex_typed("query", name, args, &[access.credential.expose_secret()])
            .await
    }
    /// Fetch one encrypted branch for an independently selected membership and
    /// version. The controller must verify the original against its local ledger.
    pub async fn private_branch_original(
        &self,
        access: &E2eeDeviceAccessArgs,
        member: &[u8; 16],
        version: &[u8; 16],
    ) -> PortResult<Option<Vec<u8>>> {
        use lody_core::e2ee::private_session::BRANCH_ENVELOPE_BYTES;
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct Delivery {
            sender: String,
            frame_hex: String,
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Reply {
            version: String,
            delivery: Delivery,
        }
        let version = hex::encode(version);
        let args = self.build_access_args(
            access,
            json!({"membershipId":hex::encode(member),"version":version}),
        )?;
        let reply: Option<Reply> = self
            .call_convex_typed(
                "query",
                "e2eePrivateKeys:read",
                args,
                &[access.credential.expose_secret()],
            )
            .await?;
        let Some(Reply {
            version: received,
            delivery,
        }) = reply
        else {
            return Ok(None);
        };
        let invalid = || PortError::new(PortErrorKind::Conflict, "private envelope route mismatch");
        if received != version
            || delivery.frame_hex.len() != 2 * BRANCH_ENVELOPE_BYTES
            || delivery.sender.len() != 64
            || !delivery
                .frame_hex
                .starts_with(&format!("02{}", delivery.sender))
            || !delivery
                .frame_hex
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(invalid());
        }
        Ok(Some(
            hex::decode(delivery.frame_hex).map_err(|_| invalid())?,
        ))
    }

    /// `query` `e2eeMachinePairing:bootstrap`: queries device-authenticated workspace authorization.
    pub async fn pairing_bootstrap(
        &self,
        workspace_id: &str,
        device_credential: &SecretString,
        machine_id: &str,
    ) -> PortResult<E2eeMachineBootstrapReply> {
        validate_non_empty(workspace_id, "workspaceId")?;
        validate_non_empty(device_credential.expose_secret(), "credential")?;
        validate_non_empty(machine_id, "machineId")?;
        self.call_convex_typed(
            "query",
            "e2eeMachinePairing:bootstrap",
            json!({
                "workspaceId": workspace_id,
                "credential": device_credential.expose_secret(),
                "machineId": machine_id,
            }),
            &[device_credential.expose_secret()],
        )
        .await
    }

    /// `query` `e2eeMachinePairing:workspaceEntitlement`: queries the machine's workspace plan.
    pub async fn pairing_workspace_entitlement(
        &self,
        workspace_id: &str,
        device_credential: &SecretString,
        machine_id: &str,
    ) -> PortResult<E2eeWorkspaceEntitlementReply> {
        validate_non_empty(workspace_id, "workspaceId")?;
        validate_non_empty(device_credential.expose_secret(), "credential")?;
        validate_non_empty(machine_id, "machineId")?;
        let wire: WorkspaceEntitlementWire = self
            .call_convex_typed(
                "query",
                "e2eeMachinePairing:workspaceEntitlement",
                json!({
                    "workspaceId": workspace_id,
                    "credential": device_credential.expose_secret(),
                    "machineId": machine_id,
                }),
                &[device_credential.expose_secret()],
            )
            .await?;
        if wire.valid {
            let tier = wire.effective_plan_tier.ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "workspaceEntitlement valid=true missing effectivePlanTier",
                )
            })?;
            Ok(E2eeWorkspaceEntitlementReply::Valid {
                effective_plan_tier: tier,
                checkout_pending: wire.checkout_pending.unwrap_or(false),
            })
        } else {
            Ok(E2eeWorkspaceEntitlementReply::Invalid {
                reason: wire.reason.unwrap_or_else(|| "invalid".to_string()),
            })
        }
    }

    // -------------------------------------------------------------------------
    // Machine Sharing v4 (`e2eeMachineSharing:*`)
    // -------------------------------------------------------------------------

    /// `query` `e2eeMachineSharing:listVersions`: fetches untrusted invalidation hints.
    pub async fn sharing_list_versions(
        &self,
        workspace_id: &str,
    ) -> PortResult<Vec<MachineSharingVersionHint>> {
        validate_non_empty(workspace_id, "workspaceId")?;
        self.call_convex_typed(
            "query",
            "e2eeMachineSharing:listVersions",
            json!({ "workspaceId": workspace_id }),
            &[],
        )
        .await
    }

    /// `action` `e2eeMachineSharing:readHead`: reads the current policy head (optionally inlining
    /// the active version, automatically retrying without `includeVersion` if rejected).
    pub async fn sharing_read_head(
        &self,
        access: &E2eeDeviceAccessArgs,
        scope: &MachineSharingScope,
        include_version: bool,
    ) -> PortResult<MachineSharingReadHeadReply> {
        validate_sharing_access_scope(access, scope)?;
        let secrets = [access.credential.expose_secret()];
        let plain_args = self.build_access_args(access, scope_to_json(scope, None))?;
        let val = if include_version {
            let args = self.build_access_args(access, scope_to_json(scope, Some(true)))?;
            self.call_convex_value_with_optional_field(
                "action",
                "e2eeMachineSharing:readHead",
                args,
                Some(plain_args),
                Some("includeVersion"),
                &secrets,
            )
            .await?
        } else {
            self.call_convex_value(
                "action",
                "e2eeMachineSharing:readHead",
                plain_args,
                &secrets,
            )
            .await?
        };

        if val.is_null() {
            return Ok(MachineSharingReadHeadReply::Absent);
        }
        let wire: MachineSharingHeadWire = serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("e2eeMachineSharing:readHead decode: {e}"),
                e,
            )
        })?;
        let inline_wire = wire.version.clone();
        let head = wire.into_core_head()?;
        if &head.scope != scope {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2eeMachineSharing:readHead returned mismatched scope",
            ));
        }
        match head.status {
            MachineSharingHeadStatus::Removed => Ok(MachineSharingReadHeadReply::Removed {
                scope: head.scope,
                revision: head.revision,
                digest: head.digest,
            }),
            MachineSharingHeadStatus::Active => {
                let digest = head.digest.ok_or_else(|| {
                    PortError::new(PortErrorKind::Internal, "active head missing digest")
                })?;
                let inline_version = match inline_wire {
                    Some(vw) => {
                        let v4 = vw.into_core_v4()?;
                        if v4.scope != *scope || v4.revision != head.revision || v4.digest != digest
                        {
                            return Err(PortError::new(
                                PortErrorKind::Conflict,
                                "e2eeMachineSharing:readHead inline version mismatch",
                            ));
                        }
                        Some(Box::new(v4))
                    }
                    None => None,
                };
                Ok(MachineSharingReadHeadReply::Active {
                    scope: head.scope,
                    revision: head.revision,
                    digest,
                    inline_version,
                })
            }
        }
    }

    /// `action` `e2eeMachineSharing:readVersion`: fetches an immutable policy version by revision.
    pub async fn sharing_read_version(
        &self,
        access: &E2eeDeviceAccessArgs,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingReadResult> {
        validate_sharing_access_scope(access, scope)?;
        if revision < 1 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine sharing revision must be >= 1",
            ));
        }
        let mut extra = scope_to_json(scope, None);
        if let Some(obj) = extra.as_object_mut() {
            obj.insert("revision".into(), json!(revision));
        }
        let args = self.build_access_args(access, extra)?;
        let val = self
            .call_convex_value(
                "action",
                "e2eeMachineSharing:readVersion",
                args,
                &[access.credential.expose_secret()],
            )
            .await?;
        decode_sharing_read_result(scope, val, "e2eeMachineSharing:readVersion")
    }

    /// `action` `e2eeMachineSharing:readRequest`: looks up an idempotent commit by `requestId`.
    pub async fn sharing_read_request(
        &self,
        access: &E2eeDeviceAccessArgs,
        scope: &MachineSharingScope,
        request_id: &str,
    ) -> PortResult<MachineSharingReadResult> {
        validate_sharing_access_scope(access, scope)?;
        validate_hex32_id(request_id, "requestId")?;
        let mut extra = scope_to_json(scope, None);
        if let Some(obj) = extra.as_object_mut() {
            obj.insert("requestId".into(), json!(request_id));
        }
        let args = self.build_access_args(access, extra)?;
        let val = self
            .call_convex_value(
                "action",
                "e2eeMachineSharing:readRequest",
                args,
                &[access.credential.expose_secret()],
            )
            .await?;
        decode_sharing_read_result(scope, val, "e2eeMachineSharing:readRequest")
    }

    /// `action` `e2eeMachineSharing:commit`: atomically CAS-commits a v4 machine-sharing policy.
    pub async fn sharing_commit(
        &self,
        access: &E2eeDeviceAccessArgs,
        req: &MachineSharingCommitRequest,
    ) -> PortResult<MachineSharingCommitReply> {
        validate_sharing_access_scope(access, &req.scope)?;
        if req.revision < 1 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine sharing commit revision must be >= 1",
            ));
        }
        if (req.revision == 1) != req.previous_digest.is_none() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "previousDigest must be None iff revision == 1",
            ));
        }
        if let Some(ref prev) = req.previous_digest {
            validate_hex64(prev, "previousDigest")?;
        }
        validate_hex32_id(&req.request_id, "requestId")?;
        if req.frame_hex.is_empty()
            || !req.frame_hex.len().is_multiple_of(2)
            || !req
                .frame_hex
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine sharing frameHex must be non-empty even lowercase hex",
            ));
        }
        let expected_head_val = match &req.expected_head {
            None => Value::Null,
            Some(head) => {
                if head.scope != req.scope {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "expectedHead scope mismatch",
                    ));
                }
                serde_json::to_value(MachineSharingHeadWire::from_core_head(head)?).map_err(
                    |e| {
                        PortError::new(
                            PortErrorKind::Internal,
                            format!("serialize expectedHead: {e}"),
                        )
                    },
                )?
            }
        };
        let mut extra = scope_to_json(&req.scope, None);
        if let Some(obj) = extra.as_object_mut() {
            obj.insert("expectedHead".into(), expected_head_val);
            obj.insert("revision".into(), json!(req.revision));
            obj.insert(
                "previousDigest".into(),
                match &req.previous_digest {
                    Some(d) => Value::String(d.clone()),
                    None => Value::Null,
                },
            );
            obj.insert("requestId".into(), Value::String(req.request_id.clone()));
            obj.insert("frameHex".into(), Value::String(req.frame_hex.clone()));
        }
        let args = self.build_access_args(access, extra)?;
        let val = self
            .call_convex_value(
                "action",
                "e2eeMachineSharing:commit",
                args,
                &[access.credential.expose_secret()],
            )
            .await?;
        let reply: MachineSharingCommitWire = serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("e2eeMachineSharing:commit decode: {e}"),
                e,
            )
        })?;
        match reply {
            MachineSharingCommitWire::Committed { version } => {
                let v4 = version.into_core_v4()?;
                if v4.scope != req.scope {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2eeMachineSharing:commit returned mismatched scope",
                    ));
                }
                Ok(MachineSharingCommitReply::Committed(v4))
            }
            MachineSharingCommitWire::Conflict { head } => {
                let core_head = match head {
                    Some(hw) => {
                        let h = hw.into_core_head()?;
                        if h.scope != req.scope {
                            return Err(PortError::new(
                                PortErrorKind::Conflict,
                                "e2eeMachineSharing:commit conflict head mismatched scope",
                            ));
                        }
                        Some(h)
                    }
                    None => None,
                };
                Ok(MachineSharingCommitReply::Conflict(core_head))
            }
            MachineSharingCommitWire::Removed { head } => {
                let h = head.into_core_head()?;
                if h.scope != req.scope {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2eeMachineSharing:commit removed head mismatched scope",
                    ));
                }
                Ok(MachineSharingCommitReply::Removed(h))
            }
        }
    }

    // -------------------------------------------------------------------------
    // Encrypted Attachments (`e2eeContent:contentStreamsToken` + `/session-encrypted-{files|images}/`)
    // -------------------------------------------------------------------------

    /// `action` `e2eeContent:contentStreamsToken`: fetches short-lived stream and attachment grants.
    pub async fn content_streams_token(
        &self,
        access: &E2eeDeviceAccessArgs,
        rejected_token: Option<&str>,
        rpc_only: bool,
    ) -> PortResult<E2eeContentTokenReply> {
        let mut extra = json!({});
        if let Some(obj) = extra.as_object_mut() {
            if let Some(rej) = rejected_token
                && !rej.trim().is_empty()
            {
                obj.insert("rejectedToken".into(), Value::String(rej.to_string()));
            }
            if rpc_only {
                obj.insert("rpcOnly".into(), Value::Bool(true));
            }
        }
        let args = self.build_access_args(access, extra)?;
        let mut secrets = vec![access.credential.expose_secret()];
        if let Some(rej) = rejected_token {
            secrets.push(rej);
        }
        let val = self
            .call_convex_value("action", "e2eeContent:contentStreamsToken", args, &secrets)
            .await?;
        crate::loro_streams::validate_e2ee_content_bucket_value(&val)?;
        let wire: ContentTokenWire = serde_json::from_value(val).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("e2eeContent:contentStreamsToken response decode error: {e}"),
                e,
            )
        })?;
        Ok(E2eeContentTokenReply {
            token: SecretString::new(wire.token),
            attachment_token: wire
                .attachment_token
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(SecretString::new),
            bucket_id: wire.bucket_id,
            gateway_base_url: wire
                .gateway_base_url
                .trim()
                .trim_end_matches('/')
                .to_string(),
            shard_host_suffix: wire
                .shard_host_suffix
                .as_deref()
                .and_then(lody_ports::normalize_streams_shard_host_suffix),
            route_candidates: lody_ports::sanitize_streams_route_candidates(wire.route_candidates),
            expires_in: wire.expires_in,
            expires_at: wire.expires_at,
        })
    }

    /// Builds the exact chunk upload URL:
    /// `{base_url}/api/workspaces/{workspace_id}/session-encrypted-{files|images}/upload`.
    pub fn attachment_upload_url(
        base_url: &str,
        workspace_id: &str,
        kind: EncryptedAttachmentKind,
    ) -> PortResult<String> {
        validate_path_segment(workspace_id, "workspaceId")?;
        let base = base_url.trim().trim_end_matches('/');
        if base.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "attachment base_url must not be empty",
            ));
        }
        let prefix = encrypted_kind_segment(kind);
        Ok(format!(
            "{base}/api/workspaces/{workspace_id}/{prefix}/upload"
        ))
    }

    /// Builds the exact chunk download URL:
    /// `{base_url}/api/workspaces/{workspace_id}/session-encrypted-{files|images}/{session_id}/{file_id}`.
    pub fn attachment_download_url(
        base_url: &str,
        workspace_id: &str,
        session_id: &str,
        file_id: &str,
        kind: EncryptedAttachmentKind,
    ) -> PortResult<String> {
        validate_path_segment(workspace_id, "workspaceId")?;
        validate_path_segment(session_id, "sessionId")?;
        validate_path_segment(file_id, "fileId")?;
        let base = base_url.trim().trim_end_matches('/');
        if base.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "attachment base_url must not be empty",
            ));
        }
        let prefix = encrypted_kind_segment(kind);
        Ok(format!(
            "{base}/api/workspaces/{workspace_id}/{prefix}/{session_id}/{file_id}"
        ))
    }

    /// Uploads a single encrypted chunk (`<= 4 MiB + 16 B` GCM tag = `4_194_320` bytes) to the
    /// encrypted attachment relay with opaque metadata headers.
    pub async fn upload_encrypted_attachment_chunk(
        &self,
        base_url: &str,
        attachment_token: &SecretString,
        workspace_id: &str,
        session_id: &str,
        kind: EncryptedAttachmentKind,
        ciphertext: &[u8],
    ) -> PortResult<EncryptedAttachmentUploadReceipt> {
        validate_path_segment(session_id, "sessionId")?;
        if ciphertext.is_empty() || ciphertext.len() > MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "encrypted attachment chunk size {} out of range 1..={MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES}",
                    ciphertext.len()
                ),
            ));
        }
        let tok = attachment_token.expose_secret();
        if tok.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_attachment_unavailable: missing attachmentToken",
            ));
        }
        let url = Self::attachment_upload_url(base_url, workspace_id, kind)?;
        let sha256_hex = hex::encode(Sha256::digest(ciphertext));

        let resp = self
            .http
            .post(&url)
            .bearer_auth(tok)
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .header("x-session-id", session_id)
            .header("x-file-name", "attachment.bin")
            .header("x-file-mime-type", "application/octet-stream")
            .header("x-file-sha256", &sha256_hex)
            .header("x-file-size-bytes", ciphertext.len().to_string())
            .header("x-file-text-preview", "false")
            .body(ciphertext.to_vec())
            .send()
            .await
            .map_err(|e| classify_transport_error("encrypted attachment upload failed", e))?;

        let status = resp.status();
        let retry_after = parse_retry_after_ms(resp.headers());
        let raw_body = resp.text().await.unwrap_or_default();
        let body = self.redact_text(raw_body, &[tok]);

        if !status.is_success() {
            return Err(classify_http_status_error(
                "encrypted attachment upload",
                status,
                &body,
                retry_after,
            ));
        }
        let env: UploadAttachmentEnvelopeWire = serde_json::from_str(&body).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("encrypted attachment upload receipt decode: {e}"),
                e,
            )
        })?;
        if env.file.kind != "file" {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "invalid encrypted attachment upload receipt type",
            ));
        }
        validate_path_segment(&env.file.file_id, "fileId")?;
        if env.file.size_bytes != ciphertext.len() as u64 {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "encrypted attachment upload sizeBytes mismatch",
            ));
        }
        Ok(EncryptedAttachmentUploadReceipt {
            file_id: env.file.file_id,
            size_bytes: env.file.size_bytes,
            sha256: env.file.sha256,
            transport: env.file.transport,
            uploaded_at: env.file.uploaded_at,
        })
    }

    /// Downloads a single encrypted chunk from the relay while strictly enforcing the
    /// `<= 4 MiB + 16 B` (or exact `expected_len`) byte ceiling during streaming.
    #[allow(clippy::too_many_arguments)]
    pub async fn download_encrypted_attachment_chunk(
        &self,
        base_url: &str,
        attachment_token: &SecretString,
        workspace_id: &str,
        session_id: &str,
        file_id: &str,
        kind: EncryptedAttachmentKind,
        expected_len: Option<usize>,
    ) -> PortResult<Vec<u8>> {
        let max_len = match expected_len {
            Some(len) if len == 0 || len > MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!(
                        "expected encrypted attachment chunk size {len} out of range 1..={MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES}"
                    ),
                ));
            }
            Some(len) => len,
            None => MAX_ENCRYPTED_ATTACHMENT_WIRE_CHUNK_BYTES,
        };
        let tok = attachment_token.expose_secret();
        if tok.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_attachment_unavailable: missing attachmentToken",
            ));
        }
        let url = Self::attachment_download_url(base_url, workspace_id, session_id, file_id, kind)?;
        let mut resp = self
            .http
            .get(&url)
            .bearer_auth(tok)
            .send()
            .await
            .map_err(|e| classify_transport_error("encrypted attachment download failed", e))?;

        let status = resp.status();
        let retry_after = parse_retry_after_ms(resp.headers());
        if !status.is_success() {
            let raw_body = resp.text().await.unwrap_or_default();
            let body = self.redact_text(raw_body, &[tok]);
            return Err(classify_http_status_error(
                "encrypted attachment download",
                status,
                &body,
                retry_after,
            ));
        }

        if let Some(content_len) = resp.content_length() {
            if content_len > max_len as u64 {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "encrypted attachment chunk Content-Length {content_len} exceeds ceiling {max_len}"
                    ),
                ));
            }
            if let Some(exact) = expected_len
                && content_len != exact as u64
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "encrypted attachment chunk Content-Length {content_len} mismatches expected {exact}"
                    ),
                ));
            }
        }

        let mut buf = Vec::with_capacity(expected_len.unwrap_or(0));
        while let Some(piece) = resp
            .chunk()
            .await
            .map_err(|e| classify_transport_error("encrypted attachment stream failed", e))?
        {
            if buf.len().saturating_add(piece.len()) > max_len {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "encrypted attachment chunk body exceeded maximum size",
                ));
            }
            buf.extend_from_slice(&piece);
        }
        if let Some(exact) = expected_len
            && buf.len() != exact
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "encrypted attachment chunk body length {} mismatches expected {exact}",
                    buf.len()
                ),
            ));
        }
        Ok(buf)
    }

    /// Streams, encrypts (4 MiB AES-GCM chunks), and uploads an attachment from `reader` using a
    /// single bounded reusable buffer, returning the secret [`EncryptedAttachmentManifest`] and
    /// plaintext SHA-256 hex digest.
    #[allow(clippy::too_many_arguments)]
    pub async fn upload_encrypted_attachment_from_reader<R: Read>(
        &self,
        base_url: &str,
        attachment_token: &SecretString,
        context: AttachmentContext,
        kind: EncryptedAttachmentKind,
        file_name: impl Into<String>,
        mime_type: impl Into<String>,
        size_bytes: u64,
        reader: &mut R,
    ) -> PortResult<(EncryptedAttachmentManifest, String)> {
        let mut encryptor = EncryptedAttachmentEncryptor::new(
            context.clone(),
            kind,
            file_name,
            mime_type,
            size_bytes,
        )?;
        let chunk_u64 = u64::try_from(ENCRYPTED_ATTACHMENT_CHUNK_BYTES)
            .map_err(|_| PortError::new(PortErrorKind::Internal, "chunk size overflow"))?;
        let first_cap = usize::try_from(size_bytes.min(chunk_u64))
            .map_err(|_| PortError::new(PortErrorKind::Internal, "chunk capacity overflow"))?
            + ENCRYPTED_ATTACHMENT_TAG_BYTES;
        let mut buf = Zeroizing::new(Vec::with_capacity(first_cap));
        let mut parts = Vec::new();
        let mut encrypted = 0u64;

        while encrypted < size_bytes {
            let remaining = size_bytes - encrypted;
            let chunk_len = usize::try_from(remaining.min(chunk_u64))
                .map_err(|_| PortError::new(PortErrorKind::Internal, "chunk length overflow"))?;
            buf.resize(chunk_len, 0);
            reader.read_exact(&mut buf[..chunk_len]).map_err(|err| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("attachment source changed or truncated during encryption: {err}"),
                )
            })?;
            let _index = encryptor.encrypt_next_chunk_in_place(&mut buf)?;
            let receipt = self
                .upload_encrypted_attachment_chunk(
                    base_url,
                    attachment_token,
                    &context.workspace_id,
                    &context.session_id,
                    kind,
                    &buf,
                )
                .await?;
            parts.push(receipt.file_id);
            encrypted = encrypted.saturating_add(chunk_len as u64);
        }

        let mut extra = [0u8; 1];
        let trailing = reader.read(&mut extra).map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("failed to verify attachment EOF: {err}"),
            )
        })?;
        if trailing != 0 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "attachment source exceeded declared sizeBytes",
            ));
        }
        encryptor.finish(parts)
    }

    /// Streams, authenticates, and decrypts every part listed in `manifest` into `writer`.
    pub async fn download_encrypted_attachment_to_writer<W: Write>(
        &self,
        base_url: &str,
        attachment_token: &SecretString,
        context: AttachmentContext,
        manifest: &EncryptedAttachmentManifest,
        writer: &mut W,
    ) -> PortResult<()> {
        let decryptor = EncryptedAttachmentDecryptor::new(context.clone(), manifest.clone())?;
        for (idx, part_id) in manifest.parts.iter().enumerate() {
            let index = u32::try_from(idx)
                .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "part index overflow"))?;
            let expected_pt = manifest.expected_plaintext_len(index)?;
            let expected_ct = expected_pt + ENCRYPTED_ATTACHMENT_TAG_BYTES;
            let mut buf = Zeroizing::new(
                self.download_encrypted_attachment_chunk(
                    base_url,
                    attachment_token,
                    &context.workspace_id,
                    &context.session_id,
                    part_id,
                    manifest.kind,
                    Some(expected_ct),
                )
                .await?,
            );
            decryptor.decrypt_part_in_place(index, part_id, &mut buf)?;
            writer.write_all(&buf).map_err(|err| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("failed to write decrypted attachment bytes: {err}"),
                )
            })?;
        }
        Ok(())
    }
}

fn sanitize_secret(raw: Option<String>) -> Option<SecretString> {
    raw.map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(SecretString::new)
}

fn validate_non_empty(value: &str, field: &str) -> PortResult<()> {
    if value.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must not be empty"),
        ));
    }
    Ok(())
}

fn validate_path_segment(value: &str, field: &str) -> PortResult<()> {
    if value.is_empty()
        || value.len() > MAX_PATH_SEGMENT_LEN
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must match ^[A-Za-z0-9_-]{{1,128}}$"),
        ));
    }
    Ok(())
}

fn validate_hex32_id(value: &str, field: &str) -> PortResult<()> {
    if value.len() != 32
        || !value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be 32 lowercase hex characters"),
        ));
    }
    Ok(())
}

fn validate_hex64(value: &str, field: &str) -> PortResult<()> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must be 64 lowercase hex characters"),
        ));
    }
    Ok(())
}

fn encrypted_kind_segment(kind: EncryptedAttachmentKind) -> &'static str {
    match kind {
        EncryptedAttachmentKind::Image => "session-encrypted-images",
        EncryptedAttachmentKind::File => "session-encrypted-files",
    }
}

fn validate_sharing_access_scope(
    access: &E2eeDeviceAccessArgs,
    scope: &MachineSharingScope,
) -> PortResult<()> {
    access.validate()?;
    scope.validate()?;
    if access.workspace_id != scope.workspace_id.0 {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_binding_conflict: machine sharing access workspaceId mismatch",
        ));
    }
    Ok(())
}

fn scope_to_json(scope: &MachineSharingScope, include_version: Option<bool>) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert(
        "genesisHash".into(),
        Value::String(scope.genesis_hash.clone()),
    );
    obj.insert(
        "machineId".into(),
        Value::String(scope.machine_id.0.clone()),
    );
    obj.insert(
        "ownerMembershipId".into(),
        Value::String(scope.owner_membership_id.clone()),
    );
    obj.insert("generation".into(), Value::String(scope.generation.clone()));
    if let Some(inc) = include_version {
        obj.insert("includeVersion".into(), Value::Bool(inc));
    }
    Value::Object(obj)
}

fn decode_sharing_read_result(
    expected_scope: &MachineSharingScope,
    val: Value,
    context: &str,
) -> PortResult<MachineSharingReadResult> {
    if val.is_null() {
        return Ok(MachineSharingReadResult::Missing);
    }
    let is_removed = val
        .get("status")
        .and_then(Value::as_str)
        .is_some_and(|s| s == "removed");
    if is_removed {
        let hw: MachineSharingHeadWire = serde_json::from_value(val).map_err(|e| {
            PortError::from_source(PortErrorKind::Internal, format!("{context} decode: {e}"), e)
        })?;
        let head = hw.into_core_head()?;
        if head.scope != *expected_scope {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("{context} returned mismatched scope"),
            ));
        }
        return Ok(MachineSharingReadResult::Removed(head));
    }
    let vw: MachineSharingVersionWire = serde_json::from_value(val).map_err(|e| {
        PortError::from_source(PortErrorKind::Internal, format!("{context} decode: {e}"), e)
    })?;
    let v4 = vw.into_core_v4()?;
    if v4.scope != *expected_scope {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!("{context} returned mismatched scope"),
        ));
    }
    Ok(MachineSharingReadResult::Version(v4))
}

fn envelope_rejects_optional_field(body: &str, field: &str) -> bool {
    let Ok(env) = serde_json::from_str::<ConvexEnvelope>(body) else {
        return false;
    };
    env.error_message
        .as_deref()
        .is_some_and(|msg| msg.contains("ArgumentValidationError") && msg.contains(field))
}

fn classify_claim_error_code(
    status: StatusCode,
    code: &str,
    retry_after_ms: Option<u64>,
    body: &str,
) -> PortError {
    let synthetic = ConvexEnvelope {
        status: "error".to_string(),
        value: None,
        error_message: Some(code.to_string()),
        error_data: None,
        error_code: Some(code.to_string()),
        code: Some(code.to_string()),
    };
    if extract_convex_error_code(&synthetic).is_some() {
        let classified = classify_convex_envelope_error(
            "machine pairing claim",
            Some(status),
            retry_after_ms,
            &synthetic,
            ErrorCode::UpstreamUnavailable,
        );
        if classified.code != ErrorCode::UpstreamUnavailable || status.is_server_error() {
            return classified;
        }
    }
    if status.as_u16() == 410 {
        return PortError::from_source(
            PortErrorKind::InvalidInput,
            "e2ee_pairing_expired_create_new_command",
            crate::convex_client::RemotePairingExpired,
        );
    }
    classify_http_status_error("machine pairing claim", status, body, retry_after_ms)
        .with_disposition(ErrorDisposition::Retryable { retry_after_ms })
}
