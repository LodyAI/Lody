#![forbid(unsafe_code)]

use crate::cloud_link::{E2eeStreamsPayloadKind, E2eeStreamsTarget};
use crate::e2ee_machine_controller::E2eeMachineLifecycleController;
use crate::e2ee_mount_fsm::E2eeWorkspaceMountState;
use lody_core::e2ee::private_session::{FrameScope, Keyring, PrivateError};
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee::clock::random_bytes;
use loro_e2ee_core::content::{
    ContentError, ContentErrorKind, ContentPurpose, derive_content_key_v1, open_content_v1,
    parse_p384_signing_key, seal_content_v1_with_nonce, validate_snapshot_offset,
};
use zeroize::Zeroizing;

const LSCE_MAGIC: [u8; 4] = *b"LSCE";
const LSCE_VERSION: u8 = 2;
const LSCE_KIND_UPDATE_BATCH: u8 = 1;
const LSCE_KIND_SNAPSHOT: u8 = 2;
const LSCE_HEADER_BYTE_UPDATE_BATCH: u8 = 3;
const LSCE_HEADER_BYTE_SNAPSHOT: u8 = 4;
const LSCE_PREFIX_WITH_HEADER_LEN: usize = 11;

const ENVELOPE_AAD_DOMAIN: &[u8] = b"loro-streams-crdt-payload-protection/v2\0";
const ROOM_AAD_TAG: &[u8] = b"loro-repo/streams-room-aad";
const ROOM_AAD_VERSION: u8 = 1;

fn push_u32_field(out: &mut Vec<u8>, field: &[u8]) {
    let len = u32::try_from(field.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(field);
}

fn envelope_aad(sealed_hdr: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(ENVELOPE_AAD_DOMAIN.len() + sealed_hdr.len());
    out.extend_from_slice(ENVELOPE_AAD_DOMAIN);
    out.extend_from_slice(sealed_hdr);
    out
}

type RoomBinding = (u8, Vec<u8>);
type TargetMetadata = (ContentPurpose, String, Option<RoomBinding>);

fn target_metadata(
    workspace_id: &str,
    target: &E2eeStreamsTarget,
    kind: E2eeStreamsPayloadKind,
) -> PortResult<TargetMetadata> {
    match (target, kind) {
        (E2eeStreamsTarget::Meta, E2eeStreamsPayloadKind::UpdateBatch) => Ok((
            ContentPurpose::FlockUpdate,
            "meta".to_string(),
            Some((0, Vec::new())),
        )),
        (E2eeStreamsTarget::Meta, E2eeStreamsPayloadKind::Snapshot) => Ok((
            ContentPurpose::FlockSnapshot,
            "meta".to_string(),
            Some((0, Vec::new())),
        )),
        (E2eeStreamsTarget::Doc { doc_id }, E2eeStreamsPayloadKind::UpdateBatch) => Ok((
            ContentPurpose::DocUpdate,
            format!("doc:{doc_id}"),
            Some((1, doc_id.as_bytes().to_vec())),
        )),
        (E2eeStreamsTarget::Doc { doc_id }, E2eeStreamsPayloadKind::Snapshot) => Ok((
            ContentPurpose::DocSnapshot,
            format!("doc:{doc_id}"),
            Some((1, doc_id.as_bytes().to_vec())),
        )),
        (E2eeStreamsTarget::Flock { flock_doc_id }, E2eeStreamsPayloadKind::UpdateBatch) => Ok((
            ContentPurpose::FlockUpdate,
            format!("flock:{flock_doc_id}"),
            Some((2, flock_doc_id.as_bytes().to_vec())),
        )),
        (E2eeStreamsTarget::Flock { flock_doc_id }, E2eeStreamsPayloadKind::Snapshot) => Ok((
            ContentPurpose::FlockSnapshot,
            format!("flock:{flock_doc_id}"),
            Some((2, flock_doc_id.as_bytes().to_vec())),
        )),
        (E2eeStreamsTarget::Roost { session_id }, E2eeStreamsPayloadKind::UpdateBatch) => Ok((
            ContentPurpose::RoostUpdate,
            format!("roost:{workspace_id}:sh:{session_id}"),
            None,
        )),
        (E2eeStreamsTarget::Roost { .. }, E2eeStreamsPayloadKind::Snapshot) => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "encrypted roost_stream does not support snapshots",
        )),
    }
}

