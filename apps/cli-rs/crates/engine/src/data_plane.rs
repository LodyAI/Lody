use crate::hub::{
    LoroEngineHub, flock_key, flock_key_strings, map_v2_err, value_to_wire, wire_to_value,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use flock::{
    ChangeReport, ExportBundle, Flock, FormatConfig, Hlc, VersionVector as FlockVersionVector,
};
use lody_ports::{
    AcpConfigOptionSummary, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    DataPlaneSyncResult, LocalMachineRegistration, LoroSessionDocMutation, PortError,
    PortErrorKind, PortResult, RemoteRoomConnectionSyncStatus, RoostExportFramesBatch,
    RoostImportFramesOutcome, SessionDocReadSnapshot, WireChunkExportOutcome,
    WorkspaceBundleApplyRoomRequest, WorkspaceBundleEngineExport, WorkspaceBundleImportPlanRequest,
    WorkspaceBundleImportPlanResult, WorkspaceCatalogBaselineStatus, WorkspaceId,
    WorkspaceSecurityMode, encode_uri_component,
};
use loro::awareness::EphemeralStore;
use loro::{ExportMode, LoroDoc, LoroValue, VersionVector as LoroVersionVector};
use loro_repo_engine::{ClientRequest, RoomKey, RpcResult};
use loro_repo_types::{FlockOp, FlockScanQuery, TxId, WritePrecondition};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

const ACP_CAPABILITY: &str = "acpCapability";
const ACP_OPTION_POINTER: &str = "acpModelConfigOptions";
const ACP_OPTION_SHAPE: &str = "acpModelConfigOptionsShape";

fn acp_option_shape_id(options: &[AcpConfigOptionSummary]) -> PortResult<String> {
    // The summary struct follows the property order of TS normalizeConfigOptions.
    // Its two FNV-1a passes use JavaScript string lengths and UTF-16 code units.
    let text = serde_json::to_string(options)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    let units = text.encode_utf16();
    let mut a = 0x811c_9dc5_u32;
    let mut b = 0x0100_0193_u32 ^ units.clone().count() as u32;
    for unit in units {
        a = (a ^ u32::from(unit)).wrapping_mul(0x0100_0193);
        b = (b ^ u32::from(unit)).wrapping_mul(0x5bd1_e995);
    }
    Ok(format!("{a:08x}{b:08x}"))
}

fn acp_option_structure(options: &[AcpConfigOptionSummary]) -> Vec<Value> {
    options
        .iter()
        .map(|option| {
            let choices: Vec<_> = option
                .options
                .iter()
                .map(|choice| json!([choice.value, choice.name, choice.description, choice.group]))
                .collect();
            json!([
                option.id,
                option.name,
                option.description,
                option.category,
                option.option_type,
                choices
            ])
        })
        .collect()
}

fn acp_flock_put(key: &[&str], value: &Value) -> PortResult<FlockOp> {
    Ok(FlockOp::Put {
        key: flock_key(key),
        value: value_to_wire(value)?,
    })
}

impl LoroEngineHub {
    /// Hold the returned context for the RPC worker's lifetime. Replicated Meta
    /// cannot establish whether this process has an active worker.
    pub fn publish_e2ee_code_collab_v3_context(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        snapshot: &lody_ports::E2eeCodeCollabV3ContextSnapshot,
        remote_control: bool,
    ) -> PortResult<Arc<(lody_ports::E2eeCodeCollabV3ContextSnapshot, bool)>> {
        if (snapshot.capabilities != lody_ports::CodeCollabV3Capabilities::e2ee_list_plane()
            && snapshot.capabilities
                != lody_ports::CodeCollabV3Capabilities::e2ee_body_read_plane()
            && snapshot.capabilities != lody_ports::CodeCollabV3Capabilities::e2ee_save_plane())
            || !matches!(
                self.workspace_security_mode(workspace_id),
                WorkspaceSecurityMode::Encrypted { .. }
            )
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "E2EE Code Collab v3 context snapshot requires an encrypted workspace",
            ));
        }
        let meta_room = RoomKey::meta();
        self.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;
        let machine_room_id = format!("machine-{machine_id}");
        let snapshot_value = serde_json::to_value(snapshot)
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;

        let mut active = self.active_v3_contexts.lock();
        active.retain(|_, value| value.strong_count() > 0);
        let mut protocol_caps = e2ee_capabilities(snapshot, remote_control);
        let node_ver = self.host_node_version.read().clone();
        crate::hub::apply_builtin_pi_capabilities(
            &mut protocol_caps,
            std::env::consts::OS,
            std::env::consts::ARCH,
            node_ver.as_deref(),
        );
        if self
            .preview_control_enabled
            .load(std::sync::atomic::Ordering::Acquire)
        {
            protocol_caps["previewControl"] = json!(2);
            protocol_caps["previewStopProcess"] = json!(1);
        }
        let ops = vec![
            FlockOp::Put {
                key: flock_key(&["m", &machine_room_id, "codeCollabV3E2eeContext"]),
                value: value_to_wire(&snapshot_value)?,
            },
            FlockOp::Put {
                key: flock_key(&["m", &machine_room_id, "protocolCapabilities"]),
                value: value_to_wire(&protocol_caps)?,
            },
        ];

        drop(self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: meta_room,
            ops,
            precondition: None,
            writer: None,
        })?);
        let lease = Arc::new((snapshot.clone(), remote_control));
        active.insert(
            (workspace_id.clone(), machine_id.to_owned()),
            Arc::downgrade(&lease),
        );
        self.notify_push_sink(&workspace_id.0, DataPlaneRoom::Meta);
        Ok(lease)
    }

    /// Reads the published E2EE Code Collab v3 target context snapshot and
    /// `protocolCapabilities` for `machine_id` from Workspace Meta.
    pub fn read_e2ee_code_collab_v3_context(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<(
        Option<lody_ports::E2eeCodeCollabV3ContextSnapshot>,
        Option<Value>,
    )> {
        let meta_room = RoomKey::meta();
        let machine_room_id = format!("machine-{machine_id}");
        let snapshot = self
            .flock_get_optional(
                workspace_id,
                &meta_room,
                &["m", &machine_room_id, "codeCollabV3E2eeContext"],
            )?
            .map(serde_json::from_value)
            .transpose()
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
        let protocol_caps = self.flock_get_optional(
            workspace_id,
            &meta_room,
            &["m", &machine_room_id, "protocolCapabilities"],
        )?;
        Ok((snapshot, protocol_caps))
    }

    fn read_acp_capability_row(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        config_id: &str,
    ) -> PortResult<(TxId, Option<Value>)> {
        let RpcResult::FlockValue {
            room_tx_id,
            found,
            value,
            ..
        } = self.execute(ClientRequest::FlockGet {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            key: flock_key(&[ACP_CAPABILITY, config_id]),
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected ACP Flock read result",
            ));
        };
        Ok((
            room_tx_id,
            found.then(|| wire_to_value(&value)).transpose()?,
        ))
    }

    fn read_acp_rows(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        prefix: &[&str],
    ) -> PortResult<(TxId, BTreeMap<String, Value>)> {
        let RpcResult::FlockEntries {
            room_tx_id,
            entries,
            ..
        } = self.execute(ClientRequest::FlockScan {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            query: FlockScanQuery {
                prefix: Some(flock_key(prefix)),
                start: None,
                end: None,
                limit: None,
            },
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected ACP Flock scan result",
            ));
        };
        let rows = entries
            .into_iter()
            .filter_map(|entry| {
                let mut key = flock_key_strings(&entry.key);
                let id = key.pop().filter(|_| key.len() == prefix.len())?;
                Some(wire_to_value(&entry.value).map(|value| (id, value)))
            })
            .collect::<PortResult<_>>()?;
        Ok((room_tx_id, rows))
    }

    fn update_acp_rows(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        plan: impl Fn() -> PortResult<(TxId, Vec<FlockOp>)>,
    ) -> PortResult<()> {
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        let mut retries = 3;
        loop {
            let (room_tx_id, ops) = plan()?;
            if ops.is_empty() {
                return Ok(());
            }
            match self.execute(ClientRequest::FlockBatch {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
                ops,
                precondition: Some(WritePrecondition::Cas {
                    expected_room_tx_id: room_tx_id,
                }),
                writer: None,
            }) {
                Ok(_) => return Ok(()),
                Err(err) if err.kind == PortErrorKind::Conflict && retries > 0 => retries -= 1,
                Err(err) => return Err(err),
            }
        }
    }
}

fn is_acp_identity(cli_type: &Value, agent_type: &Value) -> bool {
    matches!(cli_type.as_str(), Some("builtin" | "registry" | "custom"))
        && agent_type
            .as_str()
            .is_some_and(|value| !value.trim().is_empty())
}

fn plan_acp_option_writes(
    config_id: &str,
    source_version: &str,
    per_model: &BTreeMap<String, Vec<AcpConfigOptionSummary>>,
    mut pointers: BTreeMap<String, Value>,
    mut shapes: BTreeMap<String, Value>,
) -> PortResult<Vec<FlockOp>> {
    let mut by_structure = BTreeMap::new();
    for pointer in pointers.values() {
        let Some(shape_id) = pointer["shape"].as_str() else {
            continue;
        };
        // Re-probes must replace legacy positional references, whose content
        // could already have been overwritten by an unrelated model.
        if pointer["sourceVersion"] != source_version || shape_id.starts_with('s') {
            continue;
        }
        if let Some(shape) = shapes.get(shape_id)
            && let Ok(options) = serde_json::from_value::<Vec<AcpConfigOptionSummary>>(
                shape["configOptions"].clone(),
            )
        {
            by_structure
                .entry(Value::Array(acp_option_structure(&options)).to_string())
                .or_insert_with(|| shape_id.to_owned());
        }
    }

    let mut ops = Vec::new();
    for (model_id, options) in per_model {
        let structure = Value::Array(acp_option_structure(options)).to_string();
        let shape_id = if let Some(shared) = by_structure.get(&structure) {
            shared.clone()
        } else {
            let shape_value = json!({ "version": 1, "configOptions": options });
            let base_id = acp_option_shape_id(options)?;
            let mut shape_id = base_id.clone();
            let mut suffix = 1_u64;
            while shapes
                .get(&shape_id)
                .is_some_and(|existing| *existing != shape_value)
            {
                shape_id = format!("{base_id}-{suffix}");
                suffix += 1;
            }
            if !shapes.contains_key(&shape_id) {
                ops.push(acp_flock_put(
                    &[ACP_OPTION_SHAPE, config_id, &shape_id],
                    &shape_value,
                )?);
                shapes.insert(shape_id.clone(), shape_value);
            }
            by_structure.insert(structure, shape_id.clone());
            shape_id
        };
        let pointer = json!({ "version": 1, "sourceVersion": source_version, "shape": shape_id });
        if pointers.get(model_id) != Some(&pointer) {
            ops.push(acp_flock_put(
                &[ACP_OPTION_POINTER, config_id, model_id],
                &pointer,
            )?);
            pointers.insert(model_id.clone(), pointer);
        }
    }
    let referenced: BTreeSet<_> = pointers
        .values()
        .filter_map(|pointer| pointer["shape"].as_str())
        .collect();
    for shape_id in shapes.keys().filter(|id| !referenced.contains(id.as_str())) {
        ops.push(FlockOp::Delete {
            key: flock_key(&[ACP_OPTION_SHAPE, config_id, shape_id]),
        });
    }
    Ok(ops)
}

