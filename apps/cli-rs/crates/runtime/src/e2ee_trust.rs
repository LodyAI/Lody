//! Live, fail-closed E2EE trust and machine execution-intent signing ports.

use crate::e2ee_gateway::{
    E2eeLedgerDeviceRecord, E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState,
};
use async_trait::async_trait;
use lody_core::e2ee::EXECUTION_INTENT_MAX_LEDGER_POSITION;
pub use lody_core::e2ee::account_id::{
    account_id_from_ledger_user_id, ledger_user_id_from_account_id,
};
use lody_core::e2ee::ledger_authority::LedgerAuthority;
use lody_core::{
    ExecutionIntentSubject, ExecutionIntentV2, IntentKind, MachineSharingReadHeadReply,
    MachineSharingScope, MachineSharingV4,
};
use lody_ports::{
    MachineId, MachineSignTurnRequest, MachineSignedTurnIntent, PortError, PortErrorKind,
    PortResult, UserId, WorkspaceId,
};
use loro_e2ee_core::protocol::ledger::{
    DeviceKind, DeviceStatus, LedgerStateSnapshot, LedgerView, Role,
};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use zeroize::Zeroizing;

const MEMBER_DERIVATION_LIMIT: usize = 20;

/// Lifecycle state that prevents trust reads, key access, and intent signing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifiedWorkspaceLifecycle {
    /// The current verified ledger and local device are usable.
    Ready,
    /// The verified history contains an unsupported capability or protocol halt.
    UpgradeRequired,
    /// An identity-scoped wipe has been recorded but not completed.
    PendingWipe,
    /// The local device or its membership was revoked.
    Revoked,
    /// Local custody is locked and cannot provide authenticated state.
    Locked,
}

/// A fresh verified ledger view read from the workspace's live E2EE runtime.
#[derive(Clone)]
pub struct VerifiedLedgerSnapshot {
    /// The authenticated current ledger. Its `LedgerView` must be rebuilt or advanced by
    /// the source from verified originals, never from a remote hint alone.
    pub ledger: LedgerView,
    /// Current local admission/wipe state from the same workspace runtime.
    pub lifecycle: VerifiedWorkspaceLifecycle,
}

