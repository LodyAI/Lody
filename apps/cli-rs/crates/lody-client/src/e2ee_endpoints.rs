use lody_core::e2ee::machine_pairing::RemoteMachineOfferV2;
use lody_mobile_projection::E2eeAutoPairState;
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee::{RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto};
use serde_json::{Value, json};
use zeroize::Zeroizing;

/// Convex HTTP RPC verb bound to each [`E2eeConvexEndpoint`] variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConvexMethodKind {
    Query,
    Mutation,
    Action,
}

impl ConvexMethodKind {
    /// Returns the wire method segment (`"query"`, `"mutation"`, or `"action"`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Query => "query",
            Self::Mutation => "mutation",
            Self::Action => "action",
        }
    }
}

/// Strongly-typed catalog of all mobile E2EE Convex endpoints.
///
/// Binds Convex HTTP verb ([`ConvexMethodKind`]), function path, workspace scope,
/// and typed request payload in one enum so `query`/`mutation`/`action` drift
/// is impossible at compile time.
pub enum E2eeConvexEndpoint {
    E2eeWorkspacesDescribe {
        workspace_id: String,
    },
    E2eeWorkspacesCreate {
        account_id: String,
        name: String,
        slug: String,
        request_id: String,
        genesis_record_hex: String,
        device_credential_hash: String,
        developer_mode: bool,
    },
    E2eeWorkspacesAppendRecord {
        workspace_id: String,
        request_id: String,
        record_hex: String,
        credential_hash: Option<String>,
        machine_pairing_session_id: Option<String>,
        evidence_hex: Option<String>,
    },
    E2eeWorkspacesHistory {
        workspace_id: String,
        from_index: u64,
        limit: Option<u64>,
    },
    E2eeWorkspacesHistoryAudit {
        workspace_id: String,
        credential: Option<Zeroizing<String>>,
        checkpoint_length: u64,
        checkpoint_head_hash: String,
        cursor: Option<String>,
    },
    E2eeWorkspacesDeleteWorkspace {
        workspace_id: String,
    },
    PrivateRead {
        workspace_id: String,
        credential: Zeroizing<String>,
        args: Value,
    },
    PrivatePut {
        workspace_id: String,
        credential: Zeroizing<String>,
        args: Value,
    },
    PrivateDirectory {
        workspace_id: String,
        credential: Zeroizing<String>,
        args: Value,
    },
    PrivatePolicy {
        workspace_id: String,
        credential: Zeroizing<String>,
        args: Value,
    },
    PrivateChange {
        workspace_id: String,
        credential: Zeroizing<String>,
        args: Value,
    },
    PrivateRelease {
        workspace_id: String,
        credential: Zeroizing<String>,
        args: Value,
    },
    E2eeContentStreamsToken {
        workspace_id: String,
        credential: Zeroizing<String>,
        rejected_token: Option<String>,
        rpc_only: Option<bool>,
    },
    E2eeMachinePairingBegin {
        workspace_id: String,
        credential: Zeroizing<String>,
        offer: Box<RemoteMachineOfferV2>,
    },
    E2eeMachinePairingInspect {
        workspace_id: String,
        credential: Zeroizing<String>,
        pairing_session_id: String,
    },
    E2eeMachinePairingCancel {
        workspace_id: String,
        credential: Zeroizing<String>,
        pairing_session_id: String,
    },
    E2eeMachinePairingAuthorizeExisting {
        workspace_id: String,
        credential: Zeroizing<String>,
        pairing_session_id: String,
    },
    E2eeAutomaticPairingExchangeAnnounce {
        workspace_id: String,
        genesis_hash: String,
        device_name: String,
    },
    E2eeAutomaticPairingExchangeRespond {
        workspace_id: Option<String>,
        id: String,
        terminal: E2eeAutoPairState,
    },
    E2eeAutomaticPairingPending {
        workspace_id: Option<String>,
    },
    E2eeAutomaticPairingRead {
        workspace_id: Option<String>,
        id: String,
    },
    E2eeAccountPairingPending,
    E2eeMembersWorkspaces,
    E2eeMembersClaim {
        workspace_id: String,
        request_id: String,
    },
    E2eeMembersCreateInvitation {
        workspace_id: String,
        credential: Zeroizing<String>,
        offer: Value,
        email: Option<String>,
    },
    E2eeMembersSubmit {
        workspace_id: String,
        token: String,
        key_package_hex: String,
        request_mac: Option<String>,
    },
    E2eeMembersPreview {
        workspace_id: Option<String>,
        token: String,
    },
    E2eeMembersPending {
        workspace_id: String,
        credential: Zeroizing<String>,
    },
    E2eeMembersReject {
        workspace_id: String,
        credential: Zeroizing<String>,
        request_id: String,
    },
    E2eeMembersRead {
        workspace_id: String,
        credential: Zeroizing<String>,
        request_id: String,
    },
    E2eeMembersRevoke {
        workspace_id: String,
        credential: Zeroizing<String>,
        token: String,
    },
    E2eeMembersRetire {
        workspace_id: String,
        token: Option<String>,
        key_package_hex: Option<String>,
        /// Explicitly cancels a request that is still pending.
        cancel_pending: bool,
    },
    E2eeEpochStagingReadGroup {
        workspace_id: String,
        credential: Zeroizing<String>,
        key: loro_e2ee::EpochStagedGroupKeyDto,
    },
    E2eeMailboxPut {
        workspace_id: String,
        credential: Zeroizing<String>,
        id: String,
        frame_hex: String,
        include_receipt: bool,
    },
    E2eeMailboxRead {
        workspace_id: String,
        credential: Zeroizing<String>,
        id: String,
    },
    E2eeMailboxFetch {
        workspace_id: String,
        credential: Zeroizing<String>,
        epoch: u32,
        cursor: Option<String>,
        limit: u32,
    },
    E2eeMailboxBatchStatus {
        workspace_id: String,
        credential: Zeroizing<String>,
        epoch: u32,
    },
    /// Per-slot status query matching `packages/cloud-api/src/e2ee-device.ts` (`e2eeMailbox:batchStatus`).
    E2eeMailboxSlotStatuses {
        workspace_id: String,
        credential: Zeroizing<String>,
        slots: Vec<Value>,
    },
    E2eeMachineSharingReadHead {
        workspace_id: String,
        credential: Zeroizing<String>,
        genesis_hash: String,
        machine_id: String,
        owner_membership_id: String,
        generation: String,
        include_version: Option<bool>,
    },
    E2eeMachineSharingReadVersion {
        workspace_id: String,
        credential: Zeroizing<String>,
        genesis_hash: String,
        machine_id: String,
        owner_membership_id: String,
        generation: String,
        revision: i64,
    },
    E2eeMachineSharingCommit {
        workspace_id: String,
        credential: Zeroizing<String>,
        genesis_hash: String,
        machine_id: String,
        owner_membership_id: String,
        generation: String,
        expected_head: Option<Value>,
        revision: u64,
        previous_digest: Option<String>,
        request_id: String,
        frame_hex: String,
    },
    E2eeRecoveryVaultReadEntry {
        vault_id: String,
        entry_id: String,
    },
    E2eeRecoveryVaultReadIndex {
        vault_id: String,
    },
    E2eeRecoveryVaultPutImmutable {
        vault_id: String,
        entry: RecoveryVaultCiphertextDto,
    },
    E2eeRecoveryVaultCompareAndSwapIndex {
        vault_id: String,
        expected: Option<RecoveryVaultIndexVersionDto>,
        next: RecoveryVaultCiphertextDto,
        referenced_entry_ids: Vec<String>,
    },
    E2eeRecoveryVaultHasAccountVault,
    E2eeRecoveryVaultReplacementState,
    AccountSecurityEventsList {
        cursor: Option<String>,
        limit: Option<i64>,
    },
    E2eeRecoveryVaultReserveReplacementVault {
        vault_id: String,
    },
    E2eeRecoveryVaultFinishReplacement {
        old_vault_id: String,
        new_vault_id: String,
    },
    E2eeRecoveryVaultAbandonReplacement {
        vault_id: String,
    },
    E2eeRecoveryVaultDeleteUnreferenced {
        vault_id: String,
        entry_id: String,
        expected_index: RecoveryVaultIndexVersionDto,
    },
}

