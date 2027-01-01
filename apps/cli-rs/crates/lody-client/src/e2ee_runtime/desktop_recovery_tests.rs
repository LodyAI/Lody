#![cfg(feature = "sqlite-store")]

use super::*;
use crate::ClientReply;
use crate::e2ee::E2eeCloudRpcPort;
use crate::e2ee_endpoints::E2eeConvexEndpoint;
use crate::host_bridge::{
    ClientHostBridge, KekCustodyPort, PasskeyAssertionOutcome, PasskeyAssertionPort,
    PasskeyRegistrationOutcome, RecoveryFileDialogPort,
};
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    StreamsSyncToken, UserId as PortUserId, VirtualClock, WorkspaceId,
};
use loro_e2ee::dto::{
    RecoveryVaultCasOutcome, RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto,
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
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "lody-desktop-rec-{label}-{}-{}",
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

#[derive(Default)]
struct StubFileDialog {
    save_paths: SyncMutex<VecDeque<Option<String>>>,
    open_paths: SyncMutex<VecDeque<Option<String>>>,
}

impl StubFileDialog {
    fn push_save(&self, p: Option<String>) {
        self.save_paths.lock().push_back(p);
    }
    fn push_open(&self, p: Option<String>) {
        self.open_paths.lock().push_back(p);
    }
}

#[async_trait]
impl RecoveryFileDialogPort for StubFileDialog {
    async fn choose_save_path(&self, _default_path: &str) -> PortResult<Option<String>> {
        Ok(self.save_paths.lock().pop_front().flatten())
    }
    async fn choose_open_path(&self) -> PortResult<Option<String>> {
        Ok(self.open_paths.lock().pop_front().flatten())
    }
}

#[derive(Clone)]
struct StubPasskeyCredential {
    cred_id: Vec<u8>,
    user_handle: Vec<u8>,
    prf_output: [u8; 32],
}

struct StubPasskeyPort {
    available: SyncMutex<bool>,
    default_label: SyncMutex<String>,
    cancel_next: SyncMutex<bool>,
    credentials: SyncMutex<Vec<StubPasskeyCredential>>,
    next_id: SyncMutex<u8>,
}

impl Default for StubPasskeyPort {
    fn default() -> Self {
        Self {
            available: SyncMutex::new(true),
            default_label: SyncMutex::new("Mac · macOS 15.0".to_string()),
            cancel_next: SyncMutex::new(false),
            credentials: SyncMutex::new(Vec::new()),
            next_id: SyncMutex::new(1),
        }
    }
}

#[async_trait]
impl PasskeyAssertionPort for StubPasskeyPort {
    async fn create_credential(
        &self,
        _challenge: &[u8],
        _rp_id: &str,
        _user_id: &str,
    ) -> PortResult<Vec<u8>> {
        Err(PortError::capability_unavailable(
            "use register_vault_passkey",
        ))
    }
    async fn get_assertion(
        &self,
        _challenge: &[u8],
        _rp_id: &str,
        _allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Vec<u8>> {
        Err(PortError::capability_unavailable(
            "use authenticate_vault_passkey",
        ))
    }
    async fn is_available(&self) -> PortResult<bool> {
        Ok(*self.available.lock())
    }
    async fn default_label(&self) -> PortResult<String> {
        Ok(self.default_label.lock().clone())
    }
    async fn register_vault_passkey(
        &self,
        _rp_id: &str,
        user_handle: &[u8],
        _user_name: &str,
        _prf_input: &[u8],
        exclude_credential_ids: &[Vec<u8>],
    ) -> PortResult<Option<PasskeyRegistrationOutcome>> {
        if std::mem::take(&mut *self.cancel_next.lock()) {
            return Ok(None);
        }
        let mut n = self.next_id.lock();
        let id_byte = *n;
        *n = n.wrapping_add(1);
        drop(n);
        let cred_id = vec![0xCA, 0xFE, 0x00, id_byte, id_byte ^ 0x55, 0x11, 0x22, 0x33];
        assert!(
            !exclude_credential_ids.contains(&cred_id),
            "test stub generated excluded credential id"
        );
        let prf_output: [u8; 32] =
            Sha256::digest([b"stub-prf-".as_slice(), &cred_id].concat()).into();
        self.credentials.lock().push(StubPasskeyCredential {
            cred_id: cred_id.clone(),
            user_handle: user_handle.to_vec(),
            prf_output,
        });
        Ok(Some(PasskeyRegistrationOutcome {
            credential_id: cred_id,
            user_verified: true,
            prf_enabled: true,
            prf_output: None,
            attestation_object: None,
            client_data_json: None,
        }))
    }
    async fn authenticate_vault_passkey(
        &self,
        _rp_id: &str,
        _prf_input: &[u8],
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Option<PasskeyAssertionOutcome>> {
        if std::mem::take(&mut *self.cancel_next.lock()) {
            return Ok(None);
        }
        let creds = self.credentials.lock();
        let chosen = if allow_credential_ids.is_empty() {
            creds.last().cloned()
        } else {
            creds
                .iter()
                .find(|c| allow_credential_ids.contains(&c.cred_id))
                .cloned()
        };
        let Some(c) = chosen else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "no matching stub passkey credential",
            ));
        };
        Ok(Some(PasskeyAssertionOutcome {
            credential_id: c.cred_id,
            user_handle: Some(c.user_handle),
            user_verified: true,
            prf_enabled: true,
            prf_output: Some(c.prf_output),
            authenticator_data: None,
            client_data_json: None,
            signature: None,
        }))
    }
}

struct TestHostBridge {
    kek: Arc<TestKekPort>,
    dialog: Arc<StubFileDialog>,
    passkey: Arc<StubPasskeyPort>,
}

#[async_trait]
impl ClientHostBridge for TestHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("bearer-recovery-test".to_string()))
    }
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self.kek.as_ref())
    }
    fn passkey(&self) -> Option<&dyn PasskeyAssertionPort> {
        Some(self.passkey.as_ref())
    }
    fn recovery_file_dialog(&self) -> Option<&dyn RecoveryFileDialogPort> {
        Some(self.dialog.as_ref())
    }
}

#[derive(Default)]
struct VaultBucket {
    entries: BTreeMap<String, Value>,
    index: Option<(u64, String, Value)>,
}

#[derive(Default)]
struct SharedRecoveryCloud {
    sim: Arc<SimControlCloud>,
    workspace_geneses: SyncMutex<BTreeMap<String, [u8; 32]>>,
    workspace_names: SyncMutex<BTreeMap<String, String>>,
    plaintext_workspaces: SyncMutex<Vec<String>>,
    mailbox: SyncMutex<BTreeMap<String, Vec<(String, String)>>>,
    current_vault_id: SyncMutex<Option<String>>,
    replacing_vault_id: SyncMutex<Option<String>>,
    vaults: SyncMutex<BTreeMap<String, VaultBucket>>,
    security_events: SyncMutex<Vec<Value>>,
    fail_next_runtime_vault_read: AtomicBool,
    fail_next_cloud_rpc: AtomicBool,
    fail_next_history_for_workspace: SyncMutex<Option<String>>,
    fail_stage_epoch: AtomicBool,
}

impl SharedRecoveryCloud {
    async fn register_workspace(
        &self,
        ws_id: &str,
        name: &str,
        gid: [u8; 32],
        genesis_record_bytes: Vec<u8>,
    ) {
        self.workspace_geneses.lock().insert(ws_id.to_string(), gid);
        self.workspace_names
            .lock()
            .insert(ws_id.to_string(), name.to_string());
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

fn vault_dto_digest(dto: &RecoveryVaultCiphertextDto) -> PortResult<String> {
    dto.digest_hex()
        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))
}