/// Supplies a fresh verified ledger and safety state for every trust operation.
#[async_trait]
pub trait VerifiedLedgerSnapshotSource: Send + Sync {
    /// Reads the current verified snapshot, or `None` when the workspace is not admitted.
    fn read_verified_snapshot(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<VerifiedLedgerSnapshot>>;

    /// The record of latest ledger reads that limits how old remote authority may be.
    fn ledger_authority(&self) -> Arc<LedgerAuthority>;

    /// Reads the latest ledger from the server and records the outcome in
    /// [`Self::ledger_authority`].
    async fn read_latest_ledger(&self, workspace_id: &WorkspaceId);
}

/// Supplies locally protected secrets only after live ledger trust has been checked.
pub trait MachineKeyProvider: Send + Sync {
    /// Reads the daemon's `rpc-secret` seed for the admitted local machine device.
    fn rpc_secret_seed(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
        key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>>;

    /// Reads a workspace content key for the requested epoch.
    fn workspace_epoch_key(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
        epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>>;

    /// Reads the local device's raw P-384 private scalar for intent signing.
    fn p384_private_scalar(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<Zeroizing<[u8; 48]>>>;
}

/// Narrow control-plane reader for signed `MachineSharingV4` heads and versions.
#[async_trait]
pub trait MachineSharingReadPort: Send + Sync {
    /// Reads the current signed policy head for a validated machine scope.
    async fn read_machine_sharing_head(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply>;

    /// Reads one signed policy revision for a validated machine scope.
    async fn read_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingV4>;

    /// Returns the controller's latest authenticated server wall-clock epoch ms, if observed.
    fn authenticated_wall_clock_ms(&self) -> Option<u64> {
        None
    }

    /// Performs one authenticated ledger sync for `workspace_id`, matching TS `refreshLedger`.
    async fn refresh_workspace_ledger(&self, _workspace_id: &WorkspaceId) -> PortResult<()> {
        Ok(())
    }
}

/// Live production implementation of [`E2eeWorkspaceTrustPort`].
///
/// This object caches no ledger snapshot or secret. Every operation rereads the
/// verified workspace runtime, then fetches any required secret or sharing record.
pub struct LedgerE2eeWorkspaceTrust {
    local_machine_id: MachineId,
    snapshots: Arc<dyn VerifiedLedgerSnapshotSource>,
    keys: Arc<dyn MachineKeyProvider>,
    machine_sharing_reader: RwLock<Option<Arc<dyn MachineSharingReadPort>>>,
}

impl LedgerE2eeWorkspaceTrust {
    /// Creates the trust adapter over live verified-ledger and machine-key ports.
    pub fn new(
        local_machine_id: MachineId,
        snapshots: Arc<dyn VerifiedLedgerSnapshotSource>,
        keys: Arc<dyn MachineKeyProvider>,
        machine_sharing_reader: Option<Arc<dyn MachineSharingReadPort>>,
    ) -> Self {
        Self {
            local_machine_id,
            snapshots,
            keys,
            machine_sharing_reader: RwLock::new(machine_sharing_reader),
        }
    }

    /// Returns the machine identity this adapter is bound to.
    pub fn local_machine_id(&self) -> &MachineId {
        &self.local_machine_id
    }

    /// Replaces the control-plane reader used for policy heads and versions.
    pub fn set_machine_sharing_reader(&self, reader: Option<Arc<dyn MachineSharingReadPort>>) {
        *self.machine_sharing_reader.write() = reader;
    }

    fn current_context(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<CurrentMachineContext>> {
        let Some(verified) = self.snapshots.read_verified_snapshot(workspace_id)? else {
            return Ok(None);
        };
        ensure_lifecycle(verified.lifecycle)?;
        let snapshot = verified.ledger.inspect_state();
        if snapshot.genesis != verified.ledger.genesis() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_ledger_snapshot_invalid: ledger and inspected genesis differ",
            ));
        }
        let owner = snapshot.members.get(&snapshot.owner).ok_or_else(|| {
            PortError::new(
                PortErrorKind::Conflict,
                "e2ee_ledger_snapshot_invalid: owner membership is missing",
            )
        })?;
        if owner.role != Role::Owner {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_ledger_snapshot_invalid: owner membership is not an owner",
            ));
        }

        let mut local_device = None;
        for device in snapshot.devices.values() {
            if device.kind == DeviceKind::Machine
                && device.machine_id.as_deref() == Some(self.local_machine_id.0.as_str())
                && snapshot.members.contains_key(&device.membership_id)
                && local_device
                    .replace((device.device_id, device.membership_id))
                    .is_some()
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_ledger_snapshot_invalid: multiple active devices match the local machine",
                ));
            }
        }
        let Some((local_device_id, machine_membership_id)) = local_device else {
            return Err(PortError::auth_revoked(format!(
                "e2ee_device_revoked: local machine '{}' is not active in the verified ledger",
                self.local_machine_id.0
            )));
        };
        let generation = verified
            .ledger
            .historical_device(&local_device_id)
            .and_then(|record| record.generation_id)
            .unwrap_or(local_device_id);

        Ok(Some(CurrentMachineContext {
            ledger: verified.ledger,
            snapshot,
            local_device_id,
            machine_membership_id,
            generation: hex::encode(generation),
        }))
    }

    fn require_context(&self, workspace_id: &WorkspaceId) -> PortResult<CurrentMachineContext> {
        self.current_context(workspace_id)?.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unauthorized,
                "e2ee_workspace_unavailable: no verified ledger is admitted",
            )
        })
    }

    fn validate_sharing_scope(&self, scope: &MachineSharingScope) -> PortResult<()> {
        scope.validate()?;
        if scope.machine_id != self.local_machine_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_machine_sharing_scope_invalid: scope names another machine",
            ));
        }
        let context = self.require_context(&scope.workspace_id)?;
        if hex::encode(context.ledger.genesis()) != scope.genesis_hash
            || hex::encode(context.machine_membership_id) != scope.owner_membership_id
            || context.generation != scope.generation
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_machine_sharing_scope_stale: workspace, owner, or device generation changed",
            ));
        }
        Ok(())
    }

    fn sharing_reader(&self) -> PortResult<Arc<dyn MachineSharingReadPort>> {
        self.machine_sharing_reader.read().clone().ok_or_else(|| {
            PortError::capability_unavailable("e2eeMachineSharing: policy reader is not connected")
        })
    }

    fn p384_signing_material(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(
        CurrentMachineContext,
        E2eeLedgerDeviceRecord,
        Zeroizing<[u8; 48]>,
    )> {
        let context = self.require_context(workspace_id)?;
        let device = resolve_device_from_context(&context, &context.local_device_id)?;
        if device.revoked || device.is_recovery {
            return Err(PortError::auth_revoked(
                "e2ee_device_revoked: local signing device is not an active machine device",
            ));
        }
        let scalar = self
            .keys
            .p384_private_scalar(workspace_id, &context.local_device_id)?
            .ok_or_else(|| PortError::machine_signing_unavailable("e2ee_machine_key_locked"))?;
        Ok((context, device, scalar))
    }
}

#[derive(Clone)]
struct CurrentMachineContext {
    ledger: LedgerView,
    snapshot: LedgerStateSnapshot,
    local_device_id: [u8; 32],
    /// The member who admitted this machine, and so owns it whoever owns the workspace.
    machine_membership_id: [u8; 16],
    generation: String,
}

