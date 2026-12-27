//! Machine pairing preparation, join verification, and remote claim polling.
//! Only locally computed confirmation fields leave this boundary.

use super::{
    CustodyProtection, DEFAULT_BASE_KEY_ID, E2eeMachineLifecycleController, MachineKeyProtection,
    PREPARED_DIR_NAME, PREPARED_KEK_ID_PREFIX, SealedPreparedMaterial, identity_directory,
    open_device_credential, open_device_secrets, random_32, seal_device_credential,
    seal_device_secrets,
};
use crate::convex_client::RemotePairingExpired;
use lody_core::e2ee::machine_custody::{MachineKekCustody, WrappedKekBlob as CoreWrappedKekBlob};
use lody_core::e2ee::machine_pairing::{
    E2eeMachinePairingClaimRequest, E2eeMachinePairingDescribeRequest, KeyBundle,
    LocalE2eePrepareRequestV2, LocalE2eePrepareResponseV2, RemoteMachineCommandV2,
    RemoteMachineDescribeResponse, RemoteMachineLocation, RemoteMachinePairingState,
    RemoteMachineStatusV2,
};
use lody_ports::{ErrorCode, PortError, PortErrorKind, PortResult};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::{NodeDeviceKind, NodeDeviceSecrets};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceStatus, LedgerTip, LedgerView, RecordBody, decode_record, hash_record_bytes,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile, SignatureSeed};
use loro_e2ee::{
    CoreLedgerVerifier, CustodyScope, E2eeBackend, LedgerVerifier, custody_kek_aad,
    scoped_kek_key_id,
};
use sha2::{Digest, Sha256};
use std::fs;
use std::sync::Arc;
use zeroize::Zeroizing;

const LEDGER_PAGE_SIZE: u32 = 128;

/// Maximum in-process retries when a `pairing_claim` request fails with a transient
/// transport timeout, reusing the identical signed `claim_req` so a lost response
/// after the server accepted the claim does not regenerate device keys and conflict.
const PAIRING_CLAIM_TIMEOUT_RETRIES: u32 = 3;

pub(super) fn prepare_contexts_match(
    a: &LocalE2eePrepareRequestV2,
    b: &LocalE2eePrepareRequestV2,
) -> bool {
    a.machine_id == b.machine_id
        && a.account_id == b.account_id
        && a.workspace_id == b.workspace_id
        && a.genesis_hash == b.genesis_hash
        && a.approver_device_id == b.approver_device_id
        && a.approver_signing_public_key == b.approver_signing_public_key
        && a.checkpoint_position == b.checkpoint_position
        && a.checkpoint_hash == b.checkpoint_hash
        && a.membership_id == b.membership_id
        && a.pairing_session_id == b.pairing_session_id
}

#[allow(clippy::type_complexity)]
pub(super) fn generate_prepare_material(
    req: &LocalE2eePrepareRequestV2,
    machine_id: &str,
    protection: MachineKeyProtection,
) -> PortResult<(
    NodeDeviceSecrets,
    Zeroizing<[u8; 32]>,
    [u8; 32],
    LocalE2eePrepareResponseV2,
)> {
    let transport_seed = random_32()?;
    let encryption_seed = random_32()?;
    let signature_seed = random_32()?;
    let device_credential = Zeroizing::new(random_32()?);
    let credential_hash: [u8; 32] = Sha256::digest(*device_credential).into();

    let secrets = NodeDeviceSecrets {
        transport_seed,
        encryption_seed,
        signature_seed,
    };
    let profile = ProtocolProfile::LODY_V1;
    let identity = secrets
        .derive_identity(&profile)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("derive identity: {e}")))?;
    let key_bundle = KeyBundle {
        control_public_key: identity.control_public_key,
        signing_public_key: identity.signing_public_key,
        encryption_public_key: identity.encryption_public_key,
        transport_public_key: identity.transport_public_key,
    };
    key_bundle
        .validate()
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("key bundle: {e}")))?;

    let sig_seed = SignatureSeed::from_bytes(secrets.signature_seed);
    let response = LocalE2eePrepareResponseV2::build_signed(
        machine_id.to_string(),
        req.genesis_hash,
        req.membership_id,
        req.pairing_session_id,
        key_bundle,
        credential_hash,
        protection,
        &sig_seed,
        &profile,
    )?;
    Ok((secrets, device_credential, credential_hash, response))
}

pub(super) async fn fetch_and_verify_ledger_for_join(
    backend: &dyn E2eeBackend,
    genesis_hash: GroupId,
    pinned_checkpoint: Option<(u64, [u8; 32])>,
    approver_device_id: &[u8; 32],
    approver_signing_public_key: &[u8; 97],
    machine_device_id: &[u8; 32],
    expected_membership_id: &[u8; 16],
) -> PortResult<(LedgerView, String)> {
    let mut after_seq = 0u64;
    let mut all_events = Vec::new();
    for _page in 0..1024 {
        let batch = backend
            .fetch_ledger_events(&genesis_hash, after_seq, LEDGER_PAGE_SIZE)
            .await
            .map_err(|err| match &err {
                loro_e2ee::BackendError::Unauthorized(detail)
                    if detail.contains("e2ee_not_authenticated") =>
                {
                    PortError::from_source(
                        PortErrorKind::Unauthorized,
                        format!("fetch ledger for join failed: {err}"),
                        super::JoinLedgerNotAuthenticated,
                    )
                }
                loro_e2ee::BackendError::Unauthorized(_) => PortError::new(
                    PortErrorKind::Unauthorized,
                    format!("fetch ledger for join failed: {err}"),
                ),
                _ => PortError::new(
                    PortErrorKind::Unavailable,
                    format!("fetch ledger for join failed: {err}"),
                ),
            })?;
        if batch.events.is_empty() {
            break;
        }
        after_seq = batch.events.last().map_or(after_seq, |ev| ev.seq);
        let more = batch.has_more;
        all_events.extend(batch.events);
        if !more {
            break;
        }
    }
    if all_events.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "e2ee_pairing_invalid_command: workspace ledger is empty",
        ));
    }

    let refs: Vec<&[u8]> = all_events
        .iter()
        .map(|ev| ev.signed_event_cbor.as_slice())
        .collect();
    let profile = ProtocolProfile::LODY_V1;
    let last_hash = hash_record_bytes(refs[refs.len() - 1], &profile)
        .map_err(|e| PortError::new(PortErrorKind::Unauthorized, format!("hash tip: {e}")))?;
    let tip = LedgerTip {
        head: last_hash,
        length: refs.len() as u64,
    };
    let view = CoreLedgerVerifier::default()
        .verify_ledger(genesis_hash, &refs, tip, &profile)
        .map_err(|err| {
            let code = if err.code
                == loro_e2ee::loro_e2ee_core::protocol::ledger::LedgerErrorCode::UpgradeRequired
            {
                ErrorCode::CapabilityUnavailable
            } else {
                ErrorCode::Unauthorized
            };
            PortError::with_code(code, format!("e2ee ledger verify failed: {err}"))
        })?;

    if let Some((ckpt_pos, ckpt_hash)) = pinned_checkpoint
        && !view.has_verified_tip(LedgerTip {
            head: ckpt_hash,
            length: ckpt_pos + 1,
        })
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_pairing_conflict: ledger history does not contain pinned checkpoint",
        ));
    }

    let approver_pk = view
        .historical_device_signing_key(approver_device_id)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_pairing_invalid_command: approver device not in verified ledger",
            )
        })?;
    if approver_pk != approver_signing_public_key {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_pairing_conflict: approver signing public key mismatch",
        ));
    }

    match view.classify_device(machine_device_id) {
        DeviceStatus::Active => {}
        DeviceStatus::MemberRemoved => {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_member_removed",
            ));
        }
        DeviceStatus::Revoked => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_pairing_conflict: machine device was revoked",
            ));
        }
        DeviceStatus::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_pairing_unconfirmed: machine device not admitted on ledger",
            ));
        }
    }
    let active_dev = view.active_device(machine_device_id).ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unauthorized,
            "machine device missing from active ledger devices",
        )
    })?;
    if &active_dev.membership_id != expected_membership_id {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_pairing_conflict: admitted membership does not match offer",
        ));
    }
    let decoded_gen = decode_record(refs[0], &profile).map_err(|e| {
        PortError::new(
            PortErrorKind::Unauthorized,
            format!("decode genesis record: {e}"),
        )
    })?;
    if !matches!(decoded_gen.body, RecordBody::Genesis { .. }) {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "ledger record 0 is not a valid genesis record",
        ));
    }
    let genesis_record_hex = hex::encode(refs[0]);
    Ok((view, genesis_record_hex))
}