#[async_trait]
impl E2eeBackend for SharedRecoveryCloud {
    async fn append_ledger_event(
        &self,
        group: &[u8; 32],
        expected_seq: u64,
        signed_event_cbor: Vec<u8>,
    ) -> Result<loro_e2ee::AppendLedgerReceipt, BackendError> {
        self.sim
            .append_ledger_event(group, expected_seq, signed_event_cbor)
            .await
    }
    async fn fetch_ledger_events(
        &self,
        group: &[u8; 32],
        after_seq: u64,
        limit: u32,
    ) -> Result<loro_e2ee::LedgerPage, BackendError> {
        self.sim.fetch_ledger_events(group, after_seq, limit).await
    }
    async fn fetch_envelopes(
        &self,
        group: &[u8; 32],
        recipient: &[u8; 32],
        cursor: Option<&str>,
    ) -> Result<loro_e2ee::EnvelopePage, BackendError> {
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
        if self.fail_stage_epoch.load(Ordering::SeqCst) {
            return Err(BackendError::Network(
                "simulated offline during revoke".into(),
            ));
        }
        self.sim.stage_epoch(group, staged).await
    }
    async fn commit_staged_epoch(
        &self,
        group: &[u8; 32],
        stage_token: &loro_e2ee::StageToken,
        signed_commit_event_cbor: Vec<u8>,
    ) -> Result<loro_e2ee::AppendLedgerReceipt, BackendError> {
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
        if self.fail_stage_epoch.load(Ordering::SeqCst) {
            return Err(BackendError::Network(
                "simulated offline during revoke".into(),
            ));
        }
        self.sim.stage_epoch_group(group, staged).await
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
    async fn vault_put_entry(
        &self,
        vault_id: &str,
        entry: RecoveryVaultCiphertextDto,
    ) -> Result<(), BackendError> {
        let mut vaults = self.vaults.lock();
        let bucket = vaults.entry(vault_id.to_string()).or_default();
        if self.current_vault_id.lock().is_none() && self.replacing_vault_id.lock().is_none() {
            *self.current_vault_id.lock() = Some(vault_id.to_string());
        }
        let val =
            serde_json::to_value(&entry).map_err(|e| BackendError::Protocol(e.to_string()))?;
        bucket.entries.insert(entry.entry_id, val);
        Ok(())
    }
    async fn vault_read_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        if self
            .fail_next_runtime_vault_read
            .swap(false, Ordering::SeqCst)
        {
            return Err(BackendError::Network(
                "simulated network drop during runtime vault unlock".to_string(),
            ));
        }
        let val = self
            .vaults
            .lock()
            .get(vault_id)
            .and_then(|b| b.entries.get(entry_id).cloned());
        val.map(|v| serde_json::from_value(v).map_err(|e| BackendError::Protocol(e.to_string())))
            .transpose()
    }
    async fn vault_read_index(
        &self,
        vault_id: &str,
    ) -> Result<Option<RecoveryVaultCiphertextDto>, BackendError> {
        let val = self
            .vaults
            .lock()
            .get(vault_id)
            .and_then(|b| b.index.as_ref().map(|(_, _, v)| v.clone()));
        val.map(|v| serde_json::from_value(v).map_err(|e| BackendError::Protocol(e.to_string())))
            .transpose()
    }
    async fn vault_cas_index(
        &self,
        vault_id: &str,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    ) -> Result<RecoveryVaultCasOutcome, BackendError> {
        let mut vaults = self.vaults.lock();
        let bucket = vaults.entry(vault_id.to_string()).or_default();
        for rid in referenced_entry_ids {
            if !bucket.entries.contains_key(&rid) {
                return Err(BackendError::Protocol(format!(
                    "missing referenced entry {rid}"
                )));
            }
        }
        let matches = match (expected, &bucket.index) {
            (None, None) => true,
            (Some(exp), Some((rev, dig, _))) => exp.revision == *rev && exp.digest == *dig,
            _ => false,
        };
        if !matches {
            return Ok(RecoveryVaultCasOutcome::Conflict);
        }
        let digest = next
            .digest_hex()
            .map_err(|e| BackendError::Protocol(e.to_string()))?;
        let rev = next.revision;
        let val = serde_json::to_value(&next).map_err(|e| BackendError::Protocol(e.to_string()))?;
        bucket.index = Some((rev, digest, val));
        if self.current_vault_id.lock().is_none() && self.replacing_vault_id.lock().is_none() {
            *self.current_vault_id.lock() = Some(vault_id.to_string());
        }
        Ok(RecoveryVaultCasOutcome::Committed)
    }
    async fn vault_delete_entry(
        &self,
        vault_id: &str,
        entry_id: &str,
        expected_index: RecoveryVaultIndexVersionDto,
    ) -> Result<(), BackendError> {
        let mut vaults = self.vaults.lock();
        let Some(bucket) = vaults.get_mut(vault_id) else {
            return Err(BackendError::Protocol("missing vault".into()));
        };
        match &bucket.index {
            Some((rev, dig, _))
                if *rev == expected_index.revision && *dig == expected_index.digest =>
            {
                bucket.entries.remove(entry_id);
                Ok(())
            }
            _ => Err(BackendError::Conflict),
        }
    }
}