#[async_trait]
impl E2eeWorkspaceTrustPort for LedgerE2eeWorkspaceTrust {
    fn workspace_trust(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<E2eeWorkspaceTrustState>> {
        let Some(context) = self.current_context(workspace_id)? else {
            return Ok(None);
        };
        Ok(Some(E2eeWorkspaceTrustState {
            workspace_id: workspace_id.clone(),
            genesis: context.ledger.genesis(),
            owner_membership_id: hex::encode(context.machine_membership_id),
            generation: context.generation,
            protocol_profile: *context.ledger.profile(),
        }))
    }

    fn resolve_device(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<E2eeLedgerDeviceRecord>> {
        let Some(context) = self.current_context(workspace_id)? else {
            return Ok(None);
        };
        if context.ledger.classify_device(device_id) == DeviceStatus::Unknown {
            return Ok(None);
        }
        resolve_device_from_context(&context, device_id).map(Some)
    }

    fn private_author(&self, ws: &WorkspaceId, id: &str, device: &[u8; 32]) -> PortResult<bool> {
        let Some(ctx) = self.current_context(ws)? else {
            return Ok(false);
        };
        let Ok(scope) =
            lody_core::e2ee::private_session::PairScope::parse(ctx.ledger.genesis(), id)
        else {
            return Ok(false);
        };
        Ok(self.local_machine_device_id(ws)? == Some(scope.machine)
            && ctx
                .ledger
                .active_device(device)
                .is_some_and(|d| d.kind == DeviceKind::Personal && d.membership_id == scope.member))
    }
    fn resolve_device_transport_key_hex(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<Option<String>> {
        let Some(context) = self.current_context(workspace_id)? else {
            return Ok(None);
        };
        Ok(context
            .ledger
            .active_device(device_id)
            .map(|dev| hex::encode(dev.key_bundle.transport_public_key())))
    }

    fn verify_ledger_position(
        &self,
        workspace_id: &WorkspaceId,
        ledger_position: u64,
        ledger_head: &[u8; 32],
    ) -> PortResult<bool> {
        Ok(
            self.classify_ledger_claim(workspace_id, ledger_position, ledger_head)?
                != crate::e2ee_gateway::E2eeLedgerClaimStatus::Conflict,
        )
    }

    fn classify_ledger_claim(
        &self,
        workspace_id: &WorkspaceId,
        ledger_position: u64,
        ledger_head: &[u8; 32],
    ) -> PortResult<crate::e2ee_gateway::E2eeLedgerClaimStatus> {
        if ledger_position > EXECUTION_INTENT_MAX_LEDGER_POSITION {
            return Ok(crate::e2ee_gateway::E2eeLedgerClaimStatus::Conflict);
        }
        let Some(context) = self.current_context(workspace_id)? else {
            return Ok(crate::e2ee_gateway::E2eeLedgerClaimStatus::Conflict);
        };
        let classification = context
            .ledger
            .classify_ledger_claim(ledger_position, ledger_head);
        Ok(match classification {
            loro_e2ee_core::protocol::ledger::LedgerClaimClassification::Match { .. } => {
                crate::e2ee_gateway::E2eeLedgerClaimStatus::Match
            }
            loro_e2ee_core::protocol::ledger::LedgerClaimClassification::Unknown { .. } => {
                crate::e2ee_gateway::E2eeLedgerClaimStatus::Unknown
            }
            loro_e2ee_core::protocol::ledger::LedgerClaimClassification::Conflict { .. } => {
                crate::e2ee_gateway::E2eeLedgerClaimStatus::Conflict
            }
        })
    }

    fn local_machine_device_id(&self, workspace_id: &WorkspaceId) -> PortResult<Option<[u8; 32]>> {
        Ok(self
            .current_context(workspace_id)?
            .map(|context| context.local_device_id))
    }

    fn resolve_member_role(
        &self,
        workspace_id: &WorkspaceId,
        account_user_id: &str,
    ) -> PortResult<Option<String>> {
        let target_account = account_user_id.trim();
        if target_account.is_empty() {
            return Ok(None);
        }
        let Some(context) = self.current_context(workspace_id)? else {
            return Ok(None);
        };
        let mut matched: Option<&'static str> = None;
        for member in context.snapshot.members.values() {
            if account_id_from_ledger_user_id(&member.user_id).as_deref() == Some(target_account) {
                if matched.is_some() {
                    return Ok(None);
                }
                matched = Some(member.role.as_str());
            }
        }
        Ok(matched.map(ToOwned::to_owned))
    }

    fn rpc_secret_seed_for_key(
        &self,
        workspace_id: &WorkspaceId,
        key_id: &str,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        let Some(context) = self.current_context(workspace_id)? else {
            return Ok(None);
        };
        self.keys
            .rpc_secret_seed(workspace_id, &context.local_device_id, key_id)
    }

    fn workspace_epoch_key(
        &self,
        workspace_id: &WorkspaceId,
        epoch: u32,
    ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
        let Some(context) = self.current_context(workspace_id)? else {
            return Ok(None);
        };
        self.keys
            .workspace_epoch_key(workspace_id, &context.local_device_id, epoch)
    }

    fn rotation_required(&self, workspace_id: &WorkspaceId) -> PortResult<bool> {
        Ok(self
            .current_context(workspace_id)?
            .is_some_and(|context| context.snapshot.rotation_required))
    }

    async fn read_machine_sharing_head(
        &self,
        scope: &MachineSharingScope,
    ) -> PortResult<MachineSharingReadHeadReply> {
        self.validate_sharing_scope(scope)?;
        let reader = self.sharing_reader()?;
        let reply = reader.read_machine_sharing_head(scope).await?;
        self.validate_sharing_scope(scope)?;
        Ok(reply)
    }

    async fn read_machine_sharing_version(
        &self,
        scope: &MachineSharingScope,
        revision: u64,
    ) -> PortResult<MachineSharingV4> {
        self.validate_sharing_scope(scope)?;
        let reader = self.sharing_reader()?;
        let version = reader.read_machine_sharing_version(scope, revision).await?;
        self.validate_sharing_scope(scope)?;
        Ok(version)
    }

    fn authenticated_wall_clock_ms(&self) -> Option<u64> {
        self.sharing_reader()
            .ok()
            .and_then(|reader| reader.authenticated_wall_clock_ms())
    }

    async fn refresh_ledger(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let Ok(reader) = self.sharing_reader() else {
            return Ok(());
        };
        reader.refresh_workspace_ledger(workspace_id).await
    }

    fn is_device_guest(
        &self,
        workspace_id: &WorkspaceId,
        device_id: &[u8; 32],
    ) -> PortResult<bool> {
        let Some(context) = self.current_context(workspace_id)? else {
            return Ok(false);
        };
        let Some(device) = context.ledger.active_device(device_id) else {
            return Ok(false);
        };
        Ok(context
            .snapshot
            .members
            .get(&device.membership_id)
            .is_some_and(|member| member.role == Role::Guest))
    }

    fn sign_machine_input(
        &self,
        workspace_id: &WorkspaceId,
        target_machine_id: &MachineId,
        session_id: &str,
        user_turn_id: &str,
        content_digest: [u8; 32],
    ) -> PortResult<String> {
        let (context, device, scalar) = self.p384_signing_material(workspace_id)?;
        let subject = intent_subject(
            workspace_id,
            &context,
            IntentKind::MachineDerived,
            target_machine_id.0.clone(),
            session_id.to_owned(),
            user_turn_id.to_owned(),
            content_digest,
        );
        let signature = subject.sign_with_p384_scalar(&scalar)?;
        let record = ExecutionIntentV2::new(
            IntentKind::MachineDerived,
            context.local_device_id,
            subject.ledger_position,
            subject.ledger_head,
            signature,
        );
        record.verify(&device.signing_public_key, &subject)?;
        record.encode_base64url()
    }

    fn ledger_authority(&self) -> Option<Arc<LedgerAuthority>> {
        Some(self.snapshots.ledger_authority())
    }

    async fn read_latest_ledger(&self, workspace_id: &WorkspaceId) {
        self.snapshots.read_latest_ledger(workspace_id).await;
    }
}

/// Machine-side P-384 signer for `ExecutionIntentV2` machine inputs and schedule declarations.
pub struct MachineExecutionIntentAuthority {
    trust: Arc<LedgerE2eeWorkspaceTrust>,
}

/// Runtime-local contract matching the engine's execution-intent authority methods.
///
/// The runtime crate intentionally does not depend on the engine implementation crate;
/// the composition root can adapt this contract without reversing the crate boundary.
pub trait MachineExecutionIntentPort: Send + Sync {
    /// Signs a machine-authored turn input.
    fn sign_machine_turn_intent(
        &self,
        request: &MachineSignTurnRequest,
    ) -> PortResult<MachineSignedTurnIntent>;

    /// Signs a schedule definition authorization.
    fn sign_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        target_machine_id: &str,
        message_id: &str,
    ) -> PortResult<String>;

    /// Verifies a stored schedule authorization record.
    fn verify_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        stored_record: &Value,
    ) -> PortResult<bool>;
}

impl MachineExecutionIntentAuthority {
    /// Creates a signer that obtains keys and ledger positions from live trust ports.
    pub fn new(trust: Arc<LedgerE2eeWorkspaceTrust>) -> Self {
        Self { trust }
    }