fn is_transient_pairing_timeout(err: &PortError) -> bool {
    !RemotePairingExpired::is_error(err) && err.code == ErrorCode::Timeout
}

#[cfg(test)]
async fn claim_with_timeout_retries<'a, R: ?Sized, T, F, Fut>(
    claim_req: &'a R,
    claimed: bool,
    backoff: std::time::Duration,
    submit: F,
) -> PortResult<T>
where
    F: FnMut(&'a R) -> Fut,
    Fut: std::future::Future<Output = PortResult<T>>,
{
    claim_with_timeout_retries_hook(claim_req, claimed, backoff, submit, || Ok(())).await
}

async fn claim_with_timeout_retries_hook<'a, R: ?Sized, T, F, Fut, H>(
    claim_req: &'a R,
    claimed: bool,
    backoff: std::time::Duration,
    mut submit: F,
    mut on_retry: H,
) -> PortResult<T>
where
    F: FnMut(&'a R) -> Fut,
    Fut: std::future::Future<Output = PortResult<T>>,
    H: FnMut() -> PortResult<()>,
{
    let mut retries = 0u32;
    loop {
        match submit(claim_req).await {
            Ok(status) => return Ok(status),
            Err(err)
                if is_transient_pairing_timeout(&err)
                    && retries < PAIRING_CLAIM_TIMEOUT_RETRIES =>
            {
                retries += 1;
                on_retry()?;
                if !backoff.is_zero() {
                    tokio::time::sleep(backoff.saturating_mul(retries)).await;
                }
            }
            Err(err) => return Err(map_remote_pairing_error(err, claimed)),
        }
    }
}

/// Public fields the claimant can compare with the approving device before admission.
#[derive(Debug, Clone, Copy)]
pub struct PairingConfirmation<'a> {
    pub account_id: &'a str,
    pub workspace_id: &'a str,
    pub workspace_name: Option<&'a str>,
    pub account_email: Option<&'a str>,
    pub machine_id: &'a str,
    pub protection: &'static str,
    pub confirmation_summary: &'a str,
    pub expires_at: u64,
}

/// Progressive status events emitted during remote machine pairing.
#[derive(Debug)]
pub enum PairingEvent<'a> {
    /// Initial contact with Lody before the claim completes.
    Connecting,
    /// Pre-claim confirmation details computed locally (and enriched via best-effort describe).
    Prepared(PairingConfirmation<'a>),
    /// Transient transport retry during claim.
    Retrying(PairingConfirmation<'a>),
    /// Claim accepted by relay; waiting for approval in the authorizing Lody app.
    Claimed {
        confirmation: PairingConfirmation<'a>,
        location: Option<&'a RemoteMachineLocation>,
        expires_at: u64,
        now_ms: u64,
    },
    /// Authorizing device is recording approval.
    Admitting,
    /// Approved by authorizing device; installing the workspace key next.
    Admitted,
}

pub(super) struct PairingRoute<'a> {
    claim_base: &'a str,
    pub described: Option<RemoteMachineDescribeResponse>,
}

