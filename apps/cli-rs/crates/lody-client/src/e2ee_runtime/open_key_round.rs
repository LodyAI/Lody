//! One-shot background key supply round after a desktop workspace open.
//!
//! Matches `packages/e2ee-client/src/open-key-round.ts` and
//! `apps/electron/src/main/services/e2ee-open-key-round.mts`: waits 30 s so the
//! open and its first reads go first, allows at most one round waiting or
//! running per `(account, workspace)`, spaces rounds that reached the workspace
//! by 10 minutes, borrows only an already-open workspace (never opens one),
//! delivers only existing epoch keys to active recipients reporting
//! `NeedsEnvelope` (reusing `#4940`'s [`deliver_member_epoch_key`]), and never
//! rotates, admits, or removes anything.

use super::LoroE2eeRuntimeEngine;
use super::custody::{UnsealedWorkspaceCustody, unseal_custody_blob_with_bridge};
use super::lifecycle::WorkspaceE2eeSlot;
use super::ops::{EpochKeyDelivery, deliver_member_epoch_key};
use crate::e2ee::E2eeCloudRpcPort;
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::host_bridge::ClientHostBridge;
use lody_core::GenesisHash;
use lody_ports::{ClockPort, PortResult, WorkspaceId};
use loro_e2ee::loro_e2ee_core::protocol::ledger::DeviceKind;
use loro_e2ee::{CustodyScope, E2eeRuntime, E2eeStore, LedgerCheckpointPayload};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub(super) const OPEN_KEY_ROUND_DELAY_MS: u64 = 30_000;
pub(super) const OPEN_KEY_ROUND_INTERVAL_MS: u64 = 10 * 60_000;
const BATCH_STATUS_CHUNK: usize = 100;

pub(super) type ReadersMap = BTreeMap<WorkspaceId, BTreeMap<String, Option<String>>>;
type WorkspacesMap = BTreeMap<WorkspaceId, WorkspaceE2eeSlot>;

struct OpenKeyRoundSlot {
    running: bool,
    round_id: u64,
    due_ms: u64,
    cancel: Option<CancellationToken>,
}

pub(super) struct OpenKeyRoundState {
    slots: RwLock<BTreeMap<(String, WorkspaceId), OpenKeyRoundSlot>>,
    next_round_id: AtomicU64,
    delay_ms: AtomicU64,
    interval_ms: AtomicU64,
    #[cfg(test)]
    done_tx: tokio::sync::watch::Sender<u64>,
}

impl OpenKeyRoundState {
    pub(super) fn new() -> Self {
        Self {
            slots: RwLock::new(BTreeMap::new()),
            next_round_id: AtomicU64::new(1),
            delay_ms: AtomicU64::new(OPEN_KEY_ROUND_DELAY_MS),
            interval_ms: AtomicU64::new(OPEN_KEY_ROUND_INTERVAL_MS),
            #[cfg(test)]
            done_tx: tokio::sync::watch::channel(0).0,
        }
    }

    #[cfg(test)]
    fn set_timing_for_tests(&self, delay_ms: u64, interval_ms: u64) {
        self.delay_ms.store(delay_ms, Ordering::SeqCst);
        self.interval_ms.store(interval_ms, Ordering::SeqCst);
    }

    #[cfg(test)]
    fn is_running_for_tests(&self, ws: &WorkspaceId) -> bool {
        self.slots
            .read()
            .iter()
            .any(|((_, w), s)| w == ws && s.running)
    }