fn build_streams_aad(
    genesis: &[u8; 32],
    room_binding: Option<&(u8, Vec<u8>)>,
    sealed_hdr: &[u8],
) -> Vec<u8> {
    let env_aad = envelope_aad(sealed_hdr);
    let Some((kind_byte, logical_id)) = room_binding else {
        return env_aad;
    };
    let namespace = format!("lody-e2ee:{}", hex::encode(genesis));
    let mut out = Vec::with_capacity(32 + namespace.len() + logical_id.len() + env_aad.len());
    push_u32_field(&mut out, ROOM_AAD_TAG);
    push_u32_field(&mut out, &[ROOM_AAD_VERSION]);
    push_u32_field(&mut out, namespace.as_bytes());
    push_u32_field(&mut out, &[*kind_byte]);
    push_u32_field(&mut out, logical_id);
    push_u32_field(&mut out, &env_aad);
    out
}

fn encode_lsce_items(items: &[Vec<u8>]) -> PortResult<Zeroizing<Vec<u8>>> {
    if items.is_empty() || items.iter().any(Vec::is_empty) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "LSCE update_batch requires one or more non-empty items",
        ));
    }
    let total: usize = items.iter().map(|i| 4 + i.len()).sum();
    let mut out = Zeroizing::new(Vec::with_capacity(total));
    for item in items {
        let len = u32::try_from(item.len()).map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "LSCE item exceeds u32 length")
        })?;
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(item);
    }
    Ok(out)
}

fn decode_lsce_items(payload: &[u8]) -> PortResult<Vec<Vec<u8>>> {
    if payload.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "empty opened LSCE update_batch plaintext",
        ));
    }
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while cursor < payload.len() {
        if cursor + 4 > payload.len() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "truncated LSCE update_batch item length",
            ));
        }
        let len = u32::from_be_bytes([
            payload[cursor],
            payload[cursor + 1],
            payload[cursor + 2],
            payload[cursor + 3],
        ]) as usize;
        cursor += 4;
        if len == 0 || cursor + len > payload.len() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid LSCE update_batch item framing",
            ));
        }
        out.push(payload[cursor..cursor + len].to_vec());
        cursor += len;
    }
    if out.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "LSCE update_batch contained zero items",
        ));
    }
    Ok(out)
}

fn map_content_open_err(err: ContentError) -> PortError {
    match err.kind {
        ContentErrorKind::MissingProvider | ContentErrorKind::UnknownKey => {
            PortError::capability_unavailable(&err.message)
        }
        // A concurrently-admitted machine or member device may arrive over Riverrun
        // before our 1500ms ledger poll fetches its Admit record; retry with backoff
        // instead of returning Forbidden (which permanently terminates the SSE room).
        ContentErrorKind::Unauthorized => PortError::retryable(&err.message, None),
        ContentErrorKind::CryptoAuthFailed
        | ContentErrorKind::PolicyMismatch
        | ContentErrorKind::Unsupported
        | ContentErrorKind::Protocol => PortError::new(PortErrorKind::InvalidInput, err.message),
    }
}

fn private_error(error: PrivateError) -> PortError {
    match error {
        PrivateError::MissingKey | PrivateError::Unavailable => {
            PortError::retryable("private session key unavailable", None)
        }
        _ => PortError::new(PortErrorKind::Forbidden, "private session payload rejected"),
    }
}