const LODY_PRESENCE_TTL_MS: i64 = 90_000;

/// Matches `E2EE_REMOTE_CONTROL_PROTOCOL_VERSION` in `packages/shared/src/machine-protocol-capabilities.ts`.
pub const E2EE_REMOTE_CONTROL_PROTOCOL_VERSION: u32 = 1;

fn encrypted_machine_protocol_capabilities() -> Value {
    let mut caps = default_machine_protocol_capabilities();
    if let Some(map) = caps.as_object_mut() {
        map.remove("providerSetup");
        map.remove("magpieImport");
    }
    caps["e2eeSessionEditAndResend"] = json!(1);
    caps["e2eeRoostStreams"] = json!(1);
    caps["e2eePrivateSessions"] = json!(1);
    caps["e2eeSessionFork"] = json!(1);
    crate::sorbet_capabilities::withdraw_streams_control(&mut caps);
    caps
}

fn e2ee_capabilities(
    snapshot: &lody_ports::E2eeCodeCollabV3ContextSnapshot,
    remote_control: bool,
) -> Value {
    let mut caps = encrypted_machine_protocol_capabilities();
    caps["codeCollabV3E2eeBrowse"] = json!(1);
    caps["codeCollabV3E2eeDiffList"] = json!(1);
    if remote_control {
        caps["e2eeRemoteControl"] = json!(E2EE_REMOTE_CONTROL_PROTOCOL_VERSION);
        caps["e2eeAcpInteraction"] = json!(2);
        crate::sorbet_capabilities::advertise_encrypted_control(&mut caps);
    }
    if snapshot.capabilities.code_collab_v3_e2ee_save == Some(1) {
        caps["codeCollabV3E2eeSave"] = json!(1);
    }
    if snapshot.capabilities.code_collab_v3_e2ee_files == Some(1) {
        caps["codeCollabV3E2eeFiles"] = json!(1);
        caps["codeCollabV3E2eeDiff"] = json!(1);
    }
    caps
}

fn default_machine_protocol_capabilities() -> Value {
    let mut caps = json!({
        "codeCollabAllChangesScope": 1,
        "codeCollabDiffBlobs": 1,
        "sessionLiveActivity": 1,
        "machineDiskStatus": 1,
        "sessionInputWithdraw": 1,
        "verifiedSessionControl": 1,
        "sessionInputAcceptance": 1,
        "sessionInputDispatch": 1,
        "sessionHistory": 5,
        "sessionHistoryIncremental": 2,
        "sessionHistorySubscription": 1,
        "sessionCancelPolicy": 1,
        "operationInbox": 2,
        "projectFolderSelection": 1,
        "projectFileRoots": 1,
        "projectRepositoryMembers": 1,
        "localProjectBranchListing": 1,
        "localProjectCreateDirectory": 1,
        "localProjectRemoval": 1,
        "localProjectFileSearch": 1,
        "localProjectSkillsFingerprint": 2,
        "localFileResources": 1,
        "localAttachmentDownload": 1,
        "fileDownload": 1,
        "sessionDirectoryListing": 1,
        "markdownFileLinks": 1,
        "schedules": 5,
        "managedCloudSchedules": 1,
        "terminalNotifications": 1,
        "sessionCollaborationControl": 1,
        "acpCapabilityRefreshCache": 1,
        "acpModelOptionsRead": 1,
        "acpProtocolAuthentication": 2,
        "acpAuthenticationMethodSelection": 1,
        "machineAgentConfig": 1,
        "gitHostControl": 3,
        "memoryProviders": 4,
        "sessionAgentSwitch": 1,
        "sessionTitleRegeneration": 1,
        "iosSimulator": 1,
        "iosSimulatorControls": 2,
        "iosSimulatorExterior": 1,
        "iosSimulatorShutdown": 1,
        "bugReportClientLog": 1,
        "machineIdentityRestore": 1,
    });
    caps["antigravitySkipPermissions"] = json!(1);
    caps["dshProviderIsolation"] = json!(1);
    caps["inlineAttachments"] = json!(1);
    caps["messageQuotes"] = json!(1);
    caps["preparedSessionInput"] = json!(1);
    caps["sessionInputAttachments"] = json!(1);
    caps["subagentCancellation"] = json!(1);
    caps["sessionAutomations"] = json!(1);
    caps["androidEmulator"] = json!(1);
    caps["androidEmulatorQuality"] = json!(1);
    caps["androidEmulatorShutdown"] = json!(1);
    caps["localProjectHistoryProvider"] = json!(1);
    caps["multiRepoProject"] = json!(1);
    caps["providerSetup"] = json!(1);
    caps["magpieImport"] = json!(1);
    caps["codeCollabOnDemandQueries"] = json!(1);
    caps["magpieCodexSkills"] = json!(1);
    caps["subagentEvents"] = json!(1);
    caps["acpAuthenticationInteractions"] = json!(2);
    caps["providerRateLimitsRefresh"] = json!(1);
    caps["mcpToolDiscovery"] = json!(1);
    caps["mcpLocalAuthentication"] = json!(2);
    crate::sorbet_capabilities::advertise(&mut caps);
    caps["managedRuntimeUpdates"] = json!(1);
    caps["agentAccountProfiles"] = json!(1);
    caps["codexAuthProfiles"] = json!(1);
    caps
}

#[path = "data_plane_flock.rs"]
mod data_plane_flock;
use data_plane_flock::*;
pub(crate) use data_plane_flock::{build_flock_import_request, encode_flock_vv, merge_hlc_into_vv};