    #[cfg(test)]
    async fn wait_idle_for_tests(&self, ws: &WorkspaceId) {
        let mut rx = self.done_tx.subscribe();
        let fut = async {
            while self.is_running_for_tests(ws) {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(5), fut)
            .await
            .expect("open_key_round did not finish within 5s");
    }

    pub(super) fn cancel_workspace(&self, ws: &WorkspaceId) {
        let tokens: Vec<CancellationToken> = self
            .slots
            .read()
            .iter()
            .filter(|((_, w), _)| w == ws)
            .filter_map(|(_, s)| s.cancel.clone())
            .collect();
        for tok in tokens {
            tok.cancel();
        }
    }

    pub(super) fn cancel_all(&self) {
        let tokens: Vec<CancellationToken> = self
            .slots
            .read()
            .values()
            .filter_map(|s| s.cancel.clone())
            .collect();
        for tok in tokens {
            tok.cancel();
        }
    }

    fn finish(&self, key: &(String, WorkspaceId), round_id: u64) {
        let mut guard = self.slots.write();
        if let Some(slot) = guard.get_mut(key)
            && slot.round_id == round_id
        {
            slot.running = false;
            slot.cancel = None;
        }
        drop(guard);
        #[cfg(test)]
        self.done_tx.send_modify(|n| *n += 1);
    }

    fn mark_due(&self, key: &(String, WorkspaceId), now_ms: u64, interval_ms: u64) {
        if let Some(slot) = self.slots.write().get_mut(key) {
            slot.due_ms = now_ms.saturating_add(interval_ms);
        }
    }
}

struct OpenKeyRoundContext {
    key: (String, WorkspaceId),
    account_id: String,
    workspace_id: WorkspaceId,
    server_id: String,
    genesis_hash: String,
    group_id: [u8; 32],
    round_id: u64,
    start_logout_gen: u64,
    delay: Duration,
    interval_ms: u64,
    cancel: CancellationToken,
    state: Arc<OpenKeyRoundState>,
    cloud: Arc<dyn E2eeCloudRpcPort>,
    store: Arc<dyn E2eeStore>,
    host_bridge: Arc<dyn ClientHostBridge>,
    clock: Arc<dyn ClockPort>,
    desktop_readers: Arc<RwLock<ReadersMap>>,
    workspaces: Arc<RwLock<WorkspacesMap>>,
    logout_gen: Arc<AtomicU64>,
}

impl OpenKeyRoundContext {
    fn is_still_open(&self) -> bool {
        if self.cancel.is_cancelled()
            || self.logout_gen.load(Ordering::SeqCst) != self.start_logout_gen
        {
            return false;
        }
        self.desktop_readers
            .read()
            .get(&self.workspace_id)
            .is_some_and(|entries| {
                entries
                    .values()
                    .any(|acct| acct.as_deref() == Some(self.account_id.as_str()))
            })
    }

    fn borrow_open_runtime(&self) -> Option<Arc<E2eeRuntime>> {
        if !self.is_still_open() {
            return None;
        }
        match self.workspaces.read().get(&self.workspace_id) {
            Some(WorkspaceE2eeSlot::Encrypted(slot))
                if slot.unlocked && slot.revoked_reason.is_none() =>
            {
                Some(Arc::clone(&slot.runtime))
            }
            _ => None,
        }
    }

    async fn unseal_custody(&self) -> PortResult<UnsealedWorkspaceCustody> {
        let scope = CustodyScope {
            server_id: self.server_id.clone(),
            group_id: self.group_id,
        };
        let loaded = self
            .store
            .load(&scope)
            .await
            .map_err(|e| {
                lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
            })?
            .ok_or_else(|| {
                lody_ports::PortError::new(
                    lody_ports::PortErrorKind::NotFound,
                    "e2ee workspace custody not initialized",
                )
            })?;
        if loaded.safety_flags.effective_wipe_reason().is_some()
            || loaded.upgrade_required
            || !loaded.safety_flags.upgrade_halts.is_empty()
            || loaded.custody_blob.is_empty()
        {
            return Err(lody_ports::PortError::new(
                lody_ports::PortErrorKind::Forbidden,
                "e2ee workspace custody unavailable for open key round",
            ));
        }
        let checkpoint = (!loaded.ledger_checkpoint_cbor.is_empty())
            .then(|| LedgerCheckpointPayload::decode(&loaded.ledger_checkpoint_cbor).ok())
            .flatten()
            .map(|c| (c.head, c.length));
        let raw = unseal_custody_blob_with_bridge(
            &self.host_bridge,
            &self.workspace_id,
            &scope,
            &loaded,
            true,
        )
        .await?;
        let credential_hex = raw.credential_hex.ok_or_else(|| {
            lody_ports::PortError::new(
                lody_ports::PortErrorKind::Unauthorized,
                "e2ee workspace custody missing encrypted_credential_blob",
            )
        })?;
        Ok(UnsealedWorkspaceCustody {
            scope,
            genesis_hash: self.genesis_hash.clone(),
            device_id: raw.device_id,
            member_id: raw.member_id,
            credential_hex,
            secrets: raw.secrets,
            checkpoint,
            container: raw.container,
            dek: raw.dek,
        })
    }

    async fn run(self) {
        let cancel = self.cancel.clone();
        let state = Arc::clone(&self.state);
        let key = self.key.clone();
        let round_id = self.round_id;
        let outcome = tokio::select! {
            biased;
            _ = cancel.cancelled() => Ok(()),
            res = self.run_inner() => res,
        };
        if let Err(err) = outcome {
            lody_telemetry::tracing::debug!(
                workspace_id = %self.workspace_id.0,
                error = %err,
                "open key round skipped or failed"
            );
        }
        state.finish(&key, round_id);
    }