fn reserved_private(target: &E2eeStreamsTarget) -> bool {
    match target {
        E2eeStreamsTarget::Roost { session_id } => session_id.starts_with("ps1_"),
        E2eeStreamsTarget::Doc { doc_id } => doc_id.starts_with("session-ps1_"),
        _ => false,
    }
}

fn check_private_target(target: &E2eeStreamsTarget, keys: &Keyring) -> PortResult<()> {
    if reserved_private(target) || keys.session().starts_with("ps1_") {
        return match target {
            E2eeStreamsTarget::Roost { session_id }
                if !keys.is_control() && session_id == keys.session() =>
            {
                Ok(())
            }
            E2eeStreamsTarget::Doc { doc_id }
                if keys.is_control() && doc_id.strip_prefix("session-") == Some(keys.session()) =>
            {
                Ok(())
            }
            _ => Err(private_error(PrivateError::Context)),
        };
    }
    match target {
        E2eeStreamsTarget::Roost { session_id } if session_id == keys.session() => Ok(()),
        E2eeStreamsTarget::Doc { .. } | E2eeStreamsTarget::Flock { .. } => Ok(()),
        _ => Err(private_error(PrivateError::Context)),
    }
}

impl E2eeMachineLifecycleController {
    /// Explicit private-room path. The caller binds the trusted session to its document,
    /// never from a remote frame. The ordinary workspace path performs no extra key lookup.
    pub fn seal_private_streams_payload(
        &self,
        workspace_id: &str,
        target: &E2eeStreamsTarget,
        keys: &Keyring,
        items: &[Vec<u8>],
    ) -> PortResult<Vec<u8>> {
        check_private_target(target, keys)?;
        seal_payload(self, workspace_id, target, items, Some(keys))
    }

    /// Open signed private updates/snapshots without treating a missing key as a team room.
    pub fn open_private_streams_payload(
        &self,
        workspace_id: &str,
        target: &E2eeStreamsTarget,
        keys: &Keyring,
        kind: E2eeStreamsPayloadKind,
        snapshot_offset: Option<&str>,
        wire: &[u8],
    ) -> PortResult<Vec<Vec<u8>>> {
        check_private_target(target, keys)?;
        open_payload(
            self,
            workspace_id,
            target,
            kind,
            snapshot_offset,
            wire,
            Some(keys),
        )
    }
}