impl std::fmt::Debug for E2eeConvexEndpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("E2eeConvexEndpoint")
            .field("kind", &self.kind())
            .field("path", &self.path())
            .field("workspace_id", &self.workspace_id())
            .finish()
    }
}

impl E2eeConvexEndpoint {
    /// Returns the statically-bound Convex HTTP verb for this endpoint.
    pub const fn kind(&self) -> ConvexMethodKind {
        match self {
            Self::PrivateRead { .. } => ConvexMethodKind::Query,
            Self::PrivatePut { .. } => ConvexMethodKind::Mutation,
            Self::PrivateDirectory { .. } => ConvexMethodKind::Query,
            Self::PrivatePolicy { .. } => ConvexMethodKind::Query,
            Self::PrivateChange { .. } => ConvexMethodKind::Mutation,
            Self::PrivateRelease { .. } => ConvexMethodKind::Mutation,
            Self::E2eeWorkspacesDescribe { .. }
            | Self::E2eeMachinePairingInspect { .. }
            | Self::E2eeAutomaticPairingPending { .. }
            | Self::E2eeAutomaticPairingRead { .. }
            | Self::E2eeAccountPairingPending
            | Self::E2eeMembersWorkspaces
            | Self::E2eeMembersClaim { .. }
            | Self::E2eeMembersPreview { .. }
            | Self::E2eeMembersPending { .. }
            | Self::E2eeMembersRead { .. }
            | Self::E2eeMailboxRead { .. }
            | Self::E2eeEpochStagingReadGroup { .. }
            | Self::E2eeMailboxFetch { .. }
            | Self::E2eeMailboxBatchStatus { .. }
            | Self::E2eeMailboxSlotStatuses { .. }
            | Self::E2eeRecoveryVaultReadEntry { .. }
            | Self::E2eeRecoveryVaultReadIndex { .. }
            | Self::E2eeRecoveryVaultHasAccountVault
            | Self::E2eeRecoveryVaultReplacementState
            | Self::AccountSecurityEventsList { .. } => ConvexMethodKind::Query,

            Self::E2eeMachinePairingBegin { .. }
            | Self::E2eeMachinePairingCancel { .. }
            | Self::E2eeMachinePairingAuthorizeExisting { .. }
            | Self::E2eeAutomaticPairingExchangeAnnounce { .. }
            | Self::E2eeAutomaticPairingExchangeRespond { .. }
            | Self::E2eeMembersCreateInvitation { .. }
            | Self::E2eeMembersSubmit { .. }
            | Self::E2eeMembersReject { .. }
            | Self::E2eeMembersRevoke { .. }
            | Self::E2eeMembersRetire { .. }
            | Self::E2eeMailboxPut { .. }
            | Self::E2eeRecoveryVaultPutImmutable { .. }
            | Self::E2eeRecoveryVaultCompareAndSwapIndex { .. }
            | Self::E2eeRecoveryVaultReserveReplacementVault { .. }
            | Self::E2eeRecoveryVaultFinishReplacement { .. }
            | Self::E2eeRecoveryVaultAbandonReplacement { .. }
            | Self::E2eeRecoveryVaultDeleteUnreferenced { .. } => ConvexMethodKind::Mutation,

            Self::E2eeWorkspacesCreate { .. }
            | Self::E2eeWorkspacesAppendRecord { .. }
            | Self::E2eeWorkspacesHistory { .. }
            | Self::E2eeWorkspacesHistoryAudit { .. }
            | Self::E2eeWorkspacesDeleteWorkspace { .. }
            | Self::E2eeContentStreamsToken { .. }
            | Self::E2eeMachineSharingReadHead { .. }
            | Self::E2eeMachineSharingReadVersion { .. }
            | Self::E2eeMachineSharingCommit { .. } => ConvexMethodKind::Action,
        }
    }