#[async_trait]
impl E2eeCloudRpcPort for SharedRecoveryCloud {
    async fn call_e2ee_endpoint(&self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        if self.fail_next_cloud_rpc.swap(false, Ordering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "simulated backend 503",
            ));
        }
        match endpoint {
            E2eeConvexEndpoint::E2eeMembersWorkspaces => {
                let names = self.workspace_names.lock();
                let list: Vec<Value> = self
                    .workspace_geneses
                    .lock()
                    .iter()
                    .map(|(ws, gid)| {
                        json!({
                            "id": ws,
                            "workspaceId": ws,
                            "name": names.get(ws).cloned().unwrap_or_else(|| ws.clone()),
                            "contentMode": "e2ee",
                            "genesisHash": hex::encode(gid),
                        })
                    })
                    .collect();
                Ok(Value::Array(list))
            }
            E2eeConvexEndpoint::E2eeWorkspacesDescribe { workspace_id }
                if self.plaintext_workspaces.lock().contains(&workspace_id) =>
            {
                Ok(json!({ "workspaceId": workspace_id, "contentMode": "plaintext" }))
            }
            E2eeConvexEndpoint::E2eeWorkspacesDescribe { workspace_id } => {
                let gid = self.gid_for(&workspace_id)?;
                Ok(json!({
                    "workspaceId": workspace_id,
                    "contentMode": "e2ee",
                    "genesisHash": hex::encode(gid),
                }))
            }
            E2eeConvexEndpoint::E2eeWorkspacesHistory {
                workspace_id,
                from_index,
                limit,
            } => {
                if self.fail_next_history_for_workspace.lock().as_deref()
                    == Some(workspace_id.as_str())
                {
                    *self.fail_next_history_for_workspace.lock() = None;
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "simulated network drop on second workspace",
                    ));
                }
                let gid = self.gid_for(&workspace_id)?;
                let all = self
                    .sim
                    .fetch_ledger_events(&gid, 0, 512)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                let start = from_index as usize;
                let max_len = limit.unwrap_or(500) as usize;
                let slice: Vec<String> = all
                    .events
                    .iter()
                    .skip(start)
                    .take(max_len)
                    .map(|ev| hex::encode(&ev.signed_event_cbor))
                    .collect();
                let next_index = start + slice.len();
                Ok(json!({
                    "recordsHex": slice,
                    "hasMore": next_index < all.events.len(),
                    "nextIndex": next_index,
                    "totalLength": all.events.len(),
                }))
            }
            E2eeConvexEndpoint::E2eeWorkspacesAppendRecord {
                workspace_id,
                record_hex,
                ..
            } => {
                let gid = self.gid_for(&workspace_id)?;
                let bytes = hex::decode(&record_hex)
                    .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
                let cur = self
                    .sim
                    .fetch_ledger_events(&gid, 0, 512)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                self.sim
                    .append_ledger_event(&gid, cur.events.len() as u64, bytes)
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Conflict, e.to_string()))?;
                Ok(json!({ "status": "committed" }))
            }
            E2eeConvexEndpoint::E2eeMailboxPut {
                workspace_id,
                id,
                frame_hex,
                ..
            } => {
                self.mailbox
                    .lock()
                    .entry(workspace_id)
                    .or_default()
                    .push((id, frame_hex.clone()));
                Ok(json!({ "ok": true, "frameHex": frame_hex }))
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
            E2eeConvexEndpoint::E2eeRecoveryVaultHasAccountVault => Ok(json!({
                "exists": self.current_vault_id.lock().is_some(),
            })),
            E2eeConvexEndpoint::E2eeRecoveryVaultReplacementState => Ok(json!({
                "current": *self.current_vault_id.lock(),
                "replacing": *self.replacing_vault_id.lock(),
            })),
            E2eeConvexEndpoint::E2eeRecoveryVaultReserveReplacementVault { vault_id } => {
                *self.replacing_vault_id.lock() = Some(vault_id.clone());
                self.vaults.lock().entry(vault_id).or_default();
                self.security_events.lock().push(json!({
                    "id": format!("ev-{}", hex::encode(random_bytes::<4>()?)),
                    "kind": "vault_replacement_reserved",
                    "occurredAt": 1_700_000_000_001i64,
                }));
                Ok(json!({ "ok": true }))
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultFinishReplacement {
                old_vault_id,
                new_vault_id,
            } => {
                let mut cur = self.current_vault_id.lock();
                if cur.as_deref().is_some_and(|id| id != old_vault_id) {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "old vault mismatch",
                    ));
                }
                *cur = Some(new_vault_id);
                *self.replacing_vault_id.lock() = None;
                self.security_events.lock().push(json!({
                    "id": format!("ev-{}", hex::encode(random_bytes::<4>()?)),
                    "kind": "vault_replacement_finished",
                    "occurredAt": 1_700_000_000_002i64,
                }));
                Ok(json!({ "ok": true }))
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultAbandonReplacement { vault_id } => {
                let mut rep = self.replacing_vault_id.lock();
                if rep.as_deref() == Some(vault_id.as_str()) {
                    *rep = None;
                }
                self.vaults.lock().remove(&vault_id);
                Ok(json!({ "ok": true }))
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultPutImmutable { vault_id, entry } => {
                let mut vaults = self.vaults.lock();
                let bucket = vaults.entry(vault_id.clone()).or_default();
                if self.current_vault_id.lock().is_none()
                    && self.replacing_vault_id.lock().is_none()
                {
                    *self.current_vault_id.lock() = Some(vault_id);
                }
                let val = serde_json::to_value(&entry)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                bucket.entries.insert(entry.entry_id, val);
                Ok(json!({ "ok": true }))
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultReadEntry { vault_id, entry_id } => {
                let val = self
                    .vaults
                    .lock()
                    .get(&vault_id)
                    .and_then(|b| b.entries.get(&entry_id).cloned())
                    .unwrap_or(Value::Null);
                Ok(val)
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultReadIndex { vault_id } => {
                let val = self
                    .vaults
                    .lock()
                    .get(&vault_id)
                    .and_then(|b| b.index.as_ref().map(|(_, _, v)| v.clone()))
                    .unwrap_or(Value::Null);
                Ok(val)
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultCompareAndSwapIndex {
                vault_id,
                expected,
                next,
                referenced_entry_ids,
            } => {
                let mut vaults = self.vaults.lock();
                let bucket = vaults.entry(vault_id.clone()).or_default();
                for rid in referenced_entry_ids {
                    if !bucket.entries.contains_key(&rid) {
                        return Err(PortError::new(
                            PortErrorKind::NotFound,
                            format!("missing referenced entry {rid}"),
                        ));
                    }
                }
                let matches = match (expected, &bucket.index) {
                    (None, None) => true,
                    (Some(exp), Some((rev, dig, _))) => exp.revision == *rev && exp.digest == *dig,
                    _ => false,
                };
                if !matches {
                    return Ok(json!({ "outcome": "Conflict" }));
                }
                let digest = vault_dto_digest(&next)?;
                let rev = next.revision;
                let val = serde_json::to_value(&next)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                bucket.index = Some((rev, digest, val));
                if self.current_vault_id.lock().is_none()
                    && self.replacing_vault_id.lock().is_none()
                {
                    *self.current_vault_id.lock() = Some(vault_id);
                }
                Ok(json!({ "outcome": "Committed" }))
            }
            E2eeConvexEndpoint::E2eeRecoveryVaultDeleteUnreferenced {
                vault_id,
                entry_id,
                expected_index,
            } => {
                let mut vaults = self.vaults.lock();
                let Some(bucket) = vaults.get_mut(&vault_id) else {
                    return Err(PortError::new(PortErrorKind::NotFound, "missing vault"));
                };
                match &bucket.index {
                    Some((rev, dig, _))
                        if *rev == expected_index.revision && *dig == expected_index.digest =>
                    {
                        bucket.entries.remove(&entry_id);
                        Ok(json!({ "ok": true }))
                    }
                    _ => Err(PortError::new(PortErrorKind::Conflict, "index mismatch")),
                }
            }
            E2eeConvexEndpoint::AccountSecurityEventsList { .. } => {
                let mut events = self.security_events.lock().clone();
                events.reverse();
                Ok(json!({ "events": events, "nextCursor": null }))
            }
            other => Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("unexpected test cloud endpoint {other:?}"),
            )),
        }
    }
}