impl E2eeMachineLifecycleController {
    /// Check the destination before preparing custody or publishing a claim.
    /// The first claim can immediately replace the TS device on approval.
    pub(super) async fn pairing_route<'a>(
        &'a self,
        command: &'a RemoteMachineCommandV2,
        has_ts_device: bool,
    ) -> PortResult<PairingRoute<'a>> {
        let offer = &command.offer;
        let control_url = self.cfg.profile.discovery.control_api_url.trim();
        let is_loopback_http = reqwest::Url::parse(control_url).is_ok_and(|u| {
            u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "localhost"))
        });
        let claim_base = if is_loopback_http {
            self.cfg
                .profile
                .discovery
                .blob_service_url
                .as_deref()
                .unwrap_or(self.machine_backend.convex_base_url())
        } else {
            validate_offer_endpoints_against_profile(
                &offer.deployment_url,
                &offer.ingress_url,
                &self.cfg.profile,
            )?;
            if offer.ingress_url.trim().is_empty() {
                &offer.deployment_url
            } else {
                &offer.ingress_url
            }
        };
        let describe_req = E2eeMachinePairingDescribeRequest {
            workspace_id: offer.workspace_id.clone(),
            pairing_session_id: offer.pairing_session_id,
            token: offer.token,
        };
        let preflight = self
            .machine_backend
            .pairing_preflight(claim_base, &describe_req)
            .await;
        match preflight.as_ref().and_then(|p| p.compatible_storage) {
            Some(false) => {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_pairing_storage_incompatible",
                ));
            }
            // Older relays can still pair new installations. A retained TS device
            // must stay usable if this relay cannot confirm the Rust route.
            None if has_ts_device => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "e2ee_pairing_storage_unconfirmed",
                ));
            }
            _ => {}
        }
        Ok(PairingRoute {
            claim_base,
            described: preflight.map(|p| p.display),
        })
    }

    pub(super) async fn claim_until_admitted(
        &self,
        command: &RemoteMachineCommandV2,
        route: &PairingRoute<'_>,
        claim_req: &E2eeMachinePairingClaimRequest,
        mut on_event: impl FnMut(PairingEvent<'_>) -> PortResult<()> + Send,
    ) -> PortResult<String> {
        let offer = &command.offer;
        let material = &claim_req.material;
        let summary = offer.summary(material)?;
        let described = &route.described;
        let confirmation = PairingConfirmation {
            account_id: &offer.account_id,
            workspace_id: &offer.workspace_id,
            workspace_name: described.as_ref().and_then(|d| d.workspace_name.as_deref()),
            account_email: described.as_ref().and_then(|d| d.account_email.as_deref()),
            machine_id: &material.machine_id,
            protection: CustodyProtection::from(material.protection).as_str(),
            confirmation_summary: &summary,
            expires_at: offer.expires_at,
        };
        on_event(PairingEvent::Prepared(confirmation))?;

        // Re-submit the identical signed claim until admission, checking every reply.
        let max_polls = self.cfg.remote_pair_max_polls.max(1);
        let timeout_backoff =
            std::time::Duration::from_millis(self.cfg.remote_pair_poll_interval_ms.min(500));
        let mut claimed = false;
        let mut emitted_admitting = false;
        for attempt in 0..max_polls {
            let status = claim_with_timeout_retries_hook(
                claim_req,
                claimed,
                timeout_backoff,
                |req| self.machine_backend.pairing_claim(route.claim_base, req),
                || on_event(PairingEvent::Retrying(confirmation)),
            )
            .await?;
            if status
                .material
                .as_ref()
                .is_some_and(|echo| echo != material)
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_pairing_claimed_by_another_machine",
                ));
            }
            verify_claim_status_mac(&status, command.claim_secret.as_ref(), &offer.genesis_hash)?;
            match status.status {
                RemoteMachinePairingState::Admitted | RemoteMachinePairingState::Ready => {
                    on_event(PairingEvent::Admitted)?;
                    return Ok(summary);
                }
                RemoteMachinePairingState::Cancelled => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_pairing_cancelled_create_new_command",
                    ));
                }
                RemoteMachinePairingState::Conflict => {
                    let code = if status.no_admission_reserved == Some(true) {
                        "e2ee_pairing_claimed_by_another_machine"
                    } else {
                        "e2ee_pairing_conflict_create_new_command"
                    };
                    return Err(PortError::new(PortErrorKind::Conflict, code));
                }
                RemoteMachinePairingState::Expired => {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "e2ee_pairing_expired_create_new_command",
                    ));
                }
                RemoteMachinePairingState::Pending => {
                    if attempt + 1 < max_polls && self.cfg.remote_pair_poll_interval_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            self.cfg.remote_pair_poll_interval_ms,
                        ))
                        .await;
                    }
                }
                RemoteMachinePairingState::Claimed => {
                    claimed = true;
                    on_event(PairingEvent::Claimed {
                        confirmation,
                        location: status.location.as_ref(),
                        expires_at: status.expires_at,
                        now_ms: self.cfg.clock.now_epoch_ms().as_u64(),
                    })?;
                    if attempt + 1 < max_polls && self.cfg.remote_pair_poll_interval_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            self.cfg.remote_pair_poll_interval_ms,
                        ))
                        .await;
                    }
                }
                RemoteMachinePairingState::Admitting => {
                    claimed = true;
                    if !emitted_admitting {
                        emitted_admitting = true;
                        on_event(PairingEvent::Admitting)?;
                    }
                    if attempt + 1 < max_polls && self.cfg.remote_pair_poll_interval_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            self.cfg.remote_pair_poll_interval_ms,
                        ))
                        .await;
                    }
                }
            }
        }

        Err(PortError::new(
            PortErrorKind::Timeout,
            if claimed {
                "e2ee_pairing_conflict_create_new_command"
            } else {
                "e2ee_pairing_unavailable_retry_same_command"
            },
        ))
    }

    /// Bind the daemon identity to the restored custody record, never to the CLI argument alone.
    pub fn paired_sync_bridge(
        self: &Arc<Self>,
        env: crate::CloudEnvConfig,
        account: &str,
        workspace: &str,
    ) -> PortResult<Arc<crate::CloudSyncBridge>> {
        if self
            .workspaces
            .read()
            .get(workspace)
            .is_none_or(|slot| slot.lock().account_id != account)
        {
            return Err(PortError::auth_revoked(
                "paired machine identity is not mounted",
            ));
        }
        let bridge = crate::CloudSyncBridge::for_paired_machine(
            env,
            &self.cfg.profile,
            &self.cfg.data_dir,
            account,
            workspace,
        )?;
        bridge.set_e2ee_provider(Some(self.clone()));
        Ok(bridge)
    }

    /// Encrypted mounts have already obtained a credential-scoped Streams grant.
    /// A remote host also needs a live service binding to this machine and genesis.
    pub(super) async fn verify_paired_machine(
        &self,
        workspace_id: &str,
        machine_id: &str,
    ) -> PortResult<()> {
        use super::{ACTIVATION_FILE, E2eeWorkspaceAccessProvider, SecretString};
        if machine_id != self.cfg.machine_id || !self.allows_remote_pulls(workspace_id)? {
            return Err(PortError::auth_revoked(
                "encrypted machine binding is not active",
            ));
        }
        let slot = self
            .workspaces
            .read()
            .get(workspace_id)
            .cloned()
            .ok_or_else(|| PortError::auth_revoked("encrypted machine is not mounted"))?;
        let (account, genesis, device, credential) = {
            let w = slot.lock();
            (
                w.account_id.clone(),
                w.genesis_hash,
                w.device_id,
                SecretString::new(hex::encode(*w.device_credential)),
            )
        };
        let dir = identity_directory(&self.cfg.data_dir, &account, workspace_id)?;
        if lody_core::e2ee::retained_binding::remote_bootstrap_path(&dir)
            .try_exists()
            .map_err(|e| {
                PortError::from_source(
                    PortErrorKind::Unavailable,
                    "cannot inspect machine bootstrap",
                    e,
                )
            })?
        {
            self.machine_backend
                .pairing_bootstrap(workspace_id, &credential, machine_id)
                .await?
                .verify_workspace_scope(Some(&account), workspace_id, Some(genesis))?;
        } else {
            // A locally paired host has an activation receipt instead of a remote
            // service bootstrap. Require it to match the mounted device that
            // obtained the workspace grant, even if a bootstrap file disappeared.
            let activation: serde_json::Value = fs::read(dir.join(ACTIVATION_FILE))
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .ok_or_else(|| PortError::auth_revoked("missing machine activation"))?;
            if activation["accountId"] != account
                || activation["workspaceId"] != workspace_id
                || activation["machineId"] != machine_id
                || activation["deviceId"] != hex::encode(device)
                || activation["genesisHash"] != hex::encode(genesis)
            {
                return Err(PortError::auth_revoked("machine activation mismatch"));
            }
        }
        if !self
            .workspaces
            .read()
            .get(workspace_id)
            .is_some_and(|s| Arc::ptr_eq(s, &slot))
            || !self.allows_remote_pulls(workspace_id)?
        {
            return Err(PortError::auth_revoked("encrypted machine binding changed"));
        }
        Ok(())
    }

    pub(super) async fn load_or_prepare_remote_material(
        &self,
        prep_req: &LocalE2eePrepareRequestV2,
        custody: &Arc<dyn MachineKekCustody>,
        protection: MachineKeyProtection,
    ) -> PortResult<(
        NodeDeviceSecrets,
        Zeroizing<[u8; 32]>,
        LocalE2eePrepareResponseV2,
    )> {
        let id_dir = identity_directory(
            &self.cfg.data_dir,
            &prep_req.account_id,
            &prep_req.workspace_id,
        )?;
        let session_hex = hex::encode(prep_req.pairing_session_id);
        let prep_path = id_dir
            .join(PREPARED_DIR_NAME)
            .join(format!("{session_hex}.json"));
        let scope = CustodyScope {
            server_id: self.cfg.profile.server_id.to_string(),
            group_id: prep_req.genesis_hash,
        };

        if let Ok(raw) = fs::read(&prep_path) {
            let sealed: SealedPreparedMaterial = serde_json::from_slice(&raw).map_err(|err| {
                PortError::new(
                    PortErrorKind::Conflict,
                    format!("e2ee_pairing_conflict: corrupt sealed prepared material: {err}"),
                )
            })?;
            let existing_req: LocalE2eePrepareRequestV2 =
                serde_json::from_value(sealed.prepare_request_json).map_err(|_| {
                    PortError::new(PortErrorKind::Conflict, "e2ee_pairing_conflict")
                })?;
            if !prepare_contexts_match(&existing_req, prep_req) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_pairing_conflict",
                ));
            }
            let wrapped_dek = hex::decode(&sealed.wrapped_dek_hex)
                .map_err(|_| PortError::new(PortErrorKind::Conflict, "e2ee_pairing_conflict"))?;
            let encrypted_secrets_blob = hex::decode(&sealed.encrypted_secrets_blob_hex)
                .map_err(|_| PortError::new(PortErrorKind::Conflict, "e2ee_pairing_conflict"))?;
            let encrypted_credential_blob = hex::decode(&sealed.encrypted_credential_blob_hex)
                .map_err(|_| PortError::new(PortErrorKind::Conflict, "e2ee_pairing_conflict"))?;
            let kek_aad = custody_kek_aad(&scope, &sealed.prepare_response.device_id)
                .map_err(|e| PortError::new(PortErrorKind::Internal, format!("kek aad: {e}")))?;
            let dek = custody
                .unwrap_kek(
                    &sealed.key_id,
                    &kek_aad,
                    &CoreWrappedKekBlob {
                        provider_id: sealed.dek_provider_id,
                        ciphertext: wrapped_dek,
                    },
                )
                .await
                .map_err(|e| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        format!("unwrap prepared kek: {e}"),
                    )
                })?;
            let (secrets, identity) = open_device_secrets(
                &dek,
                &prep_req.genesis_hash,
                NodeDeviceKind::Personal,
                &ProtocolProfile::LODY_V1,
                &encrypted_secrets_blob,
            )
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Conflict,
                    format!("open prepared device secrets: {e}"),
                )
            })?;
            if identity.device_id != sealed.prepare_response.device_id {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_pairing_conflict",
                ));
            }
            let device_credential = open_device_credential(
                &dek,
                &prep_req.genesis_hash,
                &sealed.prepare_response.device_id,
                &encrypted_credential_blob,
            )
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Conflict,
                    format!("open prepared device credential: {e}"),
                )
            })?;
            return Ok((secrets, device_credential, sealed.prepare_response));
        }

        let (secrets, device_credential, _cred_hash, material) =
            generate_prepare_material(prep_req, &self.cfg.machine_id, protection)?;
        let dek = Zeroizing::new(random_32()?);
        let identity = secrets
            .derive_identity(&ProtocolProfile::LODY_V1)
            .map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("derive identity: {e}"))
            })?;
        let mut rng = loro_e2ee::OsCryptoRng;
        let (_sealed_id, encrypted_secrets_blob) = seal_device_secrets(
            &dek,
            &prep_req.genesis_hash,
            NodeDeviceKind::Personal,
            &secrets,
            &ProtocolProfile::LODY_V1,
            &mut rng,
        )
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("seal secrets: {e}")))?;
        let encrypted_credential_blob = seal_device_credential(
            &dek,
            &prep_req.genesis_hash,
            &identity.device_id,
            &device_credential,
            &mut rng,
        )
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("seal credential: {e}")))?;
        let key_id = format!(
            "{}:{}:{}",
            PREPARED_KEK_ID_PREFIX,
            scoped_kek_key_id(DEFAULT_BASE_KEY_ID, &scope),
            session_hex
        );
        let kek_aad = custody_kek_aad(&scope, &identity.device_id)
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("kek aad: {e}")))?;
        let wrapped_dek = custody
            .wrap_kek(&key_id, &kek_aad, &dek)
            .await
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("wrap prepared kek: {e}"),
                )
            })?;
        let req_json = serde_json::to_value(prep_req).unwrap_or(serde_json::Value::Null);
        self.persist_prepared_sealed(
            &prep_req.account_id,
            &prep_req.workspace_id,
            &SealedPreparedMaterial {
                pairing_session_hex: session_hex,
                prepare_request_json: req_json,
                prepare_response: material.clone(),
                dek_provider_id: wrapped_dek.provider_id,
                wrapped_dek_hex: hex::encode(wrapped_dek.ciphertext),
                encrypted_secrets_blob_hex: hex::encode(encrypted_secrets_blob),
                encrypted_credential_blob_hex: hex::encode(encrypted_credential_blob),
                key_id,
            },
        )?;
        Ok((secrets, device_credential, material))
    }

    pub(super) fn remove_prepared_sealed(
        &self,
        account_id: &str,
        workspace_id: &str,
        pairing_session_id: [u8; 16],
    ) {
        if let Ok(id_dir) = identity_directory(&self.cfg.data_dir, account_id, workspace_id) {
            let path = id_dir
                .join(PREPARED_DIR_NAME)
                .join(format!("{}.json", hex::encode(pairing_session_id)));
            if let Err(err) = fs::remove_file(path)
                && err.kind() != std::io::ErrorKind::NotFound
            {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id,
                    error = %err,
                    "failed to remove sealed prepared pairing material"
                );
            }
        }
    }
}

