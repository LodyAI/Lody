#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use crate::ClientReply;
use crate::e2ee::E2eeCloudRpcPort;
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::e2ee_runtime::{NextPairing, PairingEvent, PairingState, PairingStep};
use crate::host_bridge::{ClientHostBridge, KekCustodyPort};
use async_trait::async_trait;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    StreamsSyncToken, UserId as PortUserId, VirtualClock, WorkspaceId,
};
use loro_e2ee::dto::{
    AccountPairingApprovalDto, AccountPairingApprovalInvitationDto, AccountPairingClaimReply,
    AccountPairingDeclineReply, AccountPairingPublishReply, AccountPairingPublishRequest,
    AccountPairingRequestRecord, AccountPairingStatus, AccountPairingSubmitRequest,
    AccountPairingSummary, AccountPairingWorkspaceRecordDto,
};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes;
use loro_e2ee::{BackendError, E2eeBackend, E2eeStore, SimControlCloud, SqliteE2eeStore};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, RpcResult, ServerMessage, TxId, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex as SyncMutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "lody-pair-mgmt-{label}-{}-{}",
        std::process::id(),
        hex::encode(random_bytes::<8>().unwrap())
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

async fn exec_json(
    engine: &LoroE2eeRuntimeEngine,
    ws: &WorkspaceId,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    let ClientReply::Json { data, .. } = engine.execute_e2ee_command(ws, action, payload).await?
    else {
        panic!("expected ClientReply::Json from {action}");
    };
    Ok(data)
}

struct TestControlBackend {
    profile: ServerProfile,
    account_id: SyncMutex<Option<String>>,
}

#[async_trait]
impl AuthAndAccessPort for TestControlBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn register_machine(&self, _w: &WorkspaceId, _m: &MachineId) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<PortUserId>> {
        Ok(self.account_id.lock().clone().map(PortUserId))
    }
}

#[async_trait]
impl StreamsTokenPort for TestControlBackend {
    async fn mint_streams_sync_token(&self, _w: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for TestControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
}

#[derive(Default)]
struct TestKekPort {
    wrapped: SyncMutex<BTreeMap<(String, String), Vec<u8>>>,
}

#[async_trait]
impl KekCustodyPort for TestKekPort {
    async fn load_kek(&self, ns: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
        Ok(self
            .wrapped
            .lock()
            .get(&(ns.to_string(), key_id.to_string()))
            .cloned())
    }
    async fn store_kek(&self, ns: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()> {
        self.wrapped
            .lock()
            .insert((ns.to_string(), key_id.to_string()), wrapped_kek.to_vec());
        Ok(())
    }
    async fn delete_kek(&self, ns: &str, key_id: &str) -> PortResult<()> {
        self.wrapped
            .lock()
            .remove(&(ns.to_string(), key_id.to_string()));
        Ok(())
    }
    async fn wrap_kek(
        &self,
        ns: &str,
        key_id: &str,
        plaintext_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let mut out = vec![0x5Au8];
        out.extend_from_slice(plaintext_kek);
        self.wrapped
            .lock()
            .insert((ns.to_string(), key_id.to_string()), out.clone());
        Ok(Some(out))
    }
    async fn unwrap_kek(
        &self,
        ns: &str,
        key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let key = (ns.to_string(), key_id.to_string());
        if self.wrapped.lock().get(&key).map(Vec::as_slice) != Some(wrapped_kek)
            || wrapped_kek.first() != Some(&0x5Au8)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "wrapped kek mismatch",
            ));
        }
        Ok(Some(wrapped_kek[1..].to_vec()))
    }
}

struct TestHostBridge {
    kek: Arc<TestKekPort>,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("bearer-pair-mgmt-test".to_string()))
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
}

#[derive(Default)]
struct SharedPairingCloud {
    sim: Arc<SimControlCloud>,
    staged: SyncMutex<Option<loro_e2ee::EpochStagedGroupDto>>,
    workspace_geneses: SyncMutex<BTreeMap<String, [u8; 32]>>,
    mailbox: SyncMutex<BTreeMap<String, Vec<(String, String)>>>,
    pairing_requests: SyncMutex<BTreeMap<String, AccountPairingRequestRecord>>,
    pairing_claims: SyncMutex<BTreeMap<String, AccountPairingClaimReply>>,
    members: SyncMutex<member_tests::MemberRelay>,
    lose_publish_reply: SyncMutex<bool>,
    omit_inline_delivery: SyncMutex<bool>,
    fail_next_commit_staged_epoch: std::sync::atomic::AtomicBool,
    fail_next_fetch_ledger: SyncMutex<Option<BackendError>>,
    fail_next_fetch_envelopes: SyncMutex<Option<BackendError>>,
    fail_history: std::sync::atomic::AtomicBool,
    claim_gate: SyncMutex<Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>>,
    withdraw_unsupported: std::sync::atomic::AtomicBool,
    fail_withdraw: SyncMutex<Option<BackendError>>,
    decline_override_status: SyncMutex<Option<AccountPairingStatus>>,
    tamper_read_tag: std::sync::atomic::AtomicBool,
    inject_claim_approval_before_decline: std::sync::atomic::AtomicBool,
    inject_claim_approval_after_decline: std::sync::atomic::AtomicBool,
    decline_calls: std::sync::atomic::AtomicUsize,
}

impl SharedPairingCloud {
    async fn register_workspace(&self, ws_id: &str, gid: [u8; 32], genesis_record_bytes: Vec<u8>) {
        self.workspace_geneses.lock().insert(ws_id.to_string(), gid);
        self.members
            .lock()
            .genesis_records
            .insert(ws_id.to_string(), hex::encode(&genesis_record_bytes));
        self.sim
            .append_ledger_event(&gid, 0, genesis_record_bytes)
            .await
            .expect("seed genesis on sim cloud");
    }

    fn gid_for(&self, ws_id: &str) -> PortResult<[u8; 32]> {
        self.workspace_geneses
            .lock()
            .get(ws_id)
            .copied()
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "unknown test workspace"))
    }
}

