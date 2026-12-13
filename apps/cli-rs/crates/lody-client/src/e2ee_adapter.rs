use crate::host_bridge::ClientHostBridge;
use async_trait::async_trait;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use lody_core::{
    E2eeControlPort, E2eeDiscoveredWorkspace, E2eeWorkspaceAdmissionDescriptor,
    EncryptedContentTokenGrant, LodyControlBackend,
};
use lody_ports::{IrohRelaySet, PortError, PortResult, StreamsSyncToken, WorkspaceId};
use loro_e2ee::loro_e2ee_core::{DeviceId, GroupId};
use loro_e2ee::{
    AccountPairingClaimReply, AccountPairingDeclineReply, AccountPairingPublishReply,
    AccountPairingPublishRequest, AccountPairingRequestRecord, AccountPairingSubmitRequest,
    AccountPairingSummary, AccountPairingWithdrawReply, AppendLedgerReceipt, BackendError,
    ClockSample, E2eeBackend, E2eeClock, EnvelopePage, EpochStagedGroupDto, KekCustody, KekError,
    LedgerPage, PairingWireMsg, RecoveryVaultCasOutcome, RecoveryVaultCiphertextDto,
    RecoveryVaultIndexVersionDto, RuntimeError, SignedSnapshotRecord, StageToken,
    StagedEpochBundle, WrappedKekBlob,
};
use std::sync::Arc;
use zeroize::Zeroizing;

const HOST_KEK_WRAP_DOMAIN: &[u8] = b"lody-client/host-kek-wrap/v1\0";
const ENVELOPE_TAG_NATIVE_WRAP: u8 = 0x01;
const ENVELOPE_TAG_STORE_KEK: u8 = 0x02;
const XCHACHA_NONCE_LEN: usize = 24;
const AEAD_TAG_LEN: usize = 16;

/// Adapts [`lody_ports::ClockPort`] to [`loro_e2ee::E2eeClock`] so `E2eeRuntime`
/// never reads OS wall or monotonic clocks directly.
pub struct ClockPortE2eeClock {
    clock: Arc<dyn lody_ports::ClockPort>,
}

impl std::fmt::Debug for ClockPortE2eeClock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClockPortE2eeClock")
            .field("epoch_ms", &self.clock.now_epoch_ms().as_u64())
            .finish()
    }
}

impl ClockPortE2eeClock {
    /// Creates an [`E2eeClock`] backed by `clock`.
    pub fn new(clock: Arc<dyn lody_ports::ClockPort>) -> Self {
        Self { clock }
    }
}

impl E2eeClock for ClockPortE2eeClock {
    fn sample(&self) -> Result<ClockSample, RuntimeError> {
        Ok(ClockSample {
            wall_ms: self.clock.now_epoch_ms().as_u64(),
            monotonic_ms: self.clock.now_monotonic_ms().as_u64(),
        })
    }
}

enum ControlSource {
    Backend(Arc<dyn LodyControlBackend>),
    E2eePort(Arc<dyn E2eeControlPort>),
}

/// Adapts [`lody_core::E2eeControlPort`] / [`LodyControlBackend`] into [`loro_e2ee::E2eeBackend`].
///
/// Optionally wraps an underlying blind [`E2eeBackend`] transport (such as
/// `SimControlCloud` in simulations or a remote HTTP/Convex blind backend in L3)
/// while routing `mint_encrypted_content_token` and `iroh_relays` through
/// [`lody_core::E2eeControlPort`].
pub struct ControlBackendE2eeAdapter {
    control: ControlSource,
    blind_backend: Option<Arc<dyn E2eeBackend>>,
}

impl std::fmt::Debug for ControlBackendE2eeAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ControlBackendE2eeAdapter")
            .field("has_blind_backend", &self.blind_backend.is_some())
            .field("has_e2ee_control", &self.e2ee_port().is_some())
            .finish()
    }
}

impl ControlBackendE2eeAdapter {
    /// Creates an adapter backed by [`LodyControlBackend`].
    pub fn from_control_backend(control_backend: Arc<dyn LodyControlBackend>) -> Self {
        Self {
            control: ControlSource::Backend(control_backend),
            blind_backend: None,
        }
    }

