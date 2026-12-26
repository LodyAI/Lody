//! Desktop full-mode account pairing (`formats-v1.md` §17.1–§17.2) matching
//! `packages/platform/src/e2ee-account-pairing.ts`.
//! Secrets and pending requester keys stay in memory only (cleared on logout/switch);
//! installed workspaces seal custody into `e2ee.sqlite3` via host KEK.

use super::LoroE2eeRuntimeEngine;
use super::desktop_lifecycle::AccountResolution;
use super::pins::VerifiedPinProof;
use super::recovery::{fetch_and_verify_ledger_from_cloud, try_install_custody_from_mailbox};
use crate::e2ee::{ClientE2eeEngine, E2eeCloudRpcPort};
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::util::{decode_hex_32, optional_str, random_bytes, require_str};
use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::clock::OsCryptoRng;
use loro_e2ee::dto::{
    AccountPairingDeliveryDto, AccountPairingDirection, AccountPairingInvitationDto,
    AccountPairingPublishRequest, AccountPairingRequestRecord, AccountPairingStatus,
    AccountPairingSubmitRequest, AccountPairingWorkspaceDto,
};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    DeviceEvidenceFields, decode_device_evidence_key_bundle, sign_device_evidence_with_rnd,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, KeyBundle, LedgerView, Operation, RecordBody, decode_record, hash_record_bytes,
    sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::{
    AdmissionDeviceKind, PAIRING_REQUEST_MAX_LIFETIME_MS, PairingApprovalRowV2, PairingApprovalV2,
    PairingDirection, PairingError, PairingKeys, PairingRequestRowV2, PairingRequestV2,
    check_pairing_request_lifetime, decode_and_verify_device_evidence, derive_pairing_keys,
    encode_pairing_approval, encode_pairing_request, encode_pairing_secret, format_pairing_string,
    pairing_approval_tag, pairing_request_digest, pairing_request_tag, parse_pairing_string,
    verify_pairing_approval_bytes_and_tag, verify_pairing_request_bytes_and_tag,
};
use loro_e2ee::loro_e2ee_core::{GroupId, ProtocolProfile};
use loro_e2ee::{BackendError, CustodyContainer, E2eeBackend, RotationKind};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use zeroize::Zeroizing;

#[derive(Clone)]
struct WsHint {
    id: String,
    name: String,
    genesis: String,
}

#[derive(Clone)]
struct PendingWs {
    hint: WsHint,
    gid: GroupId,
    secrets: NodeDeviceSecrets,
    device_id: [u8; 32],
    cred: Zeroizing<[u8; 32]>,
}

#[derive(Clone)]
struct ActiveRequest {
    lookup_id: String,
    direction: PairingDirection,
    secret: Option<Zeroizing<[u8; 16]>>,
    request_bytes: Vec<u8>,
    request_tag_hex: String,
    request_digest: [u8; 32],
    device_name: String,
    expires_at: u64,
    workspaces: Vec<PendingWs>,
    joined: BTreeSet<String>,
    approved_geneses: BTreeSet<String>,
    coverage_seen: bool,
    terminal: Option<&'static str>,
}

struct Committed {
    ws_id: String,
    gid: GroupId,
    record: Vec<u8>,
    hash: [u8; 32],
    approver: [u8; 32],
    delivery: Option<(String, String)>,
    cred_hex: Zeroizing<String>,
}