    /// Returns the Convex function path (`module:fn`).
    pub const fn path(&self) -> &'static str {
        match self {
            Self::E2eeWorkspacesDescribe { .. } => "e2eeWorkspaces:describe",
            Self::E2eeWorkspacesCreate { .. } => "e2eeWorkspaces:create",
            Self::E2eeWorkspacesAppendRecord { .. } => "e2eeWorkspaces:appendRecord",
            Self::E2eeWorkspacesHistory { .. } | Self::E2eeWorkspacesHistoryAudit { .. } => {
                "e2eeWorkspaces:history"
            }
            Self::E2eeWorkspacesDeleteWorkspace { .. } => "e2eeWorkspaces:deleteWorkspace",
            Self::PrivateRead { .. } => "e2eePrivateKeys:read",
            Self::PrivatePut { .. } => "e2eePrivateKeys:put",
            Self::PrivateDirectory { .. } => "e2eePrivateKeys:directory",
            Self::PrivatePolicy { .. } => "e2eePrivateKeys:policy",
            Self::PrivateChange { .. } => "e2eePrivateKeys:change",
            Self::PrivateRelease { .. } => "e2eePrivateKeys:release",
            Self::E2eeContentStreamsToken { .. } => "e2eeContent:contentStreamsToken",
            Self::E2eeMachinePairingBegin { .. } => "e2eeMachinePairing:begin",
            Self::E2eeMachinePairingInspect { .. } => "e2eeMachinePairing:inspect",
            Self::E2eeMachinePairingCancel { .. } => "e2eeMachinePairing:cancel",
            Self::E2eeMachinePairingAuthorizeExisting { .. } => {
                "e2eeMachinePairing:authorizeExisting"
            }
            Self::E2eeAutomaticPairingExchangeAnnounce { .. }
            | Self::E2eeAutomaticPairingExchangeRespond { .. } => "e2eeAutomaticPairing:exchange",
            Self::E2eeAutomaticPairingPending { .. } => "e2eeAutomaticPairing:pending",
            Self::E2eeAutomaticPairingRead { .. } => "e2eeAutomaticPairing:read",
            Self::E2eeAccountPairingPending => "e2eeAccountPairing:pending",
            Self::E2eeMembersWorkspaces => "e2eeMembers:workspaces",
            Self::E2eeMembersClaim { .. } => "e2eeMembers:claim",
            Self::E2eeMembersCreateInvitation { .. } => "e2eeMembers:createInvitation",
            Self::E2eeMembersSubmit { .. } => "e2eeMembers:submit",
            Self::E2eeMembersPreview { .. } => "e2eeMembers:preview",
            Self::E2eeMembersPending { .. } => "e2eeMembers:pending",
            Self::E2eeMembersReject { .. } => "e2eeMembers:reject",
            Self::E2eeMembersRead { .. } => "e2eeMembers:read",
            Self::E2eeMembersRevoke { .. } => "e2eeMembers:revoke",
            Self::E2eeMembersRetire { .. } => "e2eeMembers:retire",
            Self::E2eeEpochStagingReadGroup { .. } => "e2eeEpochStaging:readGroup",
            Self::E2eeMailboxPut { .. } => "e2eeMailbox:put",
            Self::E2eeMailboxRead { .. } => "e2eeMailbox:read",
            Self::E2eeMailboxFetch { .. } => "e2eeMailbox:fetch",
            Self::E2eeMailboxBatchStatus { .. } | Self::E2eeMailboxSlotStatuses { .. } => {
                "e2eeMailbox:batchStatus"
            }
            Self::E2eeMachineSharingReadHead { .. } => "e2eeMachineSharing:readHead",
            Self::E2eeMachineSharingReadVersion { .. } => "e2eeMachineSharing:readVersion",
            Self::E2eeMachineSharingCommit { .. } => "e2eeMachineSharing:commit",
            Self::E2eeRecoveryVaultReadEntry { .. } => "e2eeRecoveryVault:readEntry",
            Self::E2eeRecoveryVaultReadIndex { .. } => "e2eeRecoveryVault:readIndex",
            Self::E2eeRecoveryVaultPutImmutable { .. } => "e2eeRecoveryVault:putImmutable",
            Self::E2eeRecoveryVaultCompareAndSwapIndex { .. } => {
                "e2eeRecoveryVault:compareAndSwapIndex"
            }
            Self::E2eeRecoveryVaultHasAccountVault => "e2eeRecoveryVault:hasAccountVault",
            Self::E2eeRecoveryVaultReplacementState => "e2eeRecoveryVault:replacementState",
            Self::AccountSecurityEventsList { .. } => "accountSecurityEvents:list",
            Self::E2eeRecoveryVaultReserveReplacementVault { .. } => {
                "e2eeRecoveryVault:reserveReplacementVault"
            }
            Self::E2eeRecoveryVaultFinishReplacement { .. } => {
                "e2eeRecoveryVault:finishReplacement"
            }
            Self::E2eeRecoveryVaultAbandonReplacement { .. } => {
                "e2eeRecoveryVault:abandonReplacement"
            }
            Self::E2eeRecoveryVaultDeleteUnreferenced { .. } => {
                "e2eeRecoveryVault:deleteUnreferenced"
            }
        }
    }

    /// Returns the workspace scope if this endpoint targets a single workspace.
    pub fn workspace_id(&self) -> Option<&str> {
        match self {
            Self::E2eeWorkspacesDescribe { workspace_id }
            | Self::E2eeWorkspacesAppendRecord { workspace_id, .. }
            | Self::E2eeWorkspacesHistory { workspace_id, .. }
            | Self::E2eeWorkspacesHistoryAudit { workspace_id, .. }
            | Self::E2eeWorkspacesDeleteWorkspace { workspace_id }
            | Self::PrivateRead { workspace_id, .. }
            | Self::PrivatePut { workspace_id, .. }
            | Self::PrivateDirectory { workspace_id, .. }
            | Self::PrivatePolicy { workspace_id, .. }
            | Self::PrivateChange { workspace_id, .. }
            | Self::PrivateRelease { workspace_id, .. }
            | Self::E2eeContentStreamsToken { workspace_id, .. }
            | Self::E2eeMachinePairingBegin { workspace_id, .. }
            | Self::E2eeMachinePairingInspect { workspace_id, .. }
            | Self::E2eeMachinePairingCancel { workspace_id, .. }
            | Self::E2eeMachinePairingAuthorizeExisting { workspace_id, .. }
            | Self::E2eeAutomaticPairingExchangeAnnounce { workspace_id, .. }
            | Self::E2eeMembersClaim { workspace_id, .. }
            | Self::E2eeMembersCreateInvitation { workspace_id, .. }
            | Self::E2eeMembersSubmit { workspace_id, .. }
            | Self::E2eeMembersPending { workspace_id, .. }
            | Self::E2eeMembersReject { workspace_id, .. }
            | Self::E2eeMembersRead { workspace_id, .. }
            | Self::E2eeMembersRevoke { workspace_id, .. }
            | Self::E2eeMembersRetire { workspace_id, .. }
            | Self::E2eeEpochStagingReadGroup { workspace_id, .. }
            | Self::E2eeMailboxPut { workspace_id, .. }
            | Self::E2eeMailboxRead { workspace_id, .. }
            | Self::E2eeMailboxFetch { workspace_id, .. }
            | Self::E2eeMailboxBatchStatus { workspace_id, .. }
            | Self::E2eeMailboxSlotStatuses { workspace_id, .. }
            | Self::E2eeMachineSharingReadHead { workspace_id, .. }
            | Self::E2eeMachineSharingReadVersion { workspace_id, .. }
            | Self::E2eeMachineSharingCommit { workspace_id, .. } => Some(workspace_id.as_str()),

            Self::E2eeAutomaticPairingExchangeRespond { workspace_id, .. }
            | Self::E2eeAutomaticPairingPending { workspace_id }
            | Self::E2eeAutomaticPairingRead { workspace_id, .. }
            | Self::E2eeMembersPreview { workspace_id, .. } => workspace_id.as_deref(),

            Self::E2eeWorkspacesCreate { .. }
            | Self::E2eeAccountPairingPending
            | Self::E2eeMembersWorkspaces
            | Self::E2eeRecoveryVaultReadEntry { .. }
            | Self::E2eeRecoveryVaultReadIndex { .. }
            | Self::E2eeRecoveryVaultPutImmutable { .. }
            | Self::E2eeRecoveryVaultCompareAndSwapIndex { .. }
            | Self::E2eeRecoveryVaultHasAccountVault
            | Self::E2eeRecoveryVaultReplacementState
            | Self::AccountSecurityEventsList { .. }
            | Self::E2eeRecoveryVaultReserveReplacementVault { .. }
            | Self::E2eeRecoveryVaultFinishReplacement { .. }
            | Self::E2eeRecoveryVaultAbandonReplacement { .. }
            | Self::E2eeRecoveryVaultDeleteUnreferenced { .. } => None,
        }
    }

    /// Encodes the strongly-typed arguments into a JSON object for Convex RPC dispatch.
    pub fn into_args(self) -> PortResult<Value> {
        let val = match self {
            Self::E2eeWorkspacesDescribe { workspace_id } => json!({ "workspaceId": workspace_id }),
            Self::E2eeWorkspacesCreate {
                account_id,
                name,
                slug,
                request_id,
                genesis_record_hex,
                device_credential_hash,
                developer_mode,
            } => json!({
                "accountId": account_id,
                "name": name,
                "slug": slug,
                "requestId": request_id,
                "genesisRecordHex": genesis_record_hex,
                "deviceCredentialHash": device_credential_hash,
                "developerMode": developer_mode,
            }),
            Self::E2eeWorkspacesAppendRecord {
                workspace_id,
                request_id,
                record_hex,
                credential_hash,
                machine_pairing_session_id,
                evidence_hex,
            } => {
                let mut args = json!({
                    "workspaceId": workspace_id,
                    "requestId": request_id,
                    "recordHex": record_hex,
                });
                if let Some(obj) = args.as_object_mut() {
                    if let Some(ch) = credential_hash {
                        obj.insert("credentialHash".to_string(), Value::String(ch));
                    }
                    if let Some(sid) = machine_pairing_session_id {
                        obj.insert("machinePairingSessionId".to_string(), Value::String(sid));
                    }
                    if let Some(ev) = evidence_hex {
                        obj.insert("evidenceHex".to_string(), Value::String(ev));
                    }
                }
                args
            }
            Self::E2eeWorkspacesHistory {
                workspace_id,
                from_index,
                limit,
            } => {
                let mut args = json!({
                    "workspaceId": workspace_id,
                    "fromIndex": from_index,
                });
                if let Some(lim) = limit
                    && let Some(obj) = args.as_object_mut()
                {
                    obj.insert("limit".to_string(), json!(lim));
                }
                args
            }
            Self::E2eeWorkspacesHistoryAudit {
                workspace_id,
                credential,
                checkpoint_length,
                checkpoint_head_hash,
                cursor,
            } => {
                let mut args = json!({
                    "workspaceId": workspace_id,
                    "checkpoint": {
                        "length": checkpoint_length,
                        "headHash": checkpoint_head_hash,
                    },
                });
                if let Some(obj) = args.as_object_mut() {
                    if let Some(cred) = credential {
                        obj.insert("credential".to_string(), json!(cred.as_str()));
                    }
                    if let Some(cur) = cursor {
                        obj.insert("cursor".to_string(), json!(cur));
                    }
                }
                args
            }
            Self::E2eeWorkspacesDeleteWorkspace { workspace_id } => {
                json!({ "workspaceId": workspace_id })
            }
            Self::PrivateRead {
                workspace_id,
                credential,
                mut args,
            }
            | Self::PrivatePut {
                workspace_id,
                credential,
                mut args,
            }
            | Self::PrivateDirectory {
                workspace_id,
                credential,
                mut args,
            }
            | Self::PrivatePolicy {
                workspace_id,
                credential,
                mut args,
            }
            | Self::PrivateChange {
                workspace_id,
                credential,
                mut args,
            }
            | Self::PrivateRelease {
                workspace_id,
                credential,
                mut args,
            } => {
                crate::util::json_set(&mut args, "workspaceId", json!(workspace_id))?;
                crate::util::json_set(&mut args, "credential", json!(credential.as_str()))?;
                args
            }
            Self::E2eeContentStreamsToken {
                workspace_id,
                credential,
                rejected_token,
                rpc_only,
            } => {
                let mut map = serde_json::Map::new();
                map.insert("workspaceId".to_string(), json!(workspace_id));
                map.insert("credential".to_string(), json!(credential.as_str()));
                if let Some(rej) = rejected_token
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    map.insert("rejectedToken".to_string(), json!(rej));
                }
                if rpc_only == Some(true) {
                    map.insert("rpcOnly".to_string(), json!(true));
                }
                Value::Object(map)
            }
            Self::E2eeMachinePairingBegin {
                workspace_id,
                credential,
                offer,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "offer": offer,
            }),
            Self::E2eeMachinePairingInspect {
                workspace_id,
                credential,
                pairing_session_id,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "pairingSessionId": pairing_session_id,
            }),
            Self::E2eeMachinePairingCancel {
                workspace_id,
                credential,
                pairing_session_id,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "pairingSessionId": pairing_session_id,
            }),
            Self::E2eeMachinePairingAuthorizeExisting {
                workspace_id,
                credential,
                pairing_session_id,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "pairingSessionId": pairing_session_id,
            }),
            Self::E2eeAutomaticPairingExchangeAnnounce {
                workspace_id,
                genesis_hash,
                device_name,
            } => json!({
                "operation": "announce",
                "workspaceId": workspace_id,
                "genesisHash": genesis_hash,
                "deviceName": device_name,
            }),
            Self::E2eeAutomaticPairingExchangeRespond {
                workspace_id: _,
                id,
                terminal,
            } => json!({
                "operation": "respond",
                "id": id,
                "terminal": terminal,
            }),
            Self::E2eeAutomaticPairingPending { .. } => json!({}),
            Self::E2eeAutomaticPairingRead {
                workspace_id: _,
                id,
            } => json!({ "id": id }),
            Self::E2eeAccountPairingPending | Self::E2eeMembersWorkspaces => json!({}),
            Self::E2eeMembersClaim {
                workspace_id,
                request_id,
            } => json!({
                "workspaceId": workspace_id,
                "requestId": request_id,
            }),
            Self::E2eeMembersCreateInvitation {
                workspace_id,
                credential,
                offer,
                email,
            } => {
                let mut args = json!({
                    "workspaceId": workspace_id,
                    "credential": credential.as_str(),
                    "offer": offer,
                });
                if let Some(email) = email
                    && let Some(obj) = args.as_object_mut()
                {
                    obj.insert("email".to_string(), Value::String(email));
                }
                args
            }
            Self::E2eeMembersSubmit {
                workspace_id: _,
                token,
                key_package_hex,
                request_mac,
            } => {
                let mut args = json!({
                    "token": token,
                    "keyPackageHex": key_package_hex,
                });
                if let Some(mac) = request_mac
                    && let Some(obj) = args.as_object_mut()
                {
                    obj.insert("requestMac".to_string(), Value::String(mac));
                }
                args
            }
            Self::E2eeMembersPreview {
                workspace_id: _,
                token,
            } => json!({ "token": token }),
            Self::E2eeMembersPending {
                workspace_id,
                credential,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
            }),
            Self::E2eeMembersReject {
                workspace_id,
                credential,
                request_id,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "requestId": request_id,
            }),
            Self::E2eeMembersRead {
                workspace_id,
                credential,
                request_id,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "requestId": request_id,
            }),
            Self::E2eeMembersRevoke {
                workspace_id,
                credential,
                token,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "token": token,
            }),
            Self::E2eeMembersRetire {
                workspace_id: _,
                token,
                key_package_hex,
                cancel_pending,
            } => {
                let mut args = json!({
                    "token": token,
                    "keyPackageHex": key_package_hex,
                });
                if cancel_pending && let Some(obj) = args.as_object_mut() {
                    obj.insert("cancelPending".to_string(), Value::Bool(true));
                }
                args
            }
            Self::E2eeEpochStagingReadGroup {
                workspace_id,
                credential,
                key,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "key": key,
            }),
            Self::E2eeMailboxPut {
                workspace_id,
                credential,
                id,
                frame_hex,
                include_receipt,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "id": id,
                "frameHex": frame_hex,
                "includeReceipt": include_receipt,
            }),
            Self::E2eeMailboxRead {
                workspace_id,
                credential,
                id,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "id": id,
            }),
            Self::E2eeMailboxFetch {
                workspace_id,
                credential,
                epoch,
                cursor,
                limit,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "epoch": epoch,
                "cursor": cursor,
                "limit": limit,
            }),
            Self::E2eeMailboxBatchStatus {
                workspace_id,
                credential,
                epoch,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "epoch": epoch,
            }),
            Self::E2eeMailboxSlotStatuses {
                workspace_id,
                credential,
                slots,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "slots": slots,
            }),
            Self::E2eeMachineSharingReadHead {
                workspace_id,
                credential,
                genesis_hash,
                machine_id,
                owner_membership_id,
                generation,
                include_version,
            } => {
                let mut args = json!({
                    "workspaceId": workspace_id,
                    "credential": credential.as_str(),
                    "genesisHash": genesis_hash,
                    "machineId": machine_id,
                    "ownerMembershipId": owner_membership_id,
                    "generation": generation,
                });
                if let Some(iv) = include_version
                    && let Some(obj) = args.as_object_mut()
                {
                    obj.insert("includeVersion".to_string(), Value::Bool(iv));
                }
                args
            }
            Self::E2eeMachineSharingReadVersion {
                workspace_id,
                credential,
                genesis_hash,
                machine_id,
                owner_membership_id,
                generation,
                revision,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "genesisHash": genesis_hash,
                "machineId": machine_id,
                "ownerMembershipId": owner_membership_id,
                "generation": generation,
                "revision": revision,
            }),
            Self::E2eeMachineSharingCommit {
                workspace_id,
                credential,
                genesis_hash,
                machine_id,
                owner_membership_id,
                generation,
                expected_head,
                revision,
                previous_digest,
                request_id,
                frame_hex,
            } => json!({
                "workspaceId": workspace_id,
                "credential": credential.as_str(),
                "genesisHash": genesis_hash,
                "machineId": machine_id,
                "ownerMembershipId": owner_membership_id,
                "generation": generation,
                "expectedHead": expected_head,
                "revision": revision,
                "previousDigest": previous_digest,
                "requestId": request_id,
                "frameHex": frame_hex,
            }),
            Self::E2eeRecoveryVaultReadEntry { vault_id, entry_id } => json!({
                "vaultId": vault_id,
                "entryId": entry_id,
            }),
            Self::E2eeRecoveryVaultReadIndex { vault_id } => json!({ "vaultId": vault_id }),
            Self::E2eeRecoveryVaultPutImmutable { vault_id, entry } => {
                serde_json::to_value(json!({
                    "vaultId": vault_id,
                    "entry": entry,
                }))
                .map_err(|e| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("encode recovery vault entry args: {e}"),
                    )
                })?
            }
            Self::E2eeRecoveryVaultCompareAndSwapIndex {
                vault_id,
                expected,
                next,
                referenced_entry_ids,
            } => json!({
                "vaultId": vault_id,
                "expected": expected,
                "next": next,
                "referencedEntryIds": referenced_entry_ids,
            }),
            Self::E2eeRecoveryVaultHasAccountVault | Self::E2eeRecoveryVaultReplacementState => {
                json!({})
            }
            Self::AccountSecurityEventsList { cursor, limit } => json!({
                "cursor": cursor,
                "limit": limit,
            }),
            Self::E2eeRecoveryVaultReserveReplacementVault { vault_id }
            | Self::E2eeRecoveryVaultAbandonReplacement { vault_id } => {
                json!({ "vaultId": vault_id })
            }
            Self::E2eeRecoveryVaultFinishReplacement {
                old_vault_id,
                new_vault_id,
            } => json!({
                "oldVaultId": old_vault_id,
                "newVaultId": new_vault_id,
            }),
            Self::E2eeRecoveryVaultDeleteUnreferenced {
                vault_id,
                entry_id,
                expected_index,
            } => json!({
                "vaultId": vault_id,
                "entryId": entry_id,
                "expectedIndex": expected_index,
            }),
        };
        Ok(val)
    }
}