impl LoroEngineHub {
    /// Read the engine's authoritative version without exporting a snapshot.
    pub(crate) fn doc_version(
        &self,
        ws: &WorkspaceId,
        room: &RoomKey,
    ) -> PortResult<(loro_repo_types::TxId, LoroVersionVector)> {
        let RpcResult::DocCausalInfo {
            room_tx_id,
            version,
            ..
        } = self.execute(ClientRequest::DocInspectCausal {
            namespace: ws.0.clone(),
            room: room.clone(),
            since_version: None,
            item_id_paths: vec![],
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "expected Loro causal info",
            ));
        };
        let vv = version
            .into_iter()
            .map(|(key, count)| {
                let peer = key
                    .parse::<u64>()
                    .map_err(|_| PortError::new(PortErrorKind::Internal, "invalid Loro peer ID"))?;
                Ok((peer, count))
            })
            .collect::<PortResult<LoroVersionVector>>()?;
        Ok((room_tx_id, vv))
    }

    fn export_doc_delta(
        &self,
        ws: &WorkspaceId,
        room: &RoomKey,
        have: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        self.ensure_room(ws, room, BTreeMap::new())?;
        let since = have
            .and_then(|s| STANDARD.decode(s).ok())
            .and_then(|b| LoroVersionVector::decode(&b).ok())
            .filter(|vv| vv.values().all(|count| *count >= 0))
            .unwrap_or_default();
        let (tx, current) = self.doc_version(ws, room)?;
        let (version, bytes) = if current == since {
            (current, String::new())
        } else {
            let RpcResult::RawBytes {
                room_tx_id,
                bytes_b64,
                ..
            } = self.execute(ClientRequest::LoroExportSince {
                namespace: ws.0.clone(),
                room: room.clone(),
                version: since
                    .iter()
                    .map(|(peer, count)| (peer.to_string(), *count))
                    .collect(),
            })?
            else {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "expected Loro update",
                ));
            };
            if tx == room_tx_id {
                (current, bytes_b64)
            } else {
                // A concurrent writer advanced the room between the two reads.
                // Take both the version and payload from one detached snapshot.
                let doc = self.load_doc_replica(ws, room)?;
                let version = doc.oplog_vv();
                let bytes = if version == since {
                    String::new()
                } else {
                    STANDARD.encode(
                        doc.export(ExportMode::updates(&since))
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
                    )
                };
                (version, bytes)
            }
        };
        Ok(DataPlaneSyncResult {
            server_version: Some(STANDARD.encode(version.encode())),
            payload: (!bytes.is_empty())
                .then_some(DataPlaneDelta::DocUpdate { data_base64: bytes }),
        })
    }

    pub(crate) fn load_doc_replica(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> PortResult<LoroDoc> {
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        let res = self
            .engine()
            .execute(ClientRequest::LoroExportRaw {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
            })
            .map_err(map_v2_err)?;
        let RpcResult::RawBytes { bytes_b64, .. } = res else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for loro_export_raw",
            ));
        };
        let doc = LoroDoc::new();
        if !bytes_b64.is_empty() {
            let bytes = STANDARD
                .decode(&bytes_b64)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            if !bytes.is_empty() {
                doc.import(&bytes)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            }
        }
        Ok(doc)
    }

    pub(crate) fn probe_flock_room_tx(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> PortResult<(TxId, TxId)> {
        let RpcResult::FlockValue {
            tx_id, room_tx_id, ..
        } = self
            .engine()
            .execute(ClientRequest::FlockGet {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
                key: flock_key(&["\0"]),
            })
            .map_err(map_v2_err)?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_get tx probe",
            ));
        };
        Ok((tx_id, room_tx_id))
    }

    fn load_flock_replica(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> PortResult<(TxId, Flock)> {
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        self.read_flock_replica(workspace_id, room)
    }

    fn read_flock_replica(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> PortResult<(TxId, Flock)> {
        let res = self
            .engine()
            .execute(ClientRequest::FlockExportRaw {
                namespace: workspace_id.0.clone(),
                room: room.clone(),
            })
            .map_err(map_v2_err)?;
        let RpcResult::RawBytes {
            room_tx_id,
            bytes_b64,
            ..
        } = res
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_export_raw",
            ));
        };
        if bytes_b64.is_empty() {
            let flock = Flock::create(FormatConfig::v1(), self.machine_id().0.clone())
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            return Ok((room_tx_id, flock));
        }
        let bytes = STANDARD
            .decode(&bytes_b64)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        drop(bytes_b64);
        if bytes.is_empty() {
            let flock = Flock::create(FormatConfig::v1(), self.machine_id().0.clone())
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            return Ok((room_tx_id, flock));
        }
        // Local RepoEngine exports canonical FLK2 bytes; `from_file` opens the V2
        // container in O(1) without decoding all entries into a temporary Vec, and
        // disabling the 32 MiB read cache avoids caching pages on a one-shot scan.
        let mut flock = Flock::from_file(bytes.into(), self.machine_id().0.clone())
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        flock.set_read_cache_budget_bytes(0);
        Ok((room_tx_id, flock))
    }

    // Reconnecting to an almost identical Meta snapshot should cost O(changes)
    // in decoded records. A version vector alone cannot prove key coverage.
    fn reduce_meta_snapshot(
        &self,
        workspace: &WorkspaceId,
        remote: &mut Flock,
    ) -> PortResult<Option<(TxId, ExportBundle)>> {
        let room = RoomKey::meta();
        let (tx, mut local) = {
            let _guard = self.cold_export_lock.lock();
            self.load_flock_replica(workspace, &room)?
        };
        local.set_read_cache_budget_bytes(2 * 1024 * 1024);
        let seen = local
            .try_version()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let mut changes = BTreeMap::new();
        let mut complete = true;
        let mut overflow = false;
        let mut size = 0;
        let scan = remote.visit_export_json(None, None, None, |key, raw| {
            if overflow || !complete {
                return;
            }
            let (current, report) = local.get_entry_with_report(key.clone());
            if !report.is_empty() {
                complete = false;
                return;
            }
            let c = &raw.clock;
            if let Some(old) = current.map(|entry| entry.clock)
                && seen.get(&c.peer_id).is_some_and(|hlc| {
                    (hlc.physical_time, hlc.logical_counter)
                        >= (c.hlc.physical_time, c.hlc.logical_counter)
                })
                && (
                    old.physical_time,
                    old.logical_counter,
                    old.peer_id.as_bytes(),
                ) >= (
                    c.hlc.physical_time,
                    c.hlc.logical_counter,
                    c.peer_id.as_bytes(),
                )
            {
                return;
            }
            let Ok(k) = serde_json::to_string(&key) else {
                complete = false;
                return;
            };
            let rec = flock::ExportRecord {
                c: format!(
                    "{},{},{}",
                    c.hlc.physical_time, c.hlc.logical_counter, c.peer_id
                ),
                d: raw.data.clone(),
                m: raw.metadata.clone(),
            };
            let Ok(encoded) = serde_json::to_vec(&rec) else {
                complete = false;
                return;
            };
            size += k.len() + encoded.len();
            if size > 512 * 1024 || changes.len() >= 1024 {
                overflow = true;
                return;
            }
            changes.insert(k, rec);
        });
        if !complete || !matches!(scan,Ok(r) if r.is_empty()) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "incomplete Meta snapshot comparison",
            ));
        }
        Ok((!overflow).then_some((
            tx,
            ExportBundle {
                version: 0,
                entries: changes,
            },
        )))
    }

    fn import_room_delta_inner(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
        merge_with_have: bool,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        if matches!(room, DataPlaneRoom::RoostStream { .. }) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "import_room_delta does not support roost-stream rooms",
            ));
        }
        let key = room_key_for(room);
        self.ensure_room(workspace_id, &key, BTreeMap::new())?;
        match (room, payload) {
            (DataPlaneRoom::Doc { .. }, DataPlaneDelta::DocUpdate { data_base64 }) => {
                let merged_have = if merge_with_have {
                    let mut acc = have_version
                        .and_then(|s| STANDARD.decode(s).ok())
                        .and_then(|b| LoroVersionVector::decode(&b).ok())
                        .unwrap_or_default();
                    let mut merged = have_version.is_some();
                    if let Ok(bytes) = STANDARD.decode(&data_base64)
                        && !bytes.is_empty()
                        && let Ok(meta) = LoroDoc::decode_import_blob_meta(&bytes, false)
                    {
                        acc.merge(&meta.partial_end_vv);
                        merged = true;
                    }
                    merged.then(|| STANDARD.encode(acc.encode()))
                } else {
                    None
                };
                drop(
                    self.engine()
                        .execute(ClientRequest::LoroImportRaw {
                            namespace: workspace_id.0.clone(),
                            room: key.clone(),
                            bytes_b64: data_base64,
                            writer: None,
                        })
                        .map_err(map_v2_err)?,
                );
                if merge_with_have {
                    Ok(merged_have)
                } else {
                    let (_, version) = self.doc_version(workspace_id, &key)?;
                    Ok(Some(STANDARD.encode(version.encode())))
                }
            }
            (
                DataPlaneRoom::Meta | DataPlaneRoom::FlockDoc { .. },
                DataPlaneDelta::FlockJson { bundle },
            ) => {
                let parsed: ExportBundle = serde_json::from_value(bundle).map_err(|e| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid flock-json bundle: {e}"),
                    )
                })?;
                if parsed.entries.is_empty() {
                    return if merge_with_have {
                        Ok(have_version.map(str::to_string))
                    } else {
                        Ok(Some(encode_flock_vv(&FlockVersionVector::new())?))
                    };
                }
                let entry_count = parsed.entries.len();
                let cached_entries = if entry_count <= 2048 {
                    let mut out = Vec::with_capacity(entry_count);
                    for (k, rec) in &parsed.entries {
                        let (peer, hlc) = parse_flock_clock(&rec.c)?;
                        out.push((
                            k.clone(),
                            crate::flock_sync_cache::CachedFlockRegister::from_record(
                                rec.clone(),
                                peer,
                                hlc,
                            ),
                        ));
                    }
                    Some(out)
                } else {
                    None
                };
                let (ns_tx_before, room_tx_before) =
                    self.probe_flock_room_tx(workspace_id, &key)?;
                let (req, delta_vv, compact_len) =
                    build_flock_import_request(&workspace_id.0, &key, parsed)?;
                let should_compact = entry_count >= 32 || compact_len >= 128 * 1024;
                let res = self.engine().execute(req).map_err(map_v2_err)?;
                if let RpcResult::Ack {
                    tx_id: ns_tx_after,
                    room_tx_id: room_tx_after,
                    ..
                } = res
                {
                    self.flock_sync_cache.record_import(
                        &workspace_id.0,
                        &key,
                        ns_tx_before,
                        room_tx_before,
                        ns_tx_after,
                        room_tx_after,
                        &delta_vv,
                        cached_entries,
                    );
                }
                if should_compact {
                    lody_telemetry::ResultObserveExt::log_warn_if_err(
                        self.engine().execute(ClientRequest::CompactRoom {
                            namespace: workspace_id.0.clone(),
                            room: key.clone(),
                            writer: None,
                        }),
                        "engine.compact_large_flock_import",
                    );
                }
                if merge_with_have {
                    let mut acc = decode_flock_vv(have_version).unwrap_or_default();
                    for (peer, hlc) in delta_vv {
                        merge_hlc_into_vv(&mut acc, peer, hlc);
                    }
                    Ok(Some(encode_flock_vv(&acc)?))
                } else {
                    Ok(Some(encode_flock_vv(&delta_vv)?))
                }
            }
            (
                DataPlaneRoom::Meta | DataPlaneRoom::FlockDoc { .. },
                DataPlaneDelta::FlockBinary { data_base64 },
            ) => {
                let bytes = STANDARD.decode(&data_base64).map_err(|e| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid flock-binary base64: {e}"),
                    )
                })?;
                let is_snapshot = bytes.starts_with(b"FLK2") || bytes.starts_with(b"FLOK");
                let is_delta = bytes.starts_with(b"FLKD");
                if !is_snapshot && !is_delta {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid flock-binary payload header",
                    ));
                }

                // Extract delta version vector (and small delta entries) before dropping `bytes`
                // so `bytes` and `ImportRoomState` do not coexist in RAM and we never call
                // `load_flock_replica` after import.
                let mut delta_vv = FlockVersionVector::new();
                let mut has_vv = false;
                let mut cached_entries = None;
                let mut reduced = None;
                if is_snapshot {
                    self.flock_sync_cache.detach_watcher(&workspace_id.0, &key);
                    let compare = matches!(room, DataPlaneRoom::Meta)
                        && bytes.starts_with(b"FLK2")
                        && bytes.len() >= 256 * 1024
                        && self.probe_flock_room_tx(workspace_id, &key)?.1 != TxId::ZERO;
                    if let Ok(mut flock) = Flock::from_file(bytes.into(), "import-vv".to_string()) {
                        flock.set_read_cache_budget_bytes(0);
                        for (peer, hlc) in flock.version() {
                            merge_hlc_into_vv(&mut delta_vv, peer, hlc);
                        }
                        has_vv = true;
                        if compare {
                            reduced = self.reduce_meta_snapshot(workspace_id, &mut flock)?;
                        }
                    }
                } else {
                    if let Ok(report) = ChangeReport::from_compact_delta(&bytes)
                        && !report.entries.is_empty()
                    {
                        has_vv = true;
                        for entry in &report.entries {
                            merge_hlc_into_vv(
                                &mut delta_vv,
                                entry.value.clock.peer_id.clone(),
                                entry.value.clock.hlc,
                            );
                        }
                        if report.entries.len() <= 2048 {
                            let bundle = report.to_export_bundle();
                            let mut out = Vec::with_capacity(bundle.entries.len());
                            let mut all_ok = true;
                            for (k, rec) in bundle.entries {
                                if let Ok((peer, hlc)) = parse_flock_clock(&rec.c) {
                                    out.push((
                                        k,
                                        crate::flock_sync_cache::CachedFlockRegister::from_record(
                                            rec, peer, hlc,
                                        ),
                                    ));
                                } else {
                                    all_ok = false;
                                    break;
                                }
                            }
                            if all_ok {
                                cached_entries = Some(out);
                            }
                        }
                    }
                    drop(bytes);
                }

                let (ns_tx_before, room_tx_before) =
                    self.probe_flock_room_tx(workspace_id, &key)?;
                let req = if let Some((_, bundle)) = reduced.filter(|(tx, _)| *tx == room_tx_before)
                {
                    if bundle.entries.is_empty() {
                        if merge_with_have {
                            let mut acc = decode_flock_vv(have_version).unwrap_or_default();
                            for (peer, hlc) in delta_vv {
                                merge_hlc_into_vv(&mut acc, peer, hlc);
                            }
                            return Ok(Some(encode_flock_vv(&acc)?));
                        }
                        return Ok(Some(encode_flock_vv(&delta_vv)?));
                    }
                    build_flock_import_request(&workspace_id.0, &key, bundle)?.0
                } else {
                    let (snapshot_b64, updates_b64) = if is_snapshot {
                        (Some(data_base64), Vec::new())
                    } else {
                        (None, vec![data_base64])
                    };
                    ClientRequest::ImportRoomState {
                        namespace: workspace_id.0.clone(),
                        room: key.clone(),
                        snapshot_b64,
                        updates_b64,
                        enqueue_outbox: true,
                        writer: None,
                    }
                };
                let res = self.engine().execute(req).map_err(map_v2_err)?;
                if has_vv
                    && let RpcResult::Ack {
                        tx_id: ns_tx_after,
                        room_tx_id: room_tx_after,
                        ..
                    } = res
                {
                    self.flock_sync_cache.record_import(
                        &workspace_id.0,
                        &key,
                        ns_tx_before,
                        room_tx_before,
                        ns_tx_after,
                        room_tx_after,
                        &delta_vv,
                        cached_entries,
                    );
                }
                if merge_with_have {
                    if !has_vv {
                        return Ok(have_version.map(str::to_string));
                    }
                    let mut acc = decode_flock_vv(have_version).unwrap_or_default();
                    for (peer, hlc) in delta_vv {
                        merge_hlc_into_vv(&mut acc, peer, hlc);
                    }
                    Ok(Some(encode_flock_vv(&acc)?))
                } else {
                    Ok(Some(encode_flock_vv(&delta_vv)?))
                }
            }
            _ => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "data-plane payload kind does not match room scope",
            )),
        }
    }
}