fn spawn_noop_repo_client() -> Arc<RepoClient> {
    let (client_io, server_io) = duplex(128 * 1024);
    tokio::spawn(async move {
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
    RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    )
}

fn test_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId("selfhost-recovery-test".to_string()),
        server_origin: "http://127.0.0.1:19999".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-recovery-test".to_string(),
            control_api_url: "http://127.0.0.1:19999".to_string(),
            auth_issuer_url: "http://127.0.0.1:19999/api/auth".to_string(),
            site_origin: Some("http://127.0.0.1:19999".to_string()),
            auth_methods: vec![],
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::default(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

async fn make_device(
    label: &str,
    account_id: &str,
    cloud: Arc<SharedRecoveryCloud>,
) -> (
    PathBuf,
    Arc<LoroE2eeRuntimeEngine>,
    Arc<StubFileDialog>,
    Arc<StubPasskeyPort>,
) {
    let dir = make_temp_dir(label);
    let store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite")).expect("open sqlite"));
    let dialog = Arc::new(StubFileDialog::default());
    let passkey = Arc::new(StubPasskeyPort::default());
    let host = Arc::new(TestHostBridge {
        kek: Arc::new(TestKekPort::default()),
        dialog: Arc::clone(&dialog),
        passkey: Arc::clone(&passkey),
    });
    let control: Arc<dyn LodyControlBackend> = Arc::new(TestControlBackend {
        profile: test_profile(),
        account_id: SyncMutex::new(Some(account_id.to_string())),
    });
    let engine = Arc::new(
        LoroE2eeRuntimeEngine::new(
            spawn_noop_repo_client(),
            control,
            host,
            store,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_at_rest_key_ring(crate::AtRestKeyRing::new())
        .with_keyring_sync(Arc::new(loro_e2ee::DirectKeyringSync::new()))
        .with_wiper(Arc::new(loro_e2ee::NoopNamespaceWiper))
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>)
        .with_cloud_rpc(cloud),
    );
    engine
        .pins
        .load_and_bind(&dir, "selfhost-recovery-test")
        .expect("bind pins");
    (dir, engine, dialog, passkey)
}

async fn create_workspace_on(
    engine: &LoroE2eeRuntimeEngine,
    cloud: &SharedRecoveryCloud,
    account_id: &str,
    ws_id: &str,
    name: &str,
    req_id: &str,
) -> String {
    let ws = WorkspaceId(ws_id.to_string());
    let prep = exec_json(
        engine,
        &WorkspaceId("__account__".to_string()),
        "desktop_prepare_creation",
        json!({
            "accountId": account_id,
            "requestId": req_id,
            "name": name,
            "slug": ws_id,
        }),
    )
    .await
    .expect("prepare creation");
    let genesis_hex = prep["genesisRecordHex"].as_str().expect("genesisRecordHex");
    let genesis_bytes = hex::decode(genesis_hex).expect("hex");
    let gid = hash_record_bytes(&genesis_bytes, &ProtocolProfile::LODY_V1).expect("hash genesis");
    cloud
        .register_workspace(ws_id, name, gid, genesis_bytes)
        .await;
    exec_json(
        engine,
        &ws,
        "desktop_record_created",
        json!({
            "requestId": req_id,
            "workspaceId": ws_id,
            "genesisHash": hex::encode(gid),
        }),
    )
    .await
    .expect("record created");
    exec_json(engine, &ws, "desktop_open", json!({}))
        .await
        .expect("open created ws");
    hex::encode(gid)
}

#[tokio::test]
async fn recovery_file_vault_setup_inspect_and_restore_on_fresh_device() {
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let (dir_a, dev_a, dialog_a, _pk_a) = make_device("file-a", account, Arc::clone(&cloud)).await;
    let (dir_b, dev_b, dialog_b, _pk_b) = make_device("file-b", account, Arc::clone(&cloud)).await;
    let acct_ws = WorkspaceId("__account__".to_string());
    let ws_id = "ws-rec-file-1";
    let ws = WorkspaceId(ws_id.to_string());

    create_workspace_on(
        &dev_a,
        &cloud,
        account,
        ws_id,
        "Alpha Vault",
        "req_rec_file_000001",
    )
    .await;

    // 1. Create file vault -> writes 0o600 recovery file directly from Rust
    let file_path = dir_a.join("backup.lodyrecovery");
    dialog_a.push_save(Some(file_path.to_string_lossy().to_string()));
    let created = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({ "method": "file" }),
    )
    .await
    .expect("create file vault");
    assert_eq!(created["outcome"], "created");
    let vault_id = created["vaultId"].as_str().expect("vaultId").to_string();
    assert!(file_path.exists(), "recovery file must be written on disk");

    // 2. Setup workspace recovery
    dialog_a.push_open(Some(file_path.to_string_lossy().to_string()));
    let setup = exec_json(
        &dev_a,
        &ws,
        "desktop_setup_workspace_recovery",
        json!({ "method": "file" }),
    )
    .await
    .expect("setup workspace recovery");
    assert_eq!(setup["outcome"], "Committed");
    assert_eq!(setup["recoverable"], true);

    // 3. Plan reflects covered + verified workspace, inspect verifies file & workspace count
    let plan_a = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_recovery_replacement_plan",
        json!({}),
    )
    .await
    .expect("plan A");
    assert_eq!(plan_a["hasVault"], true);
    assert_eq!(plan_a["methods"]["hasFile"], true);
    assert_eq!(plan_a["covered"][0]["id"], ws_id);
    assert_eq!(plan_a["covered"][0]["status"]["kind"], "verified");

    dialog_a.push_open(Some(file_path.to_string_lossy().to_string()));
    let inspected = exec_json(&dev_a, &acct_ws, "desktop_inspect_recovery_file", json!({}))
        .await
        .expect("inspect recovery file");
    assert_eq!(inspected["outcome"], "opened");
    assert_eq!(inspected["vaultId"], vault_id);
    assert_eq!(inspected["workspaces"], 1);

    // 4. Device A seals a message before Device B restores
    let sealed = exec_json(
        &dev_a,
        &ws,
        "desktop_seal",
        json!({
            "epoch": 0,
            "room": { "kind": "roost", "streamId": format!("{ws_id}:sh:sess-1") },
            "context": {
                "protocol": "loro-streams-crdt-payload-protection",
                "version": 2,
                "kind": "update_batch",
            },
            "plaintextB64": BASE64_STANDARD.encode(b"secret history from device A"),
            "additionalDataB64": BASE64_STANDARD.encode(b"aad-1"),
        }),
    )
    .await
    .expect("seal on A");

    // 5. Fresh Device B sees workspace as uncovered, restores via file, and decrypts A's message
    let plan_b = exec_json(
        &dev_b,
        &acct_ws,
        "desktop_recovery_replacement_plan",
        json!({}),
    )
    .await
    .expect("plan B");
    assert_eq!(plan_b["uncovered"][0]["id"], ws_id);

    dialog_b.push_open(Some(file_path.to_string_lossy().to_string()));
    let restored = exec_json(
        &dev_b,
        &acct_ws,
        "desktop_restore_from_recovery_file",
        json!({ "method": "file" }),
    )
    .await
    .expect("restore on B");
    assert_eq!(restored["outcome"], "restored");
    assert_eq!(restored["results"][0]["workspaceId"], ws_id);
    assert_eq!(restored["results"][0]["outcome"], "Committed");

    exec_json(&dev_b, &ws, "desktop_open", json!({}))
        .await
        .expect("open restored ws on B");
    let opened = exec_json(
        &dev_b,
        &ws,
        "desktop_open_content",
        json!({
            "room": { "kind": "roost", "streamId": format!("{ws_id}:sh:sess-1") },
            "context": {
                "protocol": "loro-streams-crdt-payload-protection",
                "version": 2,
                "kind": "update_batch",
            },
            "headerB64": sealed["headerB64"],
            "sealedB64": sealed["sealedB64"],
            "additionalDataB64": BASE64_STANDARD.encode(b"aad-1"),
        }),
    )
    .await
    .expect("open A's content on B");
    assert_eq!(
        BASE64_STANDARD
            .decode(opened["plaintextB64"].as_str().unwrap())
            .unwrap(),
        b"secret history from device A"
    );

    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn recovery_password_set_unlock_and_remove_with_last_method_guard() {
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let (dir_a, dev_a, dialog_a, _pk_a) = make_device("pw-a", account, Arc::clone(&cloud)).await;
    let (dir_b, dev_b, _dialog_b, _pk_b) = make_device("pw-b", account, Arc::clone(&cloud)).await;
    let acct_ws = WorkspaceId("__account__".to_string());
    let ws_id = "ws-rec-pw-1";
    let ws = WorkspaceId(ws_id.to_string());

    create_workspace_on(
        &dev_a,
        &cloud,
        account,
        ws_id,
        "Password WS",
        "req_rec_pw_00000001",
    )
    .await;

    let pw1 = "correct-horse-battery-staple-1";
    let pw2 = "rotated-horse-battery-staple-2";
    let created = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({ "method": "password", "password": pw1 }),
    )
    .await
    .expect("create password vault");
    assert_eq!(created["outcome"], "created");

    // Removing the only method must fail with e2ee_recovery_last-method
    let err = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_remove_recovery_password",
        json!({ "method": "password", "options": { "password": pw1 } }),
    )
    .await
    .expect_err("cannot remove last method");
    assert!(
        err.message.contains("e2ee_recovery_last-method"),
        "expected e2ee_recovery_last-method, got: {}",
        err.message
    );

    // Save an offline recovery file, back up workspace, rotate password, restore with rotated password
    let file_path = dir_a.join("pw-backup.lodyrecovery");
    dialog_a.push_save(Some(file_path.to_string_lossy().to_string()));
    let saved = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_save_recovery_vault_file",
        json!({ "method": "password", "options": { "password": pw1 } }),
    )
    .await
    .expect("save recovery file");
    assert_eq!(saved["outcome"], "saved");

    let settled = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_setup_recovery_for_workspaces",
        json!({ "workspaceIds": [ws_id], "method": "password", "options": { "password": pw1 } }),
    )
    .await
    .expect("setup recovery for workspaces");
    assert_eq!(settled["outcome"], "settled");
    assert_eq!(settled["results"][0]["outcome"], "Committed");
    assert_eq!(settled["results"][0]["recoverable"], true);

    let updated = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_set_recovery_password",
        json!({ "password": pw2, "method": "password", "currentPassword": pw1 }),
    )
    .await
    .expect("rotate password");
    assert_eq!(updated["outcome"], "updated");

    let restored = exec_json(
        &dev_b,
        &acct_ws,
        "desktop_restore_from_recovery_file",
        json!({ "method": "password", "options": { "password": pw2 } }),
    )
    .await
    .expect("restore on B with rotated password");
    assert_eq!(restored["outcome"], "restored");
    assert_eq!(restored["results"][0]["outcome"], "Committed");

    // Now remove password using the recovery file; old password must fail afterwards
    dialog_a.push_open(Some(file_path.to_string_lossy().to_string()));
    let removed = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_remove_recovery_password",
        json!({ "method": "file" }),
    )
    .await
    .expect("remove password with file");
    assert_eq!(removed["outcome"], "removed");

    let fail_pw = exec_json(
        &dev_a,
        &ws,
        "desktop_setup_workspace_recovery",
        json!({ "method": "password", "options": { "password": pw2 } }),
    )
    .await
    .expect_err("removed password must no longer unlock");
    assert!(
        fail_pw.message.contains("e2ee_recovery_"),
        "expected e2ee_recovery_* error, got: {}",
        fail_pw.message
    );

    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn recovery_vault_replacement_begin_continue_after_interruption_and_abandon() {
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let (dir_a, dev_a, dialog_a, _pk_a) = make_device("rep-a", account, Arc::clone(&cloud)).await;
    let (dir_b, dev_b, dialog_b, _pk_b) = make_device("rep-b", account, Arc::clone(&cloud)).await;
    let acct_ws = WorkspaceId("__account__".to_string());
    let ws_id = "ws-rec-rep-1";
    let ws = WorkspaceId(ws_id.to_string());

    create_workspace_on(
        &dev_a,
        &cloud,
        account,
        ws_id,
        "Replace WS",
        "req_rec_rep_0000001",
    )
    .await;

    let file1 = dir_a.join("vault-1.lodyrecovery");
    dialog_a.push_save(Some(file1.to_string_lossy().to_string()));
    exec_json(
        &dev_a,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({ "method": "file" }),
    )
    .await
    .expect("create vault 1");
    dialog_a.push_open(Some(file1.to_string_lossy().to_string()));
    exec_json(
        &dev_a,
        &ws,
        "desktop_setup_workspace_recovery",
        json!({ "method": "file" }),
    )
    .await
    .expect("setup ws in vault 1");

    // Begin replacement -> interrupted (clear cached vault) -> continue replacement
    let file2 = dir_a.join("vault-2.lodyrecovery");
    dialog_a.push_save(Some(file2.to_string_lossy().to_string()));
    let begun = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_begin_recovery_replacement",
        json!({}),
    )
    .await
    .expect("begin replacement");
    assert_eq!(begun["outcome"], "begun");

    let plan_mid = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_recovery_replacement_plan",
        json!({}),
    )
    .await
    .expect("plan during replacement");
    assert_eq!(plan_mid["replacing"], true);

    // Simulate interruption: clear in-memory cached vault
    *dev_a.cached_recovery_vault.lock().await = None;

    dialog_a.push_open(Some(file2.to_string_lossy().to_string()));
    let continued = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_continue_recovery_replacement",
        json!({ "compromised": true, "method": "file" }),
    )
    .await
    .expect("continue replacement");
    assert_eq!(continued["outcome"], "Committed");
    // The setup step counts a replacement as done only for a workspace named here.
    assert_eq!(continued["proven"], json!([ws_id]));

    // Begin another replacement and abandon it
    let file3 = dir_a.join("vault-3.lodyrecovery");
    dialog_a.push_save(Some(file3.to_string_lossy().to_string()));
    let begun2 = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_begin_recovery_replacement",
        json!({}),
    )
    .await
    .expect("begin second replacement");
    assert_eq!(begun2["outcome"], "begun");

    let abandoned = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_abandon_recovery_replacement",
        json!({}),
    )
    .await
    .expect("abandon replacement");
    assert_eq!(abandoned["outcome"], "Committed");

    // Device B restores cleanly from vault-2 file
    dialog_b.push_open(Some(file2.to_string_lossy().to_string()));
    let restored = exec_json(
        &dev_b,
        &acct_ws,
        "desktop_restore_from_recovery_file",
        json!({ "method": "file" }),
    )
    .await
    .expect("restore from vault-2");
    assert_eq!(restored["outcome"], "restored");
    assert_eq!(restored["results"][0]["outcome"], "Committed");

    // Security events recorded both reserve and finish
    let events = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_recent_account_security_events",
        json!({}),
    )
    .await
    .expect("security events");
    let kinds: Vec<&str> = events
        .as_array()
        .expect("array")
        .iter()
        .filter_map(|e| e["kind"].as_str())
        .collect();
    assert!(kinds.contains(&"vault_replacement_reserved"));
    assert!(kinds.contains(&"vault_replacement_finished"));

    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn recovery_passkey_add_list_remove_and_availability_at_host_boundary() {
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let (dir_a, dev_a, _dialog_a, pk_a) = make_device("pk-a", account, Arc::clone(&cloud)).await;
    let acct_ws = WorkspaceId("__account__".to_string());
    let ws_id = "ws-rec-pk-1";

    create_workspace_on(
        &dev_a,
        &cloud,
        account,
        ws_id,
        "Passkey WS",
        "req_rec_pk_00000001",
    )
    .await;

    let avail = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_recovery_passkey_available",
        json!({}),
    )
    .await
    .expect("passkey available");
    assert_eq!(avail["available"], true);

    let label = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_recovery_passkey_default_label",
        json!({}),
    )
    .await
    .expect("passkey default label");
    assert_eq!(label["label"], "Mac · macOS 15.0");

    // Cancel during create returns { outcome: "cancelled" } with no vault created
    *pk_a.cancel_next.lock() = true;
    let cancelled = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({ "method": "passkey", "label": "Mac Primary" }),
    )
    .await
    .expect("cancelled passkey create");
    assert_eq!(cancelled["outcome"], "cancelled");

    // Create vault with passkey + inline backupWorkspaceId
    let created = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({
            "method": "passkey",
            "label": "Mac Primary",
            "backupWorkspaceId": ws_id,
        }),
    )
    .await
    .expect("create passkey vault with backup");
    assert_eq!(created["outcome"], "created");
    assert_eq!(created["backup"]["outcome"], "settled");
    assert_eq!(created["backup"]["results"][0]["workspaceId"], ws_id);
    assert_eq!(created["backup"]["results"][0]["outcome"], "Committed");
    assert_eq!(created["backup"]["results"][0]["recoverable"], true);

    // Add second passkey, list both, remove first, verify last-method guard on second
    let added = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_add_recovery_passkey",
        json!({ "label": "Mac Spare", "method": "passkey" }),
    )
    .await
    .expect("add second passkey");
    assert_eq!(added["outcome"], "added");
    assert_eq!(added["passkeys"], 2);

    let listed = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_list_recovery_passkeys",
        json!({ "method": "passkey" }),
    )
    .await
    .expect("list passkeys");
    assert_eq!(listed["outcome"], "listed");
    let rows = listed["passkeys"].as_array().expect("passkeys array");
    assert_eq!(rows.len(), 2);
    let first_id = rows[0]["entryId"]
        .as_str()
        .expect("first entryId")
        .to_string();
    let second_id = rows[1]["entryId"]
        .as_str()
        .expect("second entryId")
        .to_string();

    let removed = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_remove_recovery_passkey",
        json!({ "entryId": first_id, "method": "passkey" }),
    )
    .await
    .expect("remove first passkey");
    assert_eq!(removed["outcome"], "removed");
    assert_eq!(removed["passkeys"].as_array().unwrap().len(), 1);

    let last_err = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_remove_recovery_passkey",
        json!({ "entryId": second_id, "method": "passkey" }),
    )
    .await
    .expect_err("cannot remove last passkey");
    assert!(
        last_err.message.contains("e2ee_recovery_last-method"),
        "expected e2ee_recovery_last-method, got: {}",
        last_err.message
    );

    drop(std::fs::remove_dir_all(&dir_a));
}