#[async_trait]
impl E2eeBackend for SharedPairingCloud {
    async fn fetch_ledger_events(
        &self,
        group: &[u8; 32],
        after_seq: u64,
        limit: u32,
    ) -> Result<loro_e2ee::LedgerPage, BackendError> {
        if let Some(err) = self.fail_next_fetch_ledger.lock().take() {
            return Err(err);
        }
        self.sim.fetch_ledger_events(group, after_seq, limit).await
    }
    async fn append_ledger_event(
        &self,
        group: &[u8; 32],
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
    ) -> Result<loro_e2ee::AppendLedgerReceipt, BackendError> {
        self.sim
            .append_ledger_event(group, expected_head_seq, signed_event_cbor)
            .await
    }
    async fn fetch_latest_snapshot(
        &self,
        group: &[u8; 32],
    ) -> Result<Option<loro_e2ee::SignedSnapshotRecord>, BackendError> {
        self.sim.fetch_latest_snapshot(group).await
    }
    async fn publish_snapshot(
        &self,
        group: &[u8; 32],
        snapshot: loro_e2ee::SignedSnapshotRecord,
    ) -> Result<(), BackendError> {
        self.sim.publish_snapshot(group, snapshot).await
    }
    async fn fetch_envelopes(
        &self,
        group: &[u8; 32],
        recipient: &[u8; 32],
        cursor: Option<&str>,
    ) -> Result<loro_e2ee::EnvelopePage, BackendError> {
        if let Some(err) = self.fail_next_fetch_envelopes.lock().take() {
            return Err(err);
        }
        self.sim.fetch_envelopes(group, recipient, cursor).await
    }
    async fn ack_envelopes(
        &self,
        group: &[u8; 32],
        recipient: &[u8; 32],
        ids: &[String],
    ) -> Result<(), BackendError> {
        self.sim.ack_envelopes(group, recipient, ids).await
    }
    async fn deliver_envelope(
        &self,
        group: &[u8; 32],
        recipient: &[u8; 32],
        epoch: u32,
        envelope_cbor: Vec<u8>,
    ) -> Result<(), BackendError> {
        self.sim
            .deliver_envelope(group, recipient, epoch, envelope_cbor)
            .await
    }
    async fn stage_epoch(
        &self,
        group: &[u8; 32],
        staged: loro_e2ee::StagedEpochBundle,
    ) -> Result<loro_e2ee::StageToken, BackendError> {
        self.sim.stage_epoch(group, staged).await
    }
    async fn commit_staged_epoch(
        &self,
        group: &[u8; 32],
        stage_token: &loro_e2ee::StageToken,
        signed_commit_event_cbor: Vec<u8>,
    ) -> Result<loro_e2ee::AppendLedgerReceipt, BackendError> {
        if self
            .fail_next_commit_staged_epoch
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(BackendError::Network(
                "injected commit_staged_epoch failure".into(),
            ));
        }
        self.sim
            .commit_staged_epoch(group, stage_token, signed_commit_event_cbor)
            .await
    }
    async fn abort_staged_epoch(
        &self,
        group: &[u8; 32],
        stage_token: &loro_e2ee::StageToken,
    ) -> Result<(), BackendError> {
        self.sim.abort_staged_epoch(group, stage_token).await
    }
    async fn stage_epoch_group(
        &self,
        group: &[u8; 32],
        staged: loro_e2ee::EpochStagedGroupDto,
    ) -> Result<loro_e2ee::StageToken, BackendError> {
        let token = self.sim.stage_epoch_group(group, staged.clone()).await?;
        *self.staged.lock() = Some(staged);
        Ok(token)
    }
    async fn pairing_post(&self, channel_id: &str, msg_cbor: Vec<u8>) -> Result<(), BackendError> {
        self.sim.pairing_post(channel_id, msg_cbor).await
    }
    async fn pairing_poll(
        &self,
        channel_id: &str,
        after_seq: u64,
    ) -> Result<Vec<loro_e2ee::PairingWireMsg>, BackendError> {
        self.sim.pairing_poll(channel_id, after_seq).await
    }

    async fn pairing_submit(
        &self,
        req: AccountPairingSubmitRequest,
    ) -> Result<AccountPairingSummary, BackendError> {
        let mut reqs = self.pairing_requests.lock();
        if let Some(existing) = reqs.get(&req.lookup_id) {
            if existing.request_hex != req.request_hex
                || existing.request_tag_hex != req.request_tag_hex
            {
                return Err(BackendError::Protocol("e2ee_pairing_used".into()));
            }
            return Ok(existing.summary.clone());
        }
        let summary = AccountPairingSummary {
            request_id: format!("req-{}", &req.lookup_id[..8]),
            status: AccountPairingStatus::Pending,
            device_name: req.device_name,
            approximate_location: None,
            created_at_ms: req.expires_at.saturating_sub(600_000),
            expires_at_ms: req.expires_at,
        };
        let record = AccountPairingRequestRecord {
            summary: summary.clone(),
            lookup_id: req.lookup_id.clone(),
            request_hex: req.request_hex,
            request_tag_hex: req.request_tag_hex,
            workspaces: req
                .workspaces
                .into_iter()
                .map(|w| AccountPairingWorkspaceRecordDto {
                    workspace_id: w.workspace_id,
                    genesis_hash: w.genesis_hash,
                    checkpoint: None,
                })
                .collect(),
        };
        reqs.insert(req.lookup_id.clone(), record);
        self.pairing_claims
            .lock()
            .entry(req.lookup_id)
            .or_insert(AccountPairingClaimReply {
                status: AccountPairingStatus::Pending,
                approvals: Vec::new(),
            });
        Ok(summary)
    }

    async fn pairing_read(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingRequestRecord>, BackendError> {
        let mut rec = self.pairing_requests.lock().get(lookup_id).cloned();
        if self
            .tamper_read_tag
            .load(std::sync::atomic::Ordering::SeqCst)
            && let Some(ref mut found) = rec
        {
            found.request_tag_hex = "00".repeat(32);
        }
        Ok(rec)
    }

    async fn pairing_withdraw(
        &self,
        lookup_id: &str,
    ) -> Result<loro_e2ee::dto::AccountPairingWithdrawReply, BackendError> {
        if let Some(err) = self.fail_withdraw.lock().take() {
            return Err(err);
        }
        if self
            .withdraw_unsupported
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err(BackendError::Unsupported("e2eeAccountPairing:withdraw"));
        }
        let mut requests = self.pairing_requests.lock();
        let record = requests
            .get_mut(lookup_id)
            .ok_or_else(|| BackendError::Protocol("missing".into()))?;
        if record.summary.status == AccountPairingStatus::Pending {
            record.summary.status = AccountPairingStatus::Withdrawn;
            if let Some(claim) = self.pairing_claims.lock().get_mut(lookup_id) {
                claim.status = AccountPairingStatus::Withdrawn;
            }
        }
        Ok(loro_e2ee::dto::AccountPairingWithdrawReply {
            status: record.summary.status,
        })
    }

    async fn pairing_decline(
        &self,
        request_id: &str,
    ) -> Result<AccountPairingDeclineReply, BackendError> {
        self.decline_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Some(override_status) = self.decline_override_status.lock().take() {
            return Ok(AccountPairingDeclineReply {
                status: override_status,
            });
        }
        let mut lookup = None;
        for (lid, rec) in self.pairing_requests.lock().iter_mut() {
            if rec.summary.request_id == request_id {
                rec.summary.status = AccountPairingStatus::Declined;
                lookup = Some(lid.clone());
            }
        }
        if let Some(lid) = lookup
            && let Some(claim) = self.pairing_claims.lock().get_mut(&lid)
        {
            claim.status = AccountPairingStatus::Declined;
            if self
                .inject_claim_approval_after_decline
                .swap(false, std::sync::atomic::Ordering::SeqCst)
            {
                claim.approvals.push(AccountPairingApprovalDto {
                    approval_hex: "aa".to_string(),
                    approval_tag_hex: "bb".to_string(),
                    invitations: Vec::new(),
                    published_at_ms: 1_700_000_000_000,
                });
            }
        }
        Ok(AccountPairingDeclineReply {
            status: AccountPairingStatus::Declined,
        })
    }

    async fn pairing_publish(
        &self,
        req: AccountPairingPublishRequest,
    ) -> Result<AccountPairingPublishReply, BackendError> {
        let mut delivered = Vec::new();
        let mut invitations = Vec::new();
        let omit = std::mem::take(&mut *self.omit_inline_delivery.lock());
        for inv in req.invitations {
            let delivery = inv.delivery.filter(|_| !omit);
            // Mirror mobile-selfhost-server: the delivered frame carries the epoch.
            let mailbox_preview = delivery.as_ref().map(|delivery| {
                let routing =
                    loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing(
                        &hex::decode(&delivery.frame_hex).unwrap(),
                    )
                    .unwrap();
                loro_e2ee::dto::AccountPairingApprovalMailboxPreviewDto {
                    epoch: routing.epoch,
                    items: vec![loro_e2ee::dto::AccountPairingMailboxItemDto {
                        sender: hex::encode(routing.sender_device_id),
                        frame_hex: delivery.frame_hex.clone(),
                    }],
                    next: None,
                    slot: Value::Null,
                }
            });
            if let Some(del) = delivery {
                // ConvexE2eeBackend derives the inline id from the envelope routing,
                // independently of the id supplied by the pairing runtime.
                use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing;
                let route = envelope_routing(&hex::decode(&del.frame_hex).unwrap()).unwrap();
                let id = lody_core::e2ee::epoch_delivery_id(&route).unwrap();
                let mut mailbox = self.mailbox.lock();
                let stored = mailbox.entry(inv.workspace_id.clone()).or_default();
                if let Some((_, original)) = stored.iter().find(|(key, _)| key == &id) {
                    if original != &del.frame_hex {
                        return Err(BackendError::Conflict);
                    }
                } else {
                    stored.push((id, del.frame_hex));
                }
                delivered.push(inv.workspace_id.clone());
            }
            invitations.push(AccountPairingApprovalInvitationDto {
                workspace_id: inv.workspace_id,
                genesis_hash: inv.genesis_hash,
                admission_record_hex: inv.admission_record_hex,
                mailbox_preview,
            });
        }
        let mut claims = self.pairing_claims.lock();
        let entry = claims
            .entry(req.lookup_id.clone())
            .or_insert(AccountPairingClaimReply {
                status: AccountPairingStatus::Approved,
                approvals: Vec::new(),
            });
        entry.status = AccountPairingStatus::Approved;
        entry.approvals.push(AccountPairingApprovalDto {
            approval_hex: req.approval_hex,
            approval_tag_hex: req.approval_tag_hex,
            invitations,
            published_at_ms: 1_700_000_000_000,
        });
        if let Some(rec) = self.pairing_requests.lock().get_mut(&req.lookup_id) {
            rec.summary.status = AccountPairingStatus::Approved;
        }
        if std::mem::take(&mut *self.lose_publish_reply.lock()) {
            return Err(BackendError::Network("lost publish reply".into()));
        }
        Ok(AccountPairingPublishReply {
            status: "approved".to_string(),
            delivered_workspaces: delivered,
        })
    }

    async fn pairing_claim(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingClaimReply>, BackendError> {
        let gate = self.claim_gate.lock().take();
        if let Some((entered, release)) = gate {
            entered.notify_one();
            release.notified().await;
        }
        let mut reply = self.pairing_claims.lock().get(lookup_id).cloned();
        if self
            .inject_claim_approval_before_decline
            .swap(false, std::sync::atomic::Ordering::SeqCst)
            && let Some(ref mut found) = reply
        {
            found.approvals.push(AccountPairingApprovalDto {
                approval_hex: "cc".to_string(),
                approval_tag_hex: "dd".to_string(),
                invitations: Vec::new(),
                published_at_ms: 1_700_000_000_000,
            });
        }
        Ok(reply)
    }
}