enum AdmitWsError {
    Tampered(&'static str),
    Workspace { code: &'static str, detail: String },
}

#[derive(Default)]
pub(super) struct DesktopAccountPairingState {
    account_id: Option<String>,
    hints: BTreeMap<String, WsHint>,
    active: Option<ActiveRequest>,
    settled: BTreeMap<String, &'static str>,
    verified: BTreeMap<String, (AccountPairingRequestRecord, u64)>,
    completed: BTreeMap<String, (String, Vec<String>, u64, Value)>,
}

impl DesktopAccountPairingState {
    pub(super) fn clear(&mut self) {
        *self = Self::default();
    }

    fn ensure_account(&mut self, acct: &str) {
        if self.account_id.as_deref() != Some(acct) {
            self.clear();
            self.account_id = Some(acct.to_string());
        }
    }

    fn merge_hints(&mut self, incoming: &[WsHint]) -> PortResult<()> {
        for h in incoming {
            if let Some(prev) = self.hints.get(&h.id) {
                if prev.genesis != h.genesis {
                    return Err(err(PortErrorKind::Forbidden, "pairing-tampered"));
                }
            } else {
                self.hints.insert(h.id.clone(), h.clone());
            }
        }
        Ok(())
    }

    fn expire_if_stale(&mut self, now_ms: u64) {
        let done = self
            .active
            .as_mut()
            .filter(|c| c.terminal.is_none() && (now_ms >= c.expires_at || c.secret.is_none()))
            .map(|c| {
                let all = !c.workspaces.is_empty()
                    && c.workspaces.iter().all(|w| c.joined.contains(&w.hint.id));
                let term = if all { "approved" } else { "expired" };
                c.terminal = Some(term);
                c.secret = None;
                (c.lookup_id.clone(), term)
            });
        if let Some((lid, term)) = done {
            self.settled.insert(lid, term);
        }
    }

    fn commit_poll(&mut self, acct: &str, updated: ActiveRequest) -> Value {
        if self.account_id.as_deref() != Some(acct) {
            return Value::Null;
        }
        if self
            .active
            .as_ref()
            .is_some_and(|cur| cur.lookup_id == updated.lookup_id && cur.terminal.is_none())
        {
            if let Some(term) = updated.terminal {
                self.settled.insert(updated.lookup_id.clone(), term);
            }
            let out = state_json(&updated);
            self.active = Some(updated);
            return out;
        }
        self.active.as_ref().map(state_json).unwrap_or(Value::Null)
    }
}

fn err(kind: PortErrorKind, code: &str) -> PortError {
    PortError::new(kind, format!("e2ee_{code}"))
}
fn err_inv() -> PortError {
    err(PortErrorKind::InvalidInput, "invalid-input")
}
fn err_settled(term: &str) -> PortError {
    let code = if term == "expired" {
        "pairing-expired"
    } else {
        "pairing-used"
    };
    err(PortErrorKind::Conflict, code)
}

fn is_pairing_used_err(e: &BackendError) -> bool {
    let msg = e.to_string();
    msg.contains("pairing_used") || msg.contains("pairing-used")
}

fn map_backend_err(e: BackendError) -> PortError {
    if is_pairing_used_err(&e) {
        return err(PortErrorKind::Conflict, "pairing-used");
    }
    let msg = e.to_string();
    if msg.contains("pairing_expired") || msg.contains("pairing-expired") {
        return err(PortErrorKind::Conflict, "pairing-expired");
    }
    if msg.contains("pairing_tampered") {
        return err(PortErrorKind::Forbidden, "pairing-tampered");
    }
    if msg.contains("pairing_rate_limited") || matches!(e, BackendError::RateLimited) {
        return err(PortErrorKind::Unavailable, "pairing-rate-limited");
    }
    if matches!(e, BackendError::Unauthorized(_)) {
        return err(PortErrorKind::Unauthorized, "unauthorized");
    }
    err(PortErrorKind::Unavailable, "pairing-unavailable")
}

fn parse_hint_item(item: &Value) -> Option<WsHint> {
    let id = item.get("workspaceId")?.as_str()?.trim();
    let gh = item.get("genesisHash")?.as_str()?.trim();
    if id.is_empty() || gh.len() != 64 || !gh.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    Some(WsHint {
        id: id.into(),
        name: name.unwrap_or(id).into(),
        genesis: gh.to_ascii_lowercase(),
    })
}

fn parse_hints(payload: &Value) -> Vec<WsHint> {
    let mut out: Vec<WsHint> = payload
        .get("hints")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(parse_hint_item)
        .collect();
    for k in ["workspace", "primaryWorkspace"] {
        if let Some(h) = payload.get(k).and_then(parse_hint_item) {
            out.push(h);
        }
    }
    out
}

fn device_name(payload: &Value) -> String {
    let raw = optional_str(payload, "deviceName")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Lody Desktop");
    raw.chars().take(128).collect()
}

fn state_json(a: &ActiveRequest) -> Value {
    let status = match a.terminal {
        Some("approved") => "joined",
        Some("declined") => "declined",
        Some(_) => "expired",
        None => "waiting",
    };
    let pairing_string = if status == "waiting"
        && a.direction == PairingDirection::RequesterShows
        && let Some(ref s) = a.secret
    {
        Value::String(format_pairing_string(&encode_pairing_secret(s)))
    } else {
        Value::Null
    };
    let workspaces: Vec<Value> = a
        .workspaces
        .iter()
        .map(|w| {
            let joined = a.joined.contains(&w.hint.id);
            let approval = if joined || a.approved_geneses.contains(&w.hint.genesis) {
                "approved"
            } else if a.coverage_seen {
                "omitted"
            } else {
                "waiting"
            };
            json!({
                "workspaceId": w.hint.id,
                "name": w.hint.name,
                "state": if joined { "joined" } else { "pending" },
                "approval": approval,
            })
        })
        .collect();
    json!({
        "lookupId": a.lookup_id,
        "direction": a.direction.as_str(),
        "pairingString": pairing_string,
        "expiresAt": a.expires_at,
        "status": status,
        "workspaces": workspaces,
    })
}

fn find_signer(records: &[Vec<u8>], target_hash: &[u8; 32]) -> Option<[u8; 32]> {
    let p = ProtocolProfile::LODY_V1;
    records.iter().find_map(|raw| {
        (hash_record_bytes(raw, &p).ok().as_ref() == Some(target_hash))
            .then(|| decode_record(raw, &p).ok())
            .flatten()
            .and_then(|d| match d.body {
                RecordBody::Ordinary { signer, .. } => Some(signer),
                RecordBody::Genesis { .. } => None,
            })
    })
}

fn find_personal_admission(
    records: &[Vec<u8>],
    view: &LedgerView,
    target_id: &[u8; 32],
) -> Option<(Vec<u8>, [u8; 32], [u8; 32])> {
    let p = ProtocolProfile::LODY_V1;
    records.iter().find_map(|raw| {
        let RecordBody::Ordinary {
            signer,
            operation:
                Operation::AdmitDevice {
                    kind: DeviceKind::Personal,
                    key_bundle,
                    ..
                },
            ..
        } = decode_record(raw, &p).ok()?.body
        else {
            return None;
        };
        if &key_bundle.device_id(&p) != target_id {
            return None;
        }
        let h = hash_record_bytes(raw, &p).ok()?;
        view.has_verified_record_hash(&h)
            .then(|| (raw.clone(), h, signer))
    })
}

fn build_requester_row(
    hint: WsHint,
    gid: GroupId,
    member_id: [u8; 16],
) -> PortResult<(PairingRequestRowV2, PendingWs)> {
    let p = ProtocolProfile::LODY_V1;
    let crypto_err = || PortError::new(PortErrorKind::Internal, "e2ee_crypto-failed");
    let secrets = NodeDeviceSecrets {
        transport_seed: *Zeroizing::new(random_bytes::<32>()?),
        encryption_seed: *Zeroizing::new(random_bytes::<32>()?),
        signature_seed: *Zeroizing::new(random_bytes::<32>()?),
    };
    let id = secrets.derive_identity(&p).map_err(|_| crypto_err())?;
    let key_bundle = KeyBundle::from_parts(
        &id.control_public_key,
        &id.signing_public_key,
        &id.encryption_public_key,
        &id.transport_public_key,
    )
    .map_err(|_| crypto_err())?;
    let cred = Zeroizing::new(random_bytes::<32>()?);
    let credential_hash: [u8; 32] = Sha256::digest(*cred).into();
    let fields = DeviceEvidenceFields {
        genesis: gid,
        target_membership_id: member_id,
        kind: DeviceKind::Personal,
        key_bundle,
        machine_id: None,
    };
    let (possession_evidence, _) =
        sign_device_evidence_with_rnd(&secrets.signature_seed, &fields, &random_bytes::<32>()?, &p)
            .map_err(|_| crypto_err())?;
    Ok((
        PairingRequestRowV2 {
            genesis: gid,
            possession_evidence,
            credential_hash,
        },
        PendingWs {
            hint,
            gid,
            secrets,
            device_id: id.device_id,
            cred,
        },
    ))
}

fn parse_keys_from_payload(payload: &Value) -> PortResult<(PairingKeys, String)> {
    let code = require_str(payload, "pairingString").map_err(|_| err_inv())?;
    let secret = parse_pairing_string(code).map_err(|_| err_inv())?;
    let keys = derive_pairing_keys(secret.as_bytes());
    let lid = hex::encode(keys.lookup_id);
    Ok((keys, lid))
}

fn verify_personal_pairing_row_evidence(
    row: &PairingRequestRowV2,
    expected_gid: GroupId,
) -> Result<([u8; 16], [u8; 32], KeyBundle), &'static str> {
    let (proof, digest) = decode_and_verify_device_evidence(&row.possession_evidence)
        .map_err(|_| "invalid possession evidence")?;
    if proof.kind != AdmissionDeviceKind::Personal
        || proof.genesis != expected_gid
        || proof.machine_id.is_some()
    {
        return Err("invalid possession evidence fields");
    }
    let bundle = KeyBundle::from_parts(
        &proof.key_bundle.control_public_key,
        &proof.key_bundle.signing_public_key,
        &proof.key_bundle.encryption_public_key,
        &proof.key_bundle.transport_public_key,
    )
    .map_err(|_| "invalid key bundle")?;
    Ok((proof.target_membership_id, digest, bundle))
}

impl LoroE2eeRuntimeEngine {
    async fn require_pairing_account(&self) -> PortResult<String> {
        match self.resolve_account().await {
            AccountResolution::Confirmed(a) | AccountResolution::OfflineCached(a) => Ok(a),
            _ => Err(err(PortErrorKind::Unauthorized, "account_unavailable")),
        }
    }