    fn sign_subject(&self, subject: ExecutionIntentSubject) -> PortResult<ExecutionIntentV2> {
        let (context, device, scalar) = self
            .trust
            .p384_signing_material(&WorkspaceId(subject.workspace_id.clone()))?;
        if subject.genesis != context.ledger.genesis()
            || subject.ledger_position != context.ledger.position()
            || subject.ledger_head != context.ledger.head()
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "e2ee_intent_ledger_changed: signing must use the current verified ledger tip",
            ));
        }
        let signature = subject.sign_with_p384_scalar(&scalar)?;
        let record = ExecutionIntentV2::new(
            subject.kind,
            context.local_device_id,
            subject.ledger_position,
            subject.ledger_head,
            signature,
        );
        record.verify(&device.signing_public_key, &subject)?;
        Ok(record)
    }

    /// Signs a machine-authored turn and returns the complete canonical v2 record.
    pub fn sign_machine_turn_intent(
        &self,
        request: &MachineSignTurnRequest,
    ) -> PortResult<MachineSignedTurnIntent> {
        let context = self.trust.require_context(&request.workspace_id)?;
        if request.target_machine_id != self.trust.local_machine_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_machine_input_target_mismatch: machine input must target this daemon",
            ));
        }
        let fallback_input;
        let input_config = match request.input_config.as_ref() {
            Some(cfg) => cfg,
            None => {
                fallback_input = json!({
                    "prompt": request.prompt_text,
                    "agentConfigId": request.adapter_id,
                });
                &fallback_input
            }
        };
        let digest = crate::machine_input_intent::turn_execution_digest(
            input_config,
            request.derived_from.as_ref(),
            request.schedule_run.as_ref(),
        )?;
        let subject = intent_subject(
            &request.workspace_id,
            &context,
            IntentKind::MachineDerived,
            request.target_machine_id.0.clone(),
            request.session_id.0.clone(),
            request.turn_id.0.clone(),
            digest,
        );
        let record = self.sign_subject(subject)?;
        Ok(MachineSignedTurnIntent {
            signature_hex: record.encode_base64url()?,
            signer_device_id: hex::encode(record.signer_device_id),
        })
    }

    /// Signs the schedule's exact definition fingerprint for the current machine and ledger tip.
    pub fn sign_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        target_machine_id: &str,
        message_id: &str,
    ) -> PortResult<String> {
        let context = self.trust.require_context(workspace_id)?;
        let digest = decode_fingerprint(definition_fingerprint)?;
        let record = self.sign_subject(intent_subject(
            workspace_id,
            &context,
            IntentKind::ScheduleDeclaration,
            target_machine_id.to_string(),
            schedule_id.to_string(),
            message_id.to_string(),
            digest,
        ))?;
        record.encode_base64url()
    }

    /// Verifies a stored schedule declaration against its exact metadata and current verified ledger.
    pub fn verify_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        stored_record: &Value,
    ) -> PortResult<bool> {
        if stored_record.get("scheduleId").and_then(Value::as_str) != Some(schedule_id)
            || stored_record
                .get("definitionFingerprint")
                .and_then(Value::as_str)
                != Some(definition_fingerprint)
        {
            return Ok(false);
        }
        let Some(encoded) = stored_record.get("e2eeIntent").and_then(Value::as_str) else {
            return Ok(false);
        };
        let Some(target_machine_id) = stored_record.get("targetMachineId").and_then(Value::as_str)
        else {
            return Ok(false);
        };
        let Some(message_id) = stored_record.get("messageId").and_then(Value::as_str) else {
            return Ok(false);
        };
        let record = match ExecutionIntentV2::decode_base64url(encoded) {
            Ok(record) if record.kind == IntentKind::ScheduleDeclaration => record,
            Ok(_) => return Ok(false),
            Err(_) => return Ok(false),
        };
        let Some(device) = self
            .trust
            .resolve_device(workspace_id, &record.signer_device_id)?
        else {
            return Ok(false);
        };
        if device.revoked || device.is_recovery {
            return Ok(false);
        }
        if !self.trust.verify_ledger_position(
            workspace_id,
            record.ledger_position,
            &record.ledger_head,
        )? {
            return Ok(false);
        }
        let context = self.trust.require_context(workspace_id)?;
        let subject = intent_subject(
            workspace_id,
            &context,
            IntentKind::ScheduleDeclaration,
            target_machine_id.to_string(),
            schedule_id.to_string(),
            message_id.to_string(),
            decode_fingerprint(definition_fingerprint)?,
        );
        let subject = ExecutionIntentSubject {
            ledger_position: record.ledger_position,
            ledger_head: record.ledger_head,
            ..subject
        };
        Ok(record.verify(&device.signing_public_key, &subject).is_ok())
    }
}