#[async_trait]
impl E2eeCloudRpcPort for SharedPairingCloud {
    async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        match endpoint {
            req @ E2eeConvexEndpoint::E2eeEpochStagingReadGroup { .. } => {
                assert_eq!(req.kind().as_str(), "query");
                assert_eq!(req.path(), "e2eeEpochStaging:readGroup");
                let args = req.into_args()?;
                let group = self.staged.lock();
                let group = group
                    .as_ref()
                    .ok_or_else(|| PortError::capability_unavailable("readGroup"))?;
                assert_eq!(
                    args["key"],
                    json!({
                        "genesis": hex::encode(self.gid_for(args["workspaceId"].as_str().unwrap())?),
                        "epoch": group.epoch, "commitment": group.commitment, "recordHash": group.record_hash,
                    })
                );
                assert_eq!(args["credential"].as_str().unwrap().len(), 64);
                Ok(json!(group))
            }
            E2eeConvexEndpoint::E2eeWorkspacesHistory {
                workspace_id,
                from_index,
                ..
            } => {
                if self.fail_history.load(std::sync::atomic::Ordering::SeqCst) {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "injected offline history failure",
                    ));
                }
                let gid = self.gid_for(&workspace_id)?;
                let page = self
                    .sim
                    .fetch_ledger_events(&gid, from_index, 512)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                let records_hex: Vec<Value> = page
                    .events
                    .iter()
                    .map(|e| json!(hex::encode(&e.signed_event_cbor)))
                    .collect();
                let last_hash = page
                    .events
                    .last()
                    .map(|e| {
                        hex::encode(
                            hash_record_bytes(&e.signed_event_cbor, &ProtocolProfile::LODY_V1)
                                .unwrap(),
                        )
                    })
                    .unwrap_or_else(|| hex::encode(gid));
                Ok(json!({
                    "workspaceId": workspace_id,
                    "genesisHash": hex::encode(gid),
                    "startIndex": from_index,
                    "recordsHex": records_hex,
                    "checkpoint": { "headHash": last_hash, "length": page.head_seq },
                    "nextCursor": Value::Null,
                    "position": format!("p1:{}:{}:offset-{}:0", workspace_id, page.head_seq, page.head_seq),
                }))
            }
            E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                workspace_id,
                record_hex,
                evidence_hex,
                machine_pairing_session_id,
                ..
            } => {
                if let Some(session) = &machine_pairing_session_id {
                    self.members.lock().machines.admitted(session);
                }
                if let Some(evidence) = &evidence_hex {
                    let gate = self.members.lock().admission_gate.take();
                    if let Some((entered, release)) = gate {
                        entered.notify_one();
                        release.notified().await;
                    }
                    self.members.lock().commit_admission(evidence);
                }
                let gid = self.gid_for(&workspace_id)?;
                let bytes = hex::decode(&record_hex).expect("record hex");
                let hash = hash_record_bytes(&bytes, &ProtocolProfile::LODY_V1).expect("hash");
                let page = self
                    .sim
                    .fetch_ledger_events(&gid, 0, 512)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                self.sim
                    .append_ledger_event(&gid, page.head_seq, bytes)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Conflict, e.to_string()))?;
                if machine_pairing_session_id.is_some() {
                    self.members.lock().machines.take_admission_fault()?;
                }
                Ok(json!({
                    "status": "committed",
                    "recordHash": hex::encode(hash),
                }))
            }
            E2eeConvexEndpoint::E2eeMailboxPut {
                workspace_id,
                id,
                frame_hex,
                ..
            } => {
                self.members.lock().take_mailbox_fault()?;
                {
                    let mut mailbox = self.mailbox.lock();
                    let stored = mailbox.entry(workspace_id).or_default();
                    // The reference mailbox refuses a different envelope under a used id.
                    if stored.iter().any(|(i, f)| *i == id && *f != frame_hex) {
                        return Err(PortError::new(PortErrorKind::Conflict, "replay"));
                    }
                    stored.push((id, frame_hex.clone()));
                }
                if std::mem::take(&mut self.members.lock().machines.lose_next_mailbox_reply) {
                    return Err(PortError::new(PortErrorKind::Unavailable, "network down"));
                }
                Ok(json!({ "ok": true, "frameHex": frame_hex }))
            }
            E2eeConvexEndpoint::E2eeMailboxRead {
                workspace_id, id, ..
            } => {
                let mailbox = self.mailbox.lock();
                Ok(json!(mailbox.get(&workspace_id).and_then(|items| {
                    items
                        .iter()
                        .find(|(key, _)| key == &id)
                        .map(|(_, frame)| frame)
                })))
            }
            E2eeConvexEndpoint::E2eeMailboxFetch { workspace_id, .. } => {
                let items: Vec<Value> = self
                    .mailbox
                    .lock()
                    .get(&workspace_id)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(id, frame_hex)| json!({ "id": id, "frameHex": frame_hex }))
                    .collect();
                Ok(json!({ "items": items, "next": Value::Null }))
            }
            E2eeConvexEndpoint::E2eeMembersWorkspaces => {
                let items: Vec<Value> = self
                    .workspace_geneses
                    .lock()
                    .iter()
                    .map(|(ws_id, gid)| {
                        json!({
                            "id": ws_id,
                            "contentMode": "e2ee",
                            "genesisHash": hex::encode(gid),
                        })
                    })
                    .collect();
                Ok(Value::Array(items))
            }
            E2eeConvexEndpoint::E2eeWorkspacesDescribe { workspace_id } => {
                let gid = self.gid_for(&workspace_id)?;
                Ok(json!({
                    "workspaceId": workspace_id,
                    "contentMode": "e2ee",
                    "genesisHash": hex::encode(gid),
                }))
            }
            other => self.members.lock().call(other),
        }
    }
}

fn spawn_noop_repo_client() -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
    let (client_io, server_io) = duplex(128 * 1024);
    let srv = tokio::spawn(async move {
        let (mut r, mut w) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        while r.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if r.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let reply = ServerMessage::Ok {
                req_id: env.req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(0),
                    room_tx_id: TxId(0),
                    receiving_held: false,
                },
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (w.write_all(&frame).await.is_err() || w.flush().await.is_err())
            {
                break;
            }
        }
    });
    let repo = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    (repo, srv)
}

fn build_device_engine(
    label: &str,
    account_id: &str,
    cloud: Arc<SharedPairingCloud>,
    clock: Arc<VirtualClock>,
) -> (
    Arc<LoroE2eeRuntimeEngine>,
    Arc<TestControlBackend>,
    PathBuf,
    tokio::task::JoinHandle<()>,
) {
    let dir = make_temp_dir(label);
    let kek = Arc::new(TestKekPort::default());
    let (engine, backend, server_task) =
        build_device_engine_at(&dir, kek, account_id, cloud, clock);
    (engine, backend, dir, server_task)
}

fn build_device_engine_at(
    dir: &std::path::Path,
    kek: Arc<TestKekPort>,
    account_id: &str,
    cloud: Arc<SharedPairingCloud>,
    clock: Arc<VirtualClock>,
) -> (
    Arc<LoroE2eeRuntimeEngine>,
    Arc<TestControlBackend>,
    tokio::task::JoinHandle<()>,
) {
    let (repo_client, server_task) = spawn_noop_repo_client();
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.test".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "pair-mgmt-test".to_string(),
            control_api_url: "https://api.lody.test".to_string(),
            auth_issuer_url: "https://api.lody.test".to_string(),
            site_origin: Some("https://api.lody.test".to_string()),
            auth_methods: Vec::new(),
            streams_sync_url: Some("https://streams.lody.test".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };
    let backend = Arc::new(TestControlBackend {
        profile,
        account_id: SyncMutex::new(Some(account_id.to_string())),
    });
    let host_bridge = Arc::new(TestHostBridge { kek });
    let store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("sqlite store"));
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            repo_client,
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            host_bridge,
            store,
            clock,
        )
        .with_at_rest_key_ring(crate::AtRestKeyRing::new())
        .with_keyring_sync(Arc::new(loro_e2ee::DirectKeyringSync::new()))
        .with_wiper(Arc::new(loro_e2ee::NoopNamespaceWiper))
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>)
        .with_cloud_rpc(cloud),
    );
    engine
        .pins
        .load_and_bind(dir, ServerId::official_cloud().as_str())
        .expect("bind pins");
    engine.set_legacy_ts_data_dir(dir);
    (engine, backend, server_task)
}

async fn create_encrypted_workspace_on_device(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &SharedPairingCloud,
    account_id: &str,
    ws_id: &WorkspaceId,
    request_id: &str,
) -> String {
    let prep = exec_json(
        engine,
        &WorkspaceId("__account__".into()),
        "desktop_prepare_creation",
        json!({
            "accountId": account_id,
            "requestId": request_id,
            "name": "Vault",
            "slug": "vault",
        }),
    )
    .await
    .expect("prepareCreation");
    let genesis_hash = prep["genesisHashHex"].as_str().unwrap().to_string();
    let genesis_record_hex = prep["genesisRecordHex"].as_str().unwrap();
    let gid: [u8; 32] = hex::decode(&genesis_hash).unwrap().try_into().unwrap();
    cloud
        .register_workspace(&ws_id.0, gid, hex::decode(genesis_record_hex).unwrap())
        .await;
    drop(
        exec_json(
            engine,
            ws_id,
            "desktop_record_created",
            json!({
                "workspaceId": ws_id.0,
                "genesisHash": genesis_hash,
                "requestId": request_id,
            }),
        )
        .await
        .expect("recordCreated"),
    );
    drop(
        exec_json(
            engine,
            ws_id,
            "desktop_open",
            json!({ "expectedAccountId": account_id }),
        )
        .await
        .expect("open creator"),
    );
    genesis_hash
}

#[tokio::test]
async fn next_personal_pairing_is_private_and_only_an_authenticated_approval_can_install() {
    let account = "0123456789abcdefghjkmnpqrstvwxyz";
    let ws = WorkspaceId("ws-next-pair-1".to_string());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let cloud = Arc::new(SharedPairingCloud::default());
    let (owner, owner_user, owner_dir, owner_task) =
        build_device_engine("next-pair-a", account, cloud.clone(), clock.clone());
    let (peer, peer_user, peer_dir, peer_task) =
        build_device_engine("next-pair-b", account, cloud.clone(), clock.clone());
    let genesis = create_encrypted_workspace_on_device(
        &owner,
        &cloud,
        account,
        &ws,
        "next_pair_create_00001",
    )
    .await;
    let new = || {
        NextPairing::new(
            &ServerId::official_cloud(),
            account,
            ws.clone(),
            "Vault",
            &genesis,
        )
        .unwrap()
    };
    let permit = owner
        .desktop_personal_read(&ws, account, "trusted", true)
        .await
        .unwrap();
    let trusted = || {
        let session = new();
        session.bind_approver("trusted", &permit).unwrap();
        session
    };
    // A new request is never a replacement route for an existing personal device.
    assert!(
        owner
            .desktop_personal_pairing(&new(), PairingStep::Start)
            .await
            .is_err()
    );
    let abandoned = new();
    assert!(matches!(
        peer.desktop_personal_pairing(&abandoned, PairingStep::Start)
            .await
            .unwrap(),
        PairingEvent::Show { .. }
    ));
    *peer_user.account_id.lock() = Some("other-account".into());
    assert!(
        peer.desktop_personal_pairing(&abandoned, PairingStep::Check)
            .await
            .is_err()
    );
    *peer_user.account_id.lock() = Some(account.into());
    assert!(
        peer.desktop_personal_pairing(&abandoned, PairingStep::Check)
            .await
            .is_err()
    );
    assert!(peer.pinned_mode(&ws).is_none());
    let pending = new();
    let PairingEvent::Show {
        code, verification, ..
    } = peer
        .desktop_personal_pairing(&pending, PairingStep::Start)
        .await
        .unwrap()
    else {
        panic!("host display required")
    };
    assert!(
        peer.desktop_personal_pairing(&pending, PairingStep::Start)
            .await
            .is_err()
    );
    assert!(
        exec_json(
            &peer,
            &WorkspaceId("__account__".into()),
            "desktop_account_pairing_request",
            json!({}),
        )
        .await
        .unwrap()
        .is_null()
    );
    assert!(matches!(
        peer.desktop_personal_pairing(&pending, PairingStep::Check)
            .await
            .unwrap(),
        PairingEvent::State(PairingState::Waiting)
    ));
    // An unrelated window's open reader cannot authorize an inspection.
    assert!(
        owner
            .desktop_personal_pairing(&new(), PairingStep::Inspect(code.clone()))
            .await
            .is_err()
    );
    let stranger = new();
    stranger.bind_approver("other", &permit).unwrap();
    assert!(
        owner
            .desktop_personal_pairing(&stranger, PairingStep::Inspect(code.clone()))
            .await
            .is_err()
    );
    let inspection = trusted();
    assert!(
        owner
            .desktop_personal_pairing(&inspection, PairingStep::Approve)
            .await
            .is_err()
    );
    let PairingEvent::Confirm {
        verification: displayed,
        ..
    } = owner
        .desktop_personal_pairing(&inspection, PairingStep::Inspect(code.clone()))
        .await
        .unwrap()
    else {
        panic!("host confirmation required")
    };
    assert_eq!(displayed, verification);
    *owner_user.account_id.lock() = Some("other-account".into());
    assert!(
        owner
            .desktop_personal_pairing(&inspection, PairingStep::Approve)
            .await
            .is_err()
    );
    *owner_user.account_id.lock() = Some(account.into());
    assert!(
        owner
            .desktop_personal_pairing(&inspection, PairingStep::Approve)
            .await
            .is_err()
    );
    let second = trusted();
    assert!(matches!(
        owner
            .desktop_personal_pairing(&second, PairingStep::Inspect(code.clone()))
            .await
            .unwrap(),
        PairingEvent::Confirm { .. }
    ));
    assert!(matches!(
        owner
            .desktop_personal_pairing(&second, PairingStep::Approve)
            .await
            .unwrap(),
        PairingEvent::State(PairingState::Approved)
    ));
    assert!(
        owner
            .desktop_personal_pairing(&second, PairingStep::Approve)
            .await
            .is_err()
    );
    assert!(
        owner
            .desktop_personal_pairing(&trusted(), PairingStep::Inspect(code))
            .await
            .is_err()
    );
    assert!(matches!(
        peer.desktop_personal_pairing(&pending, PairingStep::Check)
            .await
            .unwrap(),
        PairingEvent::State(PairingState::Joined)
    ));
    let opened = exec_json(
        &peer,
        &ws,
        "desktop_open",
        json!({"expectedAccountId":account}),
    )
    .await
    .unwrap();
    assert_eq!(opened["hasCurrentKey"], true);
    assert_eq!(opened["genesisHash"], genesis);
    assert!(
        peer.desktop_personal_pairing(&new(), PairingStep::Start)
            .await
            .is_err()
    );
    owner_task.abort();
    peer_task.abort();
    drop(std::fs::remove_dir_all(owner_dir));
    drop(std::fs::remove_dir_all(peer_dir));
}