#[tokio::test]
async fn recovery_network_failure_after_vault_open_reports_unavailable_not_authentication() {
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let (dir_a, dev_a, dialog_a, _pk_a) = make_device("net-a", account, Arc::clone(&cloud)).await;
    let acct_ws = WorkspaceId("__account__".to_string());
    let ws_id = "ws-rec-net-1";
    let ws = WorkspaceId(ws_id.to_string());

    create_workspace_on(
        &dev_a,
        &cloud,
        account,
        ws_id,
        "Net WS",
        "req_rec_net_0000001",
    )
    .await;

    let file_path = dir_a.join("vault-net.lodyrecovery");
    dialog_a.push_save(Some(file_path.to_string_lossy().to_string()));
    exec_json(
        &dev_a,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({ "method": "file" }),
    )
    .await
    .expect("create vault");

    dialog_a.push_open(Some(file_path.to_string_lossy().to_string()));
    exec_json(
        &dev_a,
        &acct_ws,
        "desktop_set_recovery_password",
        json!({ "password": "correct horse battery staple", "method": "file" }),
    )
    .await
    .expect("set password");

    cloud
        .fail_next_runtime_vault_read
        .store(true, Ordering::SeqCst);
    dialog_a.push_open(Some(file_path.to_string_lossy().to_string()));
    let runtime_net_err = exec_json(
        &dev_a,
        &ws,
        "desktop_setup_workspace_recovery",
        json!({ "method": "file" }),
    )
    .await
    .expect_err("network failure after vault open must fail");
    assert_eq!(
        runtime_net_err.message, "e2ee_recovery_unavailable",
        "dropped network in unlock_desktop_runtime_vault must report e2ee_recovery_unavailable, got: {}",
        runtime_net_err.message
    );

    cloud.fail_next_cloud_rpc.store(true, Ordering::SeqCst);
    let cloud_err = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_recovery_replacement_plan",
        json!({}),
    )
    .await
    .expect_err("cloud failure must fail");
    assert_eq!(
        cloud_err.message, "e2ee_recovery_unavailable",
        "cloud_* backend failure must report e2ee_recovery_unavailable, got: {}",
        cloud_err.message
    );

    let wrong_pw_err = exec_json(
        &dev_a,
        &ws,
        "desktop_setup_workspace_recovery",
        json!({
            "method": "password",
            "options": { "password": "wrong-password-12345" }
        }),
    )
    .await
    .expect_err("wrong password must fail");
    assert_eq!(
        wrong_pw_err.message, "e2ee_recovery_authentication",
        "real wrong password must keep e2ee_recovery_authentication, got: {}",
        wrong_pw_err.message
    );

    drop(std::fs::remove_dir_all(&dir_a));
}