impl MachineExecutionIntentPort for MachineExecutionIntentAuthority {
    fn sign_machine_turn_intent(
        &self,
        request: &MachineSignTurnRequest,
    ) -> PortResult<MachineSignedTurnIntent> {
        MachineExecutionIntentAuthority::sign_machine_turn_intent(self, request)
    }

    fn sign_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        target_machine_id: &str,
        message_id: &str,
    ) -> PortResult<String> {
        MachineExecutionIntentAuthority::sign_schedule_authorization(
            self,
            workspace_id,
            schedule_id,
            definition_fingerprint,
            target_machine_id,
            message_id,
        )
    }

    fn verify_schedule_authorization(
        &self,
        workspace_id: &WorkspaceId,
        schedule_id: &str,
        definition_fingerprint: &str,
        stored_record: &Value,
    ) -> PortResult<bool> {
        MachineExecutionIntentAuthority::verify_schedule_authorization(
            self,
            workspace_id,
            schedule_id,
            definition_fingerprint,
            stored_record,
        )
    }
}

fn intent_subject(
    workspace_id: &WorkspaceId,
    context: &CurrentMachineContext,
    kind: IntentKind,
    target_machine_id: String,
    scope: String,
    message_id: String,
    content_digest: [u8; 32],
) -> ExecutionIntentSubject {
    ExecutionIntentSubject {
        kind,
        genesis: context.ledger.genesis(),
        workspace_id: workspace_id.0.clone(),
        target_machine_id,
        scope,
        message_id,
        content_digest,
        ledger_position: context.ledger.position(),
        ledger_head: context.ledger.head(),
    }
}