impl DataPlaneSyncPort for LoroEngineHub {
    fn set_push_sink(&self, sink: std::sync::Arc<dyn DataPlanePushSink>) {
        LoroEngineHub::set_push_sink(self, sink);
    }

    fn clear_push_sink(&self) {
        LoroEngineHub::clear_push_sink(self);
    }

    fn stream_room_delta_wire_chunks(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
        max_chunk_bytes: usize,
        on_chunk: &mut dyn FnMut(Vec<u8>) -> PortResult<()>,
    ) -> PortResult<WireChunkExportOutcome> {
        match room {
            DataPlaneRoom::Meta | DataPlaneRoom::FlockDoc { .. } => {
                let key = room_key_for(room);
                self.ensure_room(workspace_id, &key, BTreeMap::new())?;
                let have_vv = decode_flock_vv(have_version);
                let (_, current_tx) = self.probe_flock_room_tx(workspace_id, &key)?;
                if let Some(hit) = self.flock_sync_cache.try_stream_wire_chunks(
                    &workspace_id.0,
                    &key,
                    current_tx,
                    have_vv.as_ref(),
                    max_chunk_bytes,
                    on_chunk,
                ) {
                    self.flock_sync_cache
                        .ensure_watcher(self.engine(), &workspace_id.0, &key);
                    return hit;
                }
                // Serialize only the transient `FlockExportRaw` + Base64 decode phase;
                // never hold `cold_export_lock` across `on_chunk` network backpressure so
                // a slow or offline workspace cannot block another workspace's cold export.
                let (snap_tx, mut replica) = {
                    let _cold_guard = self.cold_export_lock.lock();
                    self.load_flock_replica(workspace_id, &key)?
                };
                let server_vv = replica.version();
                let server_version = encode_flock_vv(&server_vv)?;
                let chunk_count = stream_flock_replica_to_json_chunks(
                    &mut replica,
                    have_vv.as_ref(),
                    max_chunk_bytes,
                    on_chunk,
                )?;
                drop(replica);
                self.flock_sync_cache.seed_room(
                    &workspace_id.0,
                    &key,
                    snap_tx,
                    server_vv,
                    server_version.clone(),
                );
                self.flock_sync_cache
                    .ensure_watcher(self.engine(), &workspace_id.0, &key);
                Ok(WireChunkExportOutcome::Streamed {
                    server_version: Some(server_version),
                    chunk_count,
                })
            }
            DataPlaneRoom::Doc { .. } | DataPlaneRoom::RoostStream { .. } => {
                Ok(WireChunkExportOutcome::Unsupported)
            }
        }
    }