struct ToggleFailLoadStore {
    inner: SqliteE2eeStore,
    fail_load: Arc<AtomicBool>,
}

#[async_trait]
impl E2eeStore for ToggleFailLoadStore {
    async fn load(
        &self,
        scope: &loro_e2ee::CustodyScope,
    ) -> Result<Option<loro_e2ee::GroupLocalState>, loro_e2ee::StoreError> {
        if self.fail_load.load(Ordering::SeqCst) {
            return Err(loro_e2ee::StoreError::Storage(
                "simulated custody store read failure".into(),
            ));
        }
        self.inner.load(scope).await
    }
    async fn save_atomic(
        &self,
        scope: &loro_e2ee::CustodyScope,
        expected_rev: Option<u64>,
        state: &loro_e2ee::GroupLocalState,
    ) -> Result<u64, loro_e2ee::StoreError> {
        self.inner.save_atomic(scope, expected_rev, state).await
    }
    async fn delete(&self, scope: &loro_e2ee::CustodyScope) -> Result<(), loro_e2ee::StoreError> {
        self.inner.delete(scope).await
    }
}

#[tokio::test]
async fn replacement_midway_network_failure_then_abandon_preserves_old_vault_for_both_workspaces() {
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let (dir_a, dev_a, dialog_a, _pk_a) = make_device("rep2-a", account, Arc::clone(&cloud)).await;
    let (dir_b, dev_b, dialog_b, _pk_b) = make_device("rep2-b", account, Arc::clone(&cloud)).await;
    let acct_ws = WorkspaceId("__account__".to_string());
    let ws1 = "ws-rep2-1";
    let ws2 = "ws-rep2-2";

    create_workspace_on(&dev_a, &cloud, account, ws1, "WS One", "req_rep2_0000001").await;
    create_workspace_on(&dev_a, &cloud, account, ws2, "WS Two", "req_rep2_0000002").await;

    // Vault 1 covers both workspaces.
    let file1 = dir_a.join("vault-1.lodyrecovery");
    dialog_a.push_save(Some(file1.to_string_lossy().to_string()));
    let created1 = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({ "method": "file" }),
    )
    .await
    .expect("create vault 1");
    assert_eq!(created1["outcome"], "created");

    dialog_a.push_open(Some(file1.to_string_lossy().to_string()));
    let setup_both = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_setup_recovery_for_workspaces",
        json!({ "workspaceIds": [ws1, ws2], "method": "file" }),
    )
    .await
    .expect("setup vault 1 for both workspaces");
    assert_eq!(setup_both["outcome"], "settled");
    assert_eq!(setup_both["results"][0]["outcome"], "Committed");
    assert_eq!(setup_both["results"][1]["outcome"], "Committed");

    // Begin replacement -> file 2.
    let file2 = dir_a.join("vault-2.lodyrecovery");
    dialog_a.push_save(Some(file2.to_string_lossy().to_string()));
    let begun = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_begin_recovery_replacement",
        json!({}),
    )
    .await
    .expect("begin replacement");
    assert_eq!(begun["outcome"], "begun");

    // Continue replacement, dropping the network when setting up ws2 (after ws1 succeeded).
    *cloud.fail_next_history_for_workspace.lock() = Some(ws2.to_string());
    dialog_a.push_open(Some(file2.to_string_lossy().to_string()));
    let cont_err = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_continue_recovery_replacement",
        json!({ "method": "file" }),
    )
    .await
    .expect_err("continue must fail when network drops on second workspace");
    assert_eq!(cont_err.message, "e2ee_recovery_unavailable");

    // If offline while abandoning, revoking ws1's new R fails and MUST NOT retire vault 2.
    cloud.fail_stage_epoch.store(true, Ordering::SeqCst);
    let offline_abandon = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_abandon_recovery_replacement",
        json!({}),
    )
    .await;
    cloud.fail_stage_epoch.store(false, Ordering::SeqCst);
    assert!(
        offline_abandon.is_err(),
        "abandon must fail when revoking newly admitted R fails offline"
    );
    assert!(
        cloud.replacing_vault_id.lock().is_some(),
        "abandon failure must leave replacement vault active for retry"
    );

    // Online abandon succeeds: revokes ws1's new R, then retires vault 2.
    let abandoned = exec_json(
        &dev_a,
        &acct_ws,
        "desktop_abandon_recovery_replacement",
        json!({}),
    )
    .await
    .expect("online abandon replacement");
    assert_eq!(abandoned["outcome"], "Committed");
    assert!(cloud.replacing_vault_id.lock().is_none());

    // Fresh device B must restore BOTH workspaces from file 1!
    dialog_b.push_open(Some(file1.to_string_lossy().to_string()));
    let restored = exec_json(
        &dev_b,
        &acct_ws,
        "desktop_restore_from_recovery_file",
        json!({ "method": "file" }),
    )
    .await
    .expect("restore both workspaces from file 1");
    assert_eq!(restored["outcome"], "restored");
    let results = restored["results"].as_array().expect("results array");
    let committed_ids: Vec<&str> = results
        .iter()
        .filter(|r| r["outcome"] == "Committed")
        .filter_map(|r| r["workspaceId"].as_str())
        .collect();
    assert!(
        committed_ids.contains(&ws1) && committed_ids.contains(&ws2),
        "both workspaces must restore from file 1 after midway failure + abandon; got results={results:?}"
    );

    drop(std::fs::remove_dir_all(&dir_a));
    drop(std::fs::remove_dir_all(&dir_b));
}