fn decode_fingerprint(fingerprint: &str) -> PortResult<[u8; 32]> {
    let bytes = hex::decode(fingerprint).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_schedule_fingerprint_invalid: expected 64 lowercase hex characters",
        )
    })?;
    if bytes.len() != 32 || hex::encode(&bytes) != fingerprint {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_schedule_fingerprint_invalid: expected 64 lowercase hex characters",
        ));
    }
    let mut output = [0; 32];
    output.copy_from_slice(&bytes);
    Ok(output)
}

fn ensure_lifecycle(lifecycle: VerifiedWorkspaceLifecycle) -> PortResult<()> {
    match lifecycle {
        VerifiedWorkspaceLifecycle::Ready => Ok(()),
        VerifiedWorkspaceLifecycle::UpgradeRequired => Err(PortError::new(
            PortErrorKind::Unauthorized,
            "e2ee_upgrade_required: verified ledger requires a newer client",
        )),
        VerifiedWorkspaceLifecycle::PendingWipe => Err(PortError::auth_revoked(
            "e2ee_device_revoked: pending identity wipe must finish before access",
        )),
        VerifiedWorkspaceLifecycle::Revoked => Err(PortError::auth_revoked(
            "e2ee_device_revoked: local machine device was revoked",
        )),
        VerifiedWorkspaceLifecycle::Locked => Err(PortError::new(
            PortErrorKind::Unauthorized,
            "e2ee_workspace_locked: local machine custody is locked",
        )),
    }
}

fn resolve_device_from_context(
    context: &CurrentMachineContext,
    device_id: &[u8; 32],
) -> PortResult<E2eeLedgerDeviceRecord> {
    match context.ledger.classify_device(device_id) {
        DeviceStatus::Unknown => Err(PortError::new(
            PortErrorKind::NotFound,
            "e2ee_device_not_found: device is absent from verified ledger",
        )),
        DeviceStatus::Active => {
            let device = context.ledger.active_device(device_id).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "e2ee_ledger_invalid: active device is missing from current state",
                )
            })?;
            let member = context
                .snapshot
                .members
                .get(&device.membership_id)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "e2ee_ledger_invalid: active device membership is missing",
                    )
                })?;
            Ok(E2eeLedgerDeviceRecord {
                device_id: *device_id,
                membership_id: hex::encode(device.membership_id),
                user_id: UserId(
                    account_id_from_ledger_user_id(&member.user_id)
                        .unwrap_or_else(|| hex::encode(member.user_id)),
                ),
                is_owner: device.kind == DeviceKind::Personal
                    && device.membership_id == context.machine_membership_id
                    && member.role != Role::Guest,
                is_recovery: device.kind == DeviceKind::Recovery,
                revoked: false,
                signing_public_key: device.key_bundle.signing_public_key().to_vec(),
            })
        }
        DeviceStatus::Revoked | DeviceStatus::MemberRemoved => {
            let device = context.ledger.historical_device(device_id).ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "e2ee_ledger_invalid: retired device is missing from verified history",
                )
            })?;
            let member = context
                .snapshot
                .members
                .get(&device.membership_id)
                .map(|member| member.user_id)
                .or_else(|| {
                    context
                        .ledger
                        .tables()
                        .ok()?
                        .memberships
                        .into_iter()
                        .find(|member| member.membership_id == device.membership_id)
                        .map(|member| member.user_id)
                });
            Ok(E2eeLedgerDeviceRecord {
                device_id: *device_id,
                membership_id: hex::encode(device.membership_id),
                user_id: UserId(member.map_or_else(
                    || hex::encode(device.membership_id),
                    |user_id| {
                        account_id_from_ledger_user_id(&user_id)
                            .unwrap_or_else(|| hex::encode(user_id))
                    },
                )),
                is_owner: false,
                is_recovery: device.kind == DeviceKind::Recovery,
                revoked: true,
                signing_public_key: device.signing_public_key.clone(),
            })
        }
    }
}

/// Member or owner authority resolved from a verified human root input.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct HumanExecutionRoot {
    pub workspace_id: WorkspaceId,
    pub genesis: [u8; 32],
    pub session_id: String,
    pub turn_id: String,
    pub requester: UserId,
    pub target_machine_id: MachineId,
    pub owner: bool,
}

/// Durable quota bucket identity for one signed human root turn.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct MemberDerivationRootKey {
    pub workspace_id: WorkspaceId,
    pub genesis: [u8; 32],
    pub session_id: String,
    pub turn_id: String,
}