fn known_pairing_error_code(message: &str) -> Option<&'static str> {
    let prefix = message
        .split([':', ' ', '\t', '\r', '\n'])
        .next()
        .unwrap_or("");
    match prefix {
        "e2ee_waiting_for_key" => Some("e2ee_waiting_for_key"),
        "e2ee_pairing_claimed_by_another_machine" => {
            Some("e2ee_pairing_claimed_by_another_machine")
        }
        "e2ee_pairing_expired_create_new_command" => {
            Some("e2ee_pairing_expired_create_new_command")
        }
        "e2ee_pairing_cancelled_create_new_command" => {
            Some("e2ee_pairing_cancelled_create_new_command")
        }
        "e2ee_pairing_conflict_create_new_command" => {
            Some("e2ee_pairing_conflict_create_new_command")
        }
        "e2ee_pairing_conflict" => Some("e2ee_pairing_conflict"),
        "e2ee_pairing_superseded_create_new_command" => {
            Some("e2ee_pairing_superseded_create_new_command")
        }
        "e2ee_pairing_invalid_command" => Some("e2ee_pairing_invalid_command"),
        "e2ee_binding_conflict" => Some("e2ee_binding_conflict"),
        "e2ee_member_removed" => Some("e2ee_member_removed"),
        "e2ee_identity_lost" => Some("e2ee_identity_lost"),
        "e2ee_pairing_unavailable_retry_same_command" => {
            Some("e2ee_pairing_unavailable_retry_same_command")
        }
        _ => None,
    }
}