    async fn personal_custody_member_id(
        &self,
        gid: GroupId,
        acct: &str,
    ) -> PortResult<Option<[u8; 16]>> {
        let Some(s) = self
            .store
            .load(&self.custody_scope(gid))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        else {
            return Ok(None);
        };
        if s.custody_blob.is_empty() || s.safety_flags.effective_wipe_reason().is_some() {
            return Ok(None);
        }
        let Ok(c) = CustodyContainer::decode(&s.custody_blob) else {
            return Ok(None);
        };
        if c.wiped || c.user_id != Self::account_user_id_bytes(acct) {
            return Ok(None);
        }
        Ok(Some(c.member_id))
    }

    async fn has_personal_custody(&self, gid: GroupId, acct: &str) -> PortResult<bool> {
        Ok(self.personal_custody_member_id(gid, acct).await?.is_some())
    }

    async fn submit_active(&self, a: &ActiveRequest) -> PortResult<()> {
        let first = a.workspaces.first().ok_or_else(err_inv)?;
        let req = AccountPairingSubmitRequest {
            lookup_id: a.lookup_id.clone(),
            request_hex: hex::encode(&a.request_bytes),
            request_tag_hex: a.request_tag_hex.clone(),
            direction: match a.direction {
                PairingDirection::RequesterShows => AccountPairingDirection::RequesterShows,
                PairingDirection::ApproverShows => AccountPairingDirection::ApproverShows,
            },
            device_name: a.device_name.clone(),
            expires_at: a.expires_at,
            workspaces: a
                .workspaces
                .iter()
                .map(|w| AccountPairingWorkspaceDto {
                    workspace_id: w.hint.id.clone(),
                    genesis_hash: w.hint.genesis.clone(),
                })
                .collect(),
        };
        let ws = WorkspaceId(first.hint.id.clone());
        if let Err(e) = self.control_adapter(&ws).pairing_submit(req).await {
            if is_pairing_used_err(&e) {
                let mut st = self.desktop_account_pairing.write();
                st.settled.insert(a.lookup_id.clone(), "cancelled");
                if let Some(ref mut cur) = st.active
                    && cur.lookup_id == a.lookup_id
                {
                    cur.terminal = Some("cancelled");
                    cur.secret = None;
                }
            }
            return Err(map_backend_err(e));
        }
        Ok(())
    }