/// One active reservation against a shared member's twenty derived starts.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct MemberDerivationReservation {
    pub root: MemberDerivationRootKey,
    pub input_id: String,
    pub target_machine_id: MachineId,
}

/// Atomic storage contract for durable shared-member reservations.
pub trait MemberDerivationQuotaStorePort: Send + Sync {
    /// Atomically reserves all new IDs, reusing exact retries and enforcing `limit` per root.
    fn reserve_many(
        &self,
        reservations: &[MemberDerivationReservation],
        limit: usize,
    ) -> PortResult<()>;

    /// Releases a reservation that has not yet been consumed by an admitted execution.
    fn release(&self, reservation: &MemberDerivationReservation) -> PortResult<bool>;
}

/// In-memory reference implementation of [`MemberDerivationQuotaStorePort`].
#[derive(Default)]
pub struct InMemoryMemberDerivationQuotaStore {
    reservations: RwLock<BTreeMap<MemberDerivationRootKey, BTreeMap<String, MachineId>>>,
}

impl InMemoryMemberDerivationQuotaStore {
    /// Creates an empty reference store.
    pub fn new() -> Self {
        Self::default()
    }
}

impl MemberDerivationQuotaStorePort for InMemoryMemberDerivationQuotaStore {
    fn reserve_many(
        &self,
        reservations: &[MemberDerivationReservation],
        limit: usize,
    ) -> PortResult<()> {
        let mut guard = self.reservations.write();
        let mut next = guard.clone();
        for reservation in reservations {
            let bucket = next.entry(reservation.root.clone()).or_default();
            match bucket.get(&reservation.input_id) {
                Some(target) if target == &reservation.target_machine_id => continue,
                Some(_) => {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2ee_derivation_identity_conflict: an input ID is already reserved for another machine",
                    ));
                }
                None if bucket.len() >= limit => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!(
                            "e2ee_derivation_quota_exceeded: a shared member root is limited to {limit} active reservations"
                        ),
                    ));
                }
                None => {
                    bucket.insert(
                        reservation.input_id.clone(),
                        reservation.target_machine_id.clone(),
                    );
                }
            }
        }
        *guard = next;
        Ok(())
    }

    fn release(&self, reservation: &MemberDerivationReservation) -> PortResult<bool> {
        let mut guard = self.reservations.write();
        let Some(bucket) = guard.get_mut(&reservation.root) else {
            return Ok(false);
        };
        if bucket.get(&reservation.input_id) != Some(&reservation.target_machine_id) {
            return Ok(false);
        }
        bucket.remove(&reservation.input_id);
        if bucket.is_empty() {
            guard.remove(&reservation.root);
        }
        Ok(true)
    }
}

/// Inbox source row used to recover each distinct source Turn's signed human root.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ContinuationSourceTurn {
    pub session_id: String,
    pub turn_id: String,
}

/// Caller-supplied Inbox scope for continuation authorization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContinuationClaimInput {
    pub workspace_id: WorkspaceId,
    pub genesis: [u8; 32],
    pub continuation_id: String,
    pub requester: UserId,
    pub target_machine_id: MachineId,
    pub local_project_id: Option<String>,
    pub source_turns: Vec<ContinuationSourceTurn>,
}

/// Resolves signed source inputs to human roots and rechecks local project authority.
pub trait ContinuationProvenancePort: Send + Sync {
    /// Follows a source Turn and any signed `derivedFrom` chain to its human root.
    fn resolve_human_root(
        &self,
        workspace_id: &WorkspaceId,
        source: &ContinuationSourceTurn,
    ) -> PortResult<Option<HumanExecutionRoot>>;

    /// Rechecks the root's current rights and sharing policy for this local project.
    fn authorize_local_project(
        &self,
        root: &HumanExecutionRoot,
        local_project_id: Option<&str>,
    ) -> PortResult<bool>;
}

/// Shared-member derivation quota with atomic durable storage and Inbox provenance checks.
pub struct MemberDerivationQuota {
    local_machine_id: MachineId,
    store: Arc<dyn MemberDerivationQuotaStorePort>,
    provenance: Arc<dyn ContinuationProvenancePort>,
}

impl MemberDerivationQuota {
    /// Creates the quota controller over a caller-owned durable store and provenance gate.
    pub fn new(
        local_machine_id: MachineId,
        store: Arc<dyn MemberDerivationQuotaStorePort>,
        provenance: Arc<dyn ContinuationProvenancePort>,
    ) -> Self {
        Self {
            local_machine_id,
            store,
            provenance,
        }
    }

    /// Resolves a driving source turn to its verified human execution root through
    /// [`ContinuationProvenancePort`], returning `Ok(None)` when the turn is not human-rooted.
    pub(crate) fn resolve_human_root(
        &self,
        workspace_id: &WorkspaceId,
        source: &ContinuationSourceTurn,
    ) -> PortResult<Option<HumanExecutionRoot>> {
        self.provenance.resolve_human_root(workspace_id, source)
    }