pub(super) fn map_remote_pairing_error(err: PortError, claimed: bool) -> PortError {
    if RemotePairingExpired::is_error(&err) {
        return PortError::from_source(
            PortErrorKind::InvalidInput,
            "e2ee_pairing_expired_create_new_command",
            RemotePairingExpired,
        );
    }
    if let Some(specific) = known_pairing_error_code(err.message()) {
        return PortError::new(err.kind, specific);
    }
    match err.code {
        ErrorCode::Timeout => {
            // Once an offer is claimed, re-running `lody pair --offer` generates fresh
            // device keys and conflicts; only pre-claim transport timeouts can retry.
            let code = if claimed {
                "e2ee_pairing_conflict_create_new_command"
            } else {
                "e2ee_pairing_unavailable_retry_same_command"
            };
            PortError::new(err.kind, code)
        }
        ErrorCode::Conflict => PortError::new(err.kind, "e2ee_pairing_conflict"),
        ErrorCode::InvalidInput => PortError::new(err.kind, "e2ee_pairing_invalid_command"),
        ErrorCode::Forbidden => PortError::new(err.kind, "e2ee_member_removed"),
        _ => err,
    }
}

fn verify_claim_status_mac(
    status: &RemoteMachineStatusV2,
    claim_secret: Option<&[u8; 32]>,
    genesis_hash: &[u8; 32],
) -> PortResult<()> {
    let Some(secret) = claim_secret else {
        return Ok(());
    };
    let requires_claim_mac = matches!(
        status.status,
        RemoteMachinePairingState::Claimed
            | RemoteMachinePairingState::Admitting
            | RemoteMachinePairingState::Admitted
            | RemoteMachinePairingState::Ready
    );
    if requires_claim_mac || status.claim_mac.is_some() {
        status.verify_claim_mac(secret, genesis_hash)?;
    }
    Ok(())
}

fn is_loopback_host_url(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let normalized = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host);
    if normalized.eq_ignore_ascii_case("localhost") {
        return true;
    }
    normalized
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

fn is_loopback_http_url(url: &reqwest::Url) -> bool {
    url.scheme() == "http" && is_loopback_host_url(url)
}

/// Returns `true` when `raw` parses as an `http://` URL targeting `localhost` or a loopback IP.
pub fn is_loopback_http_url_str(raw: &str) -> bool {
    reqwest::Url::parse(raw.trim()).is_ok_and(|url| is_loopback_http_url(&url))
}

/// Validates and normalizes a pairing origin, allowing only `https://` or loopback `http://`.
pub fn validate_pairing_origin_transport(raw: &str) -> PortResult<String> {
    let invalid = || PortError::new(PortErrorKind::InvalidInput, "e2ee_pairing_invalid_command");
    let normalized = lody_core::normalize_server_origin(raw).map_err(|_| invalid())?;
    let parsed = reqwest::Url::parse(&normalized).map_err(|_| invalid())?;
    if parsed.scheme() == "https" || is_loopback_http_url(&parsed) {
        Ok(normalized)
    } else {
        Err(invalid())
    }
}

fn validate_discovered_url_transport(
    raw: &str,
    allow_ws: bool,
    allow_loopback_plaintext: bool,
) -> PortResult<()> {
    let invalid = || PortError::new(PortErrorKind::InvalidInput, "e2ee_pairing_invalid_command");
    let parsed = reqwest::Url::parse(raw.trim()).map_err(|_| invalid())?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.host_str().is_none_or(str::is_empty)
    {
        return Err(invalid());
    }
    let allowed = match parsed.scheme() {
        "https" => true,
        "wss" => allow_ws,
        "http" => allow_loopback_plaintext && is_loopback_host_url(&parsed),
        "ws" => allow_ws && allow_loopback_plaintext && is_loopback_host_url(&parsed),
        _ => false,
    };
    if allowed { Ok(()) } else { Err(invalid()) }
}

/// Validates transport security for all endpoints in a discovered pairing profile.
///
/// Loopback plaintext (`http://`, or `ws://` for WebSocket-capable endpoints) is allowed
/// only when `offer_origin` is itself loopback `http://`. Otherwise every endpoint must
/// use TLS (`https://`, or `wss://` where WebSocket schemes are permitted).
pub fn validate_discovered_pairing_profile_transport(
    offer_origin: &str,
    profile: &crate::ServerProfile,
) -> PortResult<()> {
    let allow_loopback_plaintext = is_loopback_http_url_str(offer_origin);
    let doc = &profile.discovery;
    validate_discovered_url_transport(&doc.control_api_url, false, allow_loopback_plaintext)?;
    validate_discovered_url_transport(&doc.auth_issuer_url, false, allow_loopback_plaintext)?;
    if let Some(site_origin) = doc.site_origin.as_deref() {
        validate_discovered_url_transport(site_origin, false, allow_loopback_plaintext)?;
    }
    if let Some(streams_url) = doc.streams_sync_url.as_deref() {
        validate_discovered_url_transport(streams_url, true, allow_loopback_plaintext)?;
    }
    if let Some(blob_url) = doc.blob_service_url.as_deref() {
        validate_discovered_url_transport(blob_url, false, allow_loopback_plaintext)?;
    }
    if let Some(artifact_url) = doc.artifact_mirror_url.as_deref() {
        validate_discovered_url_transport(artifact_url, false, allow_loopback_plaintext)?;
    }
    if let Some(preview_url) = doc.preview_tunnel_url.as_deref() {
        validate_discovered_url_transport(preview_url, true, allow_loopback_plaintext)?;
    }
    if let Some(relays) = doc.iroh_relays.as_ref() {
        for relay_url in &relays.urls {
            validate_discovered_url_transport(relay_url, false, allow_loopback_plaintext)?;
        }
    }
    Ok(())
}