    /// Creates an adapter directly from an [`E2eeControlPort`].
    pub fn from_e2ee_port(e2ee_port: Arc<dyn E2eeControlPort>) -> Self {
        Self {
            control: ControlSource::E2eePort(e2ee_port),
            blind_backend: None,
        }
    }

    /// Attaches a blind [`E2eeBackend`] implementation for ledger, envelope, staging,
    /// pairing, and recovery-vault transport.
    pub fn with_blind_backend(mut self, blind_backend: Arc<dyn E2eeBackend>) -> Self {
        self.blind_backend = Some(blind_backend);
        self
    }

    fn e2ee_port(&self) -> Option<&dyn E2eeControlPort> {
        match &self.control {
            ControlSource::Backend(b) => b.e2ee_control(),
            ControlSource::E2eePort(p) => Some(p.as_ref()),
        }
    }

    /// Mints an encrypted-content Streams token via [`E2eeControlPort`].
    pub async fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken> {
        let port = self
            .e2ee_port()
            .ok_or_else(|| PortError::capability_unavailable("e2ee_control"))?;
        port.mint_encrypted_content_token(workspace_id, credential)
            .await
    }

    /// Mints an encrypted-content access grant carrying gateway URL and isolated bucket ID.
    pub async fn mint_encrypted_content_grant(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
        rejected_token: Option<&str>,
    ) -> PortResult<EncryptedContentTokenGrant> {
        let port = self
            .e2ee_port()
            .ok_or_else(|| PortError::capability_unavailable("e2ee_control"))?;
        port.mint_encrypted_content_grant(workspace_id, credential, rejected_token)
            .await
    }

    /// Lists authenticated encrypted workspace candidates via [`E2eeControlPort`].
    pub async fn list_e2ee_workspaces(&self) -> PortResult<Vec<E2eeDiscoveredWorkspace>> {
        let port = self
            .e2ee_port()
            .ok_or_else(|| PortError::capability_unavailable("e2ee_workspace_discovery"))?;
        port.list_e2ee_workspaces().await
    }

    /// Queries and validates `e2eeWorkspaces:describe` via [`E2eeControlPort`].
    pub async fn describe_workspace_admission(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<E2eeWorkspaceAdmissionDescriptor> {
        let port = self
            .e2ee_port()
            .ok_or_else(|| PortError::capability_unavailable("e2ee_workspace_describe"))?;
        port.describe_workspace_admission(workspace_id).await
    }

    /// Returns relay endpoints exposed by [`E2eeControlPort`].
    pub fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        self.e2ee_port().and_then(E2eeControlPort::iroh_relays)
    }

    fn require_blind(&self, op: &'static str) -> Result<&dyn E2eeBackend, BackendError> {
        self.blind_backend
            .as_deref()
            .ok_or(BackendError::Unsupported(op))
    }
}

#[async_trait]
impl E2eeBackend for ControlBackendE2eeAdapter {
    async fn fetch_ledger_events(
        &self,
        group: &GroupId,
        after_seq: u64,
        limit: u32,
    ) -> Result<LedgerPage, BackendError> {
        self.require_blind("fetch_ledger_events")?
            .fetch_ledger_events(group, after_seq, limit)
            .await
    }

    async fn append_ledger_event(
        &self,
        group: &GroupId,
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        self.require_blind("append_ledger_event")?
            .append_ledger_event(group, expected_head_seq, signed_event_cbor)
            .await
    }

    async fn fetch_latest_snapshot(
        &self,
        group: &GroupId,
    ) -> Result<Option<SignedSnapshotRecord>, BackendError> {
        self.require_blind("fetch_latest_snapshot")?
            .fetch_latest_snapshot(group)
            .await
    }

    async fn publish_snapshot(
        &self,
        group: &GroupId,
        snapshot: SignedSnapshotRecord,
    ) -> Result<(), BackendError> {
        self.require_blind("publish_snapshot")?
            .publish_snapshot(group, snapshot)
            .await
    }