#[tokio::test]
async fn next_personal_pairing_expiry_decline_and_withdrawal_never_install() {
    let account = "0123456789abcdefghjkmnpqrstvwxyz";
    let ws = WorkspaceId("ws-next-pair-2".into());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let cloud = Arc::new(SharedPairingCloud::default());
    let (owner, _, owner_dir, owner_task) =
        build_device_engine("next-pair-c", account, cloud.clone(), clock.clone());
    let (peer, _, peer_dir, peer_task) =
        build_device_engine("next-pair-d", account, cloud.clone(), clock.clone());
    let genesis = create_encrypted_workspace_on_device(
        &owner,
        &cloud,
        account,
        &ws,
        "next_pair_create_00002",
    )
    .await;
    let permit = owner
        .desktop_personal_read(&ws, account, "trusted", true)
        .await
        .unwrap();
    let new = || {
        NextPairing::new(
            &ServerId::official_cloud(),
            account,
            ws.clone(),
            "Vault",
            &genesis,
        )
        .unwrap()
    };
    for outcome in [
        PairingState::Declined,
        PairingState::Withdrawn,
        PairingState::Expired,
    ] {
        let pending = new();
        let PairingEvent::Show { code, .. } = peer
            .desktop_personal_pairing(&pending, PairingStep::Start)
            .await
            .unwrap()
        else {
            panic!("host display required")
        };
        let inspection = new();
        inspection.bind_approver("trusted", &permit).unwrap();
        assert!(matches!(
            owner
                .desktop_personal_pairing(&inspection, PairingStep::Inspect(code.clone()))
                .await
                .unwrap(),
            PairingEvent::Confirm { .. }
        ));
        match outcome {
            PairingState::Declined => {
                assert!(matches!(
                    owner
                        .desktop_personal_pairing(&inspection, PairingStep::Decline)
                        .await
                        .unwrap(),
                    PairingEvent::State(PairingState::Declined)
                ));
            }
            PairingState::Withdrawn => {
                assert!(matches!(
                    peer.desktop_personal_pairing(&pending, PairingStep::Withdraw)
                        .await
                        .unwrap(),
                    PairingEvent::State(PairingState::Withdrawn)
                ));
            }
            PairingState::Expired => clock.advance_ms(11 * 60_000),
            _ => unreachable!(),
        }
        assert!(!matches!(
            owner
                .desktop_personal_pairing(&inspection, PairingStep::Approve)
                .await,
            Ok(PairingEvent::State(PairingState::Approved))
        ));
        let replay = new();
        replay.bind_approver("trusted", &permit).unwrap();
        assert!(
            owner
                .desktop_personal_pairing(&replay, PairingStep::Inspect(code))
                .await
                .is_err()
        );
        assert!(
            matches!(peer.desktop_personal_pairing(&pending, PairingStep::Check).await.unwrap(),
            PairingEvent::State(state) if state == outcome)
        );
        assert!(peer.pinned_mode(&ws).is_none());
        assert!(!peer.is_workspace_unlocked(&ws));
    }
    owner_task.abort();
    peer_task.abort();
    drop(std::fs::remove_dir_all(owner_dir));
    drop(std::fs::remove_dir_all(peer_dir));
}