/// Verifies that an offer's deployment and optional ingress origins match `profile` without any
/// loopback bypass, rejecting mismatches with `Conflict: e2ee_pairing_conflict_create_new_command`.
pub fn validate_offer_endpoints_against_profile(
    deployment_url: &str,
    ingress_url: &str,
    profile: &crate::ServerProfile,
) -> PortResult<()> {
    let control_url = profile.discovery.control_api_url.trim();
    if !matches_deployment(deployment_url, control_url, &profile.server_origin) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_pairing_conflict_create_new_command",
        ));
    }
    if !ingress_url.trim().is_empty()
        && !matches_ingress_origin(
            ingress_url,
            deployment_url,
            control_url,
            &profile.server_origin,
            profile.discovery.blob_service_url.as_deref(),
            profile.discovery.streams_sync_url.as_deref(),
            Some(profile.discovery.auth_issuer_url.as_str()),
        )
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_pairing_conflict_create_new_command",
        ));
    }
    Ok(())
}

fn matches_ingress_origin(
    ingress: &str,
    deployment: &str,
    control: &str,
    server: &str,
    blob: Option<&str>,
    streams: Option<&str>,
    auth_issuer: Option<&str>,
) -> bool {
    let Ok(candidate) = lody_core::normalize_server_origin(ingress) else {
        return false;
    };
    let official = |origin: &str| {
        lody_core::ServerId::from_origin(origin).is_ok_and(|id| id.is_official_cloud())
    };
    [
        Some(deployment),
        Some(control),
        Some(server),
        blob,
        streams,
        auth_issuer,
    ]
    .into_iter()
    .flatten()
    .any(|endpoint| {
        reqwest::Url::parse(endpoint).is_ok_and(|url| {
            let trusted = url.origin().ascii_serialization();
            candidate == trusted || (official(&candidate) && official(&trusted))
        })
    })
}

fn matches_deployment(deployment: &str, control: &str, server: &str) -> bool {
    let Ok(candidate) = lody_core::normalize_server_origin(deployment) else {
        return false;
    };
    let official = |origin: &str| {
        lody_core::ServerId::from_origin(origin).is_ok_and(|id| id.is_official_cloud())
    };
    [control, server].into_iter().any(|endpoint| {
        reqwest::Url::parse(endpoint).is_ok_and(|url| {
            let trusted = url.origin().ascii_serialization();
            candidate == trusted || (official(&candidate) && official(&trusted))
        })
    })
}

#[test]
fn pairing_matches_only_discovered_or_official_origins() {
    let cloud = "https://lody.ai";
    let api = "https://api.example.org:8443/api";
    let host = "https://app.example.org";
    let official = |url| matches_deployment(url, cloud, cloud);
    assert!(official("https://convex.lody.ai"));
    assert!(official("https://backend.lody.ai:443/"));
    assert!(!official("https://lody.ai.evil.org"));
    assert!(!official("https://evillody.ai"));
    assert!(!official("https://convex.lody.ai:444"));
    assert!(!official("http://lody.ai"));
    assert!(!official("https://evil.org@lody.ai"));
    let discovered = |url| matches_deployment(url, api, host);
    assert!(discovered("https://API.EXAMPLE.org:8443/"));
    assert!(discovered(host));
    assert!(!discovered("https://api.example.org"));
    assert!(!discovered(cloud));
}

#[cfg(test)]
#[test]
fn pairing_ingress_rejects_unverified_origins_and_requires_claim_mac_after_claim() {
    assert!(matches_ingress_origin(
        "https://ingress.lody.ai",
        "https://convex.lody.ai",
        "https://lody.ai",
        "https://lody.ai",
        None,
        None,
        None,
    ));
    assert!(!matches_ingress_origin(
        "https://attacker.example",
        "https://convex.lody.ai",
        "https://lody.ai",
        "https://lody.ai",
        Some("https://blob.lody.ai"),
        Some("https://streams.lody.ai"),
        Some("https://auth.lody.ai"),
    ));
    assert!(matches_ingress_origin(
        "https://streams.example.org",
        "https://api.example.org",
        "https://api.example.org",
        "https://app.example.org",
        None,
        Some("https://streams.example.org/ds"),
        None,
    ));

    let secret = [0x42u8; 32];
    let genesis = [0x11u8; 32];
    for state in [
        RemoteMachinePairingState::Claimed,
        RemoteMachinePairingState::Admitting,
        RemoteMachinePairingState::Admitted,
        RemoteMachinePairingState::Ready,
    ] {
        let status = RemoteMachineStatusV2 {
            pairing_session_id: [0x22; 16],
            status: state,
            expires_at: 0,
            material: None,
            claim_mac: None,
            location: None,
            no_admission_reserved: None,
        };
        let err = verify_claim_status_mac(&status, Some(&secret), &genesis)
            .expect_err("omitted claim_mac must fail closed for claimed/admitted states");
        assert_eq!(err.kind, PortErrorKind::Unauthorized);
    }

    // Pending without claim_mac is allowed before any claim has been recorded.
    let pending = RemoteMachineStatusV2 {
        pairing_session_id: [0x22; 16],
        status: RemoteMachinePairingState::Pending,
        expires_at: 0,
        material: None,
        claim_mac: None,
        location: None,
        no_admission_reserved: None,
    };
    verify_claim_status_mac(&pending, Some(&secret), &genesis).unwrap();
}