    async fn fetch_envelopes(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        cursor: Option<&str>,
    ) -> Result<EnvelopePage, BackendError> {
        self.require_blind("fetch_envelopes")?
            .fetch_envelopes(group, recipient, cursor)
            .await
    }

    async fn ack_envelopes(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        ids: &[String],
    ) -> Result<(), BackendError> {
        self.require_blind("ack_envelopes")?
            .ack_envelopes(group, recipient, ids)
            .await
    }

    async fn stage_epoch(
        &self,
        group: &GroupId,
        staged: StagedEpochBundle,
    ) -> Result<StageToken, BackendError> {
        self.require_blind("stage_epoch")?
            .stage_epoch(group, staged)
            .await
    }

    async fn commit_staged_epoch(
        &self,
        group: &GroupId,
        stage_token: &StageToken,
        signed_commit_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        self.require_blind("commit_staged_epoch")?
            .commit_staged_epoch(group, stage_token, signed_commit_event_cbor)
            .await
    }

    async fn abort_staged_epoch(
        &self,
        group: &GroupId,
        stage_token: &StageToken,
    ) -> Result<(), BackendError> {
        self.require_blind("abort_staged_epoch")?
            .abort_staged_epoch(group, stage_token)
            .await
    }

    async fn stage_epoch_group(
        &self,
        group: &GroupId,
        staged: EpochStagedGroupDto,
    ) -> Result<StageToken, BackendError> {
        self.require_blind("stage_epoch_group")?
            .stage_epoch_group(group, staged)
            .await
    }

    async fn pairing_post(&self, channel_id: &str, msg_cbor: Vec<u8>) -> Result<(), BackendError> {
        self.require_blind("pairing")?
            .pairing_post(channel_id, msg_cbor)
            .await
    }

    async fn pairing_poll(
        &self,
        channel_id: &str,
        after_seq: u64,
    ) -> Result<Vec<PairingWireMsg>, BackendError> {
        self.require_blind("pairing")?
            .pairing_poll(channel_id, after_seq)
            .await
    }

    async fn pairing_submit(
        &self,
        req: AccountPairingSubmitRequest,
    ) -> Result<AccountPairingSummary, BackendError> {
        self.require_blind("account_pairing")?
            .pairing_submit(req)
            .await
    }

    async fn pairing_list_pending(&self) -> Result<Vec<AccountPairingSummary>, BackendError> {
        self.require_blind("account_pairing")?
            .pairing_list_pending()
            .await
    }

