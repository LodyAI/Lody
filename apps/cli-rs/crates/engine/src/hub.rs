use crate::intent::hex_encode;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::SigningKey;
use lody_ports::{
    EpochKeyMaterial, MachineId, PortError, PortErrorKind, PortResult, WorkspaceId,
    WorkspaceRemoteSyncHealth, WorkspaceRemoteSyncOutcome, WorkspaceSecurityMode,
};
use loro_json_patch::codec::JsonCodecOptions;
use loro_json_patch::{JsonValue, json_value_to_serde, serde_to_json_value};
use loro_repo_crypto::LodyKeyringProtector;
use loro_repo_engine::{
    ClientRequest, DocRootContainerKind, EncryptionPolicy, KeyEpoch, RemoteConfig, RoomKey,
    RoomKind, RpcResult, V2ContentProtector, V2Engine, V2Error,
};
use loro_repo_types::{FlockKey, FlockOp, FlockScanQuery, RemoteHealthState, WireValue};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

pub(crate) fn map_v2_err(err: V2Error) -> PortError {
    match err {
        V2Error::RoomNotFound(r) => PortError::new(
            PortErrorKind::NotFound,
            format!("loro room not found: {:?}:{}", r.kind, r.id),
        ),
        V2Error::EncryptionPolicyMismatch(msg) => PortError::new(PortErrorKind::Forbidden, msg),
        V2Error::ProtectionBlocked { kind, message } => PortError::new(
            PortErrorKind::Forbidden,
            format!("protection blocked ({kind:?}): {message}"),
        ),
        V2Error::CryptoAuthFailed(msg) => PortError::new(PortErrorKind::Forbidden, msg),
        V2Error::InvalidPatch(msg) | V2Error::InvalidQuery(msg) => {
            PortError::new(PortErrorKind::InvalidInput, msg)
        }
        V2Error::PreconditionFailed { expected, actual } => PortError::new(
            PortErrorKind::Conflict,
            format!(
                "precondition failed: expected tx {}, actual tx {}",
                expected.0, actual.0
            ),
        ),
        other => PortError::new(PortErrorKind::Unavailable, other.to_string()),
    }
}

pub(crate) fn value_to_wire(val: &Value) -> PortResult<WireValue> {
    let jv = serde_to_json_value(val, JsonCodecOptions::default())
        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
    Ok(WireValue(jv))
}

