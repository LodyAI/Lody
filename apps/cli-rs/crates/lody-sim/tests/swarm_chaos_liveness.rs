#![forbid(unsafe_code)]

mod common;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use common::{
    SimClientNode, assert_bytes_absent, assert_cloud_stores_only_ciphertext, render_today_outline,
};
use lody_client::today::{
    TodayCommand, TodayNodeView, TodayOutline, TodayPasteKind, TodayRichText, parse_today_date,
};
use lody_client::{
    E2EE_REASON_PENDING_WIPE, E2EE_REASON_SEALING_HELD, LodyClientPort, encode_key_bundle_cbor,
};
use lody_ports::{ClockPort, PortErrorKind, WorkspaceId};
use lody_sim::SimClock;
use loro::{ExportMode, LoroDoc, VersionVector};
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    MemberEvidenceFields, sign_member_evidence_with_rnd,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::KeyBundle;
use loro_e2ee::loro_e2ee_core::{DeviceId, GroupId, ProtocolProfile};
use loro_e2ee::{
    AccountPairingClaimReply, AccountPairingDeclineReply, AccountPairingPublishReply,
    AccountPairingPublishRequest, AccountPairingRequestRecord, AccountPairingSubmitRequest,
    AccountPairingSummary, AccountPairingWithdrawReply, AppendLedgerReceipt, BackendError,
    E2eeBackend, EnvelopePage, EpochStagedGroupDto, LedgerPage, PairingWireMsg,
    RecoveryVaultCasOutcome, RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto,
    SignedSnapshotRecord, SimBackendOp, SimControlCloud, StageToken, StagedEpochBundle,
};
use loro_repo_engine::SimStreamsCloud;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tempfile::TempDir;

const MAX_HEAL_ROUNDS: usize = 6;
const MAX_HEAL_CLOUD_REQUESTS: u64 = 72;
const MAX_STEADY_STATE_CLOUD_REQUESTS: u64 = 18;

const CHAOS_SEEDS: [u64; 16] = [
    0x5EED_0001_A11C_E001,
    0x5EED_0002_B22D_F002,
    0x5EED_0003_C33E_1003,
    0x5EED_0004_D44F_2004,
    0x5EED_0005_E550_3005,
    0x5EED_0006_F661_4006,
    0x5EED_0007_1772_5007,
    0x5EED_0008_2883_6008,
    0x5EED_0009_3994_7009,
    0x5EED_000A_4AA5_800A,
    0x5EED_000B_5BB6_900B,
    0x5EED_000C_6CC7_A00C,
    0x5EED_000D_7DD8_B00D,
    0x5EED_000E_8EE9_C00E,
    0x5EED_000F_9FFA_D00F,
    0x5EED_0010_A00B_E010,
];

/// Deterministic SplitMix64 PRNG for fault subset sampling and swarm scheduling.
struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn gen_range(&mut self, upper: usize) -> usize {
        if upper == 0 {
            return 0;
        }
        (self.next_u64() as usize) % upper
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum ChaosFault {
    NetworkPartition,
    PacketDrop,
    Reorder,
    ClockSkew,
    ReconnectBurst,
    WipeRace,
}

impl ChaosFault {
    const ALL: [Self; 6] = [
        Self::NetworkPartition,
        Self::PacketDrop,
        Self::Reorder,
        Self::ClockSkew,
        Self::ReconnectBurst,
        Self::WipeRace,
    ];

    fn label(self) -> &'static str {
        match self {
            Self::NetworkPartition => "network_partition",
            Self::PacketDrop => "packet_drop",
            Self::Reorder => "reorder",
            Self::ClockSkew => "clock_skew",
            Self::ReconnectBurst => "reconnect_burst",
            Self::WipeRace => "wipe_race",
        }
    }
}

fn sample_fault_subset(rng: &mut SplitMix64, seed_idx: usize) -> BTreeSet<ChaosFault> {
    let mut set = BTreeSet::new();
    // Guarantee deterministic coverage of every single fault class across the 16-seed suite
    // while keeping each seed's subset randomized (2..=6 faults per seed).
    let anchor = ChaosFault::ALL[seed_idx % ChaosFault::ALL.len()];
    set.insert(anchor);
    for &fault in &ChaosFault::ALL {
        if (rng.next_u64() & 1) == 1 {
            set.insert(fault);
        }
    }
    if set.len() < 2 {
        let extra = ChaosFault::ALL[(seed_idx + 1 + rng.gen_range(5)) % ChaosFault::ALL.len()];
        set.insert(extra);
    }
    set
}

struct ChaosCloudProxy {
    inner: Arc<SimControlCloud>,
    partitioned: AtomicBool,
    drop_countdown: AtomicU64,
    reorder_envelopes: AtomicBool,
    block_envelopes: AtomicBool,
    request_count: AtomicU64,
    dropped_count: AtomicU64,
    partition_rejected_count: AtomicU64,
}

impl ChaosCloudProxy {
    fn new(inner: Arc<SimControlCloud>) -> Self {
        Self {
            inner,
            partitioned: AtomicBool::new(false),
            drop_countdown: AtomicU64::new(0),
            reorder_envelopes: AtomicBool::new(false),
            block_envelopes: AtomicBool::new(false),
            request_count: AtomicU64::new(0),
            dropped_count: AtomicU64::new(0),
            partition_rejected_count: AtomicU64::new(0),
        }
    }

    fn set_partitioned(&self, on: bool) {
        self.partitioned.store(on, Ordering::SeqCst);
    }

    fn add_packet_drops(&self, count: u64) {
        self.drop_countdown.fetch_add(count, Ordering::SeqCst);
    }

    fn set_reorder_envelopes(&self, on: bool) {
        self.reorder_envelopes.store(on, Ordering::SeqCst);
    }

    fn set_block_envelopes(&self, on: bool) {
        self.block_envelopes.store(on, Ordering::SeqCst);
    }