    async fn run_inner(&self) -> PortResult<()> {
        if !self.delay.is_zero() {
            tokio::time::sleep(self.delay).await;
        }
        // Borrow only the already-open workspace; spend no interval if it closed or logged out.
        let Some(rt) = self.borrow_open_runtime() else {
            return Ok(());
        };
        let now_ms = self.clock.now_epoch_ms().as_u64();
        self.state.mark_due(&self.key, now_ms, self.interval_ms);

        rt.sync_ledger()
            .await
            .map_err(|e| super::lifecycle::map_runtime_err(&e))?;
        if !self.is_still_open() {
            return Ok(());
        }
        let snap = rt
            .inspect_verified_ledger()
            .await
            .map_err(|e| super::lifecycle::map_runtime_err(&e))?;
        let Some(own_device_id) = rt.device_id().await else {
            return Ok(());
        };
        let Some(own_device) = snap.devices.get(&own_device_id) else {
            return Ok(());
        };
        if own_device.kind == DeviceKind::Recovery
            || !snap.members.contains_key(&own_device.membership_id)
        {
            return Ok(());
        }

        let custody = self.unseal_custody().await?;
        let Some(epoch_key) = custody.open_installed_epoch(snap.epoch, &snap.epoch_commitment)?
        else {
            return Ok(());
        };

        let recipients: Vec<[u8; 32]> = snap
            .devices
            .iter()
            .filter(|(did, dev)| {
                **did != own_device_id
                    && dev.kind != DeviceKind::Recovery
                    && snap.members.contains_key(&dev.membership_id)
            })
            .map(|(did, _)| *did)
            .collect();
        if recipients.is_empty() {
            return Ok(());
        }

        let mut needs_envelope = BTreeSet::new();
        for chunk in recipients.chunks(BATCH_STATUS_CHUNK) {
            if !self.is_still_open() {
                return Ok(());
            }
            let slots: Vec<Value> = chunk
                .iter()
                .map(|did| {
                    json!({
                        "genesis": self.genesis_hash,
                        "epoch": snap.epoch,
                        "recipient": hex::encode(did),
                    })
                })
                .collect();
            let reply = self
                .cloud
                .call_e2ee_endpoint(E2eeConvexEndpoint::E2eeMailboxSlotStatuses {
                    workspace_id: self.workspace_id.0.clone(),
                    credential: custody.credential_hex.clone(),
                    slots,
                })
                .await?;
            if let Some(items) = reply.as_array() {
                for item in items {
                    if item.get("status").and_then(Value::as_str) != Some("NeedsEnvelope")
                        || item.get("genesis").and_then(Value::as_str)
                            != Some(self.genesis_hash.as_str())
                        || item.get("epoch").and_then(Value::as_u64) != Some(u64::from(snap.epoch))
                    {
                        continue;
                    }
                    if let Some(recipient_hex) = item.get("recipient").and_then(Value::as_str) {
                        needs_envelope.insert(recipient_hex.to_ascii_lowercase());
                    }
                }
            }
        }

        for recipient_id in recipients {
            if !self.is_still_open() {
                return Ok(());
            }
            if !needs_envelope.contains(&hex::encode(recipient_id)) {
                continue;
            }
            let Some(device) = snap.devices.get(&recipient_id) else {
                continue;
            };
            if device.kind == DeviceKind::Recovery
                || !snap.members.contains_key(&device.membership_id)
            {
                continue;
            }
            if let Err(err) = deliver_member_epoch_key(
                &self.cloud,
                &self.workspace_id.0,
                &custody,
                &EpochKeyDelivery {
                    epoch: snap.epoch,
                    epoch_commitment: snap.epoch_commitment,
                    epoch_key: &epoch_key,
                    request_id: device.membership_id,
                    device_id: recipient_id,
                    encryption_public_key: device.key_bundle.encryption_public_key(),
                },
            )
            .await
            {
                if !self.is_still_open()
                    || err.disposition.is_auth_revoked()
                    || err.kind == lody_ports::PortErrorKind::Unauthorized
                {
                    return Err(err);
                }
                lody_telemetry::tracing::debug!(
                    workspace_id = %self.workspace_id.0,
                    recipient = %hex::encode(recipient_id),
                    error = %err,
                    "open key round delivery failed for recipient; continuing"
                );
            }
        }
        Ok(())
    }
}

impl LoroE2eeRuntimeEngine {
    /// Schedules one background supply-only key round after a successful desktop open.
    /// Never awaited and never fails the open.
    pub(super) fn maybe_spawn_open_key_round(
        &self,
        workspace_id: &WorkspaceId,
        account_id: Option<&str>,
        status: &Value,
    ) {
        let Some(account_id) = account_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        if status.get("memberRole").and_then(Value::as_str).is_none() {
            return;
        }
        let Some(device_kind) = status.get("deviceKind").and_then(Value::as_str) else {
            return;
        };
        if device_kind == "recovery" {
            return;
        }
        let Some(genesis_hash) = status.get("genesisHash").and_then(Value::as_str) else {
            return;
        };
        let Ok(group_id) =
            GenesisHash::parse_lowercase_hex(genesis_hash).map(GenesisHash::into_bytes)
        else {
            return;
        };
        let Some(cloud) = self.cloud_rpc() else {
            return;
        };

        let key = (account_id.to_owned(), workspace_id.clone());
        let now_ms = self.clock.now_epoch_ms().as_u64();
        let (delay, interval_ms, cancel, round_id) = {
            let mut guard = self.open_key_rounds.slots.write();
            let slot = guard
                .entry(key.clone())
                .or_insert_with(|| OpenKeyRoundSlot {
                    running: false,
                    round_id: 0,
                    due_ms: 0,
                    cancel: None,
                });
            if slot.running || now_ms < slot.due_ms {
                return;
            }
            let round_id = self
                .open_key_rounds
                .next_round_id
                .fetch_add(1, Ordering::Relaxed);
            let cancel = CancellationToken::new();
            slot.running = true;
            slot.round_id = round_id;
            slot.cancel = Some(cancel.clone());
            (
                Duration::from_millis(self.open_key_rounds.delay_ms.load(Ordering::SeqCst)),
                self.open_key_rounds.interval_ms.load(Ordering::SeqCst),
                cancel,
                round_id,
            )
        };

        let ctx = OpenKeyRoundContext {
            key,
            account_id: account_id.to_owned(),
            workspace_id: workspace_id.clone(),
            server_id: self
                .control_backend()
                .profile()
                .server_id
                .as_str()
                .to_string(),
            genesis_hash: genesis_hash.to_owned(),
            group_id,
            round_id,
            start_logout_gen: self.logout_gen.load(Ordering::SeqCst),
            delay,
            interval_ms,
            cancel,
            state: Arc::clone(&self.open_key_rounds),
            cloud,
            store: Arc::clone(&self.store),
            host_bridge: Arc::clone(&self.host_bridge),
            clock: Arc::clone(&self.clock),
            desktop_readers: Arc::clone(&self.desktop_readers),
            workspaces: Arc::clone(&self.workspaces),
            logout_gen: Arc::clone(&self.logout_gen),
        };
        lody_task_scope::spawn_named("lody_client.open_key_round", ctx.run());
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use crate::e2ee::{ClientE2eeEngine, E2eeCloudRpcPort};
    use crate::host_bridge::{ClientHostBridge, KekCustodyPort};
    use crate::port::ClientReply;
    use async_trait::async_trait;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
        ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind,
        StreamsSyncToken, UserId as PortUserId, VirtualClock,
    };
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
    use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
        envelope_routing, open_epoch_envelope,
    };
    use loro_e2ee::loro_e2ee_core::protocol::ledger::{
        DeviceEvidenceFields, KeyBundle, Operation, sign_device_evidence_with_rnd,
        sign_ordinary_record_with_rng,
    };
    use loro_e2ee::{E2eeBackend as _, SimControlCloud, SqliteE2eeStore};
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, KEYRING_SECRET_FRAME_TAG, RpcResult, ServerMessage, TxId, decode_json_body,
        decode_keyring_secret_frame, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use parking_lot::Mutex;
    use std::path::PathBuf;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