pub(crate) fn wire_to_value(wire: &WireValue) -> PortResult<Value> {
    json_value_to_serde(&wire.0, JsonCodecOptions::default())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

pub(crate) fn flock_key(segments: &[&str]) -> FlockKey {
    segments
        .iter()
        .map(|s| WireValue(JsonValue::String((*s).to_string())))
        .collect()
}

pub(crate) fn flock_key_strings(key: &FlockKey) -> Vec<String> {
    key.iter()
        .filter_map(|w| match &w.0 {
            JsonValue::String(s) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

#[derive(Clone)]
pub struct WorkspaceE2eeState {
    pub genesis: [u8; 32],
    pub genesis_hash_hex: String,
    pub signing_seed: [u8; 32],
    pub signing_pubkey: [u8; 32],
    pub admitted_pubkeys: BTreeSet<[u8; 32]>,
}

pub struct LoroEngineHub {
    engine: Arc<V2Engine>,
    keyring: Arc<LodyKeyringProtector>,
    data_dir: Option<PathBuf>,
    machine_id: MachineId,
    roost_writer_seed_b64: String,
    created_rooms: RwLock<BTreeSet<(String, RoomKind, String)>>,
    workspace_e2ee: RwLock<BTreeMap<WorkspaceId, WorkspaceE2eeState>>,
}

fn derive_roost_writer_seed_b64(machine_id: &MachineId) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"lody/roost-writer-seed/v1\0");
    hasher.update(machine_id.0.as_bytes());
    let digest = hasher.finalize();
    STANDARD.encode(digest)
}

impl LoroEngineHub {
    pub fn open_dir(data_dir: impl AsRef<Path>, machine_id: MachineId) -> PortResult<Arc<Self>> {
        let root = data_dir.as_ref().join("loro");
        let keyring = Arc::new(LodyKeyringProtector::new());
        let protector: Arc<dyn V2ContentProtector> = keyring.clone();
        let engine = V2Engine::open_dir_with_protector(&root, protector).map_err(map_v2_err)?;
        let roost_writer_seed_b64 = derive_roost_writer_seed_b64(&machine_id);
        Ok(Arc::new(Self {
            engine,
            keyring,
            data_dir: Some(root),
            machine_id,
            roost_writer_seed_b64,
            created_rooms: RwLock::new(BTreeSet::new()),
            workspace_e2ee: RwLock::new(BTreeMap::new()),
        }))
    }

    pub fn in_memory(machine_id: MachineId) -> Arc<Self> {
        let keyring = Arc::new(LodyKeyringProtector::new());
        let protector: Arc<dyn V2ContentProtector> = keyring.clone();
        let engine = V2Engine::new_in_memory_with_protector(Some(protector));
        let roost_writer_seed_b64 = derive_roost_writer_seed_b64(&machine_id);
        Arc::new(Self {
            engine,
            keyring,
            data_dir: None,
            machine_id,
            roost_writer_seed_b64,
            created_rooms: RwLock::new(BTreeSet::new()),
            workspace_e2ee: RwLock::new(BTreeMap::new()),
        })
    }

    pub fn machine_id(&self) -> &MachineId {
        &self.machine_id
    }

    pub fn data_dir(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    pub fn roost_writer_seed_b64(&self) -> &str {
        &self.roost_writer_seed_b64
    }

    pub fn engine(&self) -> &Arc<V2Engine> {
        &self.engine
    }

    pub fn keyring(&self) -> &Arc<LodyKeyringProtector> {
        &self.keyring
    }

    pub fn execute(&self, request: ClientRequest) -> PortResult<RpcResult> {
        self.engine.execute(request).map_err(map_v2_err)
    }

    pub fn encryption_policy(&self, workspace_id: &WorkspaceId) -> EncryptionPolicy {
        if self
            .workspace_e2ee
            .read()
            .expect("e2ee lock")
            .contains_key(workspace_id)
        {
            EncryptionPolicy::Encrypted
        } else {
            EncryptionPolicy::Plaintext
        }
    }

    pub fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        if let Some(st) = self
            .workspace_e2ee
            .read()
            .expect("e2ee lock")
            .get(workspace_id)
        {
            return WorkspaceSecurityMode::Encrypted {
                genesis_hash: st.genesis_hash_hex.clone(),
            };
        }
        if let Ok(Some(val)) = self.flock_get_optional(
            workspace_id,
            &RoomKey::meta(),
            &["workspace", "securityMode"],
        ) && let Ok(mode) = serde_json::from_value::<WorkspaceSecurityMode>(val)
        {
            return mode;
        }
        WorkspaceSecurityMode::Plaintext
    }

    pub fn configure_workspace_e2ee(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        signing_seed: [u8; 32],
        admitted_pubkeys: &[[u8; 32]],
    ) -> PortResult<[u8; 32]> {
        let signing_pubkey = self
            .keyring
            .configure_namespace(&workspace_id.0, genesis, Some(signing_seed))
            .map_err(map_v2_err)?
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Internal, "missing configured signer pubkey")
            })?;
        let mut admitted = BTreeSet::new();
        admitted.insert(signing_pubkey);
        self.keyring
            .admit_writer_pubkey(&workspace_id.0, signing_pubkey)
            .map_err(map_v2_err)?;
        for pk in admitted_pubkeys {
            self.keyring
                .admit_writer_pubkey(&workspace_id.0, *pk)
                .map_err(map_v2_err)?;
            admitted.insert(*pk);
        }
        let genesis_hash_hex = hex_encode(&genesis);
        self.workspace_e2ee.write().expect("e2ee lock").insert(
            workspace_id.clone(),
            WorkspaceE2eeState {
                genesis,
                genesis_hash_hex: genesis_hash_hex.clone(),
                signing_seed,
                signing_pubkey,
                admitted_pubkeys: admitted,
            },
        );
        let mode = WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis_hash_hex,
        };
        let mode_val = serde_json::to_value(&mode)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        lody_telemetry::ResultObserveExt::log_warn_if_err(
            self.flock_put(
                workspace_id,
                &RoomKey::meta(),
                &["workspace", "securityMode"],
                &mode_val,
            ),
            "engine.persist_workspace_security_mode",
        );
        Ok(signing_pubkey)
    }

    pub fn install_epoch_keys(
        &self,
        workspace_id: &WorkspaceId,
        keys: &[EpochKeyMaterial],
    ) -> PortResult<()> {
        if !self.keyring.has_namespace(&workspace_id.0) {
            let mut hasher = Sha256::new();
            hasher.update(b"lody-e2ee/workspace-genesis-fallback/v1\0");
            hasher.update(workspace_id.0.as_bytes());
            let mut genesis = [0u8; 32];
            genesis.copy_from_slice(&hasher.finalize());
            let mut seed_hasher = Sha256::new();
            seed_hasher.update(b"lody-e2ee/device-seed-fallback/v1\0");
            seed_hasher.update(self.machine_id.0.as_bytes());
            seed_hasher.update(workspace_id.0.as_bytes());
            let mut seed = [0u8; 32];
            seed.copy_from_slice(&seed_hasher.finalize());
            self.configure_workspace_e2ee(workspace_id, genesis, seed, &[])?;
        }
        for item in keys {
            let raw: [u8; 32] = item.key_bytes.as_slice().try_into().map_err(|_| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("epoch {} key must be exactly 32 bytes", item.epoch),
                )
            })?;
            let epoch = u32::try_from(item.epoch).map_err(|_| {
                PortError::new(PortErrorKind::InvalidInput, "epoch exceeds u32 range")
            })?;
            self.keyring
                .install_epoch_key(&workspace_id.0, KeyEpoch(epoch), raw)
                .map_err(map_v2_err)?;
        }
        Ok(())
    }

    pub fn workspace_e2ee_state(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceE2eeState> {
        self.workspace_e2ee
            .read()
            .expect("e2ee lock")
            .get(workspace_id)
            .cloned()
    }

    pub fn workspace_signing_key(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<(SigningKey, [u8; 32])> {
        let st = self.workspace_e2ee_state(workspace_id)?;
        Some((SigningKey::from_bytes(&st.signing_seed), st.genesis))
    }

    pub fn configure_remote(
        &self,
        workspace_id: &WorkspaceId,
        remote: RemoteConfig,
    ) -> PortResult<()> {
        drop(self.execute(ClientRequest::ConfigureRemote {
            namespace: workspace_id.0.clone(),
            remote,
        })?);
        Ok(())
    }

    pub fn remove_remote(&self, workspace_id: &WorkspaceId, remote_id: &str) -> PortResult<()> {
        drop(self.execute(ClientRequest::RemoveRemote {
            namespace: workspace_id.0.clone(),
            remote_id: remote_id.to_string(),
        })?);
        Ok(())
    }

    pub fn sync_remote(
        &self,
        workspace_id: &WorkspaceId,
        remote_id: &str,
    ) -> PortResult<WorkspaceRemoteSyncOutcome> {
        let engine = Arc::clone(&self.engine);
        let req = ClientRequest::SyncNamespace {
            namespace: workspace_id.0.clone(),
            remote_id: Some(remote_id.to_string()),
        };
        let sync_res = match tokio::runtime::Handle::try_current() {
            Ok(handle) => handle.block_on(engine.execute_async(req)),
            Err(_) => {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                rt.block_on(engine.execute_async(req))
            }
        };
        let sync_err = match sync_res {
            Ok(_) => None,
            Err(err) => Some(map_v2_err(err)),
        };
        if let Ok(outcome) = self.remote_status(workspace_id, remote_id) {
            if outcome.health == WorkspaceRemoteSyncHealth::AuthRequired {
                return Ok(outcome);
            }
            if let Some(err) = sync_err {
                return Err(err);
            }
            return Ok(outcome);
        }
        if let Some(err) = sync_err {
            return Err(err);
        }
        Ok(WorkspaceRemoteSyncOutcome {
            health: WorkspaceRemoteSyncHealth::Current,
            pending_outbox: 0,
            last_error: None,
        })
    }

    pub fn remote_status(
        &self,
        workspace_id: &WorkspaceId,
        remote_id: &str,
    ) -> PortResult<WorkspaceRemoteSyncOutcome> {
        let res = self.execute(ClientRequest::GetRemoteStatus {
            namespace: workspace_id.0.clone(),
            remote_id: Some(remote_id.to_string()),
        })?;
        let RpcResult::RemoteStatusSnapshot { statuses } = res else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for get_remote_status",
            ));
        };
        let Some(status) = statuses.into_iter().find(|s| s.remote_id == remote_id) else {
            return Ok(WorkspaceRemoteSyncOutcome {
                health: WorkspaceRemoteSyncHealth::Idle,
                pending_outbox: 0,
                last_error: None,
            });
        };
        let health = match status.health {
            RemoteHealthState::Idle => WorkspaceRemoteSyncHealth::Idle,
            RemoteHealthState::CatchingUp => WorkspaceRemoteSyncHealth::CatchingUp,
            RemoteHealthState::Current => WorkspaceRemoteSyncHealth::Current,
            RemoteHealthState::Paused => WorkspaceRemoteSyncHealth::Paused,
            RemoteHealthState::AuthRequired => WorkspaceRemoteSyncHealth::AuthRequired,
            RemoteHealthState::WriteDenied => WorkspaceRemoteSyncHealth::WriteDenied,
            RemoteHealthState::ProtectionBlocked => WorkspaceRemoteSyncHealth::ProtectionBlocked,
            RemoteHealthState::Retrying => WorkspaceRemoteSyncHealth::Retrying,
        };
        Ok(WorkspaceRemoteSyncOutcome {
            health,
            pending_outbox: status.pending_outbox,
            last_error: status.last_error,
        })
    }

    pub fn ensure_room(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        root_containers: BTreeMap<String, DocRootContainerKind>,
    ) -> PortResult<()> {
        let cache_key = (workspace_id.0.clone(), room.kind, room.id.clone());
        if self
            .created_rooms
            .read()
            .expect("rooms lock")
            .contains(&cache_key)
        {
            return Ok(());
        }
        let encryption = self.encryption_policy(workspace_id);
        let res = self.engine.execute(ClientRequest::CreateRoom {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            encryption,
            root_containers,
            doc_schema: None,
        });
        match res {
            Ok(_) => {
                self.created_rooms
                    .write()
                    .expect("rooms lock")
                    .insert(cache_key);
                Ok(())
            }
            Err(V2Error::EncryptionPolicyMismatch(_)) => {
                self.created_rooms
                    .write()
                    .expect("rooms lock")
                    .insert(cache_key);
                Ok(())
            }
            Err(err) => Err(map_v2_err(err)),
        }
    }

    pub fn flock_get_optional(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        key: &[&str],
    ) -> PortResult<Option<Value>> {
        match self.engine.execute(ClientRequest::FlockGet {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            key: flock_key(key),
        }) {
            Ok(RpcResult::FlockValue { found, value, .. }) => {
                if found {
                    Ok(Some(wire_to_value(&value)?))
                } else {
                    Ok(None)
                }
            }
            Ok(_) => Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_get",
            )),
            Err(V2Error::RoomNotFound(_)) => Ok(None),
            Err(err) => Err(map_v2_err(err)),
        }
    }

    pub fn flock_scan_prefix(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        prefix: &[&str],
    ) -> PortResult<Vec<(Vec<String>, Value)>> {
        match self.engine.execute(ClientRequest::FlockScan {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            query: FlockScanQuery {
                prefix: Some(flock_key(prefix)),
                start: None,
                end: None,
                limit: None,
            },
        }) {
            Ok(RpcResult::FlockEntries { entries, .. }) => {
                let mut out = Vec::with_capacity(entries.len());
                for entry in entries {
                    out.push((flock_key_strings(&entry.key), wire_to_value(&entry.value)?));
                }
                Ok(out)
            }
            Ok(_) => Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_scan",
            )),
            Err(V2Error::RoomNotFound(_)) => Ok(Vec::new()),
            Err(err) => Err(map_v2_err(err)),
        }
    }

    pub fn flock_put(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        key: &[&str],
        value: &Value,
    ) -> PortResult<()> {
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        let wire = value_to_wire(value)?;
        drop(self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            ops: vec![FlockOp::Put {
                key: flock_key(key),
                value: wire,
            }],
            precondition: None,
            writer: None,
        })?);
        Ok(())
    }

    pub fn flock_delete(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        key: &[&str],
    ) -> PortResult<()> {
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        drop(self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            ops: vec![FlockOp::Delete {
                key: flock_key(key),
            }],
            precondition: None,
            writer: None,
        })?);
        Ok(())
    }

    pub fn drop_workspace(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.created_rooms
            .write()
            .expect("rooms lock")
            .retain(|(ns, _, _)| ns != &workspace_id.0);
        self.workspace_e2ee
            .write()
            .expect("e2ee lock")
            .remove(workspace_id);
        self.keyring.clear_namespace(&workspace_id.0);
        lody_telemetry::ResultObserveExt::log_warn_if_err(
            self.engine.execute(ClientRequest::DropNamespace {
                namespace: workspace_id.0.clone(),
            }),
            "engine.drop_namespace",
        );
        Ok(())
    }
}