    async fn pairing_read(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingRequestRecord>, BackendError> {
        self.require_blind("account_pairing")?
            .pairing_read(lookup_id)
            .await
    }

    async fn pairing_withdraw(
        &self,
        lookup_id: &str,
    ) -> Result<AccountPairingWithdrawReply, BackendError> {
        self.require_blind("account_pairing")?
            .pairing_withdraw(lookup_id)
            .await
    }

    async fn pairing_decline(
        &self,
        request_id: &str,
    ) -> Result<AccountPairingDeclineReply, BackendError> {
        self.require_blind("account_pairing")?
            .pairing_decline(request_id)
            .await
    }

    async fn pairing_publish(
        &self,
        req: AccountPairingPublishRequest,
    ) -> Result<AccountPairingPublishReply, BackendError> {
        self.require_blind("account_pairing")?
            .pairing_publish(req)
            .await
    }

    async fn pairing_claim(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingClaimReply>, BackendError> {
        self.require_blind("account_pairing")?
            .pairing_claim(lookup_id)
            .await
    }

    async fn vault_put_entry(
        &self,
        vault_id: &str,
        entry: RecoveryVaultCiphertextDto,
    ) -> Result<(), BackendError> {
        self.require_blind("recovery_vault_v1")?
            .vault_put_entry(vault_id, entry)
            .await
    }

    async fn vault_read_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        self.require_blind("recovery_vault_v1")?
            .vault_read_entry(vault_id, entry_id)
            .await
    }

    async fn vault_read_index(
        &self,
        vault_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        self.require_blind("recovery_vault_v1")?
            .vault_read_index(vault_id)
            .await
    }

    async fn vault_cas_index(
        &self,
        vault_id: &str,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<RecoveryVaultCasOutcome, BackendError> {
        self.require_blind("recovery_vault_v1")?
            .vault_cas_index(vault_id, expected, next, referenced_entry_ids)
            .await
    }

    async fn vault_delete_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
        expected_index: RecoveryVaultIndexVersionDto,
    ) -> Result<(), BackendError> {
        self.require_blind("recovery_vault_v1")?
            .vault_delete_entry(vault_id, entry_id, expected_index)
            .await
    }

    async fn vault_replace_entry(
        &self,
        vault_id: &str,
        old_entry_id: Option<&str>,
        new_entry: RecoveryVaultCiphertextDto,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next_index: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<RecoveryVaultCasOutcome, BackendError> {
        self.require_blind("recovery_vault_v1")?
            .vault_replace_entry(
                vault_id,
                old_entry_id,
                new_entry,
                expected,
                next_index,
                referenced_entry_ids,
            )
            .await
    }
}

/// Adapts [`crate::host_bridge::KekCustodyPort`] (via [`ClientHostBridge`]) into
/// [`loro_e2ee::KekCustody`], ensuring zero raw KEK bytes are leaked or logged and
/// binding `aad` (`CustodyScope` + `device_id`) with `XChaCha20-Poly1305`.
pub struct HostBridgeKekAdapter {
    host_bridge: Arc<dyn ClientHostBridge>,
    namespace: String,
    provider_id: String,
}

impl std::fmt::Debug for HostBridgeKekAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostBridgeKekAdapter")
            .field("namespace", &self.namespace)
            .field("provider_id", &self.provider_id)
            .finish()
    }
}

impl HostBridgeKekAdapter {
    /// Creates a [`HostBridgeKekAdapter`] scoped to `namespace` (typically `server_id` or `workspace_id`).
    pub fn new(
        host_bridge: Arc<dyn ClientHostBridge>,
        namespace: impl Into<String>,
        provider_id: impl Into<String>,
    ) -> Self {
        Self {
            host_bridge,
            namespace: namespace.into(),
            provider_id: provider_id.into(),
        }
    }

    fn require_custody(&self) -> Result<&dyn crate::host_bridge::KekCustodyPort, KekError> {
        self.host_bridge
            .kek_custody()
            .ok_or(KekError::Unsupported("host kek_custody not configured"))
    }

    fn build_wrap_aad(key_id: &str, aad: &[u8]) -> Result<Vec<u8>, KekError> {
        let key_bytes = key_id.as_bytes();
        let key_len = u32::try_from(key_bytes.len())
            .map_err(|_| KekError::Platform("key_id exceeds u32 length".into()))?;
        let mut out =
            Vec::with_capacity(HOST_KEK_WRAP_DOMAIN.len() + 4 + key_bytes.len() + aad.len());
        out.extend_from_slice(HOST_KEK_WRAP_DOMAIN);
        out.extend_from_slice(&key_len.to_be_bytes());
        out.extend_from_slice(key_bytes);
        out.extend_from_slice(aad);
        Ok(out)
    }

    fn seal_dek_with_kek(
        kek: &[u8; 32],
        key_id: &str,
        aad: &[u8],
        plaintext_dek: &[u8; 32],
    ) -> Result<(Zeroizing<[u8; XCHACHA_NONCE_LEN]>, Vec<u8>), KekError> {
        let mut nonce = Zeroizing::new([0u8; XCHACHA_NONCE_LEN]);
        getrandom::fill(nonce.as_mut())
            .map_err(|err| KekError::Platform(format!("CSPRNG failed: {err}")))?;
        let full_aad = Self::build_wrap_aad(key_id, aad)?;
        let cipher = XChaCha20Poly1305::new_from_slice(kek)
            .map_err(|_| KekError::Platform("invalid KEK length".into()))?;
        let ct = cipher
            .encrypt(
                &XNonce::from(*nonce),
                Payload {
                    msg: plaintext_dek.as_slice(),
                    aad: &full_aad,
                },
            )
            .map_err(|_| KekError::Platform("AEAD DEK wrap failed".into()))?;
        Ok((nonce, ct))
    }