    pub(super) async fn handle_desktop_request_account_pairing(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let acct = self.require_pairing_account().await?;
        let now = self.clock.now_epoch_ms().as_u64();
        let code_opt = payload.get("pairingString").and_then(Value::as_str);
        if payload
            .get("pairingString")
            .is_some_and(|v| !v.is_null() && !v.is_string())
        {
            return Err(err_inv());
        }
        let exp_opt = payload.get("expiresAt").and_then(Value::as_u64);
        if exp_opt.is_some_and(|e| e <= now || e > now + PAIRING_REQUEST_MAX_LIFETIME_MS) {
            return Err(err(PortErrorKind::Conflict, "pairing-expired"));
        }
        let preserve = payload
            .get("preserveExisting")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let target_ws = optional_str(payload, "workspaceId").or_else(|| {
            payload
                .get("workspace")
                .and_then(|w| w.get("workspaceId"))
                .and_then(Value::as_str)
        });
        let incoming = parse_hints(payload);

        let reuse = {
            let mut st = self.desktop_account_pairing.write();
            st.ensure_account(&acct);
            st.merge_hints(&incoming)?;
            st.expire_if_stale(now);
            if let Some(ref cur) = st.active
                && cur.terminal.is_none()
            {
                let same = match code_opt {
                    None => true,
                    Some(c) => {
                        let s = parse_pairing_string(c).map_err(|_| err_inv())?;
                        hex::encode(derive_pairing_keys(s.as_bytes()).lookup_id) == cur.lookup_id
                    }
                };
                if same {
                    if exp_opt.is_some_and(|e| cur.expires_at != e) {
                        let code = if preserve {
                            "pairing-elsewhere"
                        } else {
                            "pairing-tampered"
                        };
                        return Err(err(PortErrorKind::Conflict, code));
                    }
                    Some(cur.clone())
                } else if preserve {
                    return Err(err(PortErrorKind::Conflict, "pairing-elsewhere"));
                } else {
                    let old_id = cur.lookup_id.clone();
                    st.settled.insert(old_id, "cancelled");
                    st.active = None;
                    None
                }
            } else {
                None
            }
        };
        if let Some(existing) = reuse {
            self.submit_active(&existing).await?;
            return Ok(state_json(&existing));
        }

        let (secret, direction) = match code_opt {
            None => (
                Zeroizing::new(random_bytes::<16>()?),
                PairingDirection::RequesterShows,
            ),
            Some(c) => (
                Zeroizing::new(*parse_pairing_string(c).map_err(|_| err_inv())?.as_bytes()),
                PairingDirection::ApproverShows,
            ),
        };
        let keys = derive_pairing_keys(&secret);
        let lookup_id = hex::encode(keys.lookup_id);
        let candidates: Vec<WsHint> = {
            let st = self.desktop_account_pairing.read();
            if let Some(&t) = st.settled.get(&lookup_id) {
                return Err(err_settled(t));
            }
            let all = if !incoming.is_empty() {
                incoming
            } else {
                st.hints.values().cloned().collect()
            };
            match target_ws {
                Some(id) => all.into_iter().filter(|w| w.id == id).collect(),
                None => all,
            }
        };
        if candidates.is_empty() {
            return Err(err_inv());
        }

        let cloud = self.require_cloud_rpc()?;
        let user_bytes = Self::account_user_id_bytes(&acct);
        let (mut rows, mut pending, mut seen) = (Vec::new(), Vec::new(), BTreeSet::new());
        let mut fetch_failed = false;
        for hint in candidates {
            let Ok(gid) = decode_hex_32(&hint.genesis, "genesisHash") else {
                continue;
            };
            if !seen.insert(gid)
                || (target_ws.is_none() && self.has_personal_custody(gid, &acct).await?)
            {
                continue;
            }
            let Ok((_, view)) =
                fetch_and_verify_ledger_from_cloud(self, &cloud, &hint.id, gid).await
            else {
                fetch_failed = true;
                continue;
            };
            let Some((&mid, _)) = view
                .inspect_state()
                .members
                .iter()
                .find(|(_, m)| m.user_id == user_bytes)
            else {
                continue;
            };
            let (row, ws_entry) = build_requester_row(hint, gid, mid)?;
            rows.push(row);
            pending.push(ws_entry);
        }
        if rows.is_empty() {
            return Err(if fetch_failed {
                err(PortErrorKind::Unavailable, "pairing-unavailable")
            } else {
                err_inv()
            });
        }

        let expires_at = exp_opt.unwrap_or(now + PAIRING_REQUEST_MAX_LIFETIME_MS);
        let dname = device_name(payload);
        let req_v2 = PairingRequestV2 {
            account: acct.clone(),
            lookup_id: keys.lookup_id,
            direction,
            device_name: dname.clone(),
            expires_at,
            rows,
        };
        let active = ActiveRequest {
            lookup_id,
            direction,
            secret: Some(secret),
            request_bytes: encode_pairing_request(&req_v2).map_err(|_| err_inv())?,
            request_tag_hex: hex::encode(
                pairing_request_tag(&keys, &req_v2).map_err(|_| err_inv())?,
            ),
            request_digest: pairing_request_digest(&req_v2).map_err(|_| err_inv())?,
            device_name: dname,
            expires_at,
            workspaces: pending,
            joined: BTreeSet::new(),
            approved_geneses: BTreeSet::new(),
            coverage_seen: false,
            terminal: None,
        };
        {
            let mut st = self.desktop_account_pairing.write();
            st.ensure_account(&acct);
            st.active = Some(active.clone());
        }
        self.submit_active(&active).await?;
        Ok(state_json(&active))
    }

    async fn install_approved_ws(
        &self,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
        target: &PendingWs,
        admit_hash: &[u8; 32],
    ) -> bool {
        let Ok((recs, view)) =
            fetch_and_verify_ledger_from_cloud(self, cloud, &target.hint.id, target.gid).await
        else {
            return false;
        };
        if !view.has_verified_record_hash(admit_hash)
            || !view.inspect_state().devices.contains_key(&target.device_id)
        {
            return false;
        }
        let ws = WorkspaceId(target.hint.id.clone());
        let proof =
            VerifiedPinProof::from_verified_ledger(ws.clone(), GenesisHash::from_bytes(target.gid));
        if self.commit_verified_pin(proof).is_err() {
            return false;
        }
        if self
            .resolve_desktop_runtime_for_command(&ws, Some(target.gid))
            .await
            .is_err()
        {
            return false;
        }
        let scope = self.custody_scope(target.gid);
        if !try_install_custody_from_mailbox(
            self,
            cloud,
            &ws,
            &scope,
            &view,
            &target.secrets,
            &target.cred,
        )
        .await
        .unwrap_or(false)
        {
            return false;
        }
        let map = recs
            .iter()
            .enumerate()
            .map(|(i, b)| (i as u64, hex::encode(b)))
            .collect();
        drop(self.persist_workspace_records(
            &ws,
            map,
            Some(format!("p1:{}:{}:pair", ws.0, recs.len())),
        ));
        self.refresh_bound_account_id();
        true
    }