    fn clear_faults(&self) {
        self.partitioned.store(false, Ordering::SeqCst);
        self.drop_countdown.store(0, Ordering::SeqCst);
        self.reorder_envelopes.store(false, Ordering::SeqCst);
        self.block_envelopes.store(false, Ordering::SeqCst);
    }

    fn request_count(&self) -> u64 {
        self.request_count.load(Ordering::SeqCst)
    }

    fn check_gate(&self, op: &'static str) -> Result<(), BackendError> {
        self.request_count.fetch_add(1, Ordering::SeqCst);
        if self.partitioned.load(Ordering::SeqCst) {
            self.partition_rejected_count.fetch_add(1, Ordering::SeqCst);
            return Err(BackendError::Network(format!(
                "simulated network partition on {op}"
            )));
        }
        let mut cur = self.drop_countdown.load(Ordering::SeqCst);
        while cur > 0 {
            match self.drop_countdown.compare_exchange(
                cur,
                cur - 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => {
                    self.dropped_count.fetch_add(1, Ordering::SeqCst);
                    return Err(BackendError::Network(format!(
                        "simulated packet drop on {op}"
                    )));
                }
                Err(actual) => cur = actual,
            }
        }
        Ok(())
    }
}

#[async_trait]
impl E2eeBackend for ChaosCloudProxy {
    async fn fetch_ledger_events(
        &self,
        group: &GroupId,
        after_seq: u64,
        limit: u32,
    ) -> Result<LedgerPage, BackendError> {
        self.check_gate("fetch_ledger_events")?;
        self.inner
            .fetch_ledger_events(group, after_seq, limit)
            .await
    }

    async fn append_ledger_event(
        &self,
        group: &GroupId,
        expected_head_seq: u64,
        signed_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        self.check_gate("append_ledger_event")?;
        self.inner
            .append_ledger_event(group, expected_head_seq, signed_event_cbor)
            .await
    }

    async fn fetch_latest_snapshot(
        &self,
        group: &GroupId,
    ) -> Result<Option<SignedSnapshotRecord>, BackendError> {
        self.check_gate("fetch_latest_snapshot")?;
        self.inner.fetch_latest_snapshot(group).await
    }

    async fn publish_snapshot(
        &self,
        group: &GroupId,
        snapshot: SignedSnapshotRecord,
    ) -> Result<(), BackendError> {
        self.check_gate("publish_snapshot")?;
        self.inner.publish_snapshot(group, snapshot).await
    }

    async fn fetch_envelopes(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        cursor: Option<&str>,
    ) -> Result<EnvelopePage, BackendError> {
        self.check_gate("fetch_envelopes")?;
        if self.block_envelopes.load(Ordering::SeqCst) {
            return Ok(EnvelopePage {
                envelopes: Vec::new(),
                next_cursor: None,
            });
        }
        if self.reorder_envelopes.load(Ordering::SeqCst) {
            self.inner.reverse_envelopes(group, recipient);
        }
        self.inner.fetch_envelopes(group, recipient, cursor).await
    }

    async fn ack_envelopes(
        &self,
        group: &GroupId,
        recipient: &DeviceId,
        ids: &[String],
    ) -> Result<(), BackendError> {
        self.check_gate("ack_envelopes")?;
        self.inner.ack_envelopes(group, recipient, ids).await
    }

    async fn stage_epoch(
        &self,
        group: &GroupId,
        staged: StagedEpochBundle,
    ) -> Result<StageToken, BackendError> {
        self.check_gate("stage_epoch")?;
        self.inner.stage_epoch(group, staged).await
    }

    async fn stage_epoch_group(
        &self,
        group: &GroupId,
        staged: EpochStagedGroupDto,
    ) -> Result<StageToken, BackendError> {
        self.check_gate("stage_epoch_group")?;
        self.inner.stage_epoch_group(group, staged).await
    }

    async fn commit_staged_epoch(
        &self,
        group: &GroupId,
        stage_token: &StageToken,
        signed_commit_event_cbor: Vec<u8>,
    ) -> Result<AppendLedgerReceipt, BackendError> {
        self.check_gate("commit_staged_epoch")?;
        self.inner
            .commit_staged_epoch(group, stage_token, signed_commit_event_cbor)
            .await
    }

    async fn abort_staged_epoch(
        &self,
        group: &GroupId,
        stage_token: &StageToken,
    ) -> Result<(), BackendError> {
        self.check_gate("abort_staged_epoch")?;
        self.inner.abort_staged_epoch(group, stage_token).await
    }

    async fn pairing_post(&self, channel_id: &str, msg_cbor: Vec<u8>) -> Result<(), BackendError> {
        self.check_gate("pairing_post")?;
        self.inner.pairing_post(channel_id, msg_cbor).await
    }

    async fn pairing_poll(
        &self,
        channel_id: &str,
        after_seq: u64,
    ) -> Result<Vec<PairingWireMsg>, BackendError> {
        self.check_gate("pairing_poll")?;
        self.inner.pairing_poll(channel_id, after_seq).await
    }

    async fn pairing_submit(
        &self,
        req: AccountPairingSubmitRequest,
    ) -> Result<AccountPairingSummary, BackendError> {
        self.check_gate("pairing_submit")?;
        self.inner.pairing_submit(req).await
    }

    async fn pairing_list_pending(&self) -> Result<Vec<AccountPairingSummary>, BackendError> {
        self.check_gate("pairing_list_pending")?;
        self.inner.pairing_list_pending().await
    }

