use super::binding::{
    PendingPairingEntry, decode_hex_16, decode_hex_32, optional_str, parse_key_bundle,
    parse_optional_membership_id, parse_user_id_or_default, require_str,
};
use super::{DEFAULT_OFFER_TTL_MS, DEFAULT_PAIRING_TTL_MS, LoroE2eeRuntimeEngine};
use crate::e2ee::{ClientE2eeEngine, E2EE_REASON_PAIRING, SessionOpTicket};
use crate::port::E2eeState;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_core::{E2eeControlPort, E2eeDiscoveredWorkspace, E2eeWorkspaceAdmissionDescriptor};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::RuntimeError;
use loro_e2ee::loro_e2ee_core::GroupId;
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::{MembershipId, RequestId};
use loro_e2ee::loro_e2ee_core::protocol::pairing::MemberOfferMode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::{read_to_string, symlink_metadata};
use std::sync::Arc;

fn is_valid_workspace_path_segment(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl LoroE2eeRuntimeEngine {
    async fn resolve_authenticated_account(
        &self,
        op_ticket: &SessionOpTicket,
    ) -> PortResult<String> {
        let gate = std::sync::Arc::clone(&*self.session_gate.read());
        let res = self
            .control_backend
            .auth_and_access()
            .current_user_id()
            .await;
        match res? {
            Some(uid) => {
                let trimmed = uid.0.trim();
                if trimmed.is_empty() {
                    Err(PortError::new(
                        PortErrorKind::Unauthorized,
                        "authenticated account ID is empty",
                    ))
                } else {
                    gate.record_verified_user_for_ticket(op_ticket, trimmed)?;
                    Ok(trimmed.to_string())
                }
            }
            None => Err(PortError::new(
                PortErrorKind::Unauthorized,
                "authenticated account is required for E2EE pairing",
            )),
        }
    }

    /// Reads `<legacy_ts_data_dir>/e2ee/<sha256(account_id)>/<workspace_id>/binding.json` scoped
    /// strictly to `account_id`.
    ///
    /// Mirrors `retained-binding.ts`: unreadable or malformed files return `None` so encrypted
    /// workspace discovery isolates corrupt records to the owning opener instead of aborting.
    fn read_local_binding_genesis(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
    ) -> Option<GroupId> {
        if account_id.is_empty() || !is_valid_workspace_path_segment(&workspace_id.0) {
            return None;
        }
        let root = self.legacy_ts_data_dir.read().clone()?;
        let account_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
        let binding_path = root
            .join("e2ee")
            .join(account_hash)
            .join(&workspace_id.0)
            .join("binding.json");
        let meta = symlink_metadata(&binding_path).ok()?;
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 18_000 {
            return None;
        }
        let raw = read_to_string(&binding_path).ok()?;
        let val = serde_json::from_str::<Value>(&raw).ok()?;
        let genesis_str = val
            .get("genesisHash")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        decode_hex_32(genesis_str, "binding.json genesisHash").ok()
    }

    async fn check_local_candidate_conflict(
        &self,
        account_id: &str,
        workspace_id: &WorkspaceId,
        server_gid: GroupId,
    ) -> Option<String> {
        match self.pinned_mode(workspace_id) {
            Some(WorkspaceSecurityMode::Plaintext) => {
                return Some(
                    "workspace is locally pinned as plaintext while server lists it as encrypted"
                        .to_string(),
                );
            }
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                let Ok(pinned) = decode_hex_32(&genesis_hash, "pinned genesis_hash") else {
                    return Some("locally pinned genesisHash is invalid hex".to_string());
                };
                if pinned != server_gid {
                    return Some(format!(
                        "locally pinned genesisHash ({genesis_hash}) disagrees with server genesisHash ({})",
                        hex::encode(server_gid)
                    ));
                }
            }
            Some(WorkspaceSecurityMode::Unknown) | None => {}
        }

        if let Some(legacy_gid) = self.read_local_binding_genesis(account_id, workspace_id)
            && legacy_gid != server_gid
        {
            return Some(format!(
                "local binding.json genesisHash ({}) disagrees with server genesisHash ({})",
                hex::encode(legacy_gid),
                hex::encode(server_gid)
            ));
        }

        let existing_rt = {
            let guard = self.workspaces.lock().await;
            guard
                .get(workspace_id)
                .map(|e| std::sync::Arc::clone(&e.runtime))
        };
        if let Some(rt) = existing_rt
            && let Some(scope) = rt.scope().await
            && scope.group_id != server_gid
        {
            return Some(format!(
                "loaded runtime genesisHash ({}) disagrees with server genesisHash ({})",
                hex::encode(scope.group_id),
                hex::encode(server_gid)
            ));
        }

        None
    }

    async fn discover_workspace_candidate(
        &self,
        e2ee_ctrl: &dyn E2eeControlPort,
        account_id: &str,
        item: &E2eeDiscoveredWorkspace,
        verify_describe: bool,
    ) -> Result<Value, String> {
        if item.content_mode != "e2ee"
            || item.content_mode_version != 1
            || item.crypto_org_id != item.genesis_hash
        {
            return Err(
                "server encrypted workspace listing has invalid descriptor fields".to_string(),
            );
        }
        let server_gid = decode_hex_32(&item.genesis_hash, "genesisHash").map_err(|_| {
            "server encrypted workspace listing has invalid genesisHash".to_string()
        })?;

        if let Some(reason) = self
            .check_local_candidate_conflict(account_id, &item.workspace_id, server_gid)
            .await
        {
            return Err(reason);
        }

        if verify_describe {
            match e2ee_ctrl
                .describe_workspace_admission(&item.workspace_id)
                .await
            {
                Ok(E2eeWorkspaceAdmissionDescriptor::Encrypted {
                    genesis_hash,
                    crypto_org_id,
                    activation,
                    ..
                }) => {
                    if genesis_hash != item.genesis_hash
                        || crypto_org_id != item.genesis_hash
                        || activation != "control-only"
                    {
                        return Err(
                            "e2eeWorkspaces:describe contradicts encrypted directory listing"
                                .to_string(),
                        );
                    }
                }
                Ok(
                    E2eeWorkspaceAdmissionDescriptor::Plaintext { .. }
                    | E2eeWorkspaceAdmissionDescriptor::LegacyUnclassified { .. },
                ) => {
                    return Err(
                        "e2eeWorkspaces:describe does not report encrypted mode".to_string()
                    );
                }
                Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {}
                Err(err) => return Err(err.message),
            }
        }

        let has_local_pin = matches!(
            self.pinned_mode(&item.workspace_id),
            Some(WorkspaceSecurityMode::Encrypted { .. })
        );
        let has_local_binding = has_local_pin
            || self
                .read_local_binding_genesis(account_id, &item.workspace_id)
                .is_some();

        Ok(json!({
            "workspaceId": item.workspace_id.0,
            "name": item.name,
            "slug": item.slug,
            "role": item.role,
            "contentMode": item.content_mode,
            "contentModeVersion": item.content_mode_version,
            "cryptoOrgId": item.crypto_org_id,
            "genesisHash": item.genesis_hash,
            "membershipId": item.membership_id,
            "hasLocalBinding": has_local_binding,
            "trusted": false,
            "admitted": false,
            "readable": false,
            "executable": false,
        }))
    }

    /// Discovers authenticated encrypted workspace candidates (`pair_discover_workspaces`) via
    /// `e2eeMembers:workspaces` and optional `e2eeWorkspaces:describe` cross-checks.
    ///
    /// Returned candidates remain strictly untrusted, unpinned, unreadable, and non-executable
    /// until an explicit pairing approval and full ledger verification succeed.
    pub(super) async fn handle_pair_discover_workspaces(
        &self,
        payload: &Value,
    ) -> PortResult<Value> {
        let gate = std::sync::Arc::clone(&*self.session_gate.read());
        let op_ticket = gate.begin_encrypted_op(true, false).await?;
        let account_id = self.resolve_authenticated_account(&op_ticket).await?;
        let e2ee_ctrl = self
            .control_backend
            .e2ee_control()
            .ok_or_else(|| PortError::capability_unavailable("e2ee_workspace_discovery"))?;
        let filter_ws = optional_str(payload, "workspaceId").map(|s| WorkspaceId(s.to_string()));
        let verify_describe = payload
            .get("verifyDescribe")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let listed = e2ee_ctrl.list_e2ee_workspaces().await?;
        gate.finish_encrypted_op(&op_ticket, true).await?;

        let mut workspaces = Vec::new();
        let mut conflicts = Vec::new();

        for item in listed {
            if filter_ws.as_ref().is_some_and(|w| *w != item.workspace_id) {
                continue;
            }
            match self
                .discover_workspace_candidate(e2ee_ctrl, &account_id, &item, verify_describe)
                .await
            {
                Ok(candidate) => workspaces.push(candidate),
                Err(reason) => conflicts.push(json!({
                    "workspaceId": item.workspace_id.0,
                    "reason": reason,
                })),
            }
        }
        gate.finish_encrypted_op(&op_ticket, true).await?;

        Ok(json!({
            "workspaces": workspaces,
            "conflicts": conflicts,
        }))
    }

    async fn verify_describe_with_control(
        &self,
        e2ee_ctrl: &dyn E2eeControlPort,
        workspace_id: &WorkspaceId,
        known_gid: Option<GroupId>,
        legacy_gid: Option<GroupId>,
    ) -> PortResult<Option<GroupId>> {
        match e2ee_ctrl.describe_workspace_admission(workspace_id).await {
            Ok(E2eeWorkspaceAdmissionDescriptor::Encrypted {
                genesis_hash,
                crypto_org_id,
                activation,
                ..
            }) => {
                if crypto_org_id != genesis_hash || activation != "control-only" {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2eeWorkspaces:describe returned unsupported encrypted descriptor",
                    ));
                }
                let desc_gid = decode_hex_32(&genesis_hash, "describe.genesisHash")?;
                if known_gid.is_some_and(|existing| existing != desc_gid)
                    || legacy_gid.is_some_and(|local| local != desc_gid)
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "server genesisHash from e2eeWorkspaces:describe conflicts with local or input record",
                    ));
                }
                Ok(Some(desc_gid))
            }
            Ok(
                E2eeWorkspaceAdmissionDescriptor::Plaintext { .. }
                | E2eeWorkspaceAdmissionDescriptor::LegacyUnclassified { .. },
            ) => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' is not encrypted according to e2eeWorkspaces:describe",
                    workspace_id.0
                ),
            )),
            Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => Ok(known_gid),
            Err(err) => Err(err),
        }
    }

    async fn resolve_pairing_binding_from_control(
        &self,
        workspace_id: &WorkspaceId,
        mut known_gid: Option<GroupId>,
        legacy_gid: Option<GroupId>,
        mut member_id: Option<MembershipId>,
    ) -> PortResult<(GroupId, MembershipId)> {
        let Some(e2ee_ctrl) = self.control_backend.e2ee_control() else {
            return match known_gid {
                None => Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "genesisHash is required when initiating pairing on an unpinned workspace",
                )),
                Some(_) => Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "payload.memberId (32-hex) is required for pair_initiate",
                )),
            };
        };

        known_gid = self
            .verify_describe_with_control(e2ee_ctrl, workspace_id, known_gid, legacy_gid)
            .await?;

        match e2ee_ctrl.list_e2ee_workspaces().await {
            Ok(entries) => {
                let entry = entries
                    .into_iter()
                    .find(|item| &item.workspace_id == workspace_id)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::NotFound,
                            format!(
                                "workspace '{}' not found in authenticated E2EE workspace directory",
                                workspace_id.0
                            ),
                        )
                    })?;
                if entry.content_mode != "e2ee"
                    || entry.content_mode_version != 1
                    || entry.crypto_org_id != entry.genesis_hash
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2eeMembers:workspaces returned invalid encrypted descriptor",
                    ));
                }
                let list_gid =
                    decode_hex_32(&entry.genesis_hash, "e2eeMembers:workspaces.genesisHash")?;
                if known_gid.is_some_and(|existing| existing != list_gid)
                    || legacy_gid.is_some_and(|local| local != list_gid)
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "workspace genesisHash mismatch between e2eeMembers:workspaces, describe, and local state",
                    ));
                }
                known_gid = Some(list_gid);
                match (member_id, entry.membership_id.as_deref()) {
                    (Some(explicit), Some(srv_raw)) => {
                        let srv_member = decode_hex_16(srv_raw, "membershipId")?;
                        if explicit != srv_member {
                            return Err(PortError::new(
                                PortErrorKind::Forbidden,
                                "payload.memberId conflicts with authenticated account workspace binding",
                            ));
                        }
                        member_id = Some(explicit);
                    }
                    (Some(explicit), None) => {
                        member_id = Some(explicit);
                    }
                    (None, Some(srv_raw)) => {
                        member_id = Some(decode_hex_16(srv_raw, "membershipId")?);
                    }
                    (None, None) => {
                        return Err(PortError::new(
                            PortErrorKind::NotFound,
                            format!(
                                "authenticated workspace directory entry for '{}' is missing account membershipId",
                                workspace_id.0
                            ),
                        ));
                    }
                }
            }
            Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {
                if known_gid.is_none() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "genesisHash is required when initiating pairing on an unpinned workspace",
                    ));
                }
                if member_id.is_none() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "payload.memberId (32-hex) is required for pair_initiate",
                    ));
                }
            }
            Err(err) => return Err(err),
        }

        let resolved_gid = known_gid.ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "genesisHash is required when initiating pairing on an unpinned workspace",
            )
        })?;
        let resolved_member_id = member_id.ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "payload.memberId (32-hex) is required for pair_initiate",
            )
        })?;
        Ok((resolved_gid, resolved_member_id))
    }

    pub(super) async fn handle_pair_initiate(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let gate = std::sync::Arc::clone(&*self.session_gate.read());
        let op_ticket = gate.begin_encrypted_op(true, false).await?;
        let account = self.resolve_authenticated_account(&op_ticket).await?;
        let pinned_gid = match self.pinned_mode(workspace_id) {
            Some(WorkspaceSecurityMode::Plaintext) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "cannot initiate E2EE pairing on workspace pinned as plaintext",
                ));
            }
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                Some(decode_hex_32(&genesis_hash, "genesis_hash")?)
            }
            Some(WorkspaceSecurityMode::Unknown) | None => None,
        };
        let legacy_gid = self.read_local_binding_genesis(&account, workspace_id);
        let payload_gid = optional_str(payload, "genesisHash")
            .map(|raw| decode_hex_32(raw, "genesisHash"))
            .transpose()?;

        if let (Some(pinned), Some(explicit)) = (pinned_gid, payload_gid)
            && pinned != explicit
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "payload.genesisHash conflicts with locally pinned genesisHash",
            ));
        }
        if let Some(local) = legacy_gid
            && (pinned_gid.is_some_and(|p| p != local) || payload_gid.is_some_and(|p| p != local))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "genesisHash conflicts with local binding.json",
            ));
        }

        let gid = pinned_gid.or(payload_gid);
        let mut member_id = optional_str(payload, "memberId")
            .map(|raw| decode_hex_16(raw, "memberId"))
            .transpose()?;

        // Inspect any already-loaded runtime passively without inserting one before server
        // admission/binding verification completes.
        let existing_rt = {
            let guard = self.workspaces.lock().await;
            guard
                .get(workspace_id)
                .map(|e| std::sync::Arc::clone(&e.runtime))
        };
        if let Some(rt) = existing_rt
            && let Some(scope) = rt.scope().await
        {
            if gid.is_some_and(|expected| expected != scope.group_id)
                || legacy_gid.is_some_and(|local| local != scope.group_id)
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "loaded runtime group ({}) conflicts with local or input genesisHash",
                        hex::encode(scope.group_id)
                    ),
                ));
            }
            if member_id.is_none() {
                member_id = rt.member_id().await;
            }
        }

        let (gid, member_id) = match (gid, member_id) {
            (Some(known_gid), Some(known_member_id)) => {
                if pinned_gid.is_none()
                    && let Some(e2ee_ctrl) = self.control_backend.e2ee_control()
                {
                    let verified_gid = self
                        .verify_describe_with_control(
                            e2ee_ctrl,
                            workspace_id,
                            Some(known_gid),
                            legacy_gid,
                        )
                        .await?
                        .unwrap_or(known_gid);
                    (verified_gid, known_member_id)
                } else {
                    (known_gid, known_member_id)
                }
            }
            (partial_gid, partial_member_id) => {
                self.resolve_pairing_binding_from_control(
                    workspace_id,
                    partial_gid,
                    legacy_gid,
                    partial_member_id,
                )
                .await?
            }
        };

        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(gid))
            .await?;
        let runtime_gid = rt.scope().await.map(|scope| scope.group_id);
        if runtime_gid != Some(gid) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "runtime group ({}) conflicts with verified pairing genesis ({})",
                    runtime_gid.map_or_else(|| "none".to_string(), hex::encode),
                    hex::encode(gid)
                ),
            ));
        }
        let device_name = optional_str(payload, "deviceName").unwrap_or("lody-client");
        let ttl_ms = payload
            .get("ttlMs")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_PAIRING_TTL_MS);

        let init_res = rt
            .initiate_pairing(&account, device_name, member_id, ttl_ms)
            .await;
        gate.finish_encrypted_op(&op_ticket, true).await?;
        let session = init_res.map_err(|e| self.handle_runtime_err(workspace_id, e))?;

        let response = json!({
            "workspaceId": workspace_id.0,
            "genesisHash": hex::encode(gid),
            "account": account,
            "memberId": hex::encode(member_id),
            "channelId": session.channel_id.clone(),
            "lookupId": session.channel_id.clone(),
            "pairingCode": session.pairing_code.clone(),
            "formattedCode": session.formatted_code.clone(),
            "deviceId": hex::encode(session.device_id),
            "keyBundle": {
                "controlPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.control_public_key()),
                "signingPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.signing_public_key()),
                "encryptionPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.encryption_public_key()),
                "transportPublicKeyB64": BASE64_STANDARD.encode(session.key_bundle.transport_public_key()),
            },
        });

        {
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.pending_pairing = Some(PendingPairingEntry {
                    session,
                    member_id,
                    genesis: gid,
                });
            }
        }
        self.emit_state(E2eeState::PinRejected {
            workspace_id: workspace_id.clone(),
            reason: format!(
                "{E2EE_REASON_PAIRING}{}",
                response["channelId"].as_str().unwrap_or("")
            ),
        });
        let state = self.refresh_and_emit_status(workspace_id).await?;
        let mut out = response;
        if let Some(obj) = out.as_object_mut() {
            obj.insert("state".to_string(), state);
        }
        Ok(out)
    }

    pub(super) async fn handle_pair_approve(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let pairing_code = require_str(payload, "pairingCode")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let approved_dev = rt
            .approve_pairing(pairing_code)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "approvedDeviceId": hex::encode(approved_dev),
            "state": state,
        }))
    }

    pub(super) async fn handle_pair_complete(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let gate = Arc::clone(&*self.session_gate.read());
        let op_ticket = gate.begin_encrypted_op(true, true).await?;
        let pending = {
            let mut guard = self.workspaces.lock().await;
            let entry = guard.get_mut(workspace_id).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "no active pair_initiate session for workspace",
                )
            })?;
            entry.pending_pairing.take().ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Conflict,
                    "no pending pairing session; call pair_initiate first",
                )
            })?
        };

        let user_id = parse_user_id_or_default(payload)?;
        let member_id = if let Some(raw) = optional_str(payload, "memberId") {
            decode_hex_16(raw, "memberId")?
        } else {
            pending.member_id
        };

        let rt = self
            .resolve_runtime_for_command(workspace_id, Some(pending.genesis))
            .await?;
        let complete_res =
            Box::pin(rt.complete_pairing(&pending.session, user_id, member_id)).await;
        if let Err(fence_err) = gate.finish_encrypted_op(&op_ticket, true).await {
            drop(pending);
            return Err(fence_err);
        }
        match complete_res {
            Ok(snap) => {
                let genesis_hash = hex::encode(snap.genesis);
                self.verify_and_pin_mode(
                    workspace_id,
                    &WorkspaceSecurityMode::Encrypted {
                        genesis_hash: genesis_hash.clone(),
                    },
                )?;
                self.mark_workspace_unlocked(workspace_id, true).await;
                let state = self.refresh_and_emit_status(workspace_id).await?;
                let device_id = rt.device_id().await.map(hex::encode);
                Ok(json!({
                    "workspaceId": workspace_id.0,
                    "genesisHash": genesis_hash,
                    "deviceId": device_id,
                    "memberId": hex::encode(member_id),
                    "epoch": snap.epoch,
                    "state": state,
                }))
            }
            Err(err) => {
                if !matches!(err, RuntimeError::PendingWipe { .. }) {
                    let mut guard = self.workspaces.lock().await;
                    if let Some(entry) = guard.get_mut(workspace_id)
                        && entry.pending_pairing.is_none()
                    {
                        entry.pending_pairing = Some(pending);
                    }
                }
                Err(self.finish_runtime_err(workspace_id, err).await)
            }
        }
    }

    /// Lists open pending account-pairing requests awaiting approval (`pair_list_pending`).
    pub(super) async fn handle_pair_list_pending(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Value> {
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let pending = rt
            .list_pending_pairings()
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "pending": pending,
            "state": state,
        }))
    }

    /// Withdraws an initiator's open pairing request on timeout/close (`pair_withdraw`).
    pub(super) async fn handle_pair_withdraw(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let explicit_lookup = optional_str(payload, "lookupId")
            .or_else(|| optional_str(payload, "channelId"))
            .map(ToOwned::to_owned);
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;

        let (lookup_id, reply) = if let Some(id) = explicit_lookup {
            let reply = rt
                .withdraw_pairing_by_lookup_id(&id)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id)
                && entry
                    .pending_pairing
                    .as_ref()
                    .is_some_and(|p| p.session.channel_id == id)
            {
                entry.pending_pairing = None;
            }
            (id, reply)
        } else {
            let pending = {
                let guard = self.workspaces.lock().await;
                guard
                    .get(workspace_id)
                    .and_then(|entry| entry.pending_pairing.as_ref().map(|p| p.session.clone()))
            }
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    "pair_withdraw requires payload.lookupId/channelId or an active pending pairing session",
                )
            })?;
            let id = pending.channel_id.clone();
            let reply = rt
                .withdraw_pairing(&pending)
                .await
                .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
            let mut guard = self.workspaces.lock().await;
            if let Some(entry) = guard.get_mut(workspace_id) {
                entry.pending_pairing = None;
            }
            (id, reply)
        };

        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "lookupId": lookup_id,
            "status": reply.status,
            "state": state,
        }))
    }

    /// Declines a pending account-pairing request on the approving device (`pair_decline`).
    pub(super) async fn handle_pair_decline(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let request_id = require_str(payload, "requestId")?;
        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let reply = rt
            .decline_pairing(request_id)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "requestId": request_id,
            "status": reply.status,
            "state": state,
        }))
    }

    pub(super) async fn handle_invite_member(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let mode = match optional_str(payload, "mode") {
            Some("email") => MemberOfferMode::Email,
            Some("link") | None => MemberOfferMode::Link,
            Some(other) => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported invite_member mode '{other}'"),
                ));
            }
        };
        let token = if let Some(hex_str) = optional_str(payload, "tokenHex") {
            decode_hex_32(hex_str, "tokenHex")?
        } else {
            let mut buf = [0u8; 32];
            getrandom::fill(&mut buf)
                .map_err(|e| PortError::new(PortErrorKind::Internal, format!("CSPRNG: {e}")))?;
            buf
        };
        let expires_at = payload
            .get("expiresAtMs")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| {
                let ttl = payload
                    .get("ttlMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(DEFAULT_OFFER_TTL_MS);
                self.clock.now_epoch_ms().as_u64().saturating_add(ttl)
            });

        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let (body, sig) = rt
            .create_member_offer(mode, token, expires_at)
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let body_bytes = body
            .encode()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "genesisHash": hex::encode(body.genesis_hash),
            "endorserDeviceId": hex::encode(body.endorser_device_id),
            "mode": match body.mode {
                MemberOfferMode::Email => "email",
                MemberOfferMode::Link => "link",
            },
            "tokenHex": hex::encode(body.token),
            "expiresAtMs": body.expires_at,
            "checkpointPosition": body.checkpoint_position,
            "checkpointHash": hex::encode(body.checkpoint_hash),
            "offerCborB64": BASE64_STANDARD.encode(body_bytes),
            "signatureB64": BASE64_STANDARD.encode(sig),
            "state": state,
        }))
    }

    pub(super) async fn handle_admit_member(
        &self,
        workspace_id: &WorkspaceId,
        payload: &Value,
    ) -> PortResult<Value> {
        let membership_id = parse_optional_membership_id(payload, "membershipId")?;
        let user_id = parse_user_id_or_default(payload)?;
        let request_id: RequestId = parse_optional_membership_id(payload, "requestId")?;
        let key_bundle = parse_key_bundle(payload)?;
        let evidence_b64 = require_str(payload, "evidenceCborB64")?;
        let evidence_cbor = BASE64_STANDARD.decode(evidence_b64).map_err(|e| {
            PortError::new(PortErrorKind::InvalidInput, format!("evidenceCborB64: {e}"))
        })?;
        let expires_at = payload.get("expiresAt").and_then(Value::as_u64);

        let rt = self.resolve_runtime_for_command(workspace_id, None).await?;
        let rec_hash = rt
            .admit_member(
                membership_id,
                user_id,
                request_id,
                key_bundle,
                &evidence_cbor,
                expires_at,
            )
            .await
            .map_err(|e| self.handle_runtime_err(workspace_id, e))?;
        let state = self.refresh_and_emit_status(workspace_id).await?;
        Ok(json!({
            "workspaceId": workspace_id.0,
            "membershipId": hex::encode(membership_id),
            "userId": hex::encode(user_id),
            "recordHash": hex::encode(rec_hash),
            "state": state,
        }))
    }
}