#[tokio::test]
async fn replacement_propagates_custody_store_read_failure_instead_of_skipping_workspace() {
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let dir = make_temp_dir("store-fail");
    let fail_load = Arc::new(AtomicBool::new(false));
    let store: Arc<dyn E2eeStore> = Arc::new(ToggleFailLoadStore {
        inner: SqliteE2eeStore::open(dir.join("e2ee.sqlite")).expect("open sqlite"),
        fail_load: Arc::clone(&fail_load),
    });
    let dialog = Arc::new(StubFileDialog::default());
    let passkey = Arc::new(StubPasskeyPort::default());
    let host = Arc::new(TestHostBridge {
        kek: Arc::new(TestKekPort::default()),
        dialog: Arc::clone(&dialog),
        passkey: Arc::clone(&passkey),
    });
    let control: Arc<dyn LodyControlBackend> = Arc::new(TestControlBackend {
        profile: test_profile(),
        account_id: SyncMutex::new(Some(account.to_string())),
    });
    let dev = Arc::new(
        LoroE2eeRuntimeEngine::new(
            spawn_noop_repo_client(),
            control,
            host,
            store,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_at_rest_key_ring(crate::AtRestKeyRing::new())
        .with_keyring_sync(Arc::new(loro_e2ee::DirectKeyringSync::new()))
        .with_wiper(Arc::new(loro_e2ee::NoopNamespaceWiper))
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>)
        .with_cloud_rpc(Arc::clone(&cloud) as Arc<dyn E2eeCloudRpcPort>),
    );
    dev.pins
        .load_and_bind(&dir, "selfhost-recovery-test")
        .expect("bind pins");
    let acct_ws = WorkspaceId("__account__".to_string());
    let ws1 = "ws-store-fail-1";

    create_workspace_on(
        &dev,
        &cloud,
        account,
        ws1,
        "Store Fail WS",
        "req_storefail_0001",
    )
    .await;

    let file1 = dir.join("vault-sf-1.lodyrecovery");
    dialog.push_save(Some(file1.to_string_lossy().to_string()));
    exec_json(
        &dev,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({ "method": "file" }),
    )
    .await
    .expect("create vault 1");
    dialog.push_open(Some(file1.to_string_lossy().to_string()));
    exec_json(
        &dev,
        &WorkspaceId(ws1.to_string()),
        "desktop_setup_workspace_recovery",
        json!({ "method": "file" }),
    )
    .await
    .expect("setup ws1");

    let file2 = dir.join("vault-sf-2.lodyrecovery");
    dialog.push_save(Some(file2.to_string_lossy().to_string()));
    exec_json(
        &dev,
        &acct_ws,
        "desktop_begin_recovery_replacement",
        json!({}),
    )
    .await
    .expect("begin replacement");

    // Flip custody store reads to fail: replacement MUST error and MUST NOT retire vault 1!
    fail_load.store(true, Ordering::SeqCst);
    dialog.push_open(Some(file2.to_string_lossy().to_string()));
    let err = exec_json(
        &dev,
        &acct_ws,
        "desktop_continue_recovery_replacement",
        json!({ "method": "file" }),
    )
    .await
    .expect_err("store read failure during replacement must propagate error");
    assert_eq!(err.message, "e2ee_recovery_storage");
    assert!(
        cloud.replacing_vault_id.lock().is_some(),
        "store read failure must not finish replacement or retire old vault"
    );

    // Plan view stays tolerant of unreadable custody.
    let plan = exec_json(
        &dev,
        &acct_ws,
        "desktop_recovery_replacement_plan",
        json!({}),
    )
    .await
    .expect("plan view remains tolerant of store read failure");
    assert_eq!(plan["replacing"], true);

    fail_load.store(false, Ordering::SeqCst);
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn passkey_label_allows_up_to_64_unicode_characters_within_core_byte_limit() {
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let (dir, dev, _dialog, _pk) = make_device("pk-label", account, Arc::clone(&cloud)).await;
    let acct_ws = WorkspaceId("__account__".to_string());

    // 25 Chinese characters = 75 UTF-8 bytes (> 64 bytes, <= 64 chars and <= 128-byte core limit).
    let zh_label = "我的工作电脑安全密钥备份一二三四五六七八九零甲乙丙";
    assert_eq!(zh_label.chars().count(), 25);
    assert_eq!(zh_label.len(), 75);

    let created = exec_json(
        &dev,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({ "method": "passkey", "label": zh_label }),
    )
    .await
    .expect("25-character Chinese passkey label must succeed");
    assert_eq!(created["outcome"], "created");

    // 65 ASCII characters must still be rejected.
    let too_long = "a".repeat(65);
    let err = exec_json(
        &dev,
        &acct_ws,
        "desktop_add_recovery_passkey",
        json!({ "label": too_long, "method": "passkey" }),
    )
    .await
    .expect_err("65-character label must be rejected");
    assert_eq!(err.message, "e2ee_recovery_invalid-input");

    drop(std::fs::remove_dir_all(&dir));
}

/// Domain assumption: with the local Agent off, a window may be the first to open a workspace. A
/// plaintext one opens once the backend says so, and offline afterwards; an encrypted one never
/// opens as plaintext.
#[tokio::test]
async fn a_workspace_new_to_this_device_opens_only_when_the_backend_says_it_is_plaintext() {
    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let (dir, device, _dialog, _passkey) =
        make_device("mode-lookup", account, Arc::clone(&cloud)).await;
    let plain = WorkspaceId("ws-plain".to_string());
    let secret = WorkspaceId("ws-secret".to_string());
    cloud.plaintext_workspaces.lock().push(plain.0.clone());
    cloud
        .workspace_geneses
        .lock()
        .insert(secret.0.clone(), [7; 32]);

    cloud.fail_next_cloud_rpc.store(true, Ordering::SeqCst);
    device
        .resolve_unknown_mode(&plain)
        .await
        .expect_err("unreachable backend proves nothing");
    assert_eq!(device.pinned_mode(&plain), None);

    device
        .resolve_unknown_mode(&plain)
        .await
        .expect("plaintext workspace");
    assert_eq!(
        device.pinned_mode(&plain),
        Some(WorkspaceSecurityMode::Plaintext)
    );
    cloud.fail_next_cloud_rpc.store(true, Ordering::SeqCst);
    device
        .resolve_unknown_mode(&plain)
        .await
        .expect("a known workspace needs no backend");
    cloud.fail_next_cloud_rpc.store(false, Ordering::SeqCst);

    let refused = device
        .resolve_unknown_mode(&secret)
        .await
        .expect_err("encrypted workspace");
    assert_eq!(refused.kind, PortErrorKind::Forbidden);
    assert_eq!(device.pinned_mode(&secret), None);
    drop(std::fs::remove_dir_all(dir));
}

#[tokio::test]
async fn desktop_recovery_unlock_paths_install_at_rest_key_before_keyring_apply() {
    struct SpyKeyringSync {
        inner: Arc<loro_e2ee::DirectKeyringSync>,
        ring: Arc<crate::AtRestKeyRing>,
        observed: SyncMutex<Vec<(String, bool)>>,
    }

    #[async_trait]
    impl loro_e2ee::KeyringSync for SpyKeyringSync {
        async fn apply(
            &self,
            namespace: &str,
            state: &loro_e2ee::NamespaceKeyringState,
        ) -> Result<(), loro_e2ee::KeyringError> {
            self.observed.lock().push((
                namespace.to_string(),
                self.ring.key_for(namespace).is_some(),
            ));
            self.inner.apply(namespace, state).await
        }

        async fn clear(&self, namespace: &str) -> Result<(), loro_e2ee::KeyringError> {
            self.inner.clear(namespace).await
        }
    }

    struct ToggleFailKekPort {
        inner: TestKekPort,
        fail_unwrap: AtomicBool,
    }

    #[async_trait]
    impl KekCustodyPort for ToggleFailKekPort {
        async fn load_kek(&self, ns: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
            self.inner.load_kek(ns, key_id).await
        }
        async fn store_kek(&self, ns: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()> {
            self.inner.store_kek(ns, key_id, wrapped_kek).await
        }
        async fn delete_kek(&self, ns: &str, key_id: &str) -> PortResult<()> {
            self.inner.delete_kek(ns, key_id).await
        }
        async fn wrap_kek(
            &self,
            ns: &str,
            key_id: &str,
            plaintext_kek: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            self.inner.wrap_kek(ns, key_id, plaintext_kek).await
        }
        async fn unwrap_kek(
            &self,
            ns: &str,
            key_id: &str,
            wrapped_kek: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            if self.fail_unwrap.load(Ordering::SeqCst) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "simulated wrong kek",
                ));
            }
            self.inner.unwrap_kek(ns, key_id, wrapped_kek).await
        }
    }

    let account = "2w8hg7s65mt3pgj9a1bnwsbcedx48wr";
    let cloud = Arc::new(SharedRecoveryCloud::default());
    let dir = make_temp_dir("at-rest-order");
    let store: Arc<dyn E2eeStore> =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite")).expect("open sqlite"));
    let dialog = Arc::new(StubFileDialog::default());
    let passkey = Arc::new(StubPasskeyPort::default());
    let kek = Arc::new(ToggleFailKekPort {
        inner: TestKekPort::default(),
        fail_unwrap: AtomicBool::new(false),
    });
    struct ToggleHostBridge {
        kek: Arc<ToggleFailKekPort>,
        dialog: Arc<StubFileDialog>,
        passkey: Arc<StubPasskeyPort>,
    }
    #[async_trait]
    impl ClientHostBridge for ToggleHostBridge {
        async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok".to_string()))
        }
        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(self.kek.as_ref())
        }
        fn recovery_file_dialog(&self) -> Option<&dyn RecoveryFileDialogPort> {
            Some(self.dialog.as_ref())
        }
        fn passkey(&self) -> Option<&dyn PasskeyAssertionPort> {
            Some(self.passkey.as_ref())
        }
    }
    let host: Arc<dyn ClientHostBridge> = Arc::new(ToggleHostBridge {
        kek: Arc::clone(&kek),
        dialog: Arc::clone(&dialog),
        passkey: Arc::clone(&passkey),
    });
    let control: Arc<dyn LodyControlBackend> = Arc::new(TestControlBackend {
        profile: test_profile(),
        account_id: SyncMutex::new(Some(account.to_string())),
    });
    let ring = crate::AtRestKeyRing::new();
    let spy = Arc::new(SpyKeyringSync {
        inner: Arc::new(loro_e2ee::DirectKeyringSync::new()),
        ring: Arc::clone(&ring),
        observed: SyncMutex::new(Vec::new()),
    });
    let dev = Arc::new(
        LoroE2eeRuntimeEngine::new(
            spawn_noop_repo_client(),
            control,
            host,
            store,
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        )
        .with_at_rest_key_ring(Arc::clone(&ring))
        .with_keyring_sync(Arc::clone(&spy) as Arc<dyn loro_e2ee::KeyringSync>)
        .with_wiper(Arc::new(loro_e2ee::NoopNamespaceWiper))
        .with_blind_backend(Arc::clone(&cloud) as Arc<dyn E2eeBackend>)
        .with_cloud_rpc(Arc::clone(&cloud) as Arc<dyn E2eeCloudRpcPort>),
    );
    dev.pins
        .load_and_bind(&dir, "selfhost-recovery-test")
        .expect("bind pins");

    let acct_ws = WorkspaceId("__account__".to_string());
    let ws1 = WorkspaceId("ws-order-1".to_string());
    create_workspace_on(&dev, &cloud, account, &ws1.0, "Order 1", "req_order_000001").await;

    let file1 = dir.join("order-1.lodyrecovery");
    dialog.push_save(Some(file1.to_string_lossy().to_string()));
    exec_json(
        &dev,
        &acct_ws,
        "desktop_create_recovery_vault",
        json!({ "method": "file" }),
    )
    .await
    .expect("create vault 1");

    let assert_key_present_during_apply = |label: &str, ws: &WorkspaceId| {
        let obs: Vec<bool> = spy
            .observed
            .lock()
            .iter()
            .filter(|(ns, _)| ns == &ws.0)
            .map(|(_, present)| *present)
            .collect();
        assert!(
            !obs.is_empty(),
            "{label}: expected KeyringSync::apply for {}",
            ws.0
        );
        assert!(
            obs.iter().all(|present| *present),
            "{label}: at-rest key must be installed before KeyringSync::apply: {obs:?}"
        );
    };

    // 1. desktop_seal_one_workspace: wrong KEK fails closed without installing key or calling apply.
    exec_json(&dev, &ws1, "lock", json!({}))
        .await
        .expect("lock");
    assert!(ring.key_for(&ws1.0).is_none());
    spy.observed.lock().clear();
    kek.fail_unwrap.store(true, Ordering::SeqCst);
    dialog.push_open(Some(file1.to_string_lossy().to_string()));
    exec_json(
        &dev,
        &ws1,
        "desktop_setup_workspace_recovery",
        json!({ "method": "file" }),
    )
    .await
    .expect_err("wrong KEK must fail desktop_setup_workspace_recovery");
    assert!(ring.key_for(&ws1.0).is_none());
    assert!(
        spy.observed.lock().iter().all(|(ns, _)| ns != &ws1.0),
        "wrong KEK must not invoke KeyringSync::apply"
    );
    kek.fail_unwrap.store(false, Ordering::SeqCst);

    // 2. desktop_seal_one_workspace with valid KEK.
    dialog.push_open(Some(file1.to_string_lossy().to_string()));
    exec_json(
        &dev,
        &ws1,
        "desktop_setup_workspace_recovery",
        json!({ "method": "file" }),
    )
    .await
    .expect("setup ws1 recovery");
    assert_key_present_during_apply("desktop_seal_one_workspace", &ws1);

    // 3. desktop_finish_replacement (via desktop_replace_recovery_vault) on locked workspace.
    exec_json(&dev, &ws1, "lock", json!({}))
        .await
        .expect("lock");
    assert!(ring.key_for(&ws1.0).is_none());
    spy.observed.lock().clear();
    let file2 = dir.join("order-2.lodyrecovery");
    dialog.push_save(Some(file2.to_string_lossy().to_string()));
    exec_json(
        &dev,
        &acct_ws,
        "desktop_replace_recovery_vault",
        json!({ "method": "file" }),
    )
    .await
    .expect("replace recovery vault");
    assert_key_present_during_apply("desktop_finish_replacement", &ws1);

    // 4. handle_desktop_abandon_recovery_replacement on locked workspace.
    let file3 = dir.join("order-3.lodyrecovery");
    dialog.push_save(Some(file3.to_string_lossy().to_string()));
    exec_json(
        &dev,
        &acct_ws,
        "desktop_begin_recovery_replacement",
        json!({}),
    )
    .await
    .expect("begin replacement 3");
    cloud.fail_stage_epoch.store(true, Ordering::SeqCst);
    dialog.push_open(Some(file3.to_string_lossy().to_string()));
    exec_json(
        &dev,
        &acct_ws,
        "desktop_continue_recovery_replacement",
        json!({ "method": "file" }),
    )
    .await
    .expect_err("simulated failure midway through replacement 3");
    cloud.fail_stage_epoch.store(false, Ordering::SeqCst);

    exec_json(&dev, &ws1, "lock", json!({}))
        .await
        .expect("lock");
    assert!(ring.key_for(&ws1.0).is_none());
    spy.observed.lock().clear();
    exec_json(
        &dev,
        &acct_ws,
        "desktop_abandon_recovery_replacement",
        json!({}),
    )
    .await
    .expect("abandon replacement 3");
    assert_key_present_during_apply("handle_desktop_abandon_recovery_replacement", &ws1);

    drop(std::fs::remove_dir_all(&dir));
}