#[cfg(test)]
#[test]
fn discovered_pairing_profile_transport_enforces_tls_for_remote_offers() {
    use lody_ports::BackendNetworkPolicy;
    use serde_json::json;

    let build = |origin: &str, doc: serde_json::Value| {
        crate::ServerProfile::from_discovery_json(
            origin,
            &doc.to_string(),
            BackendNetworkPolicy::default(),
        )
        .expect("parse discovery doc")
    };
    let remote = "https://server-b.example";
    let loopback = "http://127.0.0.1:8080";
    let valid_remote_doc = || {
        json!({
            "schemaVersion": 1,
            "instanceId": "inst-remote",
            "controlApiUrl": "https://api.server-b.example/api",
            "authIssuerUrl": "https://auth.server-b.example",
            "siteOrigin": "https://app.server-b.example",
            "streamsSyncUrl": "wss://streams.server-b.example",
            "blobServiceUrl": "https://blob.server-b.example",
            "artifactMirrorUrl": "https://artifacts.server-b.example",
            "previewTunnelUrl": "wss://preview.server-b.example",
            "irohRelays": { "urls": ["https://relay.server-b.example"] }
        })
    };

    validate_discovered_pairing_profile_transport(remote, &build(remote, valid_remote_doc()))
        .expect("https/wss remote profile must pass");

    // Control loopback HTTP paired with plaintext LAN blob URL must fail closed.
    let mut ssrf = valid_remote_doc();
    ssrf["controlApiUrl"] = json!("http://127.0.0.1:9");
    ssrf["blobServiceUrl"] = json!("http://10.0.0.5");
    let err = validate_discovered_pairing_profile_transport(remote, &build(remote, ssrf))
        .expect_err("remote offer must reject loopback control + plaintext blob");
    assert_eq!(err.kind, PortErrorKind::InvalidInput);
    assert_eq!(err.message, "e2ee_pairing_invalid_command");

    for (field, bad_value) in [
        ("controlApiUrl", json!("http://127.0.0.1:9")),
        ("controlApiUrl", json!("http://10.0.0.5")),
        ("authIssuerUrl", json!("http://127.0.0.1:9")),
        ("authIssuerUrl", json!("http://10.0.0.5")),
        ("siteOrigin", json!("http://127.0.0.1:9")),
        ("siteOrigin", json!("http://10.0.0.5")),
        ("streamsSyncUrl", json!("http://127.0.0.1:9")),
        ("streamsSyncUrl", json!("ws://127.0.0.1:9")),
        ("streamsSyncUrl", json!("ws://10.0.0.5")),
        ("blobServiceUrl", json!("http://127.0.0.1:9")),
        ("blobServiceUrl", json!("http://10.0.0.5")),
        ("artifactMirrorUrl", json!("http://127.0.0.1:9")),
        ("artifactMirrorUrl", json!("http://10.0.0.5")),
        ("previewTunnelUrl", json!("http://127.0.0.1:9")),
        ("previewTunnelUrl", json!("ws://127.0.0.1:9")),
        ("previewTunnelUrl", json!("ws://10.0.0.5")),
        ("irohRelays", json!({ "urls": ["http://127.0.0.1:9"] })),
        ("irohRelays", json!({ "urls": ["http://10.0.0.5"] })),
    ] {
        let mut doc = valid_remote_doc();
        doc[field] = bad_value.clone();
        let err = validate_discovered_pairing_profile_transport(remote, &build(remote, doc))
            .expect_err("remote offer must reject non-TLS endpoint");
        assert_eq!(err.kind, PortErrorKind::InvalidInput, "{field}={bad_value}");
        assert_eq!(
            err.message, "e2ee_pairing_invalid_command",
            "{field}={bad_value}"
        );
    }

    let valid_loopback_doc = json!({
        "schemaVersion": 1,
        "instanceId": "inst-loopback",
        "controlApiUrl": "http://127.0.0.1:8080/api",
        "authIssuerUrl": "http://localhost:8080",
        "siteOrigin": "http://127.0.0.1:8080",
        "streamsSyncUrl": "ws://127.0.0.1:8081",
        "blobServiceUrl": "http://[::1]:8082",
        "artifactMirrorUrl": "https://artifacts.server-b.example",
        "previewTunnelUrl": "ws://localhost:8083",
        "irohRelays": { "urls": ["http://127.0.0.1:8084"] }
    });
    validate_discovered_pairing_profile_transport(loopback, &build(loopback, valid_loopback_doc))
        .expect("loopback http offer may use loopback http/ws endpoints");

    for (field, bad_value) in [
        ("blobServiceUrl", json!("http://10.0.0.5")),
        ("streamsSyncUrl", json!("ws://10.0.0.5")),
        ("irohRelays", json!({ "urls": ["http://10.0.0.5"] })),
    ] {
        let mut doc = valid_remote_doc();
        doc[field] = bad_value.clone();
        let err = validate_discovered_pairing_profile_transport(loopback, &build(loopback, doc))
            .expect_err("loopback offer must still reject non-loopback plaintext");
        assert_eq!(err.kind, PortErrorKind::InvalidInput, "{field}={bad_value}");
        assert_eq!(
            err.message, "e2ee_pairing_invalid_command",
            "{field}={bad_value}"
        );
    }
}

#[cfg(test)]
mod map_remote_pairing_error_tests {
    use super::*;

    #[test]
    fn pre_claim_timeout_maps_to_retry_same_command() {
        let mapped =
            map_remote_pairing_error(PortError::new(PortErrorKind::Timeout, "timed out"), false);
        assert_eq!(mapped.kind, PortErrorKind::Timeout);
        assert_eq!(
            mapped.message(),
            "e2ee_pairing_unavailable_retry_same_command"
        );
    }

    #[test]
    fn post_claim_timeout_advises_new_command_instead_of_retry() {
        let mapped =
            map_remote_pairing_error(PortError::new(PortErrorKind::Timeout, "timed out"), true);
        assert_eq!(mapped.kind, PortErrorKind::Timeout);
        assert_eq!(mapped.message(), "e2ee_pairing_conflict_create_new_command");
    }

    #[test]
    fn explicit_server_expiry_never_becomes_retry_or_invalid_command() {
        for (kind, claimed) in [
            (PortErrorKind::Timeout, false),
            (PortErrorKind::Timeout, true),
            (PortErrorKind::InvalidInput, false),
            (PortErrorKind::InvalidInput, true),
        ] {
            let mapped = map_remote_pairing_error(
                PortError::from_source(
                    kind,
                    "e2ee_pairing_expired_create_new_command",
                    RemotePairingExpired,
                ),
                claimed,
            );
            assert_eq!(mapped.kind, PortErrorKind::InvalidInput);
            assert_eq!(mapped.message(), "e2ee_pairing_expired_create_new_command");
            assert!(RemotePairingExpired::is_error(&mapped));
        }
    }

    #[test]
    fn preserves_specific_pairing_error_codes() {
        let claimed_other = map_remote_pairing_error(
            PortError::new(
                PortErrorKind::Conflict,
                "e2ee_pairing_claimed_by_another_machine",
            ),
            true,
        );
        assert_eq!(
            claimed_other.message(),
            "e2ee_pairing_claimed_by_another_machine"
        );
        let cancelled = map_remote_pairing_error(
            PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_pairing_cancelled_create_new_command",
            ),
            false,
        );
        assert_eq!(
            cancelled.message(),
            "e2ee_pairing_cancelled_create_new_command"
        );
    }
}

#[cfg(test)]
mod custody_prepare_tests {
    use super::super::{
        CUSTODY_SUBDIR_NAME, E2eeMachineControllerConfig, E2eeMachineLifecycleController,
        MachineKeyProtection, ServerProfile, identity_directory,
    };
    use lody_ports::{BackendNetworkPolicy, ClockPort, EpochMs, MonotonicMs, PortErrorKind};
    use std::path::PathBuf;
    use std::sync::Arc;

    struct FixedClock(u64);
    impl ClockPort for FixedClock {
        fn now_epoch_ms(&self) -> EpochMs {
            EpochMs(self.0)
        }
        fn now_monotonic_ms(&self) -> MonotonicMs {
            MonotonicMs(self.0)
        }
        fn now_iso_utc(&self) -> String {
            "2026-01-01T00:00:00Z".to_string()
        }
    }