    pub(super) async fn handle_desktop_account_pairing_request(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let acct = self.require_pairing_account().await?;
        let now = self.clock.now_epoch_ms().as_u64();
        let incoming = parse_hints(payload);
        let mut active = {
            let mut st = self.desktop_account_pairing.write();
            st.ensure_account(&acct);
            st.merge_hints(&incoming)?;
            st.expire_if_stale(now);
            let Some(ref cur) = st.active else {
                return Ok(Value::Null);
            };
            if cur.terminal.is_some() {
                return Ok(state_json(cur));
            }
            cur.clone()
        };
        let Some(ref secret) = active.secret else {
            return Ok(state_json(&active));
        };
        let keys = derive_pairing_keys(secret);
        let first_ws = WorkspaceId(
            active
                .workspaces
                .first()
                .map(|w| w.hint.id.clone())
                .unwrap_or_else(|| "__account__".into()),
        );
        if let Some(claim) = self
            .control_adapter(&first_ws)
            .pairing_claim(&active.lookup_id)
            .await
            .map_err(map_backend_err)?
        {
            if claim.approvals.is_empty()
                && matches!(
                    claim.status,
                    AccountPairingStatus::Declined
                        | AccountPairingStatus::Withdrawn
                        | AccountPairingStatus::Expired
                )
            {
                let term = if claim.status == AccountPairingStatus::Expired {
                    "expired"
                } else {
                    "declined"
                };
                active.terminal = Some(term);
                active.secret = None;
                return Ok(self
                    .desktop_account_pairing
                    .write()
                    .commit_poll(&acct, active));
            }
            let cloud = self.require_cloud_rpc()?;
            for dto in &claim.approvals {
                let (Ok(bytes), Ok(tag)) = (
                    hex::decode(&dto.approval_hex),
                    hex::decode(&dto.approval_tag_hex),
                ) else {
                    continue;
                };
                let Ok(app) = verify_pairing_approval_bytes_and_tag(
                    &keys,
                    &bytes,
                    &tag,
                    Some(&active.request_digest),
                    None,
                ) else {
                    continue;
                };
                if check_pairing_request_lifetime(active.expires_at, now).is_err() {
                    break;
                }
                let Some(first_row) = app.rows.first() else {
                    continue;
                };
                let Some(first_t) = active
                    .workspaces
                    .iter()
                    .find(|w| w.gid == first_row.genesis)
                else {
                    continue;
                };
                let Ok((first_recs, _)) =
                    fetch_and_verify_ledger_from_cloud(self, &cloud, &first_t.hint.id, first_t.gid)
                        .await
                else {
                    continue;
                };
                if find_signer(&first_recs, &first_row.admission_record_hash)
                    != Some(app.approver_device_id)
                {
                    continue;
                }
                active.coverage_seen = true;
                for row in &app.rows {
                    let gh = hex::encode(row.genesis);
                    if active.workspaces.iter().any(|w| w.hint.genesis == gh) {
                        active.approved_geneses.insert(gh);
                    }
                    if let Some(target) = active.workspaces.iter().find(|w| w.gid == row.genesis)
                        && !active.joined.contains(&target.hint.id)
                        && self
                            .install_approved_ws(&cloud, target, &row.admission_record_hash)
                            .await
                    {
                        active.joined.insert(target.hint.id.clone());
                    }
                }
            }
        }
        if !active.workspaces.is_empty()
            && active
                .workspaces
                .iter()
                .all(|w| active.joined.contains(&w.hint.id))
        {
            active.terminal = Some("approved");
            active.secret = None;
        } else if now >= active.expires_at {
            active.terminal = Some("expired");
            active.secret = None;
        }
        Ok(self
            .desktop_account_pairing
            .write()
            .commit_poll(&acct, active))
    }

    pub(super) async fn handle_desktop_cancel_account_pairing(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let exp = optional_str(payload, "expectedLookupId");
        if exp.is_some_and(|s| {
            s.len() != 32
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        }) {
            return Err(err_inv());
        }
        let unanswered = {
            let mut st = self.desktop_account_pairing.write();
            let take = st
                .active
                .as_mut()
                .filter(|c| c.terminal.is_none() && exp.is_none_or(|e| c.lookup_id == e))
                .map(|c| {
                    let copy = (c.direction == PairingDirection::ApproverShows
                        && !c.coverage_seen
                        && c.joined.is_empty())
                    .then(|| c.clone());
                    c.terminal = Some("cancelled");
                    c.secret = None;
                    (c.lookup_id.clone(), copy)
                });
            take.and_then(|(lid, copy)| {
                st.settled.insert(lid, "cancelled");
                copy
            })
        };
        if let Some(req) = unanswered {
            let ws = WorkspaceId("__account__".into());
            if let Ok(Some(rel)) = self.control_adapter(&ws).pairing_read(&req.lookup_id).await
                && rel.request_hex == hex::encode(&req.request_bytes)
                && rel.request_tag_hex == req.request_tag_hex
            {
                drop(
                    self.control_adapter(&ws)
                        .pairing_decline(&rel.summary.request_id)
                        .await,
                );
            }
        }
        Ok(json!({ "ok": true }))
    }

    pub(super) async fn handle_desktop_account_pairing_code(&self) -> PortResult<Value> {
        let now = self.clock.now_epoch_ms().as_u64();
        let secret = Zeroizing::new(random_bytes::<16>()?);
        let keys = derive_pairing_keys(&secret);
        Ok(json!({
            "pairingString": format_pairing_string(&encode_pairing_secret(&secret)),
            "expiresAt": now.saturating_add(PAIRING_REQUEST_MAX_LIFETIME_MS),
            "lookupId": hex::encode(keys.lookup_id),
        }))
    }

    async fn authenticate_relayed(
        &self,
        acct: &str,
        keys: &PairingKeys,
        prefer_cached: bool,
    ) -> PortResult<Option<(String, PairingRequestV2, AccountPairingRequestRecord)>> {
        let now = self.clock.now_epoch_ms().as_u64();
        let lid = hex::encode(keys.lookup_id);
        let cached = {
            let mut st = self.desktop_account_pairing.write();
            st.ensure_account(acct);
            if let Some(&t) = st.settled.get(&lid) {
                return Err(err_settled(t));
            }
            st.verified.retain(|_, (_, exp)| *exp > now);
            st.verified.get(&lid).map(|(r, _)| r.clone())
        };
        let relayed = if prefer_cached && cached.is_some() {
            cached.clone()
        } else {
            match self
                .control_adapter(&WorkspaceId("__account__".into()))
                .pairing_read(&lid)
                .await
            {
                Ok(found) => found,
                Err(_) if cached.is_some() => cached.clone(),
                Err(e) => return Err(map_backend_err(e)),
            }
        };
        let Some(rel) = relayed else {
            return Ok(None);
        };
        let tamp = || err(PortErrorKind::Forbidden, "pairing-tampered");
        if cached.as_ref().is_some_and(|p| {
            rel.request_hex != p.request_hex || rel.request_tag_hex != p.request_tag_hex
        }) {
            return Err(tamp());
        }
        let req_bytes = hex::decode(&rel.request_hex).map_err(|_| tamp())?;
        let req_tag = hex::decode(&rel.request_tag_hex).map_err(|_| tamp())?;
        let (req, _) =
            verify_pairing_request_bytes_and_tag(keys, &req_bytes, &req_tag).map_err(|_| tamp())?;
        if req.lookup_id != keys.lookup_id
            || req.account != acct
            || req
                .rows
                .iter()
                .any(|r| decode_device_evidence_key_bundle(&r.possession_evidence).is_err())
        {
            return Err(tamp());
        }
        match check_pairing_request_lifetime(req.expires_at, now) {
            Ok(()) => {}
            Err(PairingError::Expired) => {
                self.desktop_account_pairing
                    .write()
                    .settled
                    .insert(lid, "expired");
                return Err(err(PortErrorKind::Conflict, "pairing-expired"));
            }
            Err(_) => return Err(tamp()),
        }
        self.desktop_account_pairing
            .write()
            .verified
            .insert(lid.clone(), (rel.clone(), req.expires_at));
        Ok(Some((lid, req, rel)))
    }