    fn export_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        let key = room_key_for(room);
        match room {
            DataPlaneRoom::Doc { .. } => self.export_doc_delta(workspace_id, &key, have_version),
            DataPlaneRoom::RoostStream { .. } => Err(PortError::new(
                PortErrorKind::InvalidInput,
                "export_room_delta does not support roost-stream rooms",
            )),
            DataPlaneRoom::Meta | DataPlaneRoom::FlockDoc { .. } => {
                self.ensure_room(workspace_id, &key, BTreeMap::new())?;
                let have_vv = decode_flock_vv(have_version);
                let (_, current_tx) = self.probe_flock_room_tx(workspace_id, &key)?;
                if let Some(hit) = self.flock_sync_cache.try_export_delta(
                    &workspace_id.0,
                    &key,
                    current_tx,
                    have_vv.as_ref(),
                ) {
                    self.flock_sync_cache
                        .ensure_watcher(self.engine(), &workspace_id.0, &key);
                    return hit;
                }
                let (snap_tx, mut replica) = {
                    let _cold_guard = self.cold_export_lock.lock();
                    self.load_flock_replica(workspace_id, &key)?
                };
                let server_vv = replica.version();
                let server_version = encode_flock_vv(&server_vv)?;
                let exported = replica.export_json_with_report(have_vv.as_ref(), None, None);
                drop(replica);
                if !exported.report.is_empty() {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        format!(
                            "flock export_json skipped {} entries during export",
                            exported.report.skipped.len()
                        ),
                    ));
                }
                let bundle = exported.bundle;
                self.flock_sync_cache.seed_room(
                    &workspace_id.0,
                    &key,
                    snap_tx,
                    server_vv,
                    server_version.clone(),
                );
                self.flock_sync_cache
                    .ensure_watcher(self.engine(), &workspace_id.0, &key);
                let payload = if bundle.entries.is_empty() {
                    None
                } else {
                    let value = serde_json::to_value(bundle)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    Some(DataPlaneDelta::FlockJson { bundle: value })
                };
                Ok(DataPlaneSyncResult {
                    server_version: Some(server_version),
                    payload,
                })
            }
        }
    }

    fn import_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        self.import_room_delta_inner(workspace_id, room, None, false, payload)
    }

    fn import_room_delta_and_merge_version(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        self.import_room_delta_inner(workspace_id, room, have_version, true, payload)
    }

    fn merge_imported_delta_versions(
        &self,
        room: &DataPlaneRoom,
        have_version: Option<&str>,
        payloads: &[DataPlaneDelta],
    ) -> PortResult<Option<String>> {
        if payloads.is_empty() {
            return Ok(have_version.map(str::to_string));
        }
        match room {
            DataPlaneRoom::Doc { .. } => {
                let mut acc = have_version
                    .and_then(|s| STANDARD.decode(s).ok())
                    .and_then(|b| LoroVersionVector::decode(&b).ok())
                    .unwrap_or_default();
                let mut merged = have_version.is_some();
                for delta in payloads {
                    if let DataPlaneDelta::DocUpdate { data_base64 } = delta
                        && let Ok(bytes) = STANDARD.decode(data_base64)
                        && !bytes.is_empty()
                        && let Ok(meta) = LoroDoc::decode_import_blob_meta(&bytes, false)
                    {
                        acc.merge(&meta.partial_end_vv);
                        merged = true;
                    }
                }
                Ok(if merged {
                    Some(STANDARD.encode(acc.encode()))
                } else {
                    None
                })
            }
            DataPlaneRoom::Meta | DataPlaneRoom::FlockDoc { .. } => {
                let mut acc = decode_flock_vv(have_version).unwrap_or_default();
                let mut merged = have_version.is_some();
                for delta in payloads {
                    match delta {
                        DataPlaneDelta::FlockJson { bundle } => {
                            if merge_flock_bundle_value_versions(&mut acc, bundle)? {
                                merged = true;
                            }
                        }
                        DataPlaneDelta::FlockBinary { data_base64 } => {
                            if let Ok(bytes) = STANDARD.decode(data_base64)
                                && merge_flock_binary_versions(&mut acc, &bytes)
                            {
                                merged = true;
                            }
                        }
                        DataPlaneDelta::DocUpdate { .. } => {}
                    }
                }
                if merged {
                    Ok(Some(encode_flock_vv(&acc)?))
                } else {
                    Ok(None)
                }
            }
            DataPlaneRoom::RoostStream { .. } => Ok(None),
        }
    }

    fn flock_get_value(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> PortResult<Option<Value>> {
        if matches!(
            room,
            DataPlaneRoom::Doc { .. } | DataPlaneRoom::RoostStream { .. }
        ) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "flock_get_value requires a meta or flock room",
            ));
        }
        let room_key = room_key_for(room);
        self.flock_get_optional(workspace_id, &room_key, key)
    }

    fn flock_put_batch(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        entries: &[(&[&str], &Value)],
    ) -> PortResult<()> {
        if matches!(
            room,
            DataPlaneRoom::Doc { .. } | DataPlaneRoom::RoostStream { .. }
        ) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "flock_put_batch requires a meta or flock room",
            ));
        }
        if entries.is_empty() {
            return Ok(());
        }
        let room_key = room_key_for(room);
        self.ensure_room(workspace_id, &room_key, BTreeMap::new())?;
        let mut ops = Vec::with_capacity(entries.len());
        for (key, val) in entries {
            ops.push(FlockOp::Put {
                key: flock_key(key),
                value: value_to_wire(val)?,
            });
        }
        drop(self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: room_key,
            ops,
            precondition: None,
            writer: None,
        })?);
        Ok(())
    }

    fn flock_scan_prefix(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        prefix: &[&str],
    ) -> PortResult<Vec<(Vec<String>, Value)>> {
        if matches!(
            room,
            DataPlaneRoom::Doc { .. } | DataPlaneRoom::RoostStream { .. }
        ) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "flock_scan_prefix requires a meta or flock room",
            ));
        }
        let room_key = room_key_for(room);
        LoroEngineHub::flock_scan_prefix(self, workspace_id, &room_key, prefix)
    }

    fn flock_delete_key(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        key: &[&str],
    ) -> PortResult<()> {
        if matches!(
            room,
            DataPlaneRoom::Doc { .. } | DataPlaneRoom::RoostStream { .. }
        ) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "flock_delete_key requires a meta or flock room",
            ));
        }
        let room_key = room_key_for(room);
        LoroEngineHub::flock_delete(self, workspace_id, &room_key, key)
    }

    fn mark_remote_room_sync_pending(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        LoroEngineHub::mark_remote_room_sync_pending(self, workspace_id, &room_key_for(room));
        Ok(())
    }

    fn mark_remote_room_bootstrapped(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        LoroEngineHub::mark_remote_room_bootstrapped(self, workspace_id, &room_key_for(room));
        Ok(())
    }

    fn clear_remote_workspace_bootstrap(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        LoroEngineHub::clear_remote_workspace_bootstrap(self, workspace_id);
        Ok(())
    }

    fn inspect_workspace_catalog_baseline(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceCatalogBaselineStatus> {
        LoroEngineHub::inspect_workspace_catalog_baseline(self, workspace_id)
    }

    fn begin_remote_room_sync_generation(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<u64> {
        Ok(LoroEngineHub::begin_remote_room_sync_generation(
            self,
            workspace_id,
            &room_key_for(room),
        ))
    }

    fn mark_remote_room_connection_synced(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        generation: u64,
    ) -> PortResult<bool> {
        Ok(LoroEngineHub::mark_remote_room_connection_synced(
            self,
            workspace_id,
            &room_key_for(room),
            generation,
        ))
    }

    fn remote_room_connection_sync_status(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<RemoteRoomConnectionSyncStatus> {
        Ok(LoroEngineHub::remote_room_connection_sync_status(
            self,
            workspace_id,
            &room_key_for(room),
        ))
    }

    fn storage_write_failure(&self) -> Option<lody_ports::StorageWriteFailureSnapshot> {
        LoroEngineHub::storage_write_failure(self)
    }

    fn register_local_machine(
        &self,
        workspace_id: &WorkspaceId,
        registration: &LocalMachineRegistration,
    ) -> PortResult<()> {
        let meta_room = RoomKey::meta();
        self.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;

        let machine_room_id = format!("machine-{}", registration.machine_id);
        let existing_name = self
            .flock_get_optional(workspace_id, &meta_room, &["m", &machine_room_id, "name"])?
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty());

        let existing_sessions = self
            .flock_get_optional(
                workspace_id,
                &meta_room,
                &["m", &machine_room_id, "sessions"],
            )?
            .filter(Value::is_array)
            .unwrap_or_else(|| json!([]));

        let encrypted = matches!(
            self.workspace_security_mode(workspace_id),
            WorkspaceSecurityMode::Encrypted { .. }
        );
        let active = self.active_v3_contexts.lock();
        let snapshot = active
            .get(&(workspace_id.clone(), registration.machine_id.clone()))
            .and_then(std::sync::Weak::upgrade)
            .filter(|_| encrypted);
        let mut protocol_capabilities = match snapshot.as_ref() {
            Some(ctx) => e2ee_capabilities(&ctx.0, ctx.1),
            None if encrypted => encrypted_machine_protocol_capabilities(),
            None => default_machine_protocol_capabilities(),
        };
        let node_ver = self.host_node_version.read().clone();
        crate::hub::apply_builtin_pi_capabilities(
            &mut protocol_capabilities,
            std::env::consts::OS,
            std::env::consts::ARCH,
            node_ver.as_deref(),
        );
        self.registered_machines
            .write()
            .insert((workspace_id.clone(), registration.machine_id.clone()));
        if self
            .preview_control_enabled
            .load(std::sync::atomic::Ordering::Acquire)
        {
            protocol_capabilities["previewControl"] = json!(2);
            protocol_capabilities["previewStopProcess"] = json!(1);
        }
        if !encrypted
            && self
                .managed_daemon_updates
                .load(std::sync::atomic::Ordering::Acquire)
            && !self.hosts_any_encrypted_workspace()
        {
            protocol_capabilities["managedDaemonUpdates"] = json!(1);
        }

        let mut fields: Vec<(&str, Value)> = vec![
            ("id", json!(registration.machine_id)),
            ("ownerUserId", json!(registration.owner_user_id)),
            ("hostType", json!(registration.host_type)),
            ("cliVersion", json!(registration.cli_version)),
            ("os", json!(registration.os)),
            ("sessions", existing_sessions),
            ("protocolCapabilities", protocol_capabilities),
        ];
        if let Some(context) = snapshot {
            fields.push(("codeCollabV3E2eeContext", json!(&context.0)));
        }
        if existing_name.is_none() {
            fields.push(("name", json!(registration.machine_name)));
        }

        let mut ops = Vec::with_capacity(fields.len() + 1);
        ops.push(FlockOp::Put {
            key: flock_key(&["e", &machine_room_id]),
            value: value_to_wire(&json!(true))?,
        });
        for (field, val) in fields {
            ops.push(FlockOp::Put {
                key: flock_key(&["m", &machine_room_id, field]),
                value: value_to_wire(&val)?,
            });
        }

        drop(self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: meta_room,
            ops,
            precondition: None,
            writer: None,
        })?);

        drop(active);
        self.ensure_room(
            workspace_id,
            &RoomKey::doc(machine_room_id),
            BTreeMap::new(),
        )?;
        let machine_flock_id = format!("{}:mf:{}", workspace_id.0, registration.machine_id);
        self.ensure_room(
            workspace_id,
            &RoomKey::flock(machine_flock_id),
            BTreeMap::new(),
        )?;
        Ok(())
    }

    fn encode_local_machine_presence(
        &self,
        machine_id: &str,
        instance_id: &str,
        now_ms: u64,
    ) -> PortResult<Option<String>> {
        self.encode_cloud_machine_presence(machine_id, instance_id, now_ms, None)
    }

    fn encode_cloud_machine_presence(
        &self,
        machine_id: &str,
        instance_id: &str,
        now_ms: u64,
        resources: Option<&Value>,
    ) -> PortResult<Option<String>> {
        let store = EphemeralStore::new(LODY_PRESENCE_TTL_MS);
        let key = format!(
            "machine:{}:{}",
            encode_uri_component(machine_id),
            encode_uri_component(instance_id)
        );
        let mut entry = HashMap::new();
        if let Some(r) = resources {
            entry.insert("r", crate::session_loro::json_to_loro_value(r));
        }
        entry.insert("kind", LoroValue::String("machine".into()));
        entry.insert("machineId", LoroValue::String(machine_id.into()));
        entry.insert("instanceId", LoroValue::String(instance_id.into()));
        entry.insert(
            "updatedAt",
            LoroValue::I64(i64::try_from(now_ms).unwrap_or(i64::MAX)),
        );
        store.set(&key, LoroValue::from(entry));
        let bytes = store.encode_all();
        if bytes.is_empty() {
            return Ok(None);
        }
        Ok(Some(STANDARD.encode(bytes)))
    }

    fn control_machine_agents(
        &self,
        workspace_id: &WorkspaceId,
        operation: Value,
    ) -> PortResult<Value> {
        self.control_agents(workspace_id, operation)
    }

    fn control_machine_agents_with_capabilities(
        &self,
        workspace_id: &WorkspaceId,
        operation: Value,
        published_capabilities: &[&str],
    ) -> PortResult<Value> {
        self.control_agents_with_capabilities(workspace_id, operation, published_capabilities)
    }

    fn check_shared_execution_approved(
        &self,
        workspace_id: &WorkspaceId,
        item: Value,
    ) -> PortResult<bool> {
        self.check_execution_approval(workspace_id, item)
    }

    fn ensure_machine_agent_store_migrated(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.ensure_encrypted_agent_store_migrated(workspace_id)
    }

    fn read_provider_config(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        id: &str,
    ) -> PortResult<Option<Value>> {
        if mid != self.machine_id().0 || !self.can_use_agent_store(ws) {
            return Ok(None);
        }
        Ok(self.owner_read(ws, id, true)?.flatten())
    }

    fn read_private_machine_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Option<Vec<Value>>> {
        if machine_id == self.machine_id().0
            && self.data_dir().is_some()
            && self.can_use_agent_store(workspace_id)
        {
            return self.owner_list_agent_configs(workspace_id);
        }
        Ok(None)
    }

    fn read_private_machine_provider_setup_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<Value>> {
        if machine_id == self.machine_id().0
            && self.data_dir().is_some()
            && self.can_use_agent_store(workspace_id)
        {
            return self.owner_list_provider_setup_configs(workspace_id);
        }
        Ok(Vec::new())
    }

    fn read_unmigrated_private_machine_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<Value>> {
        if machine_id == self.machine_id().0
            && self.data_dir().is_some()
            && self.can_use_agent_store(workspace_id)
        {
            return self.owner_list_unmigrated_agent_configs(workspace_id);
        }
        Ok(Vec::new())
    }

    fn read_agent_config(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
    ) -> PortResult<Option<Value>> {
        let is_ordinary = self.is_ordinary_workspace(workspace_id);
        let can_use_owner_store = is_ordinary || self.workspace_e2ee_state(workspace_id).is_some();
        if !can_use_owner_store {
            return Ok(None);
        }
        if !is_ordinary && machine_id == self.machine_id().0 {
            return self.read_encrypted_own_agent_config(workspace_id, config_id);
        }
        if machine_id == self.machine_id().0
            && self.data_dir().is_some()
            && let Some(config) = self.owner_read(workspace_id, config_id, false)?
        {
            return Ok(config);
        }
        let machine_flock_id = format!("{}:mf:{machine_id}", workspace_id.0);
        let machine_flock = RoomKey::flock(machine_flock_id);
        if let Some(val) =
            self.flock_get_optional(workspace_id, &machine_flock, &["agentConfig", config_id])?
            && val.is_object()
            && val.get("needsReview").and_then(Value::as_bool) != Some(true)
        {
            return Ok(Some(val));
        }

        if !is_ordinary {
            return Ok(None);
        }

        let agent_room_id = format!("agent-{config_id}");
        let meta_room = RoomKey::meta();
        let active = self
            .flock_get_optional(workspace_id, &meta_room, &["e", &agent_room_id])?
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if active {
            let rows = self.flock_scan_prefix(workspace_id, &meta_room, &["m", &agent_room_id])?;
            let mut map = serde_json::Map::new();
            for (key, val) in rows {
                if key.len() == 2
                    && let Some(obj) = val.as_object()
                {
                    for (k, v) in obj {
                        map.insert(k.clone(), v.clone());
                    }
                } else if key.len() >= 3 {
                    map.insert(key[2].clone(), val);
                }
            }
            if !map.is_empty()
                && map.get("machineId").and_then(Value::as_str) == Some(machine_id)
                && map.get("needsReview").and_then(Value::as_bool) != Some(true)
            {
                map.entry("id".to_string())
                    .or_insert_with(|| json!(config_id));
                return Ok(Some(Value::Object(map)));
            }
        }
        Ok(None)
    }

    fn write_acp_capabilities(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        entry: &Value,
    ) -> PortResult<()> {
        if !entry.is_object() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "ACP capabilities must be an object",
            ));
        }
        let room = RoomKey::flock(format!("{}:mf:{machine_id}", workspace_id.0));
        self.update_acp_rows(workspace_id, &room, || {
            let (tx, previous) = self.read_acp_capability_row(workspace_id, &room, config_id)?;
            // An empty catalog from the same launch is a failed read (network blip, auth
            // lag), not the agent's real catalog: keep the usable row and write nothing.
            if let Some(previous) = &previous
                && previous.get("sourceVersion") == entry.get("sourceVersion")
                && lody_ports::is_empty_acp_capability_catalog(entry)
                && !lody_ports::is_empty_acp_capability_catalog(previous)
            {
                return Ok((tx, Vec::new()));
            }
            let mut next = entry.clone();
            if let Some(previous) = previous
                && next.get("authMethods").is_none()
                && previous.get("sourceVersion") == next.get("sourceVersion")
                && let Some(methods) = previous.get("authMethods").filter(|value| value.is_array())
            {
                next["authMethods"] = methods.clone();
            }
            let op = acp_flock_put(&[ACP_CAPABILITY, config_id], &next)?;
            Ok((tx, vec![op]))
        })
    }

    fn write_acp_auth_methods(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        auth_methods: &Value,
    ) -> PortResult<()> {
        if auth_methods.is_null() {
            return Ok(());
        }
        if !auth_methods.is_array() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "authMethods must be an array",
            ));
        }
        let room = RoomKey::flock(format!("{}:mf:{machine_id}", workspace_id.0));
        self.update_acp_rows(workspace_id, &room, || {
            let (tx, previous) = self.read_acp_capability_row(workspace_id, &room, config_id)?;
            let mut next = previous
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            if !is_acp_identity(&next["cliType"], &next["agentType"]) {
                let config = match self
                    .read_agent_config(workspace_id, machine_id, config_id)?
                    .filter(|config| is_acp_identity(&config["cliType"], &config["agentType"]))
                {
                    Some(config) => config,
                    None => self
                        .read_provider_config(workspace_id, machine_id, config_id)?
                        .filter(|config| is_acp_identity(&config["cliType"], &config["agentType"]))
                        .ok_or_else(|| {
                            PortError::new(
                                PortErrorKind::InvalidInput,
                                "ACP auth methods require an agent config with cliType and agentType",
                            )
                        })?,
                };
                next["cliType"] = config["cliType"].clone();
                next["agentType"] = config["agentType"].clone();
            }
            for field in ["modes", "models"] {
                if !next[field].is_array() {
                    next[field] = json!([]);
                }
            }
            if !next["fetchedAt"].is_number() {
                // This probe did not reach capability discovery. Leave the row
                // readable as sign-in metadata without implying a fresh full probe.
                next["fetchedAt"] = json!(0);
            }
            next["authMethods"] = auth_methods.clone();
            let op = acp_flock_put(&[ACP_CAPABILITY, config_id], &next)?;
            Ok((tx, vec![op]))
        })
    }

    fn write_acp_model_config_options(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
        source_version: &str,
        per_model: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        let per_model = per_model
            .iter()
            .filter(|(id, _)| !id.trim().is_empty())
            .map(|(id, value)| {
                let mut options: Vec<AcpConfigOptionSummary> =
                    serde_json::from_value(value.clone()).map_err(|err| {
                        PortError::new(PortErrorKind::InvalidInput, err.to_string())
                    })?;
                if options.iter().any(|option| {
                    !matches!(option.option_type.as_str(), "select" | "boolean")
                        || !(option.current_value.is_string() || option.current_value.is_boolean())
                }) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "unsupported ACP config option",
                    ));
                }
                options.retain(|option| {
                    !(option.category.as_deref() == Some("model") && option.option_type == "select")
                });
                Ok((id.clone(), options))
            })
            .collect::<PortResult<BTreeMap<_, _>>>()?;
        if per_model.is_empty() {
            return Ok(());
        }
        let room = RoomKey::flock(format!("{}:mf:{machine_id}", workspace_id.0));
        self.update_acp_rows(workspace_id, &room, || {
            let (tx, pointers) =
                self.read_acp_rows(workspace_id, &room, &[ACP_OPTION_POINTER, config_id])?;
            let (_, shapes) =
                self.read_acp_rows(workspace_id, &room, &[ACP_OPTION_SHAPE, config_id])?;
            let ops =
                plan_acp_option_writes(config_id, source_version, &per_model, pointers, shapes)?;
            Ok((tx, ops))
        })
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<lody_ports::LoroMetaSessionInfo>> {
        crate::session_loro::list_machine_sessions_needing_dispatch(self, workspace_id, machine_id)
    }

    fn read_local_project_root(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        local_project_id: &str,
    ) -> PortResult<Option<std::path::PathBuf>> {
        crate::session_loro::read_local_project_root(
            self,
            workspace_id,
            machine_id,
            local_project_id,
        )
    }

    fn read_pending_loro_session_turns(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Vec<lody_ports::LoroPendingUserTurn>> {
        crate::session_loro::read_pending_loro_session_turns(self, workspace_id, session_id)
    }

    fn rpc_turn_state(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> PortResult<lody_ports::RpcTurnState> {
        crate::session_loro::rpc_turn_state(self, workspace_id, session_id, turn_id)
    }

    fn interrupt_queued_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        user_turn_id: &str,
        assistant_turn_id: &str,
        previous_request_id: Option<&str>,
        request_id: &str,
    ) -> PortResult<bool> {
        crate::session_loro::interrupt_queued_turn(
            self,
            workspace_id,
            session_id,
            user_turn_id,
            assistant_turn_id,
            previous_request_id,
            request_id,
        )
    }

    fn read_loro_session_control(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<lody_ports::LoroSessionControlSnapshot> {
        crate::session_loro::read_loro_session_control(self, workspace_id, session_id)
    }

    fn read_external_history_cursor(&self, ws: &WorkspaceId, sid: &str) -> PortResult<Value> {
        crate::session_loro::external_history::read_cursor(self, ws, sid)
    }

    fn compare_and_update_diff_stats(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        expected: &serde_json::Map<String, Value>,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<bool> {
        if fields.is_empty()
            || fields
                .keys()
                .any(|k| !matches!(k.as_str(), "projectRun" | "diffStats"))
        {
            return Ok(false);
        }
        let room = RoomKey::meta();
        let room_id = format!("session-{session_id}");
        // Capture a version before re-reading existence and all owner fields. Any
        // interleaving mutation invalidates the whole batch, including member diffs.
        let RpcResult::FlockValue { room_tx_id, .. } = self.execute(ClientRequest::FlockGet {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            key: flock_key(&["e", &room_id]),
        })?
        else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected Meta Flock read result",
            ));
        };
        if self
            .read_session_meta_fields_map(workspace_id, session_id)?
            .as_ref()
            != Some(expected)
        {
            return Ok(false);
        }
        let ops = fields
            .iter()
            .map(|(key, value)| {
                Ok(FlockOp::Put {
                    key: flock_key(&["m", &room_id, key]),
                    value: value_to_wire(value)?,
                })
            })
            .collect::<PortResult<Vec<_>>>()?;
        match self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room,
            ops,
            precondition: Some(WritePrecondition::Cas {
                expected_room_tx_id: room_tx_id,
            }),
            writer: None,
        }) {
            Ok(_) => Ok(true),
            Err(err) if err.kind == PortErrorKind::Conflict => Ok(false),
            Err(err) => Err(err),
        }
    }

    fn update_loro_session_meta_fields(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        crate::session_loro::update_loro_session_meta_fields(self, workspace_id, session_id, fields)
    }

    fn session_doc_writer(
        self: std::sync::Arc<Self>,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<std::sync::Arc<lody_ports::LoroSessionWriter>> {
        if self.encryption_policy(workspace_id) != loro_repo_engine::EncryptionPolicy::Plaintext {
            return None;
        }
        let ws = workspace_id.clone();
        let sid = session_id.to_owned();
        let replica = parking_lot::Mutex::new(None);
        Some(std::sync::Arc::new(move |mutation| {
            crate::session_loro::mutate_loro_session_doc(
                &self,
                &ws,
                &sid,
                false,
                mutation,
                Some(&replica),
            )
        }))
    }

    fn session_preview(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        state: Option<&Value>,
    ) -> PortResult<Value> {
        crate::session_loro::session_preview(self, ws, sid, state)
    }

    fn mutate_loro_session_doc(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        mutation: &lody_ports::LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        let out = crate::session_loro::mutate_loro_session_doc(
            self,
            workspace_id,
            session_id,
            is_roost,
            mutation,
            None,
        )?;
        if is_roost
            && !matches!(
                mutation,
                LoroSessionDocMutation::EnqueueMqMessage { .. }
                    | LoroSessionDocMutation::WithdrawMqMessage { .. }
            )
        {
            self.notify_push_sink(
                &workspace_id.0,
                DataPlaneRoom::RoostStream {
                    session_id: session_id.to_string(),
                },
            );
        }
        Ok(out)
    }

    fn drain_machine_flock_session_commands(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<lody_ports::MachineFlockSessionCommand>> {
        crate::session_loro::drain_machine_flock_session_commands(self, workspace_id, machine_id)
    }

    fn discard_legacy_machine_flock_session_commands(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<usize> {
        crate::session_loro::discard_legacy_machine_flock_session_commands(
            self,
            workspace_id,
            machine_id,
        )
    }

    fn encode_session_presence(
        &self,
        machine_id: &str,
        instance_id: &str,
        session_id: &str,
        status: Option<&Value>,
        now_ms: u64,
    ) -> PortResult<Option<String>> {
        crate::session_loro::encode_session_presence(
            machine_id,
            instance_id,
            session_id,
            status,
            now_ms,
        )
    }

    fn read_session_meta_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        crate::session_loro::read_session_meta_entry(self, workspace_id, session_id)
    }

    fn read_loro_session_history_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Vec<Value>> {
        crate::session_loro::read_loro_session_history_entries(self, workspace_id, session_id)
    }

    fn read_loro_session_history_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> PortResult<Option<Value>> {
        crate::session_loro::read_loro_session_history_entry(
            self,
            workspace_id,
            session_id,
            turn_id,
        )
    }

    /// Try a single live scan. False means the caller must discard every
    /// provisional row and switch to an immutable snapshot.
    fn try_visit_live_sessions(
        &self,
        workspace_id: &WorkspaceId,
        visit: &mut dyn FnMut(&str, &serde_json::Map<String, Value>),
    ) -> PortResult<bool> {
        match crate::session_loro::visit_active_sessions_once(self, workspace_id, visit) {
            Ok(()) => Ok(true),
            Err(e) if e.kind == PortErrorKind::Unavailable => Ok(false),
            Err(e) => Err(e),
        }
    }

    fn visit_workspace_session_meta_fields(
        &self,
        workspace_id: &WorkspaceId,
        visit: &mut dyn FnMut(&str, &serde_json::Map<String, Value>),
    ) -> PortResult<()> {
        if !self.has_namespace_loaded_or_on_disk(workspace_id) {
            return Ok(());
        }
        let snapshot = {
            let _guard = self.cold_export_lock.lock();
            self.read_flock_replica(workspace_id, &RoomKey::meta())
        };
        match snapshot {
            Ok((_, mut flock)) => {
                crate::session_read::visit_session_meta_snapshot(&mut flock, visit)
            }
            Err(e) if e.kind == PortErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        }
    }

    fn list_workspace_session_meta_fields(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
        if !self.has_namespace_loaded_or_on_disk(workspace_id) {
            return Ok(Vec::new());
        }
        crate::session_read::list_workspace_session_meta_fields(self, workspace_id)
    }

    fn list_known_workspace_ids(&self) -> Vec<WorkspaceId> {
        self.candidate_workspace_ids()
    }

    fn read_session_meta_fields_map(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Option<serde_json::Map<String, Value>>> {
        if !self.has_namespace_loaded_or_on_disk(workspace_id) {
            return Ok(None);
        }
        crate::session_read::read_session_meta_fields_map(self, workspace_id, session_id)
    }

    fn read_session_doc_snapshot_fields(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Option<SessionDocReadSnapshot>> {
        if !self.has_namespace_loaded_or_on_disk(workspace_id) {
            return Ok(None);
        }
        crate::session_read::read_session_doc_snapshot_fields(self, workspace_id, session_id)
    }

    fn publish_terminal_notification(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        notification: &Value,
    ) -> PortResult<()> {
        crate::session_loro::publish_terminal_notification(
            self,
            workspace_id,
            session_id,
            notification,
        )
    }

    fn read_terminal_notification(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Option<Value>> {
        crate::session_loro::read_terminal_notification(self, workspace_id, session_id)
    }

    fn roost_read_raw_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Vec<Value>> {
        crate::session_loro::roost_read_raw_entries(self, workspace_id, session_id)
    }

    fn roost_read_raw_entry_records(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Vec<lody_ports::RoostRawEntryRecord>> {
        crate::session_loro::roost_read_raw_entry_records(self, workspace_id, session_id)
    }

    fn roost_append_raw_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: &Value,
    ) -> PortResult<()> {
        crate::session_loro::roost_append_raw_entry(self, workspace_id, session_id, entry)?;
        self.notify_push_sink(
            &workspace_id.0,
            DataPlaneRoom::RoostStream {
                session_id: session_id.to_string(),
            },
        );
        Ok(())
    }

    fn roost_upsert_raw_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entry: &Value,
    ) -> PortResult<()> {
        crate::session_loro::roost_upsert_raw_entry(self, workspace_id, session_id, entry)?;
        self.notify_push_sink(
            &workspace_id.0,
            DataPlaneRoom::RoostStream {
                session_id: session_id.to_string(),
            },
        );
        Ok(())
    }

    fn roost_replace_raw_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        entries: &[Value],
    ) -> PortResult<()> {
        crate::session_loro::roost_replace_raw_entries(self, workspace_id, session_id, entries)?;
        self.notify_push_sink(
            &workspace_id.0,
            DataPlaneRoom::RoostStream {
                session_id: session_id.to_string(),
            },
        );
        Ok(())
    }

    fn roost_is_plaintext_sync_allowed(&self, workspace_id: &WorkspaceId) -> PortResult<bool> {
        crate::roost_transport::roost_is_plaintext_sync_allowed(self, workspace_id)
    }

    fn roost_read_sync_index(
        &self,
        scope: lody_ports::RoostSyncScope<'_>,
        session_id: &str,
        index_name: &str,
        key: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        crate::roost_transport::roost_read_sync_index(self, scope, session_id, index_name, key)
    }

    fn roost_cas_sync_index(
        &self,
        scope: lody_ports::RoostSyncScope<'_>,
        session_id: &str,
        index_name: &str,
        key: &[u8],
        expected: Option<&[u8]>,
        new_value: &[u8],
    ) -> PortResult<bool> {
        crate::roost_transport::roost_cas_sync_index(
            self, scope, session_id, index_name, key, expected, new_value,
        )
    }

    fn roost_export_local_frames(
        &self,
        scope: lody_ports::RoostSyncScope<'_>,
        session_id: &str,
        after_cursor: u64,
        max_bytes: usize,
    ) -> PortResult<RoostExportFramesBatch> {
        crate::roost_transport::roost_export_local_frames(
            self,
            scope,
            session_id,
            after_cursor,
            max_bytes,
        )
    }

    fn roost_import_remote_frames(
        &self,
        scope: lody_ports::RoostSyncScope<'_>,
        session_id: &str,
        frames: &[Vec<u8>],
    ) -> PortResult<RoostImportFramesOutcome> {
        crate::roost_transport::roost_import_remote_frames(self, scope, session_id, frames)
    }

    fn inspect_ts_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        manual_run_key: Option<&str>,
    ) -> PortResult<Option<lody_ports::TsScheduleAuthSnapshot>> {
        crate::schedules::ts_schedule_auth::inspect_ts_schedule_authorization(
            self,
            workspace_id,
            schedule_id,
            manual_run_key,
        )
    }

    fn ts_schedule_doc_unchanged_since(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        manual_run_key: Option<&str>,
        snapshot: &lody_ports::TsScheduleAuthSnapshot,
    ) -> PortResult<bool> {
        crate::schedules::ts_schedule_auth::ts_schedule_doc_unchanged_since(
            self,
            workspace_id,
            schedule_id,
            manual_run_key,
            snapshot,
        )
    }

    fn workspace_bundle_security_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceSecurityMode> {
        Ok(self.workspace_security_mode(workspace_id))
    }

    fn check_workspace_bundle_export_ready(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.require_bundle_export_ready(workspace_id)
    }

    fn check_workspace_bundle_import_ready(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.require_bundle_import_ready(workspace_id)
    }

    fn export_workspace_bundle_rooms(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceBundleEngineExport> {
        self.export_workspace_bundle_rooms_impl(workspace_id)
    }

    fn list_workspace_bundle_sync_rooms(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<DataPlaneRoom>> {
        self.list_workspace_bundle_sync_rooms_impl(workspace_id)
    }

    fn plan_workspace_bundle_import(
        &self,
        workspace_id: &WorkspaceId,
        request: &WorkspaceBundleImportPlanRequest,
    ) -> PortResult<WorkspaceBundleImportPlanResult> {
        self.plan_workspace_bundle_import_impl(workspace_id, request)
    }

    fn apply_workspace_bundle_room(
        &self,
        workspace_id: &WorkspaceId,
        request: &WorkspaceBundleApplyRoomRequest<'_>,
    ) -> PortResult<()> {
        self.apply_workspace_bundle_room_impl(workspace_id, request)
    }

    fn write_workspace_bundle_receipt(
        &self,
        workspace_id: &WorkspaceId,
        source_workspace_id: &str,
        digest: &str,
        actor_user_id: &str,
        imported_at: &str,
    ) -> PortResult<()> {
        self.write_workspace_bundle_receipt_impl(
            workspace_id,
            source_workspace_id,
            digest,
            actor_user_id,
            imported_at,
        )
    }

    fn create_loro_session_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        fields: &BTreeMap<String, Value>,
    ) -> PortResult<()> {
        let session_room = RoomKey::doc(format!("session-{session_id}"));
        self.ensure_room(workspace_id, &session_room, BTreeMap::new())?;
        if let Some(existing) = self.read_session_meta_fields_map(workspace_id, session_id)?
            && (existing.contains_key("createdAt") || existing.contains_key("latestUserMsgId"))
        {
            return crate::session_loro::write_session_meta_entry(
                self,
                workspace_id,
                session_id,
                true,
                &BTreeMap::new(),
            );
        }
        crate::session_loro::write_session_meta_entry(self, workspace_id, session_id, true, fields)
    }

    fn list_machine_agent_configs(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<Value>> {
        if let Some(rows) = self.read_private_machine_agent_configs(workspace_id, machine_id)? {
            return Ok(rows);
        }

        // Shared rows only supply candidate IDs. The same owner-aware read used
        // for explicit selection decides whether each candidate is still valid.
        let mut ids = BTreeSet::new();
        for row in self.read_unmigrated_private_machine_agent_configs(workspace_id, machine_id)? {
            if let Some(id) = row.get("id").and_then(Value::as_str) {
                ids.insert(id.to_string());
            }
        }
        let machine_flock_id = format!("{}:mf:{machine_id}", workspace_id.0);
        let machine_flock = RoomKey::flock(machine_flock_id);
        for (key, _) in self.flock_scan_prefix(workspace_id, &machine_flock, &["agentConfig"])? {
            if let Some(id) = key.get(1) {
                ids.insert(id.clone());
            }
        }
        if self.is_ordinary_workspace(workspace_id) {
            for (key, val) in self.flock_scan_prefix(workspace_id, &RoomKey::meta(), &["e"])? {
                if let Some(id) = key.get(1).and_then(|k| k.strip_prefix("agent-"))
                    && val.as_bool() == Some(true)
                {
                    ids.insert(id.to_string());
                }
            }
        }
        let mut configs = Vec::new();
        for id in ids {
            if let Some(config) = self.read_agent_config(workspace_id, machine_id, &id)? {
                configs.push(config);
            }
        }
        Ok(configs)
    }

    fn read_local_project_entry(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        project_id: &str,
    ) -> PortResult<Option<Value>> {
        let machine_flock_id = format!("{}:mf:{machine_id}", workspace_id.0);
        let machine_flock = RoomKey::flock(machine_flock_id);
        self.flock_get_optional(workspace_id, &machine_flock, &["localProject", project_id])
    }

    fn list_machine_mcp_servers(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<Value>> {
        let machine_flock_id = format!("{}:mf:{machine_id}", workspace_id.0);
        let machine_flock = RoomKey::flock(machine_flock_id);
        let mut out = Vec::new();
        for (key, mut val) in
            self.flock_scan_prefix(workspace_id, &machine_flock, &["mcpServer"])?
        {
            if let Some(id) = key.get(1)
                && let Some(obj) = val.as_object_mut()
            {
                obj.entry("id".to_string()).or_insert_with(|| json!(id));
                out.push(val);
            }
        }
        Ok(out)
    }

    fn has_ready_loro_mq_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<bool> {
        crate::session_loro::has_ready_mq_entry(self, workspace_id, session_id)
    }

    fn read_loro_session_mq_entries(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> PortResult<Vec<Value>> {
        crate::session_loro::read_mq_entries(self, workspace_id, session_id)
    }

    fn restore_machine_document(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<bool> {
        let meta_room = RoomKey::meta();
        let machine_room_id = format!("machine-{machine_id}");
        if self.flock_get_optional(workspace_id, &meta_room, &["e", &machine_room_id])?
            == Some(Value::Bool(true))
        {
            return Ok(false);
        }
        self.ensure_room(workspace_id, &meta_room, BTreeMap::new())?;
        self.flock_put(
            workspace_id,
            &meta_room,
            &["e", &machine_room_id],
            &json!(true),
        )?;
        self.ensure_room(
            workspace_id,
            &RoomKey::doc(machine_room_id),
            BTreeMap::new(),
        )?;
        Ok(true)
    }

    fn republish_machine_agents(&self, workspace_id: &WorkspaceId) -> PortResult<bool> {
        LoroEngineHub::republish_machine_agents(self, workspace_id)
    }

    fn delete_machine_flock_session_launch_config(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        session_id: &str,
    ) -> PortResult<bool> {
        let mf_room = RoomKey::flock(format!("{}:mf:{machine_id}", workspace_id.0));
        if self
            .flock_get_optional(workspace_id, &mf_room, &["sessionLaunchConfig", session_id])?
            .is_none()
        {
            return Ok(false);
        }
        self.flock_delete(workspace_id, &mf_room, &["sessionLaunchConfig", session_id])?;
        Ok(true)
    }

    fn repair_user_turn_status_if_matches(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        request: &lody_ports::LoroUserTurnStatusRepair,
    ) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
        crate::session_loro::repair_user_turn_status_if_matches(
            self,
            workspace_id,
            session_id,
            request,
        )
    }

    fn scan_machine_session_lifecycle(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Option<lody_ports::MachineSessionLifecycleScan>> {
        crate::session_loro::scan_machine_session_lifecycle(self, workspace_id, machine_id)
            .map(Some)
    }

    fn list_diff_children(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
        owner: &str,
    ) -> PortResult<Option<Vec<lody_ports::SessionId>>> {
        crate::session_loro::list_diff_children(self, workspace_id, machine_id, owner).map(Some)
    }

    fn list_machine_pr_poll_sessions(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Option<Vec<lody_ports::MachinePrPollSessionMeta>>> {
        crate::session_loro::list_machine_pr_poll_sessions(self, workspace_id, machine_id).map(Some)
    }

    fn is_meta_doc_deleted(&self, workspace_id: &WorkspaceId, doc_id: &str) -> PortResult<bool> {
        crate::session_loro::is_meta_doc_deleted(self, workspace_id, doc_id)
    }

    fn delete_room(&self, workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> PortResult<()> {
        let key = match room {
            DataPlaneRoom::Meta => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "refusing to delete Meta room",
                ));
            }
            DataPlaneRoom::Doc { doc_id } => RoomKey::doc(doc_id.clone()),
            DataPlaneRoom::FlockDoc { flock_doc_id } => RoomKey::flock(flock_doc_id.clone()),
            DataPlaneRoom::RoostStream { session_id } => {
                crate::roost_transport::roost_session_room_key(session_id)?
            }
        };
        LoroEngineHub::delete_room(self, workspace_id, &key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::MachineId;

    #[test]
    fn meta_snapshot_replay_checks_each_key_and_preserves_tombstones_and_local_writes() {
        let hub = LoroEngineHub::in_memory(MachineId("writer".into()));
        let ws = WorkspaceId("replay".into());
        let room = RoomKey::meta();
        let mut remote = Flock::create(FormatConfig::v1(), "server").unwrap();
        let mut rng = 83u64;
        for i in 0..1024 {
            let payload: String = (0..512)
                .map(|_| {
                    rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1);
                    (b'a' + ((rng >> 32) % 26) as u8) as char
                })
                .collect();
            remote
                .put(
                    vec![json!("m"), json!(format!("session-{i}")), json!("title")],
                    json!(payload),
                    Some(10_000 + i),
                )
                .unwrap();
        }
        let apply = |remote: &mut Flock| {
            let bytes = remote.export_file_v2_bytes().unwrap();
            assert!(bytes.len() > 256 * 1024);
            hub.import_room_delta_and_merge_version(
                &ws,
                &DataPlaneRoom::Meta,
                None,
                DataPlaneDelta::FlockBinary {
                    data_base64: STANDARD.encode(bytes),
                },
            )
            .unwrap()
        };
        apply(&mut remote);
        let before = hub.probe_flock_room_tx(&ws, &room).unwrap();
        assert!(
            hub.reduce_meta_snapshot(&ws, &mut remote)
                .unwrap()
                .unwrap()
                .1
                .entries
                .is_empty()
        );
        apply(&mut remote);
        assert_eq!(before, hub.probe_flock_room_tx(&ws, &room).unwrap());
        hub.flock_put(&ws, &room, &["m", "session-5", "title"], &json!("local"))
            .unwrap();
        remote
            .delete(
                vec![json!("m"), json!("session-7"), json!("title")],
                Some(30000),
            )
            .unwrap();
        remote
            .put(
                vec![json!("m"), json!("session-8"), json!("title")],
                json!("remote"),
                Some(30001),
            )
            .unwrap();
        assert_eq!(
            hub.reduce_meta_snapshot(&ws, &mut remote)
                .unwrap()
                .unwrap()
                .1
                .entries
                .len(),
            2
        );
        let version = apply(&mut remote);
        let read = |id: &str| {
            hub.flock_get_optional(&ws, &room, &["m", id, "title"])
                .unwrap()
        };
        assert_eq!(read("session-5"), Some(json!("local")));
        assert_eq!(read("session-7"), None);
        assert_eq!(read("session-8"), Some(json!("remote")));
        assert_eq!(version, apply(&mut remote));
    }

    #[test]
    fn build_flock_import_request_uses_compact_delta_without_snapshot() {
        let mut peer = Flock::create(FormatConfig::v1(), "peer-inc").expect("flock");
        peer.put(vec![json!("k1")], json!({"v": 1}), Some(1_000))
            .expect("put");
        let bundle = peer.export_json(None, None, None);
        let room = RoomKey::flock("mf-test".to_string());
        let (req, vv, compact_len) =
            build_flock_import_request("ws-1", &room, bundle).expect("build request");
        match req {
            ClientRequest::ImportRoomState {
                snapshot_b64,
                updates_b64,
                enqueue_outbox,
                ..
            } => {
                assert!(snapshot_b64.is_none());
                assert_eq!(updates_b64.len(), 1);
                assert!(enqueue_outbox);
                let raw = STANDARD.decode(&updates_b64[0]).expect("decode b64");
                assert_eq!(raw.len(), compact_len);
                assert!(raw.starts_with(b"FLKD"), "expected FLKD compact delta");
            }
            other => panic!("expected ImportRoomState, got {other:?}"),
        }
        assert_eq!(
            vv.get("peer-inc")
                .map(|h| (h.physical_time, h.logical_counter)),
            Some((1_000, 0))
        );
    }

    #[test]
    fn merge_imported_delta_versions_merges_flock_hlcs_without_temp_flock() {
        let hub = LoroEngineHub::in_memory(MachineId("m-vv".to_string()));
        let room = RoomKey::meta();
        let dp_room = DataPlaneRoom::Meta;

        let mut peer_a = Flock::create(FormatConfig::v1(), "peer-a").expect("peer_a");
        peer_a
            .put(vec![json!("a1")], json!("one"), Some(1_000))
            .expect("put a1");
        peer_a
            .put(vec![json!("a2")], json!("two"), Some(1_000))
            .expect("put a2");
        let bundle_a = serde_json::to_value(peer_a.export_json(None, None, None)).expect("json");

        let mut peer_b = Flock::create(FormatConfig::v1(), "peer-b").expect("peer_b");
        peer_b
            .put(vec![json!("b1")], json!("three"), Some(2_000))
            .expect("put b1");
        let bundle_b = serde_json::to_value(peer_b.export_json(None, None, None)).expect("json");

        let mut have = FlockVersionVector::new();
        have.insert(
            "peer-a".to_string(),
            Hlc {
                physical_time: 900,
                logical_counter: 5,
            },
        );
        have.insert(
            "peer-existing".to_string(),
            Hlc {
                physical_time: 5_000,
                logical_counter: 2,
            },
        );
        let have_str = encode_flock_vv(&have).expect("encode have");

        let merged_str = hub
            .merge_imported_delta_versions(
                &dp_room,
                Some(&have_str),
                &[
                    DataPlaneDelta::FlockJson { bundle: bundle_a },
                    DataPlaneDelta::FlockJson { bundle: bundle_b },
                ],
            )
            .expect("merge")
            .expect("some version");
        let merged = decode_flock_vv(Some(&merged_str)).expect("decode merged");
        assert_eq!(merged.len(), 3);
        let hlc_pair = |k: &str| merged.get(k).map(|h| (h.physical_time, h.logical_counter));
        assert_eq!(hlc_pair("peer-a"), Some((1_000, 1)));
        assert_eq!(hlc_pair("peer-b"), Some((2_000, 0)));
        assert_eq!(hlc_pair("peer-existing"), Some((5_000, 2)));
        let _ = room;
    }

    #[test]
    fn machine_protocol_capabilities_advertise_served_session_rpcs() {
        let caps = default_machine_protocol_capabilities();
        assert_eq!(caps["sessionAgentSwitch"], 1);
        // Settings disables every key and form sign-in without this.
        assert_eq!(caps["acpAuthenticationInteractions"], 2);
        assert_eq!(caps["sessionTitleRegeneration"], 1);
        assert_eq!(caps["codeCollabOnDemandQueries"], 1);
        assert_eq!(caps.get("e2eeSessionEditAndResend"), None);
        assert_eq!(
            encrypted_machine_protocol_capabilities()["e2eeSessionEditAndResend"],
            1
        );
        assert_eq!(caps["mcpToolDiscovery"], 1);
        assert_eq!(caps["mcpLocalAuthentication"], 2);
        // Never advertise capabilities that the Rust daemon does not serve.
        assert_eq!(caps["machineIdentityRestore"], 1);
        assert_eq!(caps.get("managedDaemonUpdates"), None);
        assert_eq!(caps["acpAuthenticationInteractions"], 2);
        assert_eq!(caps["providerRateLimitsRefresh"], 1);
        assert_eq!(caps["projectRepositoryMembers"], 1);
        assert_eq!(caps["bugReportClientLog"], 1);
        assert_eq!(caps["localProjectHistoryProvider"], 1);
        assert_eq!(caps["multiRepoProject"], 1);

        let mut supported = json!({});
        crate::hub::apply_builtin_pi_capabilities(
            &mut supported,
            "macos",
            "aarch64",
            Some("22.19.0"),
        );
        assert_eq!(supported["builtinPi"], 1);
        assert_eq!(supported["piExtensions"], 1);

        let mut old_node = json!({});
        crate::hub::apply_builtin_pi_capabilities(
            &mut old_node,
            "macos",
            "aarch64",
            Some("22.18.9"),
        );
        assert_eq!(old_node.get("builtinPi"), None);
        assert_eq!(old_node.get("piExtensions"), None);

        let mut missing_node = json!({});
        crate::hub::apply_builtin_pi_capabilities(&mut missing_node, "linux", "x86_64", None);
        assert_eq!(missing_node.get("builtinPi"), None);
        assert_eq!(missing_node.get("piExtensions"), None);

        let mut unsupported_arch = json!({});
        crate::hub::apply_builtin_pi_capabilities(
            &mut unsupported_arch,
            "linux",
            "riscv64",
            Some("24.0.0"),
        );
        assert_eq!(unsupported_arch.get("builtinPi"), None);
        assert_eq!(unsupported_arch.get("piExtensions"), None);
    }

    #[test]
    fn restore_machine_document_recovers_missing_and_soft_deleted_entries_and_is_idempotent() {
        let hub = LoroEngineHub::in_memory(MachineId("m-restore".into()));
        let ws = WorkspaceId("ws-restore".into());

        // Missing -> restored.
        assert!(
            hub.restore_machine_document(&ws, "m-restore")
                .expect("restore missing")
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "machine-m-restore"])
                .expect("read"),
            Some(json!(true))
        );
        // Already true -> no-op.
        assert!(
            !hub.restore_machine_document(&ws, "m-restore")
                .expect("idempotent")
        );

        // Soft-deleted (false) -> restored.
        hub.flock_put(
            &ws,
            &RoomKey::meta(),
            &["e", "machine-m-restore"],
            &json!(false),
        )
        .expect("soft delete");
        assert!(
            hub.restore_machine_document(&ws, "m-restore")
                .expect("restore deleted")
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "machine-m-restore"])
                .expect("read after restore"),
            Some(json!(true))
        );
    }

    #[test]
    fn delete_machine_flock_session_launch_config_removes_only_target_row() {
        let hub = LoroEngineHub::in_memory(MachineId("m-del".into()));
        let ws = WorkspaceId("ws-del".into());
        let mf = RoomKey::flock("ws-del:mf:m-del");

        hub.flock_put(
            &ws,
            &mf,
            &["sessionLaunchConfig", "sess-del"],
            &json!({ "env": {} }),
        )
        .expect("put del");
        hub.flock_put(
            &ws,
            &mf,
            &["sessionLaunchConfig", "sess-keep"],
            &json!({ "env": {} }),
        )
        .expect("put keep");

        assert!(
            hub.delete_machine_flock_session_launch_config(&ws, "m-del", "sess-del")
                .expect("delete")
        );
        // Second call is idempotent no-op.
        assert!(
            !hub.delete_machine_flock_session_launch_config(&ws, "m-del", "sess-del")
                .expect("idempotent")
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &mf, &["sessionLaunchConfig", "sess-del"])
                .expect("read del"),
            None
        );
        assert!(
            hub.flock_get_optional(&ws, &mf, &["sessionLaunchConfig", "sess-keep"])
                .expect("read keep")
                .is_some()
        );
    }
}