    async fn pairing_read(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingRequestRecord>, BackendError> {
        self.check_gate("pairing_read")?;
        self.inner.pairing_read(lookup_id).await
    }

    async fn pairing_withdraw(
        &self,
        lookup_id: &str,
    ) -> Result<AccountPairingWithdrawReply, BackendError> {
        self.check_gate("pairing_withdraw")?;
        self.inner.pairing_withdraw(lookup_id).await
    }

    async fn pairing_decline(
        &self,
        request_id: &str,
    ) -> Result<AccountPairingDeclineReply, BackendError> {
        self.check_gate("pairing_decline")?;
        self.inner.pairing_decline(request_id).await
    }

    async fn pairing_publish(
        &self,
        req: AccountPairingPublishRequest,
    ) -> Result<AccountPairingPublishReply, BackendError> {
        self.check_gate("pairing_publish")?;
        self.inner.pairing_publish(req).await
    }

    async fn pairing_claim(
        &self,
        lookup_id: &str,
    ) -> Result<Option<AccountPairingClaimReply>, BackendError> {
        self.check_gate("pairing_claim")?;
        self.inner.pairing_claim(lookup_id).await
    }

    async fn vault_put_entry(
        &self,
        vault_id: &str,
        entry: RecoveryVaultCiphertextDto,
    ) -> Result<(), BackendError> {
        self.check_gate("vault_put_entry")?;
        self.inner.vault_put_entry(vault_id, entry).await
    }

    async fn vault_read_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        self.check_gate("vault_read_entry")?;
        self.inner.vault_read_entry(vault_id, entry_id).await
    }

    async fn vault_read_index(
        &self,
        vault_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        self.check_gate("vault_read_index")?;
        self.inner.vault_read_index(vault_id).await
    }

    async fn vault_cas_index(
        &self,
        vault_id: &str,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<RecoveryVaultCasOutcome, BackendError> {
        self.check_gate("vault_cas_index")?;
        self.inner
            .vault_cas_index(vault_id, expected, next, referenced_entry_ids)
            .await
    }

    async fn vault_delete_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
        expected_index: RecoveryVaultIndexVersionDto,
    ) -> Result<(), BackendError> {
        self.check_gate("vault_delete_entry")?;
        self.inner
            .vault_delete_entry(vault_id, entry_id, expected_index)
            .await
    }
}

struct SwarmRunSummary {
    seed: u64,
    sampled_faults: BTreeSet<ChaosFault>,
    heal_rounds: usize,
    heal_cloud_requests: u64,
    steady_state_requests: u64,
    final_state_digest: [u8; 32],
    trace_hash: [u8; 32],
}

fn sha256_lines(lines: &[String]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for line in lines {
        hasher.update(line.as_bytes());
        hasher.update(b"\n");
    }
    hasher.finalize().into()
}

fn canonical_today_snapshot_and_vv(
    doc: &LoroDoc,
) -> (Vec<TodayNodeView>, VersionVector, String, String) {
    let outline = TodayOutline::open(doc.clone());
    let nodes = outline.get_all_nodes();
    let vv = doc.oplog_vv();
    let deep_json = serde_json::to_string(&doc.get_deep_value()).expect("serialize deep value");
    let rendered = render_today_outline(&outline);
    (nodes, vv, deep_json, rendered)
}

fn apply_deterministic_outline_op(
    doc: &LoroDoc,
    tag: &str,
    step: usize,
    rng: &mut SplitMix64,
) -> String {
    let outline = TodayOutline::open(doc.clone());
    let nodes = outline.get_all_nodes();
    let op = if nodes.is_empty() {
        0
    } else {
        rng.gen_range(5)
    };
    match op {
        0 => {
            let parent = if nodes.is_empty() || (rng.next_u64() & 1) == 0 {
                None
            } else {
                Some(nodes[rng.gen_range(nodes.len())].id.clone())
            };
            let text = format!("CONFIDENTIAL_{tag}_ITEM_{step}");
            drop(outline.insert_first(&text, parent.as_deref()));
            format!("insert_first({text})")
        }
        1 => {
            let target = &nodes[rng.gen_range(nodes.len())];
            let new_text = format!("CONFIDENTIAL_{tag}_EDIT_{step}");
            drop(outline.replace_text(
                &target.id,
                &TodayRichText {
                    text: new_text.clone(),
                    mentions: Vec::new(),
                },
            ));
            format!("replace_text({new_text})")
        }
        2 => {
            let target = &nodes[rng.gen_range(nodes.len())];
            drop(outline.cycle_todo(std::slice::from_ref(&target.id)));
            "cycle_todo".to_string()
        }
        3 => {
            let target = &nodes[rng.gen_range(nodes.len())];
            drop(outline.indent(std::slice::from_ref(&target.id)));
            "indent".to_string()
        }
        _ => {
            let target = &nodes[rng.gen_range(nodes.len())];
            drop(outline.outdent(std::slice::from_ref(&target.id), None));
            "outdent".to_string()
        }
    }
}