#[tokio::test]
async fn next_pairing_withdraw_unsupported_fallback_verifies_remote_and_refuses_ambiguity() {
    let account = "0123456789abcdefghjkmnpqrstvwxyz";
    let ws = WorkspaceId("ws-next-withdraw-fallback".to_string());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let cloud = Arc::new(SharedPairingCloud::default());
    cloud
        .withdraw_unsupported
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let (owner, _, owner_dir, owner_task) =
        build_device_engine("next-wf-o", account, cloud.clone(), clock.clone());
    let (peer, _, peer_dir, peer_task) =
        build_device_engine("next-wf-p", account, cloud.clone(), clock.clone());
    let genesis = create_encrypted_workspace_on_device(
        &owner,
        &cloud,
        account,
        &ws,
        "next_pair_withdraw_0001",
    )
    .await;
    let permit = owner
        .desktop_personal_read(&ws, account, "trusted", true)
        .await
        .unwrap();
    let new = || {
        NextPairing::new(
            &ServerId::official_cloud(),
            account,
            ws.clone(),
            "Vault",
            &genesis,
        )
        .unwrap()
    };

    // 1. Happy path: Unsupported -> verified read -> decline -> post-read proof -> Withdrawn.
    let pending = new();
    let PairingEvent::Show { code, .. } = peer
        .desktop_personal_pairing(&pending, PairingStep::Start)
        .await
        .unwrap()
    else {
        panic!("expected Show")
    };
    assert!(matches!(
        peer.desktop_personal_pairing(&pending, PairingStep::Withdraw)
            .await
            .unwrap(),
        PairingEvent::State(PairingState::Withdrawn)
    ));
    assert_eq!(
        cloud
            .decline_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    assert!(matches!(
        peer.desktop_personal_pairing(&pending, PairingStep::Check)
            .await
            .unwrap(),
        PairingEvent::State(PairingState::Withdrawn)
    ));
    let replay = new();
    replay.bind_approver("trusted", &permit).unwrap();
    assert!(
        owner
            .desktop_personal_pairing(&replay, PairingStep::Inspect(code))
            .await
            .is_err()
    );
    assert!(peer.pinned_mode(&ws).is_none());

    // 2. Non-Unsupported error must NOT fall back to decline.
    let pending2 = new();
    let _ = peer
        .desktop_personal_pairing(&pending2, PairingStep::Start)
        .await
        .unwrap();
    cloud
        .decline_calls
        .store(0, std::sync::atomic::Ordering::SeqCst);
    *cloud.fail_withdraw.lock() = Some(BackendError::Network("relay offline".into()));
    assert!(
        peer.desktop_personal_pairing(&pending2, PairingStep::Withdraw)
            .await
            .is_err()
    );
    assert_eq!(
        cloud
            .decline_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        0
    );

    // 3. Mismatched request_tag_hex on pairing_read must return Unknown without declining.
    cloud
        .tamper_read_tag
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(matches!(
        peer.desktop_personal_pairing(&pending2, PairingStep::Withdraw)
            .await
            .unwrap(),
        PairingEvent::State(PairingState::Unknown)
    ));
    assert_eq!(
        cloud
            .decline_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        0
    );
    cloud
        .tamper_read_tag
        .store(false, std::sync::atomic::Ordering::SeqCst);

    // 4. Existing approval/delivery before decline must abort without calling decline.
    cloud
        .inject_claim_approval_before_decline
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(matches!(
        peer.desktop_personal_pairing(&pending2, PairingStep::Withdraw)
            .await
            .unwrap(),
        PairingEvent::State(PairingState::Unknown)
    ));
    assert_eq!(
        cloud
            .decline_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        0
    );

    // 5. Non-Declined reply from pairing_decline must return Unknown.
    *cloud.decline_override_status.lock() = Some(AccountPairingStatus::Pending);
    assert!(matches!(
        peer.desktop_personal_pairing(&pending2, PairingStep::Withdraw)
            .await
            .unwrap(),
        PairingEvent::State(PairingState::Unknown)
    ));
    assert_eq!(
        cloud
            .decline_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        1
    );

    // 6. Racing approval/delivery appearing after decline must return Unknown (not Withdrawn).
    cloud
        .inject_claim_approval_after_decline
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(matches!(
        peer.desktop_personal_pairing(&pending2, PairingStep::Withdraw)
            .await
            .unwrap(),
        PairingEvent::State(PairingState::Unknown)
    ));
    assert_eq!(
        cloud
            .decline_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        2
    );

    owner_task.abort();
    peer_task.abort();
    drop(std::fs::remove_dir_all(owner_dir));
    drop(std::fs::remove_dir_all(peer_dir));
}

#[tokio::test]
async fn desktop_account_pairing_requester_direction_request_install_and_open() {
    let account_id = "0123456789abcdefghjkmnpqrstvwxyz";
    let ws = WorkspaceId("ws-pair-req-1".to_string());
    let cloud = Arc::new(SharedPairingCloud::default());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

    let (device_a, _ba, dir_a, task_a) =
        build_device_engine("req-a", account_id, Arc::clone(&cloud), Arc::clone(&clock));
    let dir_b = make_temp_dir("req-b");
    let kek = Arc::new(TestKekPort::default());
    let (device_b, backend_b, task_b) = build_device_engine_at(
        &dir_b,
        kek.clone(),
        account_id,
        cloud.clone(),
        clock.clone(),
    );

    let genesis_hash = create_encrypted_workspace_on_device(
        &device_a,
        &cloud,
        account_id,
        &ws,
        "req_pair_create_000001",
    )
    .await;
    let hints = json!([{
        "workspaceId": ws.0,
        "name": "Vault",
        "genesisHash": genesis_hash,
    }]);

    // 1. Device B starts account pairing (requester-shows).
    let req_state = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_request_account_pairing",
        json!({ "hints": hints }),
    )
    .await
    .expect("desktop_request_account_pairing");
    assert_eq!(req_state["status"], "waiting");
    assert_eq!(req_state["direction"], "requester-shows");
    let pairing_string = req_state["pairingString"]
        .as_str()
        .expect("pairingString")
        .to_string();

    // 2. Device A inspects and approves Device B.
    let preview = exec_json(
        &device_a,
        &WorkspaceId("__account__".into()),
        "desktop_inspect_account_pairing",
        json!({ "pairingString": pairing_string, "hints": hints }),
    )
    .await
    .expect("desktop_inspect_account_pairing");
    let request_id = preview["requestId"]
        .as_str()
        .expect("requestId")
        .to_string();
    let approved = exec_json(
        &device_a,
        &WorkspaceId("__account__".into()),
        "desktop_approve_account_pairing",
        json!({
            "pairingString": pairing_string,
            "requestId": request_id,
            "workspaceIds": [ws.0],
            "hints": hints,
        }),
    )
    .await
    .expect("desktop_approve_account_pairing");
    assert_eq!(approved["workspaces"][0]["outcome"], "admitted");

    // 3. Device B polls, installs custody + pin, and opens the workspace cleanly.
    let polled = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_account_pairing_request",
        json!({ "hints": hints }),
    )
    .await
    .expect("desktop_account_pairing_request");
    assert_eq!(polled["status"], "joined");
    assert_eq!(polled["workspaces"][0]["state"], "joined");
    assert_eq!(polled["workspaces"][0]["approval"], "approved");

    let opened = exec_json(
        &device_b,
        &ws,
        "desktop_open",
        json!({ "expectedAccountId": account_id }),
    )
    .await
    .expect("Device B desktop_open after pairing");
    assert_eq!(opened["hasCurrentKey"], true);
    assert_eq!(opened["genesisHash"], genesis_hash);

    // The control page reopens with a prior observation and passes status.position
    // straight back as history.after, even when the ledger hasn't advanced.
    let history = cloud
        .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeWorkspacesHistory {
            workspace_id: ws.0.clone(),
            from_index: 0,
            limit: None,
        })
        .await
        .unwrap();
    let observed = json!({ "genesisHash": genesis_hash, "length": 1, "headHash": genesis_hash });
    let reopen = json!({ "expectedAccountId": account_id, "observed": observed });
    let reader = exec_json(&device_b, &ws, "desktop_open", reopen.clone())
        .await
        .unwrap();
    assert_eq!(reader["deviceKind"], "personal");
    assert_eq!(reader["hasDeviceCredential"], true);
    let ledger = exec_json(&device_b, &ws, "desktop_ledger_view", json!({}))
        .await
        .unwrap();
    assert_eq!(ledger["recordsHex"], history["recordsHex"]);
    let status = exec_json(&device_b, &ws, "desktop_status", json!({}))
        .await
        .unwrap();
    assert_eq!(status["position"], history["position"]);
    let mut suffix = history.clone();
    suffix["startIndex"] = history["checkpoint"]["length"].clone();
    suffix["recordsHex"] = json!([]);
    let synced = exec_json(
        &device_b,
        &ws,
        "desktop_ingest_ledger_records",
        json!({"page": suffix}),
    )
    .await
    .unwrap();
    assert_eq!(synced["headHash"], history["checkpoint"]["headHash"]);
    assert_eq!(synced["hasCurrentKey"], true);

    // Simulate an existing profile whose old pairing wrote a made-up history position.
    let (records, _) = device_b.load_workspace_records_and_position(&ws);
    let legacy = format!("p1:{}:{}:pair", ws.0, records.len());
    device_b
        .persist_workspace_records(&ws, records, Some(legacy))
        .unwrap();

    // 4. Account switch clears pairing state so a second account never sees Device B's state.
    *backend_b.account_id.lock() = Some("acct-other-user".to_string());
    device_b.clear_runtime_secrets().await;
    let after_switch = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_account_pairing_request",
        json!({ "hints": hints }),
    )
    .await
    .expect("accountPairingRequest after switch");
    assert!(after_switch.is_null());

    drop(device_b);
    task_b.abort();
    let (restarted, _, task) = build_device_engine_at(&dir_b, kek, account_id, cloud, clock);
    let reopened = exec_json(&restarted, &ws, "desktop_open", reopen)
        .await
        .unwrap();
    assert_eq!(reopened["deviceId"], opened["deviceId"]);
    assert_eq!(reopened["hasCurrentKey"], true);
    assert!(reopened["position"].is_null());
    // Forgetting the offset must not discard previously verified originals.
    let mut conflicting = history.clone();
    conflicting["recordsHex"][0] = history["recordsHex"][1].clone();
    let conflict = exec_json(
        &restarted,
        &ws,
        "desktop_ingest_ledger_records",
        json!({ "page": conflicting }),
    )
    .await
    .unwrap_err();
    assert_eq!(conflict.message, "e2ee_local-evidence-conflict");
    let repaired = exec_json(
        &restarted,
        &ws,
        "desktop_ingest_ledger_records",
        json!({"page": history}),
    )
    .await
    .unwrap();
    assert_eq!(repaired["position"], history["position"]);
    assert_eq!(repaired["headHash"], synced["headHash"]);
    task.abort();
    task_a.abort();
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

/// The TS requester retains its device and credential but creates a new authenticated
/// request after restart. Submit the same row under another code via the pairing port.
async fn submit_retained_device(
    cloud: &SharedPairingCloud,
    lookup: &str,
    secret: [u8; 16],
) -> String {
    use loro_e2ee::dto::{AccountPairingDirection, AccountPairingWorkspaceDto};
    use loro_e2ee::loro_e2ee_core::protocol::pairing::{
        decode_pairing_request, derive_pairing_keys, encode_pairing_request, encode_pairing_secret,
        pairing_request_tag,
    };
    let original = cloud.pairing_read(lookup).await.unwrap().unwrap();
    let mut request = decode_pairing_request(&hex::decode(original.request_hex).unwrap()).unwrap();
    let keys = derive_pairing_keys(&secret);
    request.lookup_id = keys.lookup_id;
    cloud
        .pairing_submit(AccountPairingSubmitRequest {
            lookup_id: hex::encode(keys.lookup_id),
            request_hex: hex::encode(encode_pairing_request(&request).unwrap()),
            request_tag_hex: hex::encode(pairing_request_tag(&keys, &request).unwrap()),
            direction: AccountPairingDirection::RequesterShows,
            device_name: request.device_name,
            expires_at: request.expires_at,
            workspaces: original
                .workspaces
                .into_iter()
                .map(|w| AccountPairingWorkspaceDto {
                    workspace_id: w.workspace_id,
                    genesis_hash: w.genesis_hash,
                })
                .collect(),
        })
        .await
        .unwrap();
    encode_pairing_secret(&secret)
}

async fn inspect_for_approval(owner: &LoroE2eeRuntimeEngine, code: &str, hints: &Value) -> Value {
    let preview = exec_json(
        owner,
        &WorkspaceId("__account__".into()),
        "desktop_inspect_account_pairing",
        json!({"pairingString": code, "hints": hints}),
    )
    .await
    .unwrap();
    json!({
        "pairingString": code,
        "requestId": preview["requestId"],
        "workspaceIds": [hints[0]["workspaceId"]],
        "hints": hints,
    })
}

async fn approve_device(owner: &LoroE2eeRuntimeEngine, payload: &Value) -> Value {
    let reply = exec_json(
        owner,
        &WorkspaceId("__account__".into()),
        "desktop_approve_account_pairing",
        payload.clone(),
    )
    .await
    .unwrap();
    reply["workspaces"][0]["outcome"].clone()
}