    /// Resolves and verifies a caller-supplied `rootTurnId` through [`ContinuationProvenancePort`].
    ///
    /// Returns `Forbidden` if the turn cannot be resolved to a verified human execution root
    /// matching `workspace_id`, `genesis`, `requester`, and `local_machine_id`.
    pub fn resolve_verified_root(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        requester: &UserId,
        session_id: &str,
        turn_id: &str,
        local_project_id: Option<&str>,
    ) -> PortResult<HumanExecutionRoot> {
        let source = ContinuationSourceTurn {
            session_id: session_id.to_string(),
            turn_id: turn_id.to_string(),
        };
        let Some(root) = self.provenance.resolve_human_root(workspace_id, &source)? else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_derivation_root_unverified: caller-supplied rootTurnId is not a verified human execution root",
            ));
        };
        if root.workspace_id != *workspace_id
            || root.genesis != genesis
            || root.requester != *requester
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_derivation_root_mismatch: resolved human execution root does not match requester or workspace",
            ));
        }
        self.validate_root_target(&root, &self.local_machine_id)?;
        if !self
            .provenance
            .authorize_local_project(&root, local_project_id)?
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_derivation_project_denied: resolved root does not authorize the local project",
            ));
        }
        Ok(root)
    }

    /// Reserves one same-machine derived input; Owners remain unbounded.
    pub fn reserve(
        &self,
        root: &HumanExecutionRoot,
        input_id: impl Into<String>,
        target_machine_id: &MachineId,
    ) -> PortResult<Option<MemberDerivationReservation>> {
        self.validate_root_target(root, target_machine_id)?;
        if root.owner {
            return Ok(None);
        }
        let reservation = reservation_for(root, input_id.into(), target_machine_id.clone());
        self.store
            .reserve_many(std::slice::from_ref(&reservation), MEMBER_DERIVATION_LIMIT)?;
        Ok(Some(reservation))
    }

    /// Releases one unconsumed member reservation so the root can reuse that slot.
    pub fn release(&self, reservation: &MemberDerivationReservation) -> PortResult<bool> {
        self.store.release(reservation)
    }

    /// Authorizes an Inbox continuation through every distinct signed human root.
    ///
    /// It verifies requester identity and local project scope before reserving the
    /// continuation against each member root. Repeating the same continuation reuses
    /// each existing reservation; a mixed or unverifiable batch fails as a whole.
    pub fn claim_continuation(
        &self,
        input: &ContinuationClaimInput,
    ) -> PortResult<Vec<HumanExecutionRoot>> {
        if input.continuation_id.trim().is_empty() || input.source_turns.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "e2ee_continuation_invalid: continuation ID and source Turns are required",
            ));
        }
        let distinct_sources: BTreeSet<_> = input.source_turns.iter().cloned().collect();
        let mut roots = BTreeMap::<MemberDerivationRootKey, HumanExecutionRoot>::new();
        for source in distinct_sources {
            let Some(root) = self
                .provenance
                .resolve_human_root(&input.workspace_id, &source)?
            else {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "e2ee_continuation_pending_evidence: source Turn or signed human root is not yet readable",
                ));
            };
            if root.workspace_id != input.workspace_id
                || root.genesis != input.genesis
                || root.requester != input.requester
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_continuation_requester_mismatch: every source must resolve to this batch's human requester",
                ));
            }
            self.validate_root_target(&root, &input.target_machine_id)?;
            if !self
                .provenance
                .authorize_local_project(&root, input.local_project_id.as_deref())?
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_continuation_project_denied: source root no longer authorizes the local project",
                ));
            }
            roots.entry(root_key(&root)).or_insert(root);
        }

        let reservations: Vec<_> = roots
            .values()
            .filter(|root| !root.owner)
            .map(|root| {
                reservation_for(
                    root,
                    input.continuation_id.clone(),
                    input.target_machine_id.clone(),
                )
            })
            .collect();
        self.store
            .reserve_many(&reservations, MEMBER_DERIVATION_LIMIT)?;
        Ok(roots.into_values().collect())
    }

    fn validate_root_target(
        &self,
        root: &HumanExecutionRoot,
        target_machine_id: &MachineId,
    ) -> PortResult<()> {
        if !root.owner
            && (target_machine_id != &self.local_machine_id
                || root.target_machine_id != self.local_machine_id)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_derivation_cross_machine_unsupported: shared-member work stays on this machine",
            ));
        }
        if root.session_id.trim().is_empty() || root.turn_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_derivation_root_invalid: a human signed root Turn is required",
            ));
        }
        Ok(())
    }
}

fn root_key(root: &HumanExecutionRoot) -> MemberDerivationRootKey {
    MemberDerivationRootKey {
        workspace_id: root.workspace_id.clone(),
        genesis: root.genesis,
        session_id: root.session_id.clone(),
        turn_id: root.turn_id.clone(),
    }
}

fn reservation_for(
    root: &HumanExecutionRoot,
    input_id: String,
    target_machine_id: MachineId,
) -> MemberDerivationReservation {
    MemberDerivationReservation {
        root: root_key(root),
        input_id,
        target_machine_id,
    }
}