    fn test_controller(data_dir: PathBuf) -> E2eeMachineLifecycleController {
        let origin = "http://127.0.0.1:9";
        let doc = serde_json::json!({
            "schemaVersion": 1,
            "instanceId": "inst-e2ee-test",
            "controlApiUrl": origin,
            "authIssuerUrl": origin,
            "blobServiceUrl": origin,
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string();
        let profile =
            ServerProfile::from_discovery_json(origin, &doc, BackendNetworkPolicy::default())
                .expect("test server profile");
        let cfg = E2eeMachineControllerConfig::new(
            profile,
            data_dir,
            "machine-1",
            Arc::new(FixedClock(1_000)),
        );
        E2eeMachineLifecycleController::new(cfg).expect("controller")
    }

    #[tokio::test]
    async fn open_custody_does_not_precreate_dir_and_prepare_selects_file_protection() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let ctrl = test_controller(tmp.path().to_path_buf());
        let id_dir = identity_directory(tmp.path(), "acct-1", "ws-1").expect("id dir");
        let custody_dir = id_dir.join(CUSTODY_SUBDIR_NAME);

        // B1: opening custody must leave custody directory creation to MachineCustody so first-time
        // initialization applies owner-only directory permissions / Windows DACLs.
        let _custody = ctrl
            .open_custody_for("acct-1", "ws-1")
            .expect("open custody");
        assert!(
            !custody_dir.exists(),
            "controller must not pre-create custody directory before MachineCustody initializes it"
        );

        let (_custody, protection) = ctrl
            .custody_protection_for_prepare("acct-1", "ws-1")
            .await
            .expect("first-time prepare protection");
        assert_eq!(protection, MachineKeyProtection::File);
        assert!(custody_dir.is_dir());
    }

    #[tokio::test]
    async fn prepare_propagates_legacy_os_keystore_identity_lost_before_pairing() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let ctrl = test_controller(tmp.path().to_path_buf());
        let id_dir = identity_directory(tmp.path(), "acct-1", "ws-1").expect("id dir");
        let custody_dir = id_dir.join(CUSTODY_SUBDIR_NAME);
        std::fs::create_dir_all(&custody_dir).expect("create legacy custody dir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&custody_dir, std::fs::Permissions::from_mode(0o700))
                .expect("chmod 0700");
        }
        let protection_file = custody_dir.join("protection");
        std::fs::write(&protection_file, "os-keystore").expect("write legacy protection");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&protection_file, std::fs::Permissions::from_mode(0o600))
                .expect("chmod 0600");
        }

        let err = match ctrl.custody_protection_for_prepare("acct-1", "ws-1").await {
            Ok(_) => panic!("legacy os-keystore custody must fail closed during pairing prepare"),
            Err(err) => err,
        };
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(
            err.message.contains("e2ee_identity_lost"),
            "unexpected error message: {}",
            err.message
        );
        // Existing protection marker must remain untouched (fail closed, never overwrite).
        assert_eq!(
            std::fs::read_to_string(&protection_file).expect("read protection"),
            "os-keystore"
        );
    }

    #[tokio::test]
    async fn erasure_on_removal_wipes_identity_plugins_dir() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let ctrl = test_controller(tmp.path().to_path_buf());
        let id_dir = identity_directory(tmp.path(), "acct-1", "ws-wipe").expect("id dir");
        let genesis = "a".repeat(64);
        let signing_pk = "b".repeat(64);
        let plugins_dir = id_dir
            .join("content")
            .join(&genesis)
            .join(&signing_pk)
            .join("plugins");
        std::fs::create_dir_all(&plugins_dir).expect("create plugins dir");
        std::fs::write(plugins_dir.join("catalog.json"), r#"{"v":1}"#).expect("write catalog");

        ctrl.cfg
            .wipe_fence
            .mark_pending_wipe(
                "acct-1",
                "ws-wipe",
                "member_removed",
                Some(&genesis),
                Some(&signing_pk),
                None,
                1_000,
            )
            .await
            .expect("record pending wipe");

        let wiped = ctrl
            .resume_pending_wipes()
            .await
            .expect("resume pending wipes");
        assert_eq!(wiped, vec!["ws-wipe".to_string()]);
        assert!(
            !plugins_dir.exists(),
            "identity plugins directory must be erased on workspace removal: {}",
            plugins_dir.display()
        );
    }
}

#[cfg(test)]
mod timeout_retry_tests {
    use super::{PAIRING_CLAIM_TIMEOUT_RETRIES, claim_with_timeout_retries};
    use crate::convex_client::RemotePairingExpired;
    use lody_ports::{PortError, PortErrorKind};
    use std::cell::Cell;
    use std::time::Duration;

    #[derive(Debug, PartialEq, Eq)]
    struct SyntheticClaim<'a> {
        device_id: &'a str,
        token: &'a str,
    }

    #[tokio::test]
    async fn retries_identical_claim_req_on_transient_timeout_then_succeeds() {
        let req = SyntheticClaim {
            device_id: "dev-1",
            token: "tok-1",
        };
        let calls = Cell::new(0u32);
        let result = claim_with_timeout_retries(&req, false, Duration::ZERO, |seen| {
            assert!(std::ptr::eq(seen, &req));
            let n = calls.get() + 1;
            calls.set(n);
            async move {
                if n <= 2 {
                    Err(PortError::new(PortErrorKind::Timeout, "response lost"))
                } else {
                    Ok("claimed")
                }
            }
        })
        .await
        .expect("should succeed on third attempt with same claim_req");
        assert_eq!(result, "claimed");
        assert_eq!(calls.get(), 3);
    }

    #[tokio::test]
    async fn stops_after_bounded_retries_and_does_not_retry_explicit_expiry() {
        let req = SyntheticClaim {
            device_id: "dev-1",
            token: "tok-1",
        };
        let calls = Cell::new(0u32);
        let err = claim_with_timeout_retries(&req, false, Duration::ZERO, |seen| {
            assert!(std::ptr::eq(seen, &req));
            calls.set(calls.get() + 1);
            async move { Err::<(), _>(PortError::new(PortErrorKind::Timeout, "timed out")) }
        })
        .await
        .expect_err("persistent timeout must fail after bounded retries");
        assert_eq!(calls.get(), 1 + PAIRING_CLAIM_TIMEOUT_RETRIES);
        assert_eq!(err.message(), "e2ee_pairing_unavailable_retry_same_command");

        let calls = Cell::new(0u32);
        let err = claim_with_timeout_retries(&req, true, Duration::ZERO, |seen| {
            assert!(std::ptr::eq(seen, &req));
            calls.set(calls.get() + 1);
            async move { Err::<(), _>(PortError::new(PortErrorKind::Timeout, "timed out")) }
        })
        .await
        .expect_err("post-claim persistent timeout must fail");
        assert_eq!(calls.get(), 1 + PAIRING_CLAIM_TIMEOUT_RETRIES);
        assert_eq!(err.message(), "e2ee_pairing_conflict_create_new_command");

        let calls = Cell::new(0u32);
        let err = claim_with_timeout_retries(&req, false, Duration::ZERO, |seen| {
            assert!(std::ptr::eq(seen, &req));
            calls.set(calls.get() + 1);
            async move {
                Err::<(), _>(PortError::from_source(
                    PortErrorKind::Timeout,
                    "e2ee_pairing_expired_create_new_command",
                    RemotePairingExpired,
                ))
            }
        })
        .await
        .expect_err("explicit expiry must fail immediately");
        assert_eq!(calls.get(), 1);
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
        assert_eq!(err.message(), "e2ee_pairing_expired_create_new_command");
    }
}
