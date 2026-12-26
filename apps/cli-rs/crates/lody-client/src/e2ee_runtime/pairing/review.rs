//! Verify a pending account request before choosing the review flow or showing a safety number.
use super::{
    AccountPairingStatus, GroupId, PairingDirection, PairingKeys, PairingRequestV2, PortError,
    PortErrorKind, PortResult, ProtocolProfile, format_safety_number_from_bytes,
};
use loro_e2ee::dto::AccountPairingRequestRecord;
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::decode_device_evidence_key_bundle;
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    check_pairing_request_lifetime, verify_pairing_request_bytes_and_tag,
};

fn authenticated_pairing_request(
    keys: &PairingKeys,
    summary: &AccountPairingRequestRecord,
) -> PortResult<PairingRequestV2> {
    let req_bytes = hex::decode(&summary.request_hex)
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "invalid pairing requestHex"))?;
    let req_tag = hex::decode(&summary.request_tag_hex)
        .map_err(|_| PortError::new(PortErrorKind::Forbidden, "invalid pairing requestTagHex"))?;
    let (req, _) =
        verify_pairing_request_bytes_and_tag(keys, &req_bytes, &req_tag).map_err(|_| {
            PortError::new(
                PortErrorKind::Forbidden,
                "pairing request authentication tag mismatch",
            )
        })?;
    Ok(req)
}

pub(super) fn is_shown_by_new_device(
    keys: &PairingKeys,
    record: &AccountPairingRequestRecord,
    account: &str,
    expected_genesis: Option<GroupId>,
    now_ms: u64,
) -> bool {
    let Ok(request) = authenticated_pairing_request(keys, record) else {
        return false;
    };
    record.summary.status == AccountPairingStatus::Pending
        && request.direction == PairingDirection::RequesterShows
        && request.account == account
        && request.lookup_id == keys.lookup_id
        && check_pairing_request_lifetime(request.expires_at, now_ms).is_ok()
        && expected_genesis.is_none_or(|gid| request.rows.iter().any(|row| row.genesis == gid))
        && request
            .rows
            .iter()
            .all(|row| decode_device_evidence_key_bundle(&row.possession_evidence).is_ok())
}

pub(super) fn verify_approver_request_summary(
    keys: &PairingKeys,
    summary: &AccountPairingRequestRecord,
) -> PortResult<Option<String>> {
    let req = authenticated_pairing_request(keys, summary)?;
    Ok(req
        .rows
        .first()
        .and_then(|row| decode_device_evidence_key_bundle(&row.possession_evidence).ok())
        .map(|kb| format_safety_number_from_bytes(&kb.device_id(&ProtocolProfile::LODY_V1))))
}