#[tokio::test]
async fn desktop_account_pairing_reapproval_and_lost_publish_reuse_one_delivery() {
    let account = "0123456789abcdefghjkmnpqrstvwxyz";
    let ws = WorkspaceId("ws-pair-repeat".into());
    let scope = WorkspaceId("__account__".into());
    let cloud = Arc::new(SharedPairingCloud::default());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let (owner, _, owner_dir, owner_task) =
        build_device_engine("repeat-a", account, cloud.clone(), clock.clone());
    let (peer, _, peer_dir, peer_task) =
        build_device_engine("repeat-b", account, cloud.clone(), clock);
    let genesis = create_encrypted_workspace_on_device(
        &owner,
        &cloud,
        account,
        &ws,
        "req_pair_repeat_000001",
    )
    .await;
    let hints = json!([{"workspaceId": ws.0, "genesisHash": genesis}]);
    let request = exec_json(
        &peer,
        &scope,
        "desktop_request_account_pairing",
        json!({"hints": hints}),
    )
    .await
    .unwrap();
    let lookup = request["lookupId"].as_str().unwrap();
    // Model the approval while the requester is offline. Only the second code
    // is still available to the device that will claim and open the workspace.
    let offline = submit_retained_device(&cloud, lookup, [1; 16]).await;
    let first = inspect_for_approval(&owner, &offline, &hints).await;
    assert_eq!(approve_device(&owner, &first).await, "admitted");
    let original = cloud.mailbox.lock()[&ws.0].clone();
    assert_eq!(original.len(), 1);
    let next =
        inspect_for_approval(&owner, request["pairingString"].as_str().unwrap(), &hints).await;
    assert_ne!(first["requestId"], next["requestId"]);
    assert!(
        cloud
            .pairing_claim(lookup)
            .await
            .unwrap()
            .unwrap()
            .approvals
            .is_empty()
    );
    *cloud.lose_publish_reply.lock() = true;
    assert_eq!(approve_device(&owner, &next).await, "awaiting-delivery");
    let published = cloud.pairing_claim(lookup).await.unwrap().unwrap();
    assert_eq!(published.status, AccountPairingStatus::Approved);
    let mut changed = next.clone();
    changed["workspaceIds"] = json!([ws.0, "another-workspace"]);
    let error = exec_json(&owner, &scope, "desktop_approve_account_pairing", changed)
        .await
        .unwrap_err();
    assert_eq!(error.message, "e2ee_pairing-used");
    assert_eq!(approve_device(&owner, &next).await, "admitted");
    assert_eq!(cloud.mailbox.lock()[&ws.0], original);
    let polled = exec_json(
        &peer,
        &scope,
        "desktop_account_pairing_request",
        json!({"hints": hints}),
    )
    .await
    .unwrap();
    assert_eq!(polled["status"], "joined");
    let opened = exec_json(
        &peer,
        &ws,
        "desktop_open",
        json!({"expectedAccountId": account}),
    )
    .await
    .unwrap();
    assert_eq!(opened["hasCurrentKey"], true);

    owner_task.abort();
    peer_task.abort();
    drop(std::fs::remove_dir_all(owner_dir));
    drop(std::fs::remove_dir_all(peer_dir));
}

#[tokio::test]
async fn desktop_account_pairing_approver_direction_code_inspect_decline_and_expiry() {
    let account_id = "0123456789abcdefghjkmnpqrstvwxyz";
    let ws = WorkspaceId("ws-pair-app-1".to_string());
    let cloud = Arc::new(SharedPairingCloud::default());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

    let (device_a, _ba, dir_a, task_a) =
        build_device_engine("app-a", account_id, Arc::clone(&cloud), Arc::clone(&clock));
    let (device_b, _bb, dir_b, task_b) =
        build_device_engine("app-b", account_id, Arc::clone(&cloud), Arc::clone(&clock));

    let genesis_hash = create_encrypted_workspace_on_device(
        &device_a,
        &cloud,
        account_id,
        &ws,
        "req_pair_create_000002",
    )
    .await;
    let hints = json!([{
        "workspaceId": ws.0,
        "name": "Vault",
        "genesisHash": genesis_hash,
    }]);

    // 1. Approver generates a pairing code (approver-shows direction).
    let code_reply = exec_json(
        &device_a,
        &WorkspaceId("__account__".into()),
        "desktop_account_pairing_code",
        json!({}),
    )
    .await
    .expect("desktop_account_pairing_code");
    let pairing_string = code_reply["pairingString"]
        .as_str()
        .expect("pairingString")
        .to_string();

    // 2. Requester submits under that code.
    let req_state = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_request_account_pairing",
        json!({ "pairingString": pairing_string, "hints": hints }),
    )
    .await
    .expect("request approver-shows");
    assert_eq!(req_state["direction"], "approver-shows");
    assert!(req_state["pairingString"].is_null());

    // 3. Approver inspects, then declines; requester observes declined.
    let preview = exec_json(
        &device_a,
        &WorkspaceId("__account__".into()),
        "desktop_inspect_account_pairing",
        json!({ "pairingString": pairing_string, "hints": hints }),
    )
    .await
    .expect("inspect");
    let request_id = preview["requestId"]
        .as_str()
        .expect("requestId")
        .to_string();
    assert_eq!(preview["workspaces"][0]["workspaceId"], ws.0);

    drop(
        exec_json(
            &device_a,
            &WorkspaceId("__account__".into()),
            "desktop_decline_account_pairing",
            json!({ "pairingString": pairing_string, "requestId": request_id, "hints": hints }),
        )
        .await
        .expect("decline"),
    );

    let polled = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_account_pairing_request",
        json!({ "hints": hints }),
    )
    .await
    .expect("poll after decline");
    assert_eq!(polled["status"], "declined");

    // 4. Re-inspecting a declined code fails with e2ee_pairing-used.
    let used_err = exec_json(
        &device_a,
        &WorkspaceId("__account__".into()),
        "desktop_inspect_account_pairing",
        json!({ "pairingString": pairing_string, "hints": hints }),
    )
    .await
    .expect_err("re-inspecting declined code must fail");
    assert!(
        used_err.message.contains("e2ee_pairing-used"),
        "expected e2ee_pairing-used, got: {}",
        used_err.message
    );

    // 5. Expiry check: advance clock past lifetime on a fresh code.
    let req2 = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_request_account_pairing",
        json!({ "hints": hints }),
    )
    .await
    .expect("second request");
    let code2 = req2["pairingString"].as_str().unwrap().to_string();
    clock.advance_ms(11 * 60_000);
    let exp_err = exec_json(
        &device_a,
        &WorkspaceId("__account__".into()),
        "desktop_inspect_account_pairing",
        json!({ "pairingString": code2, "hints": hints }),
    )
    .await
    .expect_err("expired code must fail");
    assert!(
        exp_err.message.contains("e2ee_pairing-expired"),
        "expected e2ee_pairing-expired, got: {}",
        exp_err.message
    );

    task_a.abort();
    task_b.abort();
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn desktop_device_management_lists_revokes_and_rotates_devices() {
    let account_id = "0123456789abcdefghjkmnpqrstvwxyz";
    let ws = WorkspaceId("ws-mgmt-1".to_string());
    let cloud = Arc::new(SharedPairingCloud::default());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

    let (device_a, _ba, dir_a, task_a) =
        build_device_engine("mgmt-a", account_id, Arc::clone(&cloud), Arc::clone(&clock));
    let (device_b, _bb, dir_b, task_b) =
        build_device_engine("mgmt-b", account_id, Arc::clone(&cloud), Arc::clone(&clock));
    let (device_c, _bc, dir_c, task_c) =
        build_device_engine("mgmt-c", account_id, Arc::clone(&cloud), Arc::clone(&clock));

    let genesis_hash = create_encrypted_workspace_on_device(
        &device_a,
        &cloud,
        account_id,
        &ws,
        "req_mgmt_create_000001",
    )
    .await;
    let hints = json!([{
        "workspaceId": ws.0,
        "name": "Vault",
        "genesisHash": genesis_hash,
    }]);

    // Pair Device B and Device C onto the workspace via Device A.
    let mut lookups = BTreeMap::new();
    for dev in [&device_b, &device_c] {
        let req = exec_json(
            dev,
            &WorkspaceId("__account__".into()),
            "desktop_request_account_pairing",
            json!({ "hints": hints }),
        )
        .await
        .expect("request pairing");
        let code = req["pairingString"].as_str().unwrap().to_string();
        let prev = exec_json(
            &device_a,
            &WorkspaceId("__account__".into()),
            "desktop_inspect_account_pairing",
            json!({ "pairingString": code, "hints": hints }),
        )
        .await
        .expect("inspect");
        lookups.insert(
            prev["workspaces"][0]["deviceId"]
                .as_str()
                .unwrap()
                .to_string(),
            req["lookupId"].as_str().unwrap().to_string(),
        );
        drop(
            exec_json(
                &device_a,
                &WorkspaceId("__account__".into()),
                "desktop_approve_account_pairing",
                json!({
                    "pairingString": code,
                    "requestId": prev["requestId"].as_str().unwrap(),
                    "workspaceIds": [ws.0],
                    "hints": hints,
                }),
            )
            .await
            .expect("approve"),
        );
        let done = exec_json(
            dev,
            &WorkspaceId("__account__".into()),
            "desktop_account_pairing_request",
            json!({ "hints": hints }),
        )
        .await
        .expect("install");
        assert_eq!(done["status"], "joined");
    }

    // 1. managementState lists all 3 personal devices with 64-hex transport keys.
    let mgmt = exec_json(&device_a, &ws, "desktop_management_state", json!({}))
        .await
        .expect("desktop_management_state");
    assert_eq!(mgmt["mayRotate"], true);
    let devices = mgmt["devices"].as_array().expect("devices array");
    assert_eq!(devices.len(), 3);
    let others: Vec<&Value> = devices
        .iter()
        .filter(|d| d["self"].as_bool() == Some(false))
        .collect();
    assert_eq!(others.len(), 2);
    let key_b = others[0]["key"].as_str().unwrap().to_string();
    let key_c = others[1]["key"].as_str().unwrap().to_string();
    assert_eq!(key_b.len(), 64);
    assert_eq!(others[0]["mayRevoke"], true);
    assert_eq!(others[0]["mayRevokeAndRotate"], true);

    // 2. revokeDevice (tag 5) removes Device B and sets rotationRequired=true.
    drop(
        exec_json(
            &device_a,
            &ws,
            "desktop_revoke_device",
            json!({ "signingPublicKey": key_b, "confirmedRecoveryOnly": false }),
        )
        .await
        .expect("desktop_revoke_device"),
    );
    let after_revoke = exec_json(&device_a, &ws, "desktop_management_state", json!({}))
        .await
        .expect("managementState after revoke");
    assert_eq!(after_revoke["devices"].as_array().unwrap().len(), 2);
    assert_eq!(after_revoke["rotationRequired"], true);
    let epoch_before_rotate = after_revoke["epoch"].as_u64().unwrap();

    // 3. updateKeys rotates epoch and clears rotationRequired.
    drop(
        exec_json(&device_a, &ws, "desktop_update_keys", json!({}))
            .await
            .expect("desktop_update_keys"),
    );
    let after_rotate = exec_json(&device_a, &ws, "desktop_management_state", json!({}))
        .await
        .expect("managementState after updateKeys");
    assert_eq!(after_rotate["rotationRequired"], false);
    assert!(after_rotate["epoch"].as_u64().unwrap() > epoch_before_rotate);

    // The surviving device needs a new slot after rotation. If inline
    // delivery was skipped and the fallback receipt lost, retry that slot.
    let lookup = &lookups[others[1]["deviceId"].as_str().unwrap()];
    let before = cloud.mailbox.lock()[&ws.0].clone();
    let code = submit_retained_device(&cloud, lookup, [2; 16]).await;
    let retry = inspect_for_approval(&device_a, &code, &hints).await;
    *cloud.omit_inline_delivery.lock() = true;
    cloud.members.lock().machines.lose_next_mailbox_reply = true;
    assert_eq!(approve_device(&device_a, &retry).await, "awaiting-delivery");
    assert_eq!(approve_device(&device_a, &retry).await, "admitted");
    let deliveries = cloud.mailbox.lock()[&ws.0].clone();
    assert_eq!(deliveries.len(), before.len() + 1);
    let (new_id, frame) = deliveries.last().unwrap();
    assert!(before.iter().all(|(id, _)| id != new_id));
    let route = loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing(
        &hex::decode(frame).unwrap(),
    )
    .unwrap();
    assert_eq!(json!(route.epoch), after_rotate["epoch"]);
    assert_eq!(
        hex::encode(route.recipient_device_id),
        others[1]["deviceId"]
    );

    // 4. revokeDeviceAndRotate (tag 12) atomically revokes Device C and bumps epoch.
    let epoch_before_atomic = after_rotate["epoch"].as_u64().unwrap();
    drop(
        exec_json(
            &device_a,
            &ws,
            "desktop_revoke_device_and_rotate",
            json!({ "signingPublicKey": key_c }),
        )
        .await
        .expect("desktop_revoke_device_and_rotate"),
    );
    let after_atomic = exec_json(&device_a, &ws, "desktop_management_state", json!({}))
        .await
        .expect("managementState after revokeAndRotate");
    assert_eq!(after_atomic["devices"].as_array().unwrap().len(), 1);
    assert_eq!(after_atomic["rotationRequired"], false);
    assert!(after_atomic["epoch"].as_u64().unwrap() > epoch_before_atomic);
    // A new code for the retired identity cannot reinstate its admission.
    let code = submit_retained_device(&cloud, lookup, [3; 16]).await;
    let revoked = inspect_for_approval(&device_a, &code, &hints).await;
    assert_eq!(approve_device(&device_a, &revoked).await, "not-admitted");
    assert_eq!(cloud.mailbox.lock()[&ws.0], deliveries);

    task_a.abort();
    task_b.abort();
    task_c.abort();
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
    drop(std::fs::remove_dir_all(&dir_c));
}