async fn admit_member_and_sync(
    admin: &SimClientNode,
    member: &SimClientNode,
    ws: &WorkspaceId,
    genesis: [u8; 32],
    seed_byte: u8,
) {
    let secrets = NodeDeviceSecrets {
        transport_seed: [seed_byte; 32],
        encryption_seed: [seed_byte.wrapping_add(1); 32],
        signature_seed: [seed_byte.wrapping_add(2); 32],
    };
    let identity = secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .expect("derive member identity");
    let kb = KeyBundle::from_parts(
        &identity.control_public_key,
        &identity.signing_public_key,
        &identity.encryption_public_key,
        &identity.transport_public_key,
    )
    .expect("kb");
    let user_bytes = [seed_byte.wrapping_add(3); 32];
    let req_bytes = [seed_byte.wrapping_add(4); 16];
    let member_bytes = [seed_byte.wrapping_add(5); 16];
    let (ev, _) = sign_member_evidence_with_rnd(
        &secrets.signature_seed,
        &MemberEvidenceFields {
            genesis,
            request_id: req_bytes,
            user_id: user_bytes,
            key_bundle: kb.clone(),
            expires_at: None,
        },
        &[seed_byte.wrapping_add(6); 32],
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign evidence");

    admin
        .exec_e2ee(
            ws,
            "admit_member",
            json!({
                "membershipId": hex::encode(member_bytes),
                "userId": hex::encode(user_bytes),
                "requestId": hex::encode(req_bytes),
                "keyBundleCborB64": BASE64_STANDARD.encode(encode_key_bundle_cbor(&kb).expect("cbor")),
                "evidenceCborB64": BASE64_STANDARD.encode(ev),
            }),
        )
        .await
        .expect("admit_member");
    admin
        .exec_e2ee(ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
        .await
        .expect("rotate_epoch after admit");
    member
        .seed_custody_for_device(ws, genesis, member_bytes, user_bytes, &secrets)
        .await;
    member
        .exec_e2ee(ws, "unlock", json!({}))
        .await
        .expect("member unlock");
    member
        .exec_e2ee(ws, "sync_ledger", json!({}))
        .await
        .expect("member sync_ledger");
    member
        .exec_e2ee(ws, "sync_envelopes", json!({}))
        .await
        .expect("member sync_envelopes");
}

async fn run_swarm_chaos_scenario(
    seed: u64,
    seed_idx: usize,
    force_all_faults: bool,
) -> SwarmRunSummary {
    let mut rng = SplitMix64::new(seed);
    let sampled_faults = if force_all_faults {
        ChaosFault::ALL.into_iter().collect()
    } else {
        sample_fault_subset(&mut rng, seed_idx)
    };

    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let streams = SimStreamsCloud::new();
    let ws = WorkspaceId(format!("ws-chaos-{seed_idx}"));

    let clock_a = Arc::new(SimClock::default());
    let clock_b = Arc::new(SimClock::default());
    let clock_c = Arc::new(SimClock::default());
    let clock_d = Arc::new(SimClock::default());

    let proxy_a = Arc::new(ChaosCloudProxy::new(Arc::clone(&cloud)));
    let proxy_b = Arc::new(ChaosCloudProxy::new(Arc::clone(&cloud)));
    let proxy_c = Arc::new(ChaosCloudProxy::new(Arc::clone(&cloud)));
    let proxy_d = Arc::new(ChaosCloudProxy::new(Arc::clone(&cloud)));

    let client_a = SimClientNode::create(
        "swarm_a",
        tmp.path(),
        "alice@lody",
        Arc::clone(&proxy_a) as Arc<dyn E2eeBackend>,
        &streams,
        Arc::clone(&clock_a),
        true,
    )
    .await;
    let mut client_b = SimClientNode::create(
        "swarm_b",
        tmp.path(),
        "alice@lody",
        Arc::clone(&proxy_b) as Arc<dyn E2eeBackend>,
        &streams,
        Arc::clone(&clock_b),
        false,
    )
    .await;
    let mut client_c = SimClientNode::create(
        "swarm_c",
        tmp.path(),
        "carol@lody",
        Arc::clone(&proxy_c) as Arc<dyn E2eeBackend>,
        &streams,
        Arc::clone(&clock_c),
        true,
    )
    .await;

    let mut trace = Vec::new();
    trace.push(format!(
        "seed={seed:#x} faults={:?}",
        sampled_faults.iter().map(|f| f.label()).collect::<Vec<_>>()
    ));

    // 1. Setup 3 surviving healthy members: Admin A, paired Device B, admitted Member C.
    let owner_member_hex = "11".repeat(16);
    let genesis_res = client_a
        .exec_e2ee(
            &ws,
            "create_group",
            json!({ "userId": "alice@lody", "membershipId": owner_member_hex }),
        )
        .await
        .expect("create_group");
    let genesis_hash = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    let genesis: [u8; 32] = hex::decode(&genesis_hash)
        .expect("hex")
        .try_into()
        .expect("32B");

    let pair_init = client_b
        .exec_e2ee(
            &ws,
            "pair_initiate",
            json!({
                "genesisHash": genesis_hash,
                "account": "alice@lody",
                "deviceName": "Swarm-B",
                "memberId": owner_member_hex,
            }),
        )
        .await
        .expect("pair_initiate B");
    client_a
        .exec_e2ee(
            &ws,
            "pair_approve",
            json!({ "pairingCode": pair_init["pairingCode"] }),
        )
        .await
        .expect("pair_approve B");
    client_b
        .exec_e2ee(
            &ws,
            "pair_complete",
            json!({ "userId": "alice@lody", "memberId": owner_member_hex }),
        )
        .await
        .expect("pair_complete B");

    admit_member_and_sync(&client_a, &client_c, &ws, genesis, 0x41).await;

    // Optional sacrificial member D for WipeRace.
    let d_member_hex = hex::encode([0x85u8; 16]);
    let mut client_d = if sampled_faults.contains(&ChaosFault::WipeRace) {
        let d = SimClientNode::create(
            "swarm_d",
            tmp.path(),
            "dave@lody",
            Arc::clone(&proxy_d) as Arc<dyn E2eeBackend>,
            &streams,
            Arc::clone(&clock_d),
            true,
        )
        .await;
        admit_member_and_sync(&client_a, &d, &ws, genesis, 0x80).await;
        Some(d)
    } else {
        None
    };

    // Sync B and C to the latest epoch (epoch 2 if D was admitted) before baseline pull.
    for node in [&client_b, &client_c] {
        node.exec_e2ee(&ws, "sync_ledger", json!({}))
            .await
            .expect("initial sync_ledger");
        node.exec_e2ee(&ws, "sync_envelopes", json!({}))
            .await
            .expect("initial sync_envelopes");
    }

    // Initialize deterministic LoroDoc replicas (fixed PeerIDs so CRDT merge order is 100% deterministic across runs).
    let doc_id = "today-team-2026-12-12";
    let doc_a = LoroDoc::new();
    doc_a.set_peer_id(101).expect("peer 101");
    let doc_b = LoroDoc::new();
    doc_b.set_peer_id(102).expect("peer 102");
    let doc_c = LoroDoc::new();
    doc_c.set_peer_id(103).expect("peer 103");

    for node in [&client_a, &client_b, &client_c] {
        node.runtime
            .set_active(Some(ws.clone()))
            .await
            .expect("set active");
    }
    if let Some(d) = &client_d {
        d.runtime
            .set_active(Some(ws.clone()))
            .await
            .expect("D active");
    }

    // Seed baseline Today item via A and pull onto B and C.
    let baseline_outline = TodayOutline::open(doc_a.clone());
    baseline_outline
        .insert_first("CONFIDENTIAL_SWARM_ROOT", None)
        .expect("seed root");
    client_a
        .push_doc(
            &ws,
            doc_id,
            doc_a.export(ExportMode::Snapshot).expect("snap"),
        )
        .await;
    for (node, doc) in [(&client_b, &doc_b), (&client_c, &doc_c)] {
        let bytes = node.pull_doc(&ws, doc_id).await;
        doc.import(&bytes).expect("import baseline");
    }

    // Also exercise TodayManager high-level commands on A for command surface coverage.
    let today_date = parse_today_date("2026-12-12").expect("date");
    client_a
        .today
        .open_page(&ws.0, "alice@lody", today_date.as_str(), None)
        .expect("open TodayManager page");
    client_a
        .today
        .run_command(
            &ws.0,
            "alice@lody",
            today_date.as_str(),
            TodayCommand::PasteText {
                position_kind: TodayPasteKind::PageStart,
                node_id: None,
                offset: None,
                text: "LOCAL_MANAGER_NOTE".to_string(),
            },
        )
        .expect("TodayManager paste");

    trace.push("setup:done".to_string());
    // 2. Chaos Injection Phase (4 rounds).
    let mut wipe_triggered = false;
    let mut d_wiped_confirmed = false;
    let mut max_observed_epoch_ms = clock_a.now_epoch_ms().as_u64();
    // What each client has handed to its engine. A refused write goes out with the next one.
    let [mut written_a, mut written_b, mut written_c] =
        [&doc_a, &doc_b, &doc_c].map(LoroDoc::oplog_vv);

    for round in 0..4usize {
        trace.push(format!("chaos_round={round}"));

        // NetworkPartition: partition either B or C during rounds 0..3.
        if sampled_faults.contains(&ChaosFault::NetworkPartition) && round < 3 {
            let victim = (round + rng.gen_range(2)) % 2;
            if victim == 0 {
                proxy_b.set_partitioned(true);
                proxy_c.set_partitioned(false);
                client_b.disconnect_streams().await;
                client_c.reconnect_streams();
                trace.push("fault:partition=B".to_string());
            } else {
                proxy_c.set_partitioned(true);
                proxy_b.set_partitioned(false);
                client_c.disconnect_streams().await;
                client_b.reconnect_streams();
                trace.push("fault:partition=C".to_string());
            }
        } else {
            proxy_b.set_partitioned(false);
            proxy_c.set_partitioned(false);
            client_b.reconnect_streams();
            client_c.reconnect_streams();
        }

        // PacketDrop: inject deterministic packet drops on cloud proxies + SimControlCloud.
        if sampled_faults.contains(&ChaosFault::PacketDrop) {
            let drops = 1 + (rng.gen_range(2) as u64);
            proxy_a.add_packet_drops(1);
            proxy_b.add_packet_drops(drops);
            proxy_c.add_packet_drops(drops);
            if round == 1 {
                cloud.inject_error(
                    SimBackendOp::FetchLedger,
                    BackendError::Network("sim injected fetch_ledger drop".into()),
                );
            }
            trace.push(format!("fault:packet_drop={drops}"));
        }

        // Reorder: reverse envelopes in SimControlCloud on fetch.
        if sampled_faults.contains(&ChaosFault::Reorder) {
            proxy_b.set_reorder_envelopes(true);
            proxy_c.set_reorder_envelopes(true);
            trace.push("fault:reorder=true".to_string());
        }

        // ClockSkew: during write-grace after an epoch rotation, monotonic clock rewind MUST fail closed.
        if sampled_faults.contains(&ChaosFault::ClockSkew) && round == 1 {
            // Ensure A & B are temporarily reachable for the controlled write-grace clock skew check.
            let was_b_part = proxy_b.partitioned.swap(false, Ordering::SeqCst);
            let saved_drops_a = proxy_a.drop_countdown.swap(0, Ordering::SeqCst);
            let saved_drops_b = proxy_b.drop_countdown.swap(0, Ordering::SeqCst);
            // Drain any injected FetchLedger error on SimControlCloud before rotating.
            for _ in 0..4 {
                drop(
                    client_a
                        .exec_e2ee(&ws, "resume_pending_rotations", json!({}))
                        .await,
                );
                if client_a
                    .exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
                    .await
                    .is_ok()
                {
                    break;
                }
            }
            clock_b.advance_sync_ms(60_000);
            max_observed_epoch_ms = max_observed_epoch_ms.max(clock_b.now_epoch_ms().as_u64());
            cloud.set_server_time_ms(max_observed_epoch_ms);
            // Hold B's mailbox envelopes during `sync_ledger` so B genuinely observes
            // the rotated ledger epoch without the new key and enters write grace.
            proxy_b.set_block_envelopes(true);
            let mut b_synced = false;
            for _ in 0..4 {
                if let Ok(res) = client_b.exec_e2ee(&ws, "sync_ledger", json!({})).await {
                    if res["state"]["inWriteGrace"] == true {
                        b_synced = true;
                        break;
                    }
                    // If A had already rotated earlier and B missed it, B is now in write grace.
                    if res["state"]["awaitingKeys"] == true {
                        b_synced = true;
                        break;
                    }
                }
            }
            assert!(
                b_synced,
                "B must enter write grace after rotation + sync_ledger"
            );

            clock_b.set_monotonic_rewind_ms(25_000);
            let skew_err = client_b
                .runtime
                .doc_bridge()
                .apply_local_update(doc_id, vec![1, 2, 3])
                .await
                .expect_err("monotonic rewind during write grace must fail closed");
            assert_eq!(skew_err.kind, PortErrorKind::Forbidden);
            assert!(skew_err.message.starts_with(E2EE_REASON_SEALING_HELD));
            trace.push("fault:clock_skew=mono_rewind_rejected".to_string());

            clock_b.set_monotonic_rewind_ms(0);
            proxy_b.set_block_envelopes(false);
            client_b
                .exec_e2ee(&ws, "sync_envelopes", json!({}))
                .await
                .expect("B sync_envelopes clears write grace");
            proxy_a
                .drop_countdown
                .store(saved_drops_a, Ordering::SeqCst);
            proxy_b
                .drop_countdown
                .store(saved_drops_b, Ordering::SeqCst);
            proxy_b.set_partitioned(was_b_part);
        }

        // WipeRace: A removes D + rotates epoch while D races sync_ledger & write.
        if sampled_faults.contains(&ChaosFault::WipeRace) && !wipe_triggered && round == 2 {
            // Drain any pending rotation from earlier PacketDrop before issuing remove_member.
            for _ in 0..4 {
                if client_a
                    .exec_e2ee(&ws, "resume_pending_rotations", json!({}))
                    .await
                    .is_ok()
                {
                    break;
                }
            }
            for attempt in 0..6 {
                match client_a
                    .exec_e2ee(
                        &ws,
                        "remove_member",
                        json!({ "membershipId": d_member_hex }),
                    )
                    .await
                {
                    Ok(_) => {
                        wipe_triggered = true;
                        trace.push(format!("fault:wipe_race_removed_d_attempt={attempt}"));
                        break;
                    }
                    Err(e) => {
                        trace.push(format!("fault:wipe_race_remove_retry={:?}", e.kind));
                        drop(
                            client_a
                                .exec_e2ee(&ws, "resume_pending_rotations", json!({}))
                                .await,
                        );
                        if let Some(d) = client_d.as_ref()
                            && d.exec_e2ee(&ws, "sync_ledger", json!({}))
                                .await
                                .is_err_and(|err| {
                                    err.kind == PortErrorKind::Forbidden
                                        && err.message.starts_with(E2EE_REASON_PENDING_WIPE)
                                })
                        {
                            wipe_triggered = true;
                            trace.push(format!(
                                "fault:wipe_race_removed_via_resume_attempt={attempt}"
                            ));
                            break;
                        }
                    }
                }
            }
            assert!(wipe_triggered, "admin must complete remove_member on D");
            if let Some(d) = client_d.as_ref() {
                let d_sync_err = d
                    .exec_e2ee(&ws, "sync_ledger", json!({}))
                    .await
                    .expect_err("revoked D must fail closed with pending_wipe");
                assert_eq!(d_sync_err.kind, PortErrorKind::Forbidden);
                assert!(d_sync_err.message.starts_with(E2EE_REASON_PENDING_WIPE));
                d.exec_e2ee(&ws, "complete_pending_wipe", json!({}))
                    .await
                    .expect("D complete_pending_wipe");
                assert!(!d.holds_epoch_key(&ws));
                assert_eq!(d.workspace_files(&ws), Vec::<String>::new());
                let d_unlock_err = d
                    .exec_e2ee(&ws, "unlock", json!({}))
                    .await
                    .expect_err("wiped D must stay locked/forbidden");
                assert_eq!(d_unlock_err.kind, PortErrorKind::Forbidden);
                d_wiped_confirmed = true;
                trace.push("fault:wipe_race_d_wiped_closed".to_string());
            }
        }

        // Healthy / partitioned clients mutate local Today CRDT and attempt sync/push.
        for (tag, node, doc, written, proxy) in [
            ("A", &client_a, &doc_a, &mut written_a, &proxy_a),
            ("B", &client_b, &doc_b, &mut written_b, &proxy_b),
            ("C", &client_c, &doc_c, &mut written_c, &proxy_c),
        ] {
            let op_label = apply_deterministic_outline_op(doc, tag, round, &mut rng);
            let delta = doc.export(ExportMode::updates(written)).expect("delta");
            let push_res = node
                .runtime
                .doc_bridge()
                .apply_local_update(doc_id, delta)
                .await;
            let push_tag = match push_res {
                Ok(()) => {
                    *written = doc.oplog_vv();
                    "ok"
                }
                Err(ref e) if e.kind == PortErrorKind::Forbidden => "forbidden",
                Err(_) => "transient_err",
            };
            if proxy.partitioned.load(Ordering::SeqCst) {
                node.sync_doc(&ws, doc_id)
                    .await
                    .expect_err("a partitioned client must not reach the document cloud");
            }
            let sync_res = node.exec_e2ee(&ws, "sync_ledger", json!({})).await;
            let sync_tag = if sync_res.is_ok() { "ok" } else { "err" };
            let _env_res = node.exec_e2ee(&ws, "sync_envelopes", json!({})).await;
            if !proxy.partitioned.load(Ordering::SeqCst) && (rng.next_u64() & 1) == 0 {
                // Periodically rotate epoch from A when healthy.
                if tag == "A" && round == 0 {
                    drop(
                        node.exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
                            .await,
                    );
                }
            }
            trace.push(format!(
                "round={round} node={tag} op={op_label} push={push_tag} sync={sync_tag}"
            ));
        }

        // ReconnectBurst: restart B and C rapidly across chaos rounds.
        if sampled_faults.contains(&ChaosFault::ReconnectBurst) && (round == 1 || round == 3) {
            client_b = client_b.restart(None).await;
            client_b
                .exec_e2ee(&ws, "unlock", json!({ "genesisHash": genesis_hash }))
                .await
                .expect("B unlock after reconnect burst");
            client_b
                .runtime
                .set_active(Some(ws.clone()))
                .await
                .expect("B active after restart");

            if round == 3 {
                client_c = client_c.restart(None).await;
                client_c
                    .exec_e2ee(&ws, "unlock", json!({ "genesisHash": genesis_hash }))
                    .await
                    .expect("C unlock after reconnect burst");
                client_c
                    .runtime
                    .set_active(Some(ws.clone()))
                    .await
                    .expect("C active after restart");
            }
            trace.push(format!("fault:reconnect_burst_round={round}"));
        }

        tokio::time::advance(Duration::from_millis(50)).await;
    }

    // 3. Heal Phase: clear all faults (including any unconsumed SimControlCloud fault queue)
    // and verify bounded liveness + byte-for-byte convergence.
    for proxy in [&proxy_a, &proxy_b, &proxy_c] {
        proxy.clear_faults();
    }
    while cloud.fetch_ledger_events(&genesis, 0, 1).await.is_err() {}
    for node in [&client_a, &client_b, &client_c] {
        node.reconnect_streams();
    }
    for clk in [&clock_a, &clock_b, &clock_c] {
        clk.set_monotonic_rewind_ms(0);
        let cur = clk.now_epoch_ms().as_u64();
        let target = max_observed_epoch_ms + 1_000;
        if cur < target {
            clk.set_epoch_ms(target);
        }
        clk.advance(Duration::from_millis(100)).await;
    }
    cloud.set_server_time_ms(max_observed_epoch_ms + 1_000);

    let cloud_reqs_before_heal =
        proxy_a.request_count() + proxy_b.request_count() + proxy_c.request_count();

    drop(
        client_a
            .exec_e2ee(&ws, "resume_pending_rotations", json!({}))
            .await,
    );

    let mut converged_round = None;
    for heal_round in 1..=MAX_HEAL_ROUNDS {
        for (node, doc, written) in [
            (&client_a, &doc_a, &mut written_a),
            (&client_b, &doc_b, &mut written_b),
            (&client_c, &doc_c, &mut written_c),
        ] {
            node.exec_e2ee(&ws, "sync_ledger", json!({}))
                .await
                .expect("heal sync_ledger");
            node.exec_e2ee(&ws, "sync_envelopes", json!({}))
                .await
                .expect("heal sync_envelopes");

            // The engine kept the offline writes it accepted and uploads them by itself. Only
            // writes it refused are written again.
            if *written != doc.oplog_vv() {
                let delta = doc.export(ExportMode::updates(written)).expect("delta");
                node.runtime
                    .doc_bridge()
                    .apply_local_update(doc_id, delta)
                    .await
                    .expect("heal write");
                *written = doc.oplog_vv();
            }
            node.sync_doc(&ws, doc_id).await.expect("heal upload");
        }

        for (node, doc) in [
            (&client_a, &doc_a),
            (&client_b, &doc_b),
            (&client_c, &doc_c),
        ] {
            let merged = node.pull_doc(&ws, doc_id).await;
            doc.import(&merged).expect("heal import merged");
        }
        [written_a, written_b, written_c] = [&doc_a, &doc_b, &doc_c].map(LoroDoc::oplog_vv);

        let sa = canonical_today_snapshot_and_vv(&doc_a);
        let sb = canonical_today_snapshot_and_vv(&doc_b);
        let sc = canonical_today_snapshot_and_vv(&doc_c);

        let st_a = client_a
            .exec_e2ee(&ws, "get_state", json!({}))
            .await
            .expect("A state");
        let st_b = client_b
            .exec_e2ee(&ws, "get_state", json!({}))
            .await
            .expect("B state");
        let st_c = client_c
            .exec_e2ee(&ws, "get_state", json!({}))
            .await
            .expect("C state");

        let states_unlocked_equal = st_a["phase"] == "unlocked"
            && st_b["phase"] == "unlocked"
            && st_c["phase"] == "unlocked"
            && st_a["sealingHeld"] == false
            && st_b["sealingHeld"] == false
            && st_c["sealingHeld"] == false
            && st_a["receivingHeld"] == false
            && st_b["receivingHeld"] == false
            && st_c["receivingHeld"] == false
            && st_a["epoch"] == st_b["epoch"]
            && st_b["epoch"] == st_c["epoch"];

        if sa == sb && sb == sc && states_unlocked_equal {
            converged_round = Some(heal_round);
            break;
        }
    }

    let heal_rounds =
        converged_round.expect("swarm MUST converge within MAX_HEAL_ROUNDS after heal");
    let cloud_reqs_after_heal =
        proxy_a.request_count() + proxy_b.request_count() + proxy_c.request_count();
    let heal_cloud_requests = cloud_reqs_after_heal - cloud_reqs_before_heal;
    assert!(
        heal_cloud_requests <= MAX_HEAL_CLOUD_REQUESTS,
        "heal exceeded cloud request budget: {heal_cloud_requests} > {MAX_HEAL_CLOUD_REQUESTS}"
    );

    // 4. Steady-State Liveness Check: no infinite re-pull storm or spurious ledger growth.
    let ledger_before_steady = cloud.ledger_len(&genesis);
    let stage_before_steady = cloud.stage_calls();
    let commit_before_steady = cloud.commit_calls();
    let reqs_before_steady =
        proxy_a.request_count() + proxy_b.request_count() + proxy_c.request_count();

    for _ in 0..2 {
        for node in [&client_a, &client_b, &client_c] {
            node.exec_e2ee(&ws, "sync_ledger", json!({}))
                .await
                .expect("steady sync_ledger");
            node.exec_e2ee(&ws, "sync_envelopes", json!({}))
                .await
                .expect("steady sync_envelopes");
        }
    }

    let reqs_after_steady =
        proxy_a.request_count() + proxy_b.request_count() + proxy_c.request_count();
    let steady_state_requests = reqs_after_steady - reqs_before_steady;
    assert!(
        steady_state_requests <= MAX_STEADY_STATE_CLOUD_REQUESTS,
        "steady-state re-pull storm detected: {steady_state_requests} > {MAX_STEADY_STATE_CLOUD_REQUESTS}"
    );
    assert_eq!(cloud.ledger_len(&genesis), ledger_before_steady);
    assert_eq!(cloud.stage_calls(), stage_before_steady);
    assert_eq!(cloud.commit_calls(), commit_before_steady);

    // 5. Neither the cloud nor the key stores show any Today plaintext.
    assert_cloud_stores_only_ciphertext(&streams, &["CONFIDENTIAL_"]).await;
    for node in [&client_a, &client_b, &client_c] {
        assert_bytes_absent(&node.raw_store_bytes(), "CONFIDENTIAL_", "e2ee.sqlite3");
    }

    if sampled_faults.contains(&ChaosFault::WipeRace) {
        assert!(d_wiped_confirmed, "WipeRace must leave D wiped");
    }

    let final_snap_a = canonical_today_snapshot_and_vv(&doc_a);
    let final_st_a = client_a
        .exec_e2ee(&ws, "get_state", json!({}))
        .await
        .expect("final A state");
    let final_state_lines = vec![
        format!("rendered={}", final_snap_a.3),
        format!("deep={}", final_snap_a.2),
        format!("vv={:?}", final_snap_a.1),
        format!(
            "epoch={} phase={} sealing={} receiving={}",
            final_st_a["epoch"],
            final_st_a["phase"],
            final_st_a["sealingHeld"],
            final_st_a["receivingHeld"]
        ),
        format!("d_wiped={d_wiped_confirmed}"),
    ];
    trace.push(format!(
        "heal_rounds={heal_rounds} heal_cloud_requests={heal_cloud_requests} steady={steady_state_requests}"
    ));

    let final_state_digest = sha256_lines(&final_state_lines);
    let trace_hash = sha256_lines(&trace);

    client_a.runtime.stop().await.expect("stop A");
    client_b.runtime.stop().await.expect("stop B");
    client_c.runtime.stop().await.expect("stop C");
    if let Some(d) = client_d.take() {
        d.runtime.stop().await.expect("stop D");
    }

    SwarmRunSummary {
        seed,
        sampled_faults,
        heal_rounds,
        heal_cloud_requests,
        steady_state_requests,
        final_state_digest,
        trace_hash,
    }
}

async fn run_chaos_shard(start: usize, end: usize) {
    tokio::time::pause();
    for (offset, &seed) in CHAOS_SEEDS[start..end].iter().enumerate() {
        let idx = start + offset;
        let summary = run_swarm_chaos_scenario(seed, idx, false).await;
        assert!(
            summary.heal_rounds <= MAX_HEAL_ROUNDS,
            "seed {:#x} took {} heal rounds",
            summary.seed,
            summary.heal_rounds
        );
        assert!(
            summary.heal_cloud_requests <= MAX_HEAL_CLOUD_REQUESTS,
            "seed {:#x} used {} heal cloud requests",
            summary.seed,
            summary.heal_cloud_requests
        );
        assert!(
            summary.steady_state_requests <= MAX_STEADY_STATE_CLOUD_REQUESTS,
            "seed {:#x} steady-state requests {}",
            summary.seed,
            summary.steady_state_requests
        );
    }
}

#[test]
fn swarm_chaos_16_seeds_cover_all_six_fault_classes() {
    let mut covered_faults = BTreeSet::new();
    for (idx, &seed) in CHAOS_SEEDS.iter().enumerate() {
        let mut rng = SplitMix64::new(seed);
        covered_faults.extend(sample_fault_subset(&mut rng, idx));
    }
    assert_eq!(
        covered_faults.len(),
        ChaosFault::ALL.len(),
        "16-seed chaos suite must cover all 6 fault classes, got {covered_faults:?}"
    );
}

#[tokio::test]
async fn swarm_chaos_shard_0_to_3_heal_with_bounded_requests() {
    run_chaos_shard(0, 4).await;
}

#[tokio::test]
async fn swarm_chaos_shard_4_to_7_heal_with_bounded_requests() {
    run_chaos_shard(4, 8).await;
}

#[tokio::test]
async fn swarm_chaos_shard_8_to_11_heal_with_bounded_requests() {
    run_chaos_shard(8, 12).await;
}

#[tokio::test]
async fn swarm_chaos_shard_12_to_15_heal_with_bounded_requests() {
    run_chaos_shard(12, 16).await;
}

#[tokio::test]
async fn swarm_chaos_two_run_same_seed_determinism_canary() {
    tokio::time::pause();
    let canary_seed = 0xD3B0_CA4A_2026_0001;
    let run1 = run_swarm_chaos_scenario(canary_seed, 99, true).await;
    let run2 = run_swarm_chaos_scenario(canary_seed, 99, true).await;

    assert_eq!(run1.sampled_faults, run2.sampled_faults);
    assert_eq!(run1.heal_rounds, run2.heal_rounds);
    assert_eq!(run1.heal_cloud_requests, run2.heal_cloud_requests);
    assert_eq!(run1.steady_state_requests, run2.steady_state_requests);
    assert_eq!(
        run1.final_state_digest, run2.final_state_digest,
        "2-run same-seed final state digest MUST match byte-for-byte"
    );
    assert_eq!(
        run1.trace_hash, run2.trace_hash,
        "2-run same-seed event trace hash MUST match byte-for-byte"
    );
}