#[allow(clippy::too_many_arguments)]
fn seal_lsce_update_batch_with_nonce(
    private: Option<&Keyring>,
    epoch_key: &[u8; 32],
    genesis: &[u8; 32],
    org_epoch: u32,
    workspace_id: &str,
    target: &E2eeStreamsTarget,
    device_id: &[u8; 32],
    p384_private_scalar: &[u8],
    items: &[Vec<u8>],
    nonce: &[u8; 24],
) -> PortResult<Vec<u8>> {
    let (purpose, resource, room_binding) =
        target_metadata(workspace_id, target, E2eeStreamsPayloadKind::UpdateBatch)?;
    let doc_key = Zeroizing::new(
        derive_content_key_v1(epoch_key, genesis, org_epoch, &resource, purpose)
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.message))?,
    );
    let (signing_key, _pk) = parse_p384_signing_key(p384_private_scalar)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.message))?;
    let plaintext = encode_lsce_items(items)?;
    let plaintext = if let Some(keys) = private {
        Zeroizing::new(
            keys.seal(
                FrameScope {
                    genesis,
                    epoch: org_epoch,
                    resource: &resource,
                    purpose,
                },
                epoch_key,
                &plaintext,
            )
            .map_err(private_error)?,
        )
    } else {
        plaintext
    };
    let lsce_hdr: [u8; LSCE_PREFIX_WITH_HEADER_LEN] = [
        LSCE_MAGIC[0],
        LSCE_MAGIC[1],
        LSCE_MAGIC[2],
        LSCE_MAGIC[3],
        LSCE_VERSION,
        LSCE_KIND_UPDATE_BATCH,
        0,
        1,
        0,
        0,
        LSCE_HEADER_BYTE_UPDATE_BATCH,
    ];
    let aad = build_streams_aad(genesis, room_binding.as_ref(), &lsce_hdr);
    let frame = seal_content_v1_with_nonce(
        &doc_key,
        genesis,
        org_epoch,
        &resource,
        purpose,
        None,
        device_id,
        &signing_key,
        &aad,
        &plaintext,
        nonce,
    )
    .map_err(|err| PortError::new(PortErrorKind::Internal, err.message))?;

    let mut out = Vec::with_capacity(lsce_hdr.len() + frame.len());
    out.extend_from_slice(&lsce_hdr);
    out.extend_from_slice(&frame);
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn open_lsce_envelope_with_lookup<FKey, FSigner>(
    genesis: &[u8; 32],
    workspace_id: &str,
    target: &E2eeStreamsTarget,
    kind: E2eeStreamsPayloadKind,
    snapshot_offset: Option<&str>,
    wire: &[u8],
    private: Option<&Keyring>,
    resolve_signer: FSigner,
    resolve_epoch_key: FKey,
) -> PortResult<Vec<Vec<u8>>>
where
    FSigner: Fn(u32, &[u8; 32]) -> Result<[u8; 97], ContentError>,
    FKey: Fn(u32) -> Result<Zeroizing<[u8; 32]>, ContentError>,
{
    if wire.len() < LSCE_PREFIX_WITH_HEADER_LEN || wire[..4] != LSCE_MAGIC {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "plaintext streams-crdt payload rejected on encrypted workspace",
        ));
    }
    let (expected_kind, expected_hdr_byte) = match kind {
        E2eeStreamsPayloadKind::UpdateBatch => {
            (LSCE_KIND_UPDATE_BATCH, LSCE_HEADER_BYTE_UPDATE_BATCH)
        }
        E2eeStreamsPayloadKind::Snapshot => (LSCE_KIND_SNAPSHOT, LSCE_HEADER_BYTE_SNAPSHOT),
    };
    let hdr_len = u16::from_be_bytes([wire[6], wire[7]]) as usize;
    if wire[4] != LSCE_VERSION
        || wire[5] != expected_kind
        || wire[8] != 0
        || wire[9] != 0
        || hdr_len != 1
        || wire.len() <= LSCE_PREFIX_WITH_HEADER_LEN
        || wire[10] != expected_hdr_byte
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid LSCE v2 streams payload envelope",
        ));
    }

    let (purpose, resource, room_binding) = target_metadata(workspace_id, target, kind)?;
    if kind == E2eeStreamsPayloadKind::Snapshot {
        let Some(off) = snapshot_offset else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "opening encrypted snapshot requires Stream-Snapshot-Offset",
            ));
        };
        validate_snapshot_offset(off, true).map_err(map_content_open_err)?;
    }

    let sealed_hdr = &wire[..LSCE_PREFIX_WITH_HEADER_LEN];
    let frame = &wire[LSCE_PREFIX_WITH_HEADER_LEN..];
    let aad = build_streams_aad(genesis, room_binding.as_ref(), sealed_hdr);

    let mut private_epoch = None;
    let (plaintext, meta) = open_content_v1(
        frame,
        genesis,
        &resource,
        purpose,
        if kind == E2eeStreamsPayloadKind::Snapshot {
            snapshot_offset
        } else {
            None
        },
        &aad,
        resolve_signer,
        |epoch| {
            let epoch_key = resolve_epoch_key(epoch)?;
            let doc = derive_content_key_v1(&epoch_key, genesis, epoch, &resource, purpose)?;
            if private.is_some() {
                private_epoch = Some(epoch_key);
            }
            Ok(doc)
        },
    )
    .map_err(map_content_open_err)?;

    if let Some(keys) = private {
        let epoch_key = private_epoch.ok_or_else(|| private_error(PrivateError::MissingKey))?;
        let batch = keys
            .open(
                FrameScope {
                    genesis,
                    epoch: meta.epoch,
                    resource: &resource,
                    purpose,
                },
                &epoch_key,
                &plaintext,
            )
            .map_err(private_error)?;
        return match kind {
            E2eeStreamsPayloadKind::Snapshot => Ok(vec![batch.to_vec()]),
            E2eeStreamsPayloadKind::UpdateBatch => decode_lsce_items(&batch),
        };
    }
    match kind {
        E2eeStreamsPayloadKind::Snapshot => Ok(vec![plaintext]),
        E2eeStreamsPayloadKind::UpdateBatch => decode_lsce_items(&plaintext),
    }
}