    fn open_dek_with_kek(
        kek_bytes: &[u8],
        key_id: &str,
        aad: &[u8],
        nonce_slice: &[u8],
        ct: &[u8],
    ) -> Result<Zeroizing<[u8; 32]>, KekError> {
        let kek: &[u8; 32] = kek_bytes
            .try_into()
            .map_err(|_| KekError::UnwrapFailed("host KEK must be 32 bytes".into()))?;
        let nonce: &[u8; XCHACHA_NONCE_LEN] = nonce_slice
            .try_into()
            .map_err(|_| KekError::UnwrapFailed("invalid nonce length".into()))?;
        let full_aad = Self::build_wrap_aad(key_id, aad)?;
        let cipher = XChaCha20Poly1305::new_from_slice(kek)
            .map_err(|_| KekError::Platform("invalid KEK length".into()))?;
        let pt = Zeroizing::new(
            cipher
                .decrypt(
                    &XNonce::from(*nonce),
                    Payload {
                        msg: ct,
                        aad: &full_aad,
                    },
                )
                .map_err(|_| KekError::UnwrapFailed("AEAD authentication failed".into()))?,
        );
        let dek: [u8; 32] = pt
            .as_slice()
            .try_into()
            .map_err(|_| KekError::UnwrapFailed("unwrapped DEK is not 32 bytes".into()))?;
        Ok(Zeroizing::new(dek))
    }
}

fn map_port_err_to_kek(err: PortError) -> KekError {
    match err.kind {
        lody_ports::PortErrorKind::NotFound => KekError::NotFound,
        lody_ports::PortErrorKind::CapabilityUnavailable => KekError::Unsupported("kek_custody"),
        lody_ports::PortErrorKind::Unauthorized | lody_ports::PortErrorKind::Forbidden => {
            KekError::UnwrapFailed(err.message)
        }
        _ => KekError::Platform(err.message),
    }
}

#[async_trait]
impl KekCustody for HostBridgeKekAdapter {
    fn provider_id(&self) -> &str {
        &self.provider_id
    }

