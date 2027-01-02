use crate::host_bridge::ClientHostBridge;
use async_trait::async_trait;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use lody_core::{E2eeControlPort, LodyControlBackend};
use lody_ports::{IrohRelaySet, PortError, PortResult, StreamsSyncToken, WorkspaceId};
use loro_e2ee::loro_e2ee_core::{DeviceId, GroupId};
use loro_e2ee::{
    AccountPairingClaimReply, AccountPairingDeclineReply, AccountPairingPublishReply,
    AccountPairingPublishRequest, AccountPairingRequestRecord, AccountPairingSubmitRequest,
    AccountPairingSummary, AccountPairingWithdrawReply, AppendLedgerEventMetadata,
    AppendLedgerReceipt, BackendError, ClockSample, E2eeBackend, E2eeClock, EnvelopePage,
    EpochStagedGroupDto, KekCustody, KekError, LedgerPage, PairingWireMsg, RecoveryVaultCasOutcome,
    RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto, RuntimeError, SignedSnapshotRecord,
    StageToken, StagedEpochBundle, WrappedKekBlob,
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

// The runtime accepts envelopes only via its backend. Scope the staged page to this
// one receive future so cancellation and concurrent mailbox reads cannot inherit it.
tokio::task_local! {
    static STAGED_PAGE: (GroupId, DeviceId, loro_e2ee::EnvelopeRecord);
}

pub(crate) async fn receive_staged_envelope(
    runtime: &loro_e2ee::E2eeRuntime,
    group: GroupId,
    recipient: DeviceId,
    envelope: loro_e2ee::EnvelopeRecord,
) -> Result<loro_e2ee::EnvelopeSyncReport, RuntimeError> {
    let mut report = STAGED_PAGE
        .scope((group, recipient, envelope), runtime.sync_envelopes())
        .await?;
    // A staged row never acknowledges a mailbox delivery.
    report.acked_ids.clear();
    Ok(report)
}

/// Implements [`E2eeBackend`] by forwarding each listed method to the attached blind
/// backend; without one, fails with `BackendError::Unsupported(op)`, which callers use for
/// feature detection, so each `op` literal is part of the contract.
macro_rules! forward_to_blind_backend {
    ($($op:literal => fn $name:ident($($arg:ident: $ty:ty),* $(,)?) -> $ret:ty;)*) => {
        #[async_trait]
        impl E2eeBackend for ControlBackendE2eeAdapter {
            async fn fetch_envelopes(&self, group: &GroupId, recipient: &DeviceId, cursor: Option<&str>) -> Result<EnvelopePage, BackendError> {
                if let Ok(page) = STAGED_PAGE.try_with(|(gid, device, envelope)| {
                    if gid != group || device != recipient || cursor.is_some() {
                        return Err(BackendError::Protocol("staged recipient changed".into()));
                    }
                    Ok(EnvelopePage { envelopes: vec![envelope.clone()], next_cursor: None })
                }) {
                    return page;
                }
                self.require_blind("fetch_envelopes")?.fetch_envelopes(group, recipient, cursor).await
            }

            async fn ack_envelopes(&self, group: &GroupId, recipient: &DeviceId, ids: &[String]) -> Result<(), BackendError> {
                if STAGED_PAGE.try_with(|_| ()).is_ok() {
                    return Ok(());
                }
                self.require_blind("ack_envelopes")?.ack_envelopes(group, recipient, ids).await
            }

            $(
                async fn $name(&self, $($arg: $ty),*) -> Result<$ret, BackendError> {
                    self.require_blind($op)?.$name($($arg),*).await
                }
            )*
        }
    };
}

forward_to_blind_backend! {
    "fetch_ledger_events" => fn fetch_ledger_events(group: &GroupId, after_seq: u64, limit: u32) -> LedgerPage;
    "append_ledger_event" => fn append_ledger_event(group: &GroupId, expected_head_seq: u64, signed_event_cbor: Vec<u8>) -> AppendLedgerReceipt;
    "append_ledger_event" => fn append_ledger_event_with_metadata(group: &GroupId, expected_head_seq: u64, signed_event_cbor: Vec<u8>, metadata: AppendLedgerEventMetadata) -> AppendLedgerReceipt;
    "fetch_latest_snapshot" => fn fetch_latest_snapshot(group: &GroupId) -> Option<SignedSnapshotRecord>;
    "publish_snapshot" => fn publish_snapshot(group: &GroupId, snapshot: SignedSnapshotRecord) -> ();
    "envelope_delivery" => fn deliver_envelope(group: &GroupId, recipient: &DeviceId, epoch: u32, envelope_cbor: Vec<u8>) -> ();
    "fetch_envelopes" => fn fetch_recovery_envelopes(group: &GroupId, recovery_device_id: &DeviceId, access_credential: &[u8; 32], cursor: Option<&str>) -> EnvelopePage;
    "stage_epoch" => fn stage_epoch(group: &GroupId, staged: StagedEpochBundle) -> StageToken;
    "commit_staged_epoch" => fn commit_staged_epoch(group: &GroupId, stage_token: &StageToken, signed_commit_event_cbor: Vec<u8>) -> AppendLedgerReceipt;
    "abort_staged_epoch" => fn abort_staged_epoch(group: &GroupId, stage_token: &StageToken) -> ();
    "stage_epoch_group" => fn stage_epoch_group(group: &GroupId, staged: EpochStagedGroupDto) -> StageToken;
    "pairing" => fn pairing_post(channel_id: &str, msg_cbor: Vec<u8>) -> ();
    "pairing" => fn pairing_poll(channel_id: &str, after_seq: u64) -> Vec<PairingWireMsg>;
    "account_pairing" => fn pairing_submit(req: AccountPairingSubmitRequest) -> AccountPairingSummary;
    "account_pairing" => fn pairing_list_pending() -> Vec<AccountPairingSummary>;
    "account_pairing" => fn pairing_read(lookup_id: &str) -> Option<AccountPairingRequestRecord>;
    "account_pairing" => fn pairing_withdraw(lookup_id: &str) -> AccountPairingWithdrawReply;
    "account_pairing" => fn pairing_decline(request_id: &str) -> AccountPairingDeclineReply;
    "account_pairing" => fn pairing_publish(req: AccountPairingPublishRequest) -> AccountPairingPublishReply;
    "account_pairing" => fn pairing_claim(lookup_id: &str) -> Option<AccountPairingClaimReply>;
    "recovery_vault_v1" => fn vault_put_entry(vault_id: &str, entry: RecoveryVaultCiphertextDto) -> ();
    "recovery_vault_v1" => fn vault_read_entry(vault_id: &str, entry_id: &str) -> Option<RecoveryVaultCiphertextDto>;
    "recovery_vault_v1" => fn vault_read_index(vault_id: &str) -> Option<RecoveryVaultCiphertextDto>;
    "recovery_vault_v1" => fn vault_cas_index(vault_id: &str, expected: Option<RecoveryVaultIndexVersionDto>, next: RecoveryVaultCiphertextDto, referenced_entry_ids: Vec<String>) -> RecoveryVaultCasOutcome;
    "recovery_vault_v1" => fn vault_delete_entry(vault_id: &str, entry_id: &str, expected_index: RecoveryVaultIndexVersionDto) -> ();
    "recovery_vault_v1" => fn vault_replace_entry(vault_id: &str, old_entry_id: Option<&str>, new_entry: RecoveryVaultCiphertextDto, expected: Option<RecoveryVaultIndexVersionDto>, next_index: RecoveryVaultCiphertextDto, referenced_entry_ids: Vec<String>) -> RecoveryVaultCasOutcome;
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
                let Some((len_slice, after_len)) = rest.split_at_checked(4) else {
                    return Err(KekError::UnwrapFailed(
                        "truncated native-wrap KEK envelope".into(),
                    ));
                };
                let len_bytes: [u8; 4] = len_slice
                    .try_into()
                    .map_err(|_| KekError::UnwrapFailed("invalid length prefix".into()))?;
                let wrapped_len = u32::from_be_bytes(len_bytes) as usize;
                let min_tail = XCHACHA_NONCE_LEN
                    .checked_add(32)
                    .and_then(|n| n.checked_add(AEAD_TAG_LEN))
                    .ok_or_else(|| KekError::UnwrapFailed("envelope length overflow".into()))?;
                let Some((wrapped_kek, tail)) = after_len.split_at_checked(wrapped_len) else {
                    return Err(KekError::UnwrapFailed(
                        "truncated native-wrap ciphertext".into(),
                    ));
                };
                if tail.len() < min_tail {
                    return Err(KekError::UnwrapFailed(
                        "truncated native-wrap ciphertext".into(),
                    ));
                }
                let Some((nonce, ct)) = tail.split_at_checked(XCHACHA_NONCE_LEN) else {
                    return Err(KekError::UnwrapFailed("truncated native-wrap nonce".into()));
                };

                let unwrapped = port
                    .unwrap_kek(&self.namespace, key_id, wrapped_kek)
                    .await
                    .map_err(map_port_err_to_kek)?
                    .ok_or(KekError::Unsupported("native unwrap_kek"))?;
                let kek = Zeroizing::new(unwrapped);
                Self::open_dek_with_kek(kek.as_slice(), key_id, aad, nonce, ct)
            }
            ENVELOPE_TAG_STORE_KEK => {
                let min_tail = XCHACHA_NONCE_LEN
                    .checked_add(32)
                    .and_then(|n| n.checked_add(AEAD_TAG_LEN))
                    .ok_or_else(|| KekError::UnwrapFailed("envelope length overflow".into()))?;
                if rest.len() < min_tail {
                    return Err(KekError::UnwrapFailed(
                        "truncated store-kek envelope".into(),
                    ));
                }
                let Some((nonce, ct)) = rest.split_at_checked(XCHACHA_NONCE_LEN) else {
                    return Err(KekError::UnwrapFailed(
                        "truncated store-kek envelope".into(),
                    ));
                };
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_bridge::KekCustodyPort;
    use lody_core::ServerId;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    /// Host custody double: `native_wrap` returns the KEK as its own "wrapped" form so
    /// the adapter's key-id-bound AEAD layer is the only thing standing between keys.
    #[derive(Default)]
    struct HostKeys {
        native_wrap: bool,
        stored: Mutex<BTreeMap<(String, String), Vec<u8>>>,
    }

    #[async_trait]
    impl KekCustodyPort for HostKeys {
        async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
            let stored = self.stored.lock().expect("host keys");
            Ok(stored.get(&(namespace.into(), key_id.into())).cloned())
        }
        async fn store_kek(&self, namespace: &str, key_id: &str, kek: &[u8]) -> PortResult<()> {
            let mut stored = self.stored.lock().expect("host keys");
            stored.insert((namespace.into(), key_id.into()), kek.to_vec());
            Ok(())
        }
        async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
            let mut stored = self.stored.lock().expect("host keys");
            stored.remove(&(namespace.into(), key_id.into()));
            Ok(())
        }
        async fn wrap_kek(&self, _: &str, _: &str, kek: &[u8]) -> PortResult<Option<Vec<u8>>> {
            Ok(self.native_wrap.then(|| kek.to_vec()))
        }
        async fn unwrap_kek(
            &self,
            _: &str,
            _: &str,
            wrapped: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            Ok(self.native_wrap.then(|| wrapped.to_vec()))
        }
    }

    struct Host(HostKeys);

    #[async_trait]
    impl ClientHostBridge for Host {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(&self.0)
        }
    }

    #[tokio::test]
    async fn host_kek_envelope_binds_aad_key_id_and_provider_and_never_debugs_secrets() {
        let dek = [0x42u8; 32];
        for native_wrap in [false, true] {
            let host = Arc::new(Host(HostKeys {
                native_wrap,
                ..HostKeys::default()
            }));
            let custody = HostBridgeKekAdapter::new(host, "srv/ws-aad", "lody-host-kek");
            let blob = custody
                .wrap_kek("k1", b"aad-group-1", &dek)
                .await
                .expect("wrap");
            assert!(!blob.ciphertext.windows(dek.len()).any(|w| w == dek));
            let opened = custody
                .unwrap_kek("k1", b"aad-group-1", &blob)
                .await
                .expect("unwrap");
            assert_eq!(*opened, dek);

            let wrong_aad = custody.unwrap_kek("k1", b"aad-group-2", &blob).await;
            assert!(matches!(wrong_aad, Err(KekError::UnwrapFailed(_))));

            let foreign = WrappedKekBlob {
                provider_id: "other-provider".into(),
                ciphertext: blob.ciphertext.clone(),
            };
            let mismatch = custody.unwrap_kek("k1", b"aad-group-1", &foreign).await;
            assert!(matches!(mismatch, Err(KekError::UnwrapFailed(_))));

            let debug = format!("{custody:?}");
            assert!(!debug.contains("66, 66") && !debug.contains("0x42"));
        }

        // Native-wrap envelopes carry the KEK, so only the key-id-bound AAD separates key slots.
        let host = Arc::new(Host(HostKeys {
            native_wrap: true,
            ..HostKeys::default()
        }));
        let custody = HostBridgeKekAdapter::new(host, "srv/ws-aad", "lody-host-kek");
        let blob = custody.wrap_kek("k1", b"aad", &dek).await.expect("wrap");
        let other_slot = custody.unwrap_kek("k2", b"aad", &blob).await;
        assert!(matches!(other_slot, Err(KekError::UnwrapFailed(_))));
    }

    #[tokio::test]
    async fn host_kek_envelope_rejects_truncated_and_overflowing_frames_without_panic() {
        let host = Arc::new(Host(HostKeys {
            native_wrap: true,
            ..HostKeys::default()
        }));
        let custody = HostBridgeKekAdapter::new(host, "srv/ws-aad", "lody-host-kek");
        let mut overflow = vec![ENVELOPE_TAG_NATIVE_WRAP];
        overflow.extend_from_slice(&u32::MAX.to_be_bytes());
        overflow.extend_from_slice(&[0u8; 8]);
        let malformed_inputs = [
            vec![],
            vec![ENVELOPE_TAG_NATIVE_WRAP],
            vec![ENVELOPE_TAG_NATIVE_WRAP, 0, 0, 0, 4],
            overflow,
            vec![ENVELOPE_TAG_STORE_KEK],
            vec![ENVELOPE_TAG_STORE_KEK, 1, 2, 3],
            vec![0xff, 0, 0, 0],
        ];
        for bytes in malformed_inputs {
            let blob = WrappedKekBlob {
                provider_id: "lody-host-kek".into(),
                ciphertext: bytes,
            };
            assert!(matches!(
                custody.unwrap_kek("k1", b"aad", &blob).await,
                Err(KekError::UnwrapFailed(_))
            ));
        }
    }
}