    fn hint_by_genesis(&self, gh: &str, incoming: &[WsHint]) -> Option<WsHint> {
        incoming
            .iter()
            .find(|h| h.genesis == gh)
            .cloned()
            .or_else(|| {
                self.desktop_account_pairing
                    .read()
                    .hints
                    .values()
                    .find(|h| h.genesis == gh)
                    .cloned()
            })
            .or_else(|| {
                self.pins
                    .snapshot()
                    .into_iter()
                    .find_map(|(ws, m)| match m {
                        WorkspaceSecurityMode::Encrypted { genesis_hash } if genesis_hash == gh => {
                            Some(WsHint {
                                id: ws.0.clone(),
                                name: ws.0,
                                genesis: genesis_hash,
                            })
                        }
                        _ => None,
                    })
            })
    }

    pub(super) async fn handle_desktop_inspect_account_pairing(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let acct = self.require_pairing_account().await?;
        let hints = parse_hints(payload);
        {
            let mut st = self.desktop_account_pairing.write();
            st.ensure_account(&acct);
            st.merge_hints(&hints)?;
        }
        let (keys, _) = parse_keys_from_payload(payload)?;
        let Some((_, req, rel)) = self.authenticate_relayed(&acct, &keys, false).await? else {
            return Ok(Value::Null);
        };
        let (mut workspaces, mut unavailable) = (Vec::new(), Vec::new());
        for row in &req.rows {
            let gh = hex::encode(row.genesis);
            let (target_membership_id, _, bundle) =
                verify_personal_pairing_row_evidence(row, row.genesis)
                    .map_err(|_| err(PortErrorKind::Forbidden, "pairing-tampered"))?;
            let dev_id = bundle.device_id(&ProtocolProfile::LODY_V1);
            let resolved = self.hint_by_genesis(&gh, &hints);
            let custody_member_id = if resolved.is_some() {
                self.personal_custody_member_id(row.genesis, &acct).await?
            } else {
                None
            };
            if let (Some(h), Some(member_id)) = (&resolved, custody_member_id) {
                if target_membership_id != member_id {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %h.id,
                        "desktop_inspect_account_pairing: requester target_membership_id does not match local custody member_id"
                    );
                    unavailable.push(json!({
                        "workspaceId": h.id,
                        "name": h.name,
                        "errorCode": "e2ee_membership-mismatch",
                    }));
                    continue;
                }
                let admitted = match self
                    .resolve_desktop_runtime_for_command(
                        &WorkspaceId(h.id.clone()),
                        Some(row.genesis),
                    )
                    .await
                {
                    Ok(rt) => rt.inspect_verified_ledger().await.is_ok_and(|s| {
                        s.devices.get(&dev_id).is_some_and(|d| {
                            d.kind == DeviceKind::Personal && d.membership_id == member_id
                        })
                    }),
                    Err(_) => false,
                };
                let mut item =
                    json!({ "workspaceId": h.id, "name": h.name, "deviceId": hex::encode(dev_id) });
                if admitted {
                    item["admitted"] = json!(true);
                }
                workspaces.push(item);
            } else {
                let fb = rel
                    .workspaces
                    .iter()
                    .find(|w| w.genesis_hash == gh)
                    .map(|w| w.workspace_id.clone())
                    .or_else(|| resolved.map(|h| h.id))
                    .unwrap_or(gh);
                unavailable.push(json!({ "workspaceId": fb, "name": fb }));
            }
        }
        Ok(json!({
            "requestId": rel.summary.request_id,
            "deviceName": req.device_name,
            "approximateLocation": rel.summary.approximate_location,
            "requestedAt": rel.summary.created_at_ms,
            "expiresAt": req.expires_at,
            "workspaces": workspaces,
            "unavailable": unavailable,
        }))
    }