    async fn wrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        plaintext_dek: &[u8; 32],
    ) -> Result<WrappedKekBlob, KekError> {
        let port = self.require_custody()?;
        let mut fresh_kek = Zeroizing::new([0u8; 32]);
        getrandom::fill(fresh_kek.as_mut())
            .map_err(|err| KekError::Platform(format!("CSPRNG failed: {err}")))?;

        if let Some(wrapped_kek) = port
            .wrap_kek(&self.namespace, key_id, fresh_kek.as_slice())
            .await
            .map_err(map_port_err_to_kek)?
        {
            let (nonce, ct) = Self::seal_dek_with_kek(&fresh_kek, key_id, aad, plaintext_dek)?;
            let wrapped_len = u32::try_from(wrapped_kek.len())
                .map_err(|_| KekError::Platform("wrapped KEK exceeds u32 length".into()))?;
            let mut out =
                Vec::with_capacity(1 + 4 + wrapped_kek.len() + XCHACHA_NONCE_LEN + ct.len());
            out.push(ENVELOPE_TAG_NATIVE_WRAP);
            out.extend_from_slice(&wrapped_len.to_be_bytes());
            out.extend_from_slice(&wrapped_kek);
            out.extend_from_slice(nonce.as_ref());
            out.extend_from_slice(&ct);
            return Ok(WrappedKekBlob {
                provider_id: self.provider_id.clone(),
                ciphertext: out,
            });
        }

        let stored_kek: Zeroizing<[u8; 32]> = match port
            .load_kek(&self.namespace, key_id)
            .await
            .map_err(map_port_err_to_kek)?
        {
            Some(existing) => {
                let raw = Zeroizing::new(existing);
                let arr: [u8; 32] = raw
                    .as_slice()
                    .try_into()
                    .map_err(|_| KekError::Platform("stored host KEK must be 32 bytes".into()))?;
                Zeroizing::new(arr)
            }
            None => {
                port.store_kek(&self.namespace, key_id, fresh_kek.as_slice())
                    .await
                    .map_err(map_port_err_to_kek)?;
                fresh_kek
            }
        };

        let (nonce, ct) = Self::seal_dek_with_kek(&stored_kek, key_id, aad, plaintext_dek)?;
        let mut out = Vec::with_capacity(1 + XCHACHA_NONCE_LEN + ct.len());
        out.push(ENVELOPE_TAG_STORE_KEK);
        out.extend_from_slice(nonce.as_ref());
        out.extend_from_slice(&ct);
        Ok(WrappedKekBlob {
            provider_id: self.provider_id.clone(),
            ciphertext: out,
        })
    }

    async fn unwrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        blob: &WrappedKekBlob,
    ) -> Result<Zeroizing<[u8; 32]>, KekError> {
        if blob.provider_id != self.provider_id {
            return Err(KekError::UnwrapFailed(format!(
                "KEK provider mismatch: expected {}, got {}",
                self.provider_id, blob.provider_id
            )));
        }
        let port = self.require_custody()?;
        let Some((&tag, rest)) = blob.ciphertext.split_first() else {
            return Err(KekError::UnwrapFailed("empty wrapped KEK envelope".into()));
        };

        match tag {
            ENVELOPE_TAG_NATIVE_WRAP => {
                if rest.len() < 4 + XCHACHA_NONCE_LEN + 32 + AEAD_TAG_LEN {
                    return Err(KekError::UnwrapFailed(
                        "truncated native-wrap KEK envelope".into(),
                    ));
                }
                let len_bytes: [u8; 4] = rest[..4]
                    .try_into()
                    .map_err(|_| KekError::UnwrapFailed("invalid length prefix".into()))?;
                let wrapped_len = u32::from_be_bytes(len_bytes) as usize;
                let after_len = &rest[4..];
                if after_len.len() < wrapped_len + XCHACHA_NONCE_LEN + 32 + AEAD_TAG_LEN {
                    return Err(KekError::UnwrapFailed(
                        "truncated native-wrap ciphertext".into(),
                    ));
                }
                let wrapped_kek = &after_len[..wrapped_len];
                let nonce = &after_len[wrapped_len..wrapped_len + XCHACHA_NONCE_LEN];
                let ct = &after_len[wrapped_len + XCHACHA_NONCE_LEN..];

                let unwrapped = port
                    .unwrap_kek(&self.namespace, key_id, wrapped_kek)
                    .await
                    .map_err(map_port_err_to_kek)?
                    .ok_or(KekError::Unsupported("native unwrap_kek"))?;
                let kek = Zeroizing::new(unwrapped);
                Self::open_dek_with_kek(kek.as_slice(), key_id, aad, nonce, ct)
            }
            ENVELOPE_TAG_STORE_KEK => {
                if rest.len() < XCHACHA_NONCE_LEN + 32 + AEAD_TAG_LEN {
                    return Err(KekError::UnwrapFailed(
                        "truncated store-kek envelope".into(),
                    ));
                }
                let nonce = &rest[..XCHACHA_NONCE_LEN];
                let ct = &rest[XCHACHA_NONCE_LEN..];
                let loaded = port
                    .load_kek(&self.namespace, key_id)
                    .await
                    .map_err(map_port_err_to_kek)?
                    .ok_or(KekError::NotFound)?;
                let kek = Zeroizing::new(loaded);
                Self::open_dek_with_kek(kek.as_slice(), key_id, aad, nonce, ct)
            }
            other => Err(KekError::UnwrapFailed(format!(
                "unsupported wrapped KEK envelope tag {other}"
            ))),
        }
    }

    async fn delete_kek(&self, key_id: &str) -> Result<(), KekError> {
        let port = self.require_custody()?;
        port.delete_kek(&self.namespace, key_id)
            .await
            .map_err(map_port_err_to_kek)
    }
}