pub(super) fn seal_streams_payload_for_controller(
    controller: &E2eeMachineLifecycleController,
    workspace_id: &str,
    target: &E2eeStreamsTarget,
    items: &[Vec<u8>],
) -> PortResult<Vec<u8>> {
    if reserved_private(target) {
        let rooms = controller.private_room(workspace_id, target)?;
        return controller.seal_private_streams_payload(
            workspace_id,
            target,
            rooms.keys(target),
            items,
        );
    }
    seal_payload(controller, workspace_id, target, items, None)
}

fn seal_payload(
    controller: &E2eeMachineLifecycleController,
    workspace_id: &str,
    target: &E2eeStreamsTarget,
    items: &[Vec<u8>],
    private: Option<&Keyring>,
) -> PortResult<Vec<u8>> {
    let snap = controller
        .verified_ledger_snapshot_sync(workspace_id)?
        .ok_or_else(|| {
            PortError::capability_unavailable(&format!(
                "e2ee workspace '{workspace_id}' is not active"
            ))
        })?;
    let active_epoch = match snap.mount_state {
        E2eeWorkspaceMountState::Unlocked {
            active_epoch,
            sealing_held: false,
            ..
        } => active_epoch,
        _ => {
            return Err(PortError::capability_unavailable(&format!(
                "e2ee workspace '{workspace_id}' writes are held"
            )));
        }
    };
    let local_device_id = snap.device_id.ok_or_else(|| {
        PortError::new(
            PortErrorKind::Forbidden,
            "e2ee workspace missing local device id",
        )
    })?;
    let genesis = snap.ledger.genesis;
    let epoch_key = controller
        .workspace_epoch_key(workspace_id, active_epoch)?
        .ok_or_else(|| {
            PortError::capability_unavailable(&format!(
                "missing epoch key {active_epoch} for workspace '{workspace_id}'"
            ))
        })?;
    let scalar = controller
        .p384_private_scalar(workspace_id)?
        .ok_or_else(|| {
            PortError::capability_unavailable(&format!(
                "missing local signing key for workspace '{workspace_id}'"
            ))
        })?;
    let nonce = *random_bytes::<24>().map_err(|e| {
        PortError::new(PortErrorKind::Unavailable, format!("OS CSPRNG failed: {e}"))
    })?;
    if let Some(keys) = private {
        let view = snap
            .ledger_view
            .as_ref()
            .ok_or_else(|| private_error(PrivateError::Unavailable))?;
        if !view.content_permissions(&local_device_id).0 {
            return Err(private_error(PrivateError::Unauthorized));
        }
        keys.authorize_author(view, &local_device_id)
            .map_err(private_error)?;
    }
    seal_lsce_update_batch_with_nonce(
        private,
        &epoch_key,
        &genesis,
        active_epoch,
        workspace_id,
        target,
        &local_device_id,
        &*scalar,
        items,
        &nonce,
    )
}