    async fn admit_and_seal_ws(
        &self,
        ws: &WorkspaceId,
        row: &PairingRequestRowV2,
        cloud: &Arc<dyn E2eeCloudRpcPort>,
    ) -> Result<Committed, AdmitWsError> {
        let ws_lock = self.desktop_workspace_lock(ws);
        let _guard = ws_lock.lock().await;
        let ws_err = |code: &'static str, detail: String| AdmitWsError::Workspace { code, detail };
        let mut custody = self
            .unseal_workspace_custody(ws)
            .await
            .map_err(|e| ws_err("e2ee_custody-unseal-failed", e.message))?;
        let gid = custody.scope.group_id;
        let rt = self
            .resolve_desktop_runtime_for_command(ws, Some(gid))
            .await
            .map_err(|e| ws_err("e2ee_runtime-unavailable", e.message))?;
        if rt.is_locked().await {
            let guard = self.prepare_at_rest_key_from_custody(ws, &custody);
            Box::pin(rt.unlock())
                .await
                .map_err(|e| ws_err("e2ee_runtime-unlock-failed", e.to_string()))?;
            self.finish_workspace_unlock_with_guard(ws, guard)
                .await
                .map_err(|e| ws_err("e2ee_runtime-unlock-failed", e.message))?;
        }
        let mut snap = self
            .ensure_desktop_ledger_writer_prefix(ws, cloud.as_ref(), &rt, &mut custody)
            .await
            .map_err(|e| ws_err("e2ee_ledger-sync-failed", e.message))?;
        let (target_membership_id, digest, bundle) =
            verify_personal_pairing_row_evidence(row, gid).map_err(AdmitWsError::Tampered)?;
        if target_membership_id != custody.member_id {
            return Err(ws_err(
                "e2ee_membership-mismatch",
                "requester target_membership_id does not match approver custody member_id".into(),
            ));
        }
        let target_id = bundle.device_id(&ProtocolProfile::LODY_V1);

        let (record, hash, approver) =
            if snap.devices.get(&target_id).is_some_and(|d| {
                d.kind == DeviceKind::Personal && d.membership_id == custody.member_id
            }) {
                let (recs, view) = fetch_and_verify_ledger_from_cloud(self, cloud, &ws.0, gid)
                    .await
                    .map_err(|e| ws_err("e2ee_ledger-sync-failed", e.message))?;
                find_personal_admission(&recs, &view, &target_id).ok_or_else(|| {
                    ws_err(
                        "e2ee_ledger-sync-failed",
                        "verified personal admission record not found".into(),
                    )
                })?
            } else {
                let (head, _) = custody.checkpoint.ok_or_else(|| {
                    ws_err(
                        "e2ee_invalid-ledger",
                        "missing local ledger checkpoint".into(),
                    )
                })?;
                let op = Operation::AdmitDevice {
                    kind: DeviceKind::Personal,
                    key_bundle: bundle.clone(),
                    possession_digest: digest,
                    machine_id: None,
                    replaces: None,
                };
                let (rec, h) = sign_ordinary_record_with_rng(
                    &custody.signature_seed(),
                    &custody.device_id,
                    &head,
                    &op,
                    &mut OsCryptoRng,
                    &ProtocolProfile::LODY_V1,
                )
                .map_err(|e| ws_err("e2ee_crypto-failed", e.to_string()))?;
                cloud
                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                        workspace_id: ws.0.clone(),
                        request_id: hex::encode(h),
                        record_hex: hex::encode(&rec),
                        credential_hash: Some(hex::encode(row.credential_hash)),
                        machine_pairing_session_id: None,
                        evidence_hex: Some(hex::encode(&row.possession_evidence)),
                    })
                    .await
                    .map_err(|e| ws_err("e2ee_append-failed", e.message))?;
                snap = rt
                    .sync_ledger()
                    .await
                    .map_err(|e| ws_err("e2ee_admission-unconfirmed", e.to_string()))?;
                if !snap.devices.contains_key(&target_id) {
                    return Err(ws_err(
                        "e2ee_admission-unconfirmed",
                        "admitted device missing from synced ledger".into(),
                    ));
                }
                (rec, h, custody.device_id)
            };
        if snap.rotation_required
            && Box::pin(self.run_rotate_epoch(&rt, RotationKind::PublishEpoch))
                .await
                .is_ok()
            && let Ok(next) = rt.sync_ledger().await
        {
            snap = next;
        }
        drop(custody.refresh_from_store(self.store.as_ref()).await);

        let delivery = custody
            .open_installed_epoch(snap.epoch, &snap.epoch_commitment)
            .ok()
            .flatten()
            .and_then(|key| {
                let ctx = EpochEnvelopeContext {
                    genesis: gid,
                    epoch: snap.epoch,
                    sender_device_id: custody.device_id,
                    recipient_device_id: target_id,
                };
                let frame = seal_epoch_envelope_with_rng(
                    &ctx,
                    &ProtocolProfile::LODY_V1,
                    &custody.signature_seed(),
                    bundle.encryption_public_key(),
                    &key,
                    Some(&snap.epoch_commitment),
                    &mut OsCryptoRng,
                )
                .ok()?;
                let mut h = Sha256::new();
                h.update(b"lody-e2ee/epoch-delivery-id/v1\0");
                h.update(gid);
                h.update(snap.epoch.to_be_bytes());
                h.update(custody.device_id);
                h.update(target_id);
                Some((hex::encode(&h.finalize()[..16]), hex::encode(frame)))
            });
        Ok(Committed {
            ws_id: ws.0.clone(),
            gid,
            record,
            hash,
            approver,
            delivery,
            cred_hex: custody.credential_hex,
        })
    }

    pub(super) async fn handle_desktop_approve_account_pairing(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let acct = self.require_pairing_account().await?;
        let now = self.clock.now_epoch_ms().as_u64();
        let (keys, lid) = parse_keys_from_payload(payload)?;
        let req_id = require_str(payload, "requestId")
            .map_err(|_| err_inv())?
            .to_string();
        let ws_ids: Vec<String> = payload
            .get("workspaceIds")
            .and_then(Value::as_array)
            .ok_or_else(err_inv)?
            .iter()
            .filter_map(|v| v.as_str().map(ToOwned::to_owned))
            .collect();
        if ws_ids.is_empty() {
            return Err(err_inv());
        }
        let hints = parse_hints(payload);
        let mut scope = ws_ids.clone();
        scope.sort();
        {
            let mut st = self.desktop_account_pairing.write();
            st.ensure_account(&acct);
            st.merge_hints(&hints)?;
            if let Some((done_req, done_scope, done_exp, res)) = st.completed.get(&lid) {
                if *done_exp <= now {
                    return Err(err(PortErrorKind::Conflict, "pairing-expired"));
                }
                if done_req != &req_id || done_scope != &scope {
                    return Err(err(PortErrorKind::Conflict, "pairing-used"));
                }
                return Ok(res.clone());
            }
        }
        let Some((_, req, rel)) = self.authenticate_relayed(&acct, &keys, false).await? else {
            return Err(err(PortErrorKind::Conflict, "pairing-expired"));
        };
        if rel.summary.request_id != req_id {
            return Err(err_inv());
        }
        let mut selected = Vec::new();
        for id in &ws_ids {
            let ws = WorkspaceId(id.clone());
            let gh = match self.pinned_mode(&ws) {
                Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => genesis_hash,
                _ => hints
                    .iter()
                    .find(|h| &h.id == id)
                    .map(|h| h.genesis.clone())
                    .ok_or_else(err_inv)?,
            };
            let gid = decode_hex_32(&gh, "genesisHash")?;
            let row = req
                .rows
                .iter()
                .find(|r| r.genesis == gid)
                .ok_or_else(err_inv)?;
            if let Err(reason) = verify_personal_pairing_row_evidence(row, gid) {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    reason,
                    "desktop_approve_account_pairing: tampered pairing evidence"
                );
                return Err(err(PortErrorKind::Forbidden, "pairing-tampered"));
            }
            if !self.has_personal_custody(gid, &acct).await? {
                return Err(err_inv());
            }
            selected.push((ws, row));
        }

        let cloud = self.require_cloud_rpc()?;
        let (mut committed, mut outcomes, mut error_codes) = (
            Vec::new(),
            BTreeMap::<String, &'static str>::new(),
            BTreeMap::<String, &'static str>::new(),
        );
        for (ws, row) in &selected {
            match check_pairing_request_lifetime(req.expires_at, self.clock.now_epoch_ms().as_u64())
            {
                Ok(()) => {}
                Err(PairingError::Expired) => {
                    self.desktop_account_pairing
                        .write()
                        .settled
                        .insert(lid, "expired");
                    return Err(err(PortErrorKind::Conflict, "pairing-expired"));
                }
                Err(_) => return Err(err(PortErrorKind::Forbidden, "pairing-tampered")),
            }
            match Box::pin(self.admit_and_seal_ws(ws, row, &cloud)).await {
                Ok(c) => committed.push(c),
                Err(AdmitWsError::Tampered(reason)) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ws.0,
                        reason,
                        "desktop_approve_account_pairing: tampered pairing evidence"
                    );
                    return Err(err(PortErrorKind::Forbidden, "pairing-tampered"));
                }
                Err(AdmitWsError::Workspace { code, detail }) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ws.0,
                        code,
                        detail = %detail,
                        "desktop_approve_account_pairing: workspace not admitted"
                    );
                    outcomes.insert(ws.0.clone(), "not-admitted");
                    error_codes.insert(ws.0.clone(), code);
                }
            }
        }
        if !committed.is_empty() {
            committed.sort_by_key(|c| c.gid);
            let app = PairingApprovalV2 {
                request_digest: pairing_request_digest(&req)
                    .map_err(|_| err(PortErrorKind::Forbidden, "pairing-tampered"))?,
                approver_device_id: committed[0].approver,
                rows: committed
                    .iter()
                    .map(|c| PairingApprovalRowV2 {
                        genesis: c.gid,
                        admission_record_hash: c.hash,
                    })
                    .collect(),
            };
            let app_bytes = encode_pairing_approval(&app).map_err(|_| err_inv())?;
            let app_tag = pairing_approval_tag(&keys, &app).map_err(|_| err_inv())?;
            let invitations = committed
                .iter()
                .map(|c| AccountPairingInvitationDto {
                    workspace_id: c.ws_id.clone(),
                    device_id: None,
                    epoch: None,
                    genesis_hash: hex::encode(c.gid),
                    admission_record_hex: Some(hex::encode(&c.record)),
                    delivery: c.delivery.as_ref().map(|(id, frame_hex)| {
                        AccountPairingDeliveryDto {
                            id: id.clone(),
                            frame_hex: frame_hex.clone(),
                        }
                    }),
                })
                .collect();
            let first = WorkspaceId(committed[0].ws_id.clone());
            let pub_req = AccountPairingPublishRequest {
                lookup_id: lid.clone(),
                approval_hex: hex::encode(&app_bytes),
                approval_tag_hex: hex::encode(app_tag),
                invitations,
            };
            match self.control_adapter(&first).pairing_publish(pub_req).await {
                Ok(reply) => {
                    let delivered: BTreeSet<String> =
                        reply.delivered_workspaces.into_iter().collect();
                    for c in &committed {
                        if !delivered.contains(&c.ws_id)
                            && let Some((ref id, ref frame_hex)) = c.delivery
                        {
                            drop(
                                cloud
                                    .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMailboxPut {
                                        workspace_id: c.ws_id.clone(),
                                        credential: c.cred_hex.clone(),
                                        id: id.clone(),
                                        frame_hex: frame_hex.clone(),
                                        include_receipt: false,
                                    })
                                    .await,
                            );
                        }
                        outcomes.insert(c.ws_id.clone(), "admitted");
                    }
                }
                Err(_) => {
                    for c in &committed {
                        outcomes.insert(c.ws_id.clone(), "awaiting-delivery");
                    }
                }
            }
        }
        let rows: Vec<Value> = ws_ids
            .iter()
            .map(|id| {
                let outcome = outcomes.get(id).copied().unwrap_or("not-admitted");
                let mut row = json!({ "workspaceId": id, "outcome": outcome });
                if let Some(code) = error_codes.get(id).copied() {
                    row["errorCode"] = json!(code);
                }
                row
            })
            .collect();
        let result = json!({ "workspaces": rows });
        if ws_ids
            .iter()
            .all(|id| outcomes.get(id).copied() == Some("admitted"))
        {
            let mut st = self.desktop_account_pairing.write();
            st.settled.insert(lid.clone(), "approved");
            st.completed
                .insert(lid, (req_id, scope, req.expires_at, result.clone()));
        }
        Ok(result)
    }

    pub(super) async fn handle_desktop_decline_account_pairing(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let acct = self.require_pairing_account().await?;
        let (keys, lid) = parse_keys_from_payload(payload)?;
        let req_id = require_str(payload, "requestId").map_err(|_| err_inv())?;
        let ws = WorkspaceId("__account__".into());
        if self.desktop_account_pairing.read().settled.get(&lid) == Some(&"declined") {
            let _reply = self
                .control_adapter(&ws)
                .pairing_decline(req_id)
                .await
                .map_err(map_backend_err)?;
            return Ok(json!({ "ok": true }));
        }
        let Some((lid, _, _)) = self.authenticate_relayed(&acct, &keys, true).await? else {
            return Err(err(PortErrorKind::Conflict, "pairing-expired"));
        };
        self.desktop_account_pairing
            .write()
            .settled
            .insert(lid, "declined");
        let _reply = self
            .control_adapter(&ws)
            .pairing_decline(req_id)
            .await
            .map_err(map_backend_err)?;
        Ok(json!({ "ok": true }))
    }
}