    struct FakeKek(Mutex<BTreeMap<String, Vec<u8>>>);
    #[async_trait]
    impl KekCustodyPort for FakeKek {
        async fn load_kek(&self, ns: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
            Ok(self.0.lock().get(&format!("{ns}:{key_id}")).cloned())
        }
        async fn store_kek(&self, ns: &str, key_id: &str, wrapped: &[u8]) -> PortResult<()> {
            self.0
                .lock()
                .insert(format!("{ns}:{key_id}"), wrapped.to_vec());
            Ok(())
        }
        async fn delete_kek(&self, ns: &str, key_id: &str) -> PortResult<()> {
            self.0.lock().remove(&format!("{ns}:{key_id}"));
            Ok(())
        }
        async fn wrap_kek(&self, _: &str, _: &str, pt: &[u8]) -> PortResult<Option<Vec<u8>>> {
            let mut out = vec![0x5Au8];
            out.extend_from_slice(pt);
            Ok(Some(out))
        }
        async fn unwrap_kek(&self, _: &str, _: &str, ct: &[u8]) -> PortResult<Option<Vec<u8>>> {
            if ct.first() != Some(&0x5A) {
                return Ok(None);
            }
            Ok(Some(ct[1..].to_vec()))
        }
    }

    struct FakeBridge(Arc<FakeKek>);
    #[async_trait]
    impl ClientHostBridge for FakeBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok".to_string()))
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(self.0.as_ref())
        }
    }

    struct FakeBackend {
        profile: ServerProfile,
        account_id: String,
    }
    #[async_trait]
    impl AuthAndAccessPort for FakeBackend {
        async fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<PortUserId>> {
            Ok(Some(PortUserId(self.account_id.clone())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for FakeBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }
    impl LodyControlBackend for FakeBackend {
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
    struct FakeCloud {
        batch_calls: Mutex<Vec<Vec<Value>>>,
        statuses: Mutex<BTreeMap<String, String>>,
        puts: Mutex<Vec<(String, String)>>,
        fail_put_err: Mutex<BTreeMap<String, PortError>>,
        attempted_put_ids: Mutex<Vec<String>>,
    }
    #[async_trait]
    impl E2eeCloudRpcPort for FakeCloud {
        async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
            match endpoint {
                E2eeConvexEndpoint::E2eeMailboxSlotStatuses { slots, .. } => {
                    self.batch_calls.lock().push(slots.clone());
                    let map = self.statuses.lock();
                    Ok(Value::Array(
                        slots
                            .into_iter()
                            .map(|mut s| {
                                let rec = s["recipient"].as_str().unwrap_or_default().to_string();
                                let st = map
                                    .get(&rec)
                                    .cloned()
                                    .unwrap_or_else(|| "NeedsEnvelope".to_string());
                                s["revision"] = json!(0);
                                s["status"] = json!(st);
                                s
                            })
                            .collect(),
                    ))
                }
                E2eeConvexEndpoint::E2eeMailboxPut { id, frame_hex, .. } => {
                    let recipient = hex::decode(&frame_hex)
                        .ok()
                        .and_then(|bytes| envelope_routing(&bytes).ok())
                        .map(|r| hex::encode(r.recipient_device_id))
                        .unwrap_or_default();
                    self.attempted_put_ids.lock().push(recipient.clone());
                    if let Some(err) = self.fail_put_err.lock().get(&recipient).cloned() {
                        return Err(err);
                    }
                    self.puts.lock().push((id, frame_hex.clone()));
                    Ok(json!({ "frameHex": frame_hex }))
                }
                other => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("unmocked: {other:?}"),
                )),
            }
        }
    }

    fn make_temp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let p = std::env::temp_dir().join(format!("lody-okr-{tag}-{}-{n}", std::process::id()));
        drop(std::fs::remove_dir_all(&p));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    async fn make_fixture(
        tag: &str,
        account_id: &str,
    ) -> (
        PathBuf,
        Arc<LoroE2eeRuntimeEngine>,
        Arc<FakeCloud>,
        Arc<SimControlCloud>,
        Arc<VirtualClock>,
        WorkspaceId,
        [u8; 32],
    ) {
        let dir = make_temp_dir(tag);
        let (client_io, server_io) = duplex(128 * 1024);
        let _srv = tokio::spawn(async move {
            let (mut r, mut w) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while r.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if r.read_exact(&mut body).await.is_err() {
                    break;
                }
                if body.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                    if let Ok((k_env, _)) = decode_keyring_secret_frame(&body) {
                        let reply = ServerMessage::Ok {
                            req_id: k_env.req_id,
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
                    continue;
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
        let kek = Arc::new(FakeKek(Mutex::new(BTreeMap::new())));
        let cloud = Arc::new(FakeCloud::default());
        let sim_cloud = Arc::new(SimControlCloud::default());
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.test".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "okr-test".to_string(),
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
        let store: Arc<dyn E2eeStore> =
            Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).unwrap());
        let engine = Arc::new(
            LoroE2eeRuntimeEngine::new(
                repo,
                Arc::new(FakeBackend {
                    profile,
                    account_id: account_id.to_string(),
                }),
                Arc::new(FakeBridge(kek)),
                store,
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            )
            .with_keyring_sync(Arc::new(loro_e2ee::DirectKeyringSync::new()))
            .with_wiper(Arc::new(loro_e2ee::NoopNamespaceWiper))
            .with_blind_backend(Arc::clone(&sim_cloud) as Arc<dyn loro_e2ee::E2eeBackend>)
            .with_cloud_rpc(Arc::clone(&cloud) as Arc<dyn E2eeCloudRpcPort>),
        );
        engine
            .pins
            .load_and_bind(&dir, ServerId::official_cloud().as_str())
            .unwrap();

        let ws = WorkspaceId("ws-open-key-round".to_string());
        let ClientReply::Json { data: prep, .. } = engine
            .execute_e2ee_command(
                &WorkspaceId("__account__".to_string()),
                "desktop_prepare_creation",
                json!({
                    "accountId": account_id,
                    "requestId": "req_okr_content_001",
                    "name": "OKR Vault",
                    "slug": "okr-vault",
                }),
            )
            .await
            .unwrap()
        else {
            panic!("expected json");
        };
        let genesis_hex = prep["genesisHashHex"].as_str().unwrap().to_string();
        let genesis: [u8; 32] = hex::decode(&genesis_hex).unwrap().try_into().unwrap();
        let genesis_rec = hex::decode(prep["genesisRecordHex"].as_str().unwrap()).unwrap();
        let _receipt = sim_cloud
            .append_ledger_event(&genesis, 0, genesis_rec)
            .await
            .unwrap();
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_record_created",
                json!({
                    "workspaceId": ws.0,
                    "genesisHash": genesis_hex,
                    "requestId": "req_okr_content_001",
                }),
            )
            .await
            .unwrap();
        (dir, engine, cloud, sim_cloud, clock, ws, genesis)
    }

    async fn admit_peer_device(
        engine: &LoroE2eeRuntimeEngine,
        sim_cloud: &SimControlCloud,
        ws: &WorkspaceId,
        genesis: [u8; 32],
        seed_byte: u8,
        kind: DeviceKind,
    ) -> (NodeDeviceSecrets, [u8; 32]) {
        let profile = ProtocolProfile::LODY_V1;
        let peer_secrets = NodeDeviceSecrets {
            transport_seed: [seed_byte; 32],
            encryption_seed: [seed_byte.wrapping_add(1); 32],
            signature_seed: [seed_byte.wrapping_add(2); 32],
        };
        let peer_ident = peer_secrets.derive_identity(&profile).unwrap();
        let peer_kb = KeyBundle::from_parts(
            &peer_ident.control_public_key,
            &peer_ident.signing_public_key,
            &peer_ident.encryption_public_key,
            &peer_ident.transport_public_key,
        )
        .unwrap();
        let custody = engine.unseal_workspace_custody(ws).await.unwrap();
        let (head, len) = custody.checkpoint.unwrap();
        let ev_fields = DeviceEvidenceFields {
            genesis,
            kind,
            target_membership_id: custody.member_id,
            machine_id: matches!(kind, DeviceKind::Machine).then(|| format!("m-{seed_byte}")),
            key_bundle: peer_kb.clone(),
        };
        let (_ev_bytes, ev_digest) = sign_device_evidence_with_rnd(
            &peer_secrets.signature_seed,
            &ev_fields,
            &[seed_byte.wrapping_add(3); 32],
            &profile,
        )
        .unwrap();
        let mut parent = head;
        let mut records_hex = Vec::new();
        let mut next_len = len;
        if len == 1 {
            let (caps_rec, caps_hash) = sign_ordinary_record_with_rng(
                &custody.signature_seed(),
                &custody.device_id,
                &parent,
                &Operation::DeclareCapabilities {
                    capabilities: vec![1, 2],
                },
                &mut loro_e2ee::clock::OsCryptoRng,
                &profile,
            )
            .unwrap();
            let _receipt = sim_cloud
                .append_ledger_event(&genesis, next_len, caps_rec.clone())
                .await
                .unwrap();
            records_hex.push(hex::encode(&caps_rec));
            parent = caps_hash;
            next_len += 1;
        }
        let (rec, hash) = sign_ordinary_record_with_rng(
            &custody.signature_seed(),
            &custody.device_id,
            &parent,
            &Operation::AdmitDevice {
                kind,
                key_bundle: peer_kb,
                possession_digest: ev_digest,
                machine_id: matches!(kind, DeviceKind::Machine).then(|| format!("m-{seed_byte}")),
                replaces: None,
            },
            &mut loro_e2ee::clock::OsCryptoRng,
            &profile,
        )
        .unwrap();
        let _receipt = sim_cloud
            .append_ledger_event(&genesis, next_len, rec.clone())
            .await
            .unwrap();
        records_hex.push(hex::encode(&rec));
        next_len += 1;
        engine
            .execute_e2ee_command(
                ws,
                "desktop_ingest_ledger_records",
                json!({
                    "page": {
                        "workspaceId": ws.0,
                        "genesisHash": hex::encode(genesis),
                        "startIndex": len,
                        "recordsHex": records_hex,
                        "checkpoint": {
                            "length": next_len,
                            "headHash": hex::encode(hash),
                        },
                        "position": format!("p1:{}:{}:{}", ws.0, next_len, hex::encode(hash)),
                    }
                }),
            )
            .await
            .unwrap();
        (peer_secrets, peer_ident.device_id)
    }

    #[tokio::test]
    async fn open_key_round_heals_missing_envelope_rate_limits_and_skips_removed_or_recovery() {
        let (dir, engine, cloud, sim_cloud, clock, ws, genesis) =
            make_fixture("heal", "2w8hg7s65mt3pgj9a1bnwsbcedx48w1").await;
        engine.open_key_rounds.set_timing_for_tests(0, 10 * 60_000);
        // Temporarily open to admit peer devices via unseal_workspace_custody, then close.
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w1", "readerOwner": "seed" }),
            )
            .await
            .unwrap();
        // The round this open started also writes to the ledger; seed only after it is done.
        engine.open_key_rounds.wait_idle_for_tests(&ws).await;
        let (missing_secrets, missing_did) = admit_peer_device(
            &engine,
            &sim_cloud,
            &ws,
            genesis,
            0x20,
            DeviceKind::Personal,
        )
        .await;
        let (_stored_secrets, stored_did) = admit_peer_device(
            &engine,
            &sim_cloud,
            &ws,
            genesis,
            0x30,
            DeviceKind::Personal,
        )
        .await;
        let (_rec_secrets, rec_did) = admit_peer_device(
            &engine,
            &sim_cloud,
            &ws,
            genesis,
            0x40,
            DeviceKind::Recovery,
        )
        .await;
        let removed_did_hex = hex::encode([0x99u8; 32]);
        engine.open_key_rounds.wait_idle_for_tests(&ws).await;
        // Reset rate-limit and recorded calls after seeding.
        engine.open_key_rounds.slots.write().clear();
        cloud.batch_calls.lock().clear();
        cloud.puts.lock().clear();
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_close",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w1", "readerOwner": "seed" }),
            )
            .await
            .unwrap();

        cloud
            .statuses
            .lock()
            .insert(hex::encode(missing_did), "NeedsEnvelope".to_string());
        cloud
            .statuses
            .lock()
            .insert(hex::encode(stored_did), "EnvelopeStored".to_string());
        cloud
            .statuses
            .lock()
            .insert(hex::encode(rec_did), "NeedsEnvelope".to_string());
        cloud
            .statuses
            .lock()
            .insert(removed_did_hex, "NeedsEnvelope".to_string());

        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w1", "readerOwner": "win-1" }),
            )
            .await
            .unwrap();
        assert!(
            engine.open_key_rounds.is_running_for_tests(&ws),
            "desktop_open must start open_key_round"
        );
        engine.open_key_rounds.wait_idle_for_tests(&ws).await;

        let puts = cloud.puts.lock().clone();
        assert_eq!(
            puts.len(),
            1,
            "only missing active non-recovery device gets envelope"
        );
        let frame = hex::decode(&puts[0].1).unwrap();
        let routing = envelope_routing(&frame).unwrap();
        assert_eq!(routing.recipient_device_id, missing_did);

        let rt = match engine.workspaces.read().get(&ws) {
            Some(WorkspaceE2eeSlot::Encrypted(s)) => Arc::clone(&s.runtime),
            _ => panic!("expected mounted workspace"),
        };
        let view = rt.inspect_verified_ledger().await.unwrap();
        let own_did = rt.device_id().await.expect("own device id");
        let own_signing_pk: [u8; 97] = view.devices[&own_did]
            .key_bundle
            .signing_public_key()
            .try_into()
            .unwrap();
        let opened = open_epoch_envelope(
            &routing,
            &ProtocolProfile::LODY_V1,
            &own_signing_pk,
            &missing_secrets.encryption_seed,
            &view.epoch_commitment,
            &frame,
        )
        .unwrap();
        assert_eq!(opened.len(), 32);

        // Second open within 10 minutes does nothing.
        clock.advance_ms(60_000);
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w1", "readerOwner": "win-2" }),
            )
            .await
            .unwrap();
        assert!(!engine.open_key_rounds.is_running_for_tests(&ws));
        assert_eq!(
            cloud.batch_calls.lock().len(),
            1,
            "rate limit must skip second round within 10 m"
        );
        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn open_key_round_cancels_on_logout_during_delay() {
        let (dir, engine, cloud, sim_cloud, _clock, ws, genesis) =
            make_fixture("logout", "2w8hg7s65mt3pgj9a1bnwsbcedx48w2").await;
        engine
            .open_key_rounds
            .set_timing_for_tests(10_000, 10 * 60_000);
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w2", "readerOwner": "win-1" }),
            )
            .await
            .unwrap();
        let (_peer_secrets, peer_did) = admit_peer_device(
            &engine,
            &sim_cloud,
            &ws,
            genesis,
            0x50,
            DeviceKind::Personal,
        )
        .await;
        cloud
            .statuses
            .lock()
            .insert(hex::encode(peer_did), "NeedsEnvelope".to_string());
        assert!(
            engine.open_key_rounds.is_running_for_tests(&ws),
            "pending round must be active before logout"
        );
        engine
            .execute_e2ee_command(
                &WorkspaceId(String::new()),
                "lock",
                json!({ "reason": "logout" }),
            )
            .await
            .unwrap();
        engine.open_key_rounds.wait_idle_for_tests(&ws).await;
        assert!(
            cloud.batch_calls.lock().is_empty(),
            "logout must cancel pending round"
        );
        assert!(cloud.puts.lock().is_empty(), "logout must send nothing");
        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn open_key_round_continues_after_recipient_failure_and_stops_on_auth_revoked() {
        let (dir, engine, cloud, sim_cloud, clock, ws, genesis) =
            make_fixture("continue-on-err", "2w8hg7s65mt3pgj9a1bnwsbcedx48w3").await;
        engine.open_key_rounds.set_timing_for_tests(0, 10 * 60_000);
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w3", "readerOwner": "seed" }),
            )
            .await
            .unwrap();
        // The round this open started also writes to the ledger; seed only after it is done.
        engine.open_key_rounds.wait_idle_for_tests(&ws).await;
        let (_s1, did_a) = admit_peer_device(
            &engine,
            &sim_cloud,
            &ws,
            genesis,
            0x60,
            DeviceKind::Personal,
        )
        .await;
        let (_s2, did_b) = admit_peer_device(
            &engine,
            &sim_cloud,
            &ws,
            genesis,
            0x70,
            DeviceKind::Personal,
        )
        .await;
        let (first_did, second_did) = if did_a < did_b {
            (did_a, did_b)
        } else {
            (did_b, did_a)
        };
        let first_hex = hex::encode(first_did);
        let second_hex = hex::encode(second_did);

        engine.open_key_rounds.wait_idle_for_tests(&ws).await;
        engine.open_key_rounds.slots.write().clear();
        cloud.puts.lock().clear();
        cloud.attempted_put_ids.lock().clear();
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_close",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w3", "readerOwner": "seed" }),
            )
            .await
            .unwrap();

        cloud
            .statuses
            .lock()
            .insert(first_hex.clone(), "NeedsEnvelope".to_string());
        cloud
            .statuses
            .lock()
            .insert(second_hex.clone(), "NeedsEnvelope".to_string());
        cloud.fail_put_err.lock().insert(
            first_hex.clone(),
            PortError::new(PortErrorKind::Unavailable, "simulated recipient failure"),
        );

        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w3", "readerOwner": "win-1" }),
            )
            .await
            .unwrap();
        engine.open_key_rounds.wait_idle_for_tests(&ws).await;

        assert_eq!(
            cloud.attempted_put_ids.lock().as_slice(),
            &[first_hex.clone(), second_hex.clone()],
            "round must continue to second recipient after first fails"
        );
        let puts = cloud.puts.lock().clone();
        assert_eq!(puts.len(), 1, "second recipient must receive its envelope");
        let frame = hex::decode(&puts[0].1).unwrap();
        assert_eq!(
            envelope_routing(&frame).unwrap().recipient_device_id,
            second_did
        );

        // Auth-revoked error on the first recipient must stop the round immediately.
        clock.advance_ms(11 * 60_000);
        engine.open_key_rounds.slots.write().clear();
        cloud.puts.lock().clear();
        cloud.attempted_put_ids.lock().clear();
        cloud.fail_put_err.lock().insert(
            first_hex.clone(),
            PortError::new(PortErrorKind::Unauthorized, "auth revoked"),
        );
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_close",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w3", "readerOwner": "win-1" }),
            )
            .await
            .unwrap();
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w3", "readerOwner": "win-2" }),
            )
            .await
            .unwrap();
        engine.open_key_rounds.wait_idle_for_tests(&ws).await;

        assert_eq!(
            cloud.attempted_put_ids.lock().as_slice(),
            &[first_hex],
            "auth revocation must stop the round before later recipients"
        );
        assert!(cloud.puts.lock().is_empty());
        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn releasing_one_desktop_reader_keeps_other_and_cancels_key_round_only_when_empty() {
        let (dir, engine, _cloud, _sim_cloud, _clock, ws, _genesis) =
            make_fixture("multi-reader", "2w8hg7s65mt3pgj9a1bnwsbcedx48w4").await;
        engine
            .open_key_rounds
            .set_timing_for_tests(60_000, 10 * 60_000);

        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w4", "readerOwner": "win-1" }),
            )
            .await
            .expect("open win-1");
        engine
            .execute_e2ee_command(
                &ws,
                "desktop_open",
                json!({ "expectedAccountId": "2w8hg7s65mt3pgj9a1bnwsbcedx48w4", "readerOwner": "win-2" }),
            )
            .await
            .expect("open win-2");

        assert!(engine.open_key_rounds.is_running_for_tests(&ws));
        assert_eq!(
            engine.desktop_readers.read().get(&ws).map(|m| m.len()),
            Some(2)
        );

        engine.release_desktop_reader(&ws, "win-1");
        assert!(engine.open_key_rounds.is_running_for_tests(&ws));
        let remaining = engine
            .desktop_readers
            .read()
            .get(&ws)
            .cloned()
            .expect("win-2 must stay active");
        assert_eq!(remaining.len(), 1);
        assert!(remaining.contains_key("win-2"));

        engine.release_desktop_reader(&ws, "win-2");
        assert!(engine.desktop_readers.read().get(&ws).is_none());
        engine.open_key_rounds.wait_idle_for_tests(&ws).await;
        assert!(!engine.open_key_rounds.is_running_for_tests(&ws));

        drop(std::fs::remove_dir_all(&dir));
    }
}