#[tokio::test]
async fn interrupted_revoke_and_rotate_reports_update_pending_and_second_revoke_completes_it() {
    let account_id = "0123456789abcdefghjkmnpqrstvwxyz";
    let cloud = Arc::new(SharedPairingCloud::default());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let (device_a, _ba, dir_a, task_a) =
        build_device_engine("int-a", account_id, Arc::clone(&cloud), Arc::clone(&clock));
    let (device_b, _bb, dir_b, task_b) =
        build_device_engine("int-b", account_id, Arc::clone(&cloud), Arc::clone(&clock));

    let ws = WorkspaceId("ws-mgmt-interrupt".into());
    let genesis_hash = create_encrypted_workspace_on_device(
        &device_a,
        &cloud,
        account_id,
        &ws,
        "req_int_create_000001",
    )
    .await;
    let hints = json!([{ "workspaceId": ws.0, "name": "Vault", "genesisHash": genesis_hash }]);

    // Pair Device B onto Device A's workspace.
    let req = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_request_account_pairing",
        json!({ "workspaceId": ws.0, "deviceName": "Studio-Mac · macOS 15.4.1", "hints": hints }),
    )
    .await
    .expect("request pairing");
    let code = req["pairingString"].as_str().unwrap().to_string();
    let prev = exec_json(
        &device_a,
        &WorkspaceId("__account__".into()),
        "desktop_inspect_account_pairing",
        json!({ "pairingString": code, "hints": hints }),
    )
    .await
    .expect("inspect");
    assert_eq!(prev["deviceName"], "Studio-Mac · macOS 15.4.1");
    drop(
        exec_json(
            &device_a,
            &WorkspaceId("__account__".into()),
            "desktop_approve_account_pairing",
            json!({
                "pairingString": code,
                "requestId": prev["requestId"].as_str().unwrap(),
                "workspaceIds": [ws.0],
                "hints": hints,
            }),
        )
        .await
        .expect("approve"),
    );
    let done = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_account_pairing_request",
        json!({ "hints": hints }),
    )
    .await
    .expect("install");
    assert_eq!(done["status"], "joined");

    let mgmt_before = exec_json(&device_a, &ws, "desktop_management_state", json!({}))
        .await
        .expect("managementState before");
    let key_b = mgmt_before["devices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["self"].as_bool() == Some(false))
        .unwrap()["key"]
        .as_str()
        .unwrap()
        .to_string();
    let epoch_before = mgmt_before["epoch"].as_u64().unwrap();

    // Inject a single commit_staged_epoch failure during revokeDeviceAndRotate so a staged candidate stays behind.
    cloud
        .fail_next_commit_staged_epoch
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let failed = exec_json(
        &device_a,
        &ws,
        "desktop_revoke_device_and_rotate",
        json!({ "signingPublicKey": key_b }),
    )
    .await;
    assert!(
        failed.is_err(),
        "first revokeAndRotate must fail on injected append error"
    );

    let mid = exec_json(&device_a, &ws, "desktop_management_state", json!({}))
        .await
        .expect("managementState after interrupted revoke");
    assert_eq!(
        mid["updatePending"], true,
        "staged candidate must surface updatePending=true in managementState"
    );

    // Clicking revoke again must resume the staged rotation and finish cleanly.
    drop(
        exec_json(
            &device_a,
            &ws,
            "desktop_revoke_device_and_rotate",
            json!({ "signingPublicKey": key_b }),
        )
        .await
        .expect("second revokeAndRotate must recover pending rotation and succeed"),
    );

    let after = exec_json(&device_a, &ws, "desktop_management_state", json!({}))
        .await
        .expect("managementState after recovery");
    assert_eq!(after["updatePending"], false);
    assert_eq!(after["rotationRequired"], false);
    assert_eq!(after["devices"].as_array().unwrap().len(), 1);
    assert!(after["epoch"].as_u64().unwrap() > epoch_before);

    task_a.abort();
    task_b.abort();
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn in_flight_pairing_poll_does_not_overwrite_cancelled_or_restarted_request() {
    let account_id = "0123456789abcdefghjkmnpqrstvwxyz";
    let cloud = Arc::new(SharedPairingCloud::default());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let (device_a, _ba, dir_a, task_a) =
        build_device_engine("race-a", account_id, Arc::clone(&cloud), Arc::clone(&clock));
    let (device_b, _bb, dir_b, task_b) =
        build_device_engine("race-b", account_id, Arc::clone(&cloud), Arc::clone(&clock));

    let ws = WorkspaceId("ws-pair-race".into());
    let genesis_hash = create_encrypted_workspace_on_device(
        &device_a,
        &cloud,
        account_id,
        &ws,
        "req_race_create_000001",
    )
    .await;
    let hints = json!([{ "workspaceId": ws.0, "name": "Vault", "genesisHash": genesis_hash }]);

    // 1. Start request A, hold an in-flight poll on pairing_claim, then cancel & restart into request B.
    let req_a = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_request_account_pairing",
        json!({ "workspaceId": ws.0, "hints": hints }),
    )
    .await
    .expect("request A");
    let lookup_a = req_a["lookupId"].as_str().unwrap().to_string();

    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    *cloud.claim_gate.lock() = Some((Arc::clone(&entered), Arc::clone(&release)));

    let poll_engine = Arc::clone(&device_b);
    let poll_hints = hints.clone();
    let poll_task = tokio::spawn(async move {
        exec_json(
            &poll_engine,
            &WorkspaceId("__account__".into()),
            "desktop_account_pairing_request",
            json!({ "hints": poll_hints }),
        )
        .await
    });
    entered.notified().await;

    // While poll A is in flight, cancel A and start a new request B (same sequence as UI restart()).
    drop(
        exec_json(
            &device_b,
            &WorkspaceId("__account__".into()),
            "desktop_cancel_account_pairing",
            json!({ "expectedLookupId": lookup_a }),
        )
        .await
        .expect("cancel A"),
    );
    let req_b = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_request_account_pairing",
        json!({ "workspaceId": ws.0, "hints": hints }),
    )
    .await
    .expect("request B");
    let lookup_b = req_b["lookupId"].as_str().unwrap().to_string();
    assert_ne!(lookup_a, lookup_b);

    // Release in-flight poll A; it must NOT resurrect A over B.
    release.notify_one();
    let poll_res = poll_task.await.expect("poll join").expect("poll ok");
    assert_eq!(
        poll_res["lookupId"], lookup_b,
        "stale poll A must return current active request B instead of A"
    );

    let after_restart = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_account_pairing_request",
        json!({ "hints": hints }),
    )
    .await
    .expect("subsequent poll");
    assert_eq!(after_restart["lookupId"], lookup_b);

    // 2. Now hold a poll for B, cancel B (leaving no active request), mark B declined on the server,
    //    release poll B -> state must stay null and poll must return null.
    let entered2 = Arc::new(tokio::sync::Notify::new());
    let release2 = Arc::new(tokio::sync::Notify::new());
    *cloud.claim_gate.lock() = Some((Arc::clone(&entered2), Arc::clone(&release2)));

    let poll_engine2 = Arc::clone(&device_b);
    let poll_hints2 = hints.clone();
    let poll_task2 = tokio::spawn(async move {
        exec_json(
            &poll_engine2,
            &WorkspaceId("__account__".into()),
            "desktop_account_pairing_request",
            json!({ "hints": poll_hints2 }),
        )
        .await
    });
    entered2.notified().await;

    drop(
        exec_json(
            &device_b,
            &WorkspaceId("__account__".into()),
            "desktop_cancel_account_pairing",
            json!({ "expectedLookupId": lookup_b }),
        )
        .await
        .expect("cancel B"),
    );
    cloud.pairing_claims.lock().insert(
        lookup_b.clone(),
        AccountPairingClaimReply {
            status: AccountPairingStatus::Declined,
            approvals: Vec::new(),
        },
    );
    release2.notify_one();
    let poll_res2 = poll_task2.await.expect("poll2 join").expect("poll2 ok");
    assert_eq!(
        poll_res2["status"], "expired",
        "stale declined poll must keep cancelled terminal state instead of overwriting it; got {poll_res2}"
    );
    let after_cancel = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_account_pairing_request",
        json!({ "hints": hints }),
    )
    .await
    .expect("poll after cancel");
    assert_eq!(after_cancel["status"], "expired");

    task_a.abort();
    task_b.abort();
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn offline_request_account_pairing_reports_pairing_unavailable_not_invalid_input() {
    let account_id = "0123456789abcdefghjkmnpqrstvwxyz";
    let cloud = Arc::new(SharedPairingCloud::default());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
    let (device_a, _ba, dir_a, task_a) =
        build_device_engine("off-a", account_id, Arc::clone(&cloud), Arc::clone(&clock));
    let (device_b, _bb, dir_b, task_b) =
        build_device_engine("off-b", account_id, Arc::clone(&cloud), Arc::clone(&clock));

    let ws = WorkspaceId("ws-pair-offline".into());
    let genesis_hash = create_encrypted_workspace_on_device(
        &device_a,
        &cloud,
        account_id,
        &ws,
        "req_off_create_000001",
    )
    .await;
    let hints = json!([{ "workspaceId": ws.0, "name": "Vault", "genesisHash": genesis_hash }]);

    // Offline: ledger history fetch fails -> must report pairing-unavailable, not invalid-input.
    cloud
        .fail_history
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let offline_err = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_request_account_pairing",
        json!({ "workspaceId": ws.0, "hints": hints }),
    )
    .await
    .expect_err("offline request must fail");
    assert_eq!(
        offline_err.message, "e2ee_pairing-unavailable",
        "offline fetch failure must map to e2ee_pairing-unavailable, got {:?}",
        offline_err
    );

    // Online with an unmatched workspace -> still invalid-input.
    cloud
        .fail_history
        .store(false, std::sync::atomic::Ordering::SeqCst);
    let empty_err = exec_json(
        &device_b,
        &WorkspaceId("__account__".into()),
        "desktop_request_account_pairing",
        json!({ "workspaceId": "ws-unknown", "hints": [] }),
    )
    .await
    .expect_err("unmatched hints must fail");
    assert_eq!(empty_err.message, "e2ee_invalid-input");

    task_a.abort();
    task_b.abort();
    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn desktop_legacy_creation_reopen_by_request_id_enumerates_isolates_accounts_and_keeps_pending()
 {
    let account_a = "acct-a-legacy-creation";
    let account_b = "acct-b-legacy-creation";
    let req_pending = "req_legacy_pending_0001";
    let req_completed = "req_legacy_done_00001";
    let ws_done = WorkspaceId("ws-legacy-done-0001".to_string());
    let ws_uncreated = WorkspaceId("ws-legacy-pending-001".to_string());

    let dir = make_temp_dir("legacy-creation-reopen");
    let kek = Arc::new(TestKekPort::default());
    let cloud = Arc::new(SharedPairingCloud::default());
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

    // Seed one pending creation (no recordCreated) and one completed creation under account A.
    let (engine_seed, _b1, task_seed) = build_device_engine_at(
        &dir,
        Arc::clone(&kek),
        account_a,
        Arc::clone(&cloud),
        Arc::clone(&clock),
    );
    let prep_pending = exec_json(
        &engine_seed,
        &WorkspaceId("__account__".into()),
        "desktop_prepare_creation",
        json!({
            "accountId": account_a,
            "requestId": req_pending,
            "name": "Pending Vault",
            "slug": "pending-vault",
        }),
    )
    .await
    .expect("prepare pending creation");
    let pending_gh = prep_pending["genesisHashHex"].as_str().unwrap().to_string();
    let done_gh = create_encrypted_workspace_on_device(
        &engine_seed,
        &cloud,
        account_a,
        &ws_done,
        req_completed,
    )
    .await;
    task_seed.abort();
    drop(engine_seed);

    // Reopen as account A: existing creations journal enumerates both records, keeps pending
    // creation Prepared (not Completed), matches retries by requestId, and rejects conflicts.
    let (engine_a, _ba, task_a) = build_device_engine_at(
        &dir,
        Arc::clone(&kek),
        account_a,
        Arc::clone(&cloud),
        Arc::clone(&clock),
    );
    let map_a = engine_a
        .load_creations_map()
        .await
        .expect("load creations map as A");
    assert_eq!(map_a.len(), 2);

    let pending_entry = map_a
        .get(&creation_key(account_a, req_pending))
        .expect("pending creation must survive reopen");
    assert_eq!(pending_entry.account_id, account_a);
    assert_eq!(pending_entry.request_id, req_pending);
    assert_eq!(pending_entry.genesis_hash_hex, pending_gh);
    assert_eq!(pending_entry.stage, DesktopCreationStage::Prepared);
    assert!(pending_entry.bound_workspace_id.is_none());

    let done_entry = map_a
        .get(&creation_key(account_a, req_completed))
        .expect("completed creation must survive reopen");
    assert_eq!(done_entry.account_id, account_a);
    assert_eq!(done_entry.request_id, req_completed);
    assert_eq!(done_entry.genesis_hash_hex, done_gh);
    assert_eq!(done_entry.stage, DesktopCreationStage::Completed);
    assert_eq!(
        done_entry.bound_workspace_id.as_deref(),
        Some(ws_done.0.as_str())
    );

    let retry_pending = exec_json(
        &engine_a,
        &WorkspaceId("__account__".into()),
        "desktop_prepare_creation",
        json!({
            "accountId": account_a,
            "requestId": req_pending,
            "name": "Pending Vault",
            "slug": "pending-vault",
        }),
    )
    .await
    .expect("same-account retry by requestId must return original preparation");
    assert_eq!(retry_pending, prep_pending);

    let conflict_err = exec_json(
        &engine_a,
        &WorkspaceId("__account__".into()),
        "desktop_prepare_creation",
        json!({
            "accountId": account_a,
            "requestId": req_pending,
            "name": "Pending Vault",
            "slug": "other-slug",
        }),
    )
    .await
    .expect_err("same requestId with different slug must conflict");
    assert_eq!(conflict_err.kind, PortErrorKind::Conflict);
    assert_eq!(conflict_err.message, "e2ee_conflict");

    // Pending creation must not be openable or reported as a completed workspace.
    let open_err = exec_json(
        &engine_a,
        &ws_uncreated,
        "desktop_open",
        json!({ "expectedAccountId": account_a }),
    )
    .await
    .expect_err("pending creation cannot open as completed");
    assert_eq!(open_err.kind, PortErrorKind::NotFound);
    assert_eq!(open_err.message, "e2ee_missing-binding");
    let status_err = exec_json(
        &engine_a,
        &ws_uncreated,
        "desktop_status",
        json!({ "expectedAccountId": account_a }),
    )
    .await
    .expect_err("pending creation cannot report open status");
    assert_eq!(status_err.kind, PortErrorKind::NotFound);
    assert_eq!(status_err.message, "e2ee_missing-binding");

    task_a.abort();
    drop(engine_a);

    // Reopen as account B: account A's entries are isolated by account_id + creation_key.
    let (engine_b, _bb, task_b) = build_device_engine_at(
        &dir,
        Arc::clone(&kek),
        account_b,
        Arc::clone(&cloud),
        Arc::clone(&clock),
    );
    let map_b = engine_b
        .load_creations_map()
        .await
        .expect("load creations map as B");
    assert!(!map_b.contains_key(&creation_key(account_b, req_pending)));
    assert!(!map_b.contains_key(&creation_key(account_b, req_completed)));
    assert_eq!(
        map_b
            .values()
            .filter(|entry| entry.account_id == account_b)
            .count(),
        0
    );

    let cross_err = exec_json(
        &engine_b,
        &WorkspaceId("__account__".into()),
        "desktop_prepare_creation",
        json!({
            "accountId": account_a,
            "requestId": req_pending,
            "name": "Pending Vault",
            "slug": "pending-vault",
        }),
    )
    .await
    .expect_err("account B must not replay account A's pending creation");
    assert_eq!(cross_err.kind, PortErrorKind::Forbidden);
    assert_eq!(cross_err.message, "e2ee_account_mismatch");

    // Reusing the same requestId under account B creates a distinct scoped entry without
    // overwriting or exposing account A's pending record.
    let prep_b = exec_json(
        &engine_b,
        &WorkspaceId("__account__".into()),
        "desktop_prepare_creation",
        json!({
            "accountId": account_b,
            "requestId": req_pending,
            "name": "Pending Vault",
            "slug": "pending-vault",
        }),
    )
    .await
    .expect("account B prepare with same requestId stays isolated");
    assert_ne!(prep_b["genesisHashHex"], prep_pending["genesisHashHex"]);

    let map_after = engine_b
        .load_creations_map()
        .await
        .expect("reload creations map after B prepare");
    let a_after = map_after
        .get(&creation_key(account_a, req_pending))
        .expect("account A pending entry preserved");
    assert_eq!(a_after.genesis_hash_hex, pending_gh);
    assert_eq!(a_after.stage, DesktopCreationStage::Prepared);
    assert!(a_after.bound_workspace_id.is_none());
    assert_eq!(
        map_after
            .get(&creation_key(account_b, req_pending))
            .expect("account B entry created")
            .genesis_hash_hex,
        prep_b["genesisHashHex"].as_str().unwrap()
    );

    task_b.abort();
    drop(engine_b);
    drop(std::fs::remove_dir_all(&dir));
}

#[cfg(test)]
#[path = "desktop_member_tests.rs"]
mod member_tests;