pub(super) fn open_streams_payload_for_controller(
    controller: &E2eeMachineLifecycleController,
    workspace_id: &str,
    target: &E2eeStreamsTarget,
    kind: E2eeStreamsPayloadKind,
    snapshot_offset: Option<&str>,
    wire: &[u8],
) -> PortResult<Vec<Vec<u8>>> {
    if reserved_private(target) {
        let rooms = controller.private_room(workspace_id, target)?;
        return controller.open_private_streams_payload(
            workspace_id,
            target,
            rooms.keys(target),
            kind,
            snapshot_offset,
            wire,
        );
    }
    open_payload(
        controller,
        workspace_id,
        target,
        kind,
        snapshot_offset,
        wire,
        None,
    )
}

fn open_payload(
    controller: &E2eeMachineLifecycleController,
    workspace_id: &str,
    target: &E2eeStreamsTarget,
    kind: E2eeStreamsPayloadKind,
    snapshot_offset: Option<&str>,
    wire: &[u8],
    private: Option<&Keyring>,
) -> PortResult<Vec<Vec<u8>>> {
    let snap = controller
        .verified_ledger_snapshot_sync(workspace_id)?
        .ok_or_else(|| {
            PortError::capability_unavailable(&format!(
                "e2ee workspace '{workspace_id}' is not active"
            ))
        })?;
    if !snap.mount_state.allows_sync_pulls() {
        return Err(PortError::capability_unavailable(&format!(
            "e2ee workspace '{workspace_id}' remote pulls are held"
        )));
    }
    let genesis = snap.ledger.genesis;
    let ledger = &snap.ledger;
    open_lsce_envelope_with_lookup(
        &genesis,
        workspace_id,
        target,
        kind,
        snapshot_offset,
        wire,
        private,
        |_epoch, signer_device_id| {
            if let Some(keys) = private {
                let deny = || ContentError {
                    kind: ContentErrorKind::Unauthorized,
                    message: "unauthorized private author".to_string(),
                };
                let view = snap.ledger_view.as_ref().ok_or_else(deny)?;
                if kind == E2eeStreamsPayloadKind::Snapshot
                    && !view.content_permissions(signer_device_id).0
                {
                    return Err(deny());
                }
                keys.authorize_author(view, signer_device_id)
                    .map_err(|_| deny())?;
            }
            let signing_pk = snap
                .ledger_view
                .as_ref()
                .and_then(|view| view.historical_device_signing_key(signer_device_id))
                .or_else(|| {
                    ledger
                        .devices
                        .get(signer_device_id)
                        .map(|dev| dev.key_bundle.signing_public_key())
                })
                .ok_or_else(|| ContentError {
                    kind: ContentErrorKind::Unauthorized,
                    message: "unknown signer device".to_string(),
                })?;
            <[u8; 97]>::try_from(signing_pk).map_err(|_| ContentError {
                kind: ContentErrorKind::CryptoAuthFailed,
                message: "invalid signer public key length".to_string(),
            })
        },
        |epoch| {
            controller
                .workspace_epoch_key(workspace_id, epoch)
                .map_err(|err| ContentError {
                    kind: ContentErrorKind::UnknownKey,
                    message: format!("epoch key lookup failed: {err}"),
                })?
                .ok_or_else(|| ContentError {
                    kind: ContentErrorKind::UnknownKey,
                    message: format!("missing workspace epoch key {epoch}"),
                })
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn decode_hex(raw: &str) -> Vec<u8> {
        hex::decode(raw).expect("valid hex")
    }

    #[test]
    fn roost_lsce_envelope_matches_fixed_vector_for_open_and_seal() {
        let vector: Value = serde_json::from_str(include_str!(
            "../../../../../packages/e2ee-core/test/content-v1-vector.json"
        ))
        .expect("parse content-v1-vector.json");

        let params = &vector["params"];
        let roost = &vector["roost"];
        let genesis: [u8; 32] = decode_hex(params["genesis"].as_str().unwrap())
            .try_into()
            .unwrap();
        let epoch_key: [u8; 32] = decode_hex(params["epochKey"].as_str().unwrap())
            .try_into()
            .unwrap();
        let org_epoch = u32::try_from(params["orgEpoch"].as_u64().unwrap()).unwrap();
        let owner_device_id: [u8; 32] = decode_hex(params["ownerDeviceId"].as_str().unwrap())
            .try_into()
            .unwrap();
        let owner_pk: [u8; 97] = decode_hex(params["ownerSigningPublicKey"].as_str().unwrap())
            .try_into()
            .unwrap();

        let expected_items: Vec<Vec<u8>> = roost["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| decode_hex(v.as_str().unwrap()))
            .collect();
        let vector_envelope = decode_hex(roost["lsceEnvelope"].as_str().unwrap());
        let nonce: [u8; 24] = decode_hex(roost["nonce"].as_str().unwrap())
            .try_into()
            .unwrap();
        let target = E2eeStreamsTarget::Roost {
            session_id: "sess-01".to_string(),
        };

        // 1. Open the fixed TS/Python vector envelope byte-for-byte.
        let opened = open_lsce_envelope_with_lookup(
            &genesis,
            "ws_01JTEST",
            &target,
            E2eeStreamsPayloadKind::UpdateBatch,
            None,
            &vector_envelope,
            None,
            |_epoch, dev_id| {
                assert_eq!(dev_id, &owner_device_id);
                Ok(owner_pk)
            },
            |epoch| {
                assert_eq!(epoch, org_epoch);
                Ok(Zeroizing::new(epoch_key))
            },
        )
        .expect("open fixed roost.lsceEnvelope vector");
        assert_eq!(opened, expected_items);

        // 2. Tampering with the envelope must fail open.
        let mut tampered = vector_envelope.clone();
        tampered[LSCE_PREFIX_WITH_HEADER_LEN + 40] ^= 0x01;
        assert!(
            open_lsce_envelope_with_lookup(
                &genesis,
                "ws_01JTEST",
                &target,
                E2eeStreamsPayloadKind::UpdateBatch,
                None,
                &tampered,
                None,
                |_epoch, _| Ok(owner_pk),
                |_epoch| Ok(Zeroizing::new(epoch_key)),
            )
            .is_err(),
            "tampered roost.lsceEnvelope must be rejected"
        );

        // 3. Seal the vector items with the vector nonce and verify every deterministic byte
        //    (LSCE prefix + content header + nonce + AEAD ciphertext & tag) matches
        //    roost.lsceEnvelope byte-for-byte, and round-trip open succeeds.
        let test_scalar = [0x11u8; 48];
        let (_test_sk, test_pk) = parse_p384_signing_key(&test_scalar).expect("test P-384 key");
        let sealed = seal_lsce_update_batch_with_nonce(
            None,
            &epoch_key,
            &genesis,
            org_epoch,
            "ws_01JTEST",
            &target,
            &owner_device_id,
            &test_scalar,
            &expected_items,
            &nonce,
        )
        .expect("seal roost.lsceEnvelope");
        assert_eq!(sealed.len(), vector_envelope.len());
        let sig_start = vector_envelope.len() - 96;
        assert_eq!(
            &sealed[..sig_start],
            &vector_envelope[..sig_start],
            "sealed LSCE prefix + header + nonce + ciphertext+tag must match fixed vector byte-for-byte"
        );
        let round_trip = open_lsce_envelope_with_lookup(
            &genesis,
            "ws_01JTEST",
            &target,
            E2eeStreamsPayloadKind::UpdateBatch,
            None,
            &sealed,
            None,
            |_epoch, dev_id| {
                assert_eq!(dev_id, &owner_device_id);
                Ok(test_pk)
            },
            |epoch| {
                assert_eq!(epoch, org_epoch);
                Ok(Zeroizing::new(epoch_key))
            },
        )
        .expect("open sealed roost.lsceEnvelope");
        assert_eq!(round_trip, expected_items);
    }
}
