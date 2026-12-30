//! Trusted-host manifest validation, generation rotation, and bounded receipt
//! tracking for isolated pilot workspace plugins (`specs/workspace-plugins.zh.md`).
//!
//! Only trusted test packages explicitly vetted by the host can activate here.
//! External packages, network access, implicit privilege widening, and blind
//! replay across swaps or revocations are rejected.

use alloc::{
    collections::{BTreeMap, BTreeSet},
    string::String,
    vec::Vec,
};

use lody_app_protocol::next::Error;

/// Host contract version supported by this pilot runtime.
pub const HOST_API_VERSION: u16 = 1;
/// Maximum UTF-8 byte length for any opaque identifier or version label.
pub const MAX_ID_BYTES: usize = 64;
/// Maximum number of declared actions per plugin manifest.
pub const MAX_ACTIONS: usize = 16;
/// Maximum UTF-8/raw byte length for invoke inputs and outputs.
pub const MAX_PAYLOAD_BYTES: usize = 4_096;
/// Maximum number of receipts retained across generations on one host instance.
pub const MAX_RECEIPTS: usize = 64;

/// Authenticated user and workspace scope owning one plugin host instance.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Principal {
    pub user_id: String,
    pub workspace_id: String,
}

/// Side-effect classification declared by a plugin action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionMode {
    ReadOnly,
    Mutating,
}

/// One declared action entry inside a plugin manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionSpec {
    pub id: String,
    pub version: u16,
    pub mode: ActionMode,
}

/// Host-supplied manifest for one trusted test plugin package.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    pub plugin_id: String,
    pub publisher: String,
    pub version: String,
    pub digest: [u8; 32],
    pub host_api_version: u16,
    pub trusted_test: bool,
    pub actions: Vec<ActionSpec>,
}

/// Explicit host approval pinned to one exact plugin identity and digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Approval {
    pub plugin_id: String,
    pub digest: [u8; 32],
    pub allowed_actions: Vec<String>,
}

/// Verified execution context passed to the trusted plugin service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundAction {
    pub plugin_id: String,
    pub digest: [u8; 32],
    pub generation: u64,
    pub operation_id: String,
    pub action: String,
    pub action_version: u16,
    pub mode: ActionMode,
}

/// Caller request bound to one explicit operation ID and action version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvokeRequest {
    pub operation_id: String,
    pub action: String,
    pub action_version: u16,
    pub payload: Vec<u8>,
}

/// Outcome returned synchronously by a trusted `PluginService`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginOutcome {
    /// Action finished with a bounded output payload.
    Completed(Vec<u8>),
    /// Action remains pending under the recorded receipt; never replayed on swap.
    Pending,
}

/// Lifecycle state of one recorded plugin operation receipt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReceiptState {
    Pending,
    Completed(Vec<u8>),
    Failed(Error),
    /// Retained from a prior generation after a package swap without replay.
    Interrupted,
}

/// Host-owned receipt binding an operation ID to the exact generation that ran it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    pub operation_id: String,
    pub plugin_id: String,
    pub digest: [u8; 32],
    pub generation: u64,
    pub action: String,
    pub action_version: u16,
    pub state: ReceiptState,
}

/// Trusted in-process plugin service adapter behind `PluginHost`.
pub trait PluginService {
    fn invoke(&mut self, action: &BoundAction, payload: &[u8]) -> Result<PluginOutcome, Error>;
}

struct Active<S> {
    manifest: Manifest,
    allowed: BTreeMap<String, ActionSpec>,
    generation: u64,
    service: S,
}

/// Single-principal, bounded host managing activation, swap, invocation,
/// receipt retention, and immediate revocation for one trusted test plugin.
pub struct PluginHost<S> {
    principal: Principal,
    host_api_version: u16,
    revoked: bool,
    active: Option<Active<S>>,
    receipts: BTreeMap<String, Receipt>,
}

fn validate_id(raw: &str) -> Result<(), Error> {
    if raw.is_empty()
        || raw.len() > MAX_ID_BYTES
        || raw.trim() != raw
        || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_principal(principal: &Principal) -> Result<(), Error> {
    validate_id(&principal.user_id)?;
    validate_id(&principal.workspace_id)
}

fn validate_package(
    host_api_version: u16,
    manifest: &Manifest,
    approval: &Approval,
) -> Result<BTreeMap<String, ActionSpec>, Error> {
    if !manifest.trusted_test {
        return Err(Error::Unauthorized);
    }
    if manifest.host_api_version != host_api_version {
        return Err(Error::Unsupported);
    }
    validate_id(&manifest.plugin_id)?;
    validate_id(&manifest.publisher)?;
    validate_id(&manifest.version)?;
    if manifest.actions.is_empty()
        || manifest.actions.len() > MAX_ACTIONS
        || approval.allowed_actions.is_empty()
        || approval.allowed_actions.len() > MAX_ACTIONS
    {
        return Err(Error::InvalidRequest);
    }
    if approval.plugin_id != manifest.plugin_id || approval.digest != manifest.digest {
        return Err(Error::Unauthorized);
    }

    let mut declared = BTreeMap::new();
    for spec in &manifest.actions {
        validate_id(&spec.id)?;
        if spec.version == 0 {
            return Err(Error::InvalidRequest);
        }
        if declared.insert(spec.id.clone(), spec.clone()).is_some() {
            return Err(Error::InvalidRequest);
        }
    }

    let mut seen_approved = BTreeSet::new();
    let mut allowed = BTreeMap::new();
    for id in &approval.allowed_actions {
        validate_id(id)?;
        if !seen_approved.insert(id.as_str()) {
            return Err(Error::InvalidRequest);
        }
        let spec = declared.get(id).ok_or(Error::Unauthorized)?;
        allowed.insert(id.clone(), spec.clone());
    }
    Ok(allowed)
}

pub type ActiveInfo<'a> = (u64, &'a str, &'a [u8; 32]);

impl<S: PluginService> PluginHost<S> {
    /// Creates a new plugin host bound permanently to one verified principal.
    pub fn new(principal: Principal, host_api_version: u16) -> Result<Self, Error> {
        validate_principal(&principal)?;
        if host_api_version == 0 {
            return Err(Error::InvalidRequest);
        }
        Ok(Self {
            principal,
            host_api_version,
            revoked: false,
            active: None,
            receipts: BTreeMap::new(),
        })
    }

    fn check_caller(&self, caller: &Principal) -> Result<(), Error> {
        if self.revoked || caller != &self.principal {
            return Err(Error::Unauthorized);
        }
        Ok(())
    }

    /// Atomically activates the initial trusted package or swaps to a new version.
    /// Validation failure leaves the current active generation intact. Pending
    /// receipts from a swapped-out generation are marked `Interrupted` and retained.
    pub fn activate(
        &mut self,
        caller: &Principal,
        manifest: Manifest,
        approval: Approval,
        service: S,
    ) -> Result<u64, Error> {
        self.check_caller(caller)?;
        let allowed = validate_package(self.host_api_version, &manifest, &approval)?;
        let next_generation = match &self.active {
            None => 1,
            Some(current) => {
                if manifest.plugin_id != current.manifest.plugin_id
                    || manifest.publisher != current.manifest.publisher
                {
                    return Err(Error::Unauthorized);
                }
                if manifest.digest == current.manifest.digest {
                    return Err(Error::Stale);
                }
                if manifest.version == current.manifest.version {
                    return Err(Error::InvalidRequest);
                }
                current.generation.checked_add(1).ok_or(Error::Closed)?
            }
        };

        if self.active.is_some() {
            for receipt in self.receipts.values_mut() {
                if matches!(receipt.state, ReceiptState::Pending) {
                    receipt.state = ReceiptState::Interrupted;
                }
            }
        }
        self.active = Some(Active {
            manifest,
            allowed,
            generation: next_generation,
            service,
        });
        Ok(next_generation)
    }

    /// Returns `(generation, version, digest)` for the active package, if any.
    pub fn active_info(&self, caller: &Principal) -> Result<Option<ActiveInfo<'_>>, Error> {
        self.check_caller(caller)?;
        Ok(self.active.as_ref().map(|a| {
            (
                a.generation,
                a.manifest.version.as_str(),
                &a.manifest.digest,
            )
        }))
    }

    /// Invokes one approved, version-matched action on the active generation.
    /// Duplicate operation IDs are rejected with `Error::Stale` without replay.
    pub fn invoke(&mut self, caller: &Principal, req: InvokeRequest) -> Result<Receipt, Error> {
        self.check_caller(caller)?;
        validate_id(&req.operation_id)?;
        validate_id(&req.action)?;
        if req.action_version == 0 {
            return Err(Error::InvalidRequest);
        }
        if req.payload.len() > MAX_PAYLOAD_BYTES {
            return Err(Error::BudgetTooSmall);
        }
        if self.receipts.contains_key(&req.operation_id) {
            return Err(Error::Stale);
        }
        if self.receipts.len() >= MAX_RECEIPTS {
            return Err(Error::Busy);
        }
        let active = self.active.as_mut().ok_or(Error::Closed)?;
        let spec = active.allowed.get(&req.action).ok_or(Error::Unauthorized)?;
        if spec.version != req.action_version {
            return Err(Error::Stale);
        }

        let bound = BoundAction {
            plugin_id: active.manifest.plugin_id.clone(),
            digest: active.manifest.digest,
            generation: active.generation,
            operation_id: req.operation_id.clone(),
            action: spec.id.clone(),
            action_version: spec.version,
            mode: spec.mode,
        };
        let (state, failed) = match active.service.invoke(&bound, &req.payload) {
            Ok(PluginOutcome::Completed(bytes)) if bytes.len() <= MAX_PAYLOAD_BYTES => {
                (ReceiptState::Completed(bytes), None)
            }
            Ok(PluginOutcome::Completed(_)) => (
                ReceiptState::Failed(Error::BudgetTooSmall),
                Some(Error::BudgetTooSmall),
            ),
            Ok(PluginOutcome::Pending) => (ReceiptState::Pending, None),
            Err(err) => (ReceiptState::Failed(err), Some(err)),
        };
        let receipt = Receipt {
            operation_id: req.operation_id.clone(),
            plugin_id: bound.plugin_id,
            digest: bound.digest,
            generation: bound.generation,
            action: bound.action,
            action_version: bound.action_version,
            state,
        };
        self.receipts.insert(req.operation_id, receipt.clone());
        match failed {
            Some(err) => Err(err),
            None => Ok(receipt),
        }
    }

    /// Settles one still-pending receipt only if `generation` matches the active
    /// instance. Late completions from a swapped-out generation return `Stale`.
    pub fn settle(
        &mut self,
        caller: &Principal,
        operation_id: &str,
        generation: u64,
        outcome: Result<Vec<u8>, Error>,
    ) -> Result<Receipt, Error> {
        self.check_caller(caller)?;
        let active_generation = self.active.as_ref().ok_or(Error::Closed)?.generation;
        if active_generation != generation {
            return Err(Error::Stale);
        }
        let receipt = self.receipts.get_mut(operation_id).ok_or(Error::Stale)?;
        if receipt.generation != generation || !matches!(receipt.state, ReceiptState::Pending) {
            return Err(Error::Stale);
        }
        let failed = match outcome {
            Ok(bytes) if bytes.len() <= MAX_PAYLOAD_BYTES => {
                receipt.state = ReceiptState::Completed(bytes);
                None
            }
            Ok(_) => {
                receipt.state = ReceiptState::Failed(Error::BudgetTooSmall);
                Some(Error::BudgetTooSmall)
            }
            Err(err) => {
                receipt.state = ReceiptState::Failed(err);
                Some(err)
            }
        };
        match failed {
            Some(err) => Err(err),
            None => Ok(receipt.clone()),
        }
    }

    /// Looks up a previously recorded receipt owned by this principal.
    pub fn receipt(
        &self,
        caller: &Principal,
        operation_id: &str,
    ) -> Result<Option<&Receipt>, Error> {
        self.check_caller(caller)?;
        Ok(self.receipts.get(operation_id))
    }

    /// Retires one `Interrupted` receipt after the trusted owner explicitly
    /// confirms reconciliation without replaying or fabricating completion.
    pub fn retire_interrupted(
        &mut self,
        caller: &Principal,
        operation_id: &str,
        generation: u64,
        digest: [u8; 32],
    ) -> Result<Receipt, Error> {
        self.check_caller(caller)?;
        validate_id(operation_id)?;
        let matches = self.receipts.get(operation_id).is_some_and(|r| {
            r.generation == generation
                && r.digest == digest
                && matches!(r.state, ReceiptState::Interrupted)
        });
        if !matches {
            return Err(Error::Stale);
        }
        self.receipts.remove(operation_id).ok_or(Error::Stale)
    }

    /// Releases terminal (`Completed`/`Failed`) receipts while retaining all
    /// `Pending` and `Interrupted` receipts so capacity stays bounded.
    pub fn prune_settled(&mut self, caller: &Principal) -> Result<usize, Error> {
        self.check_caller(caller)?;
        let before = self.receipts.len();
        self.receipts
            .retain(|_, r| matches!(r.state, ReceiptState::Pending | ReceiptState::Interrupted));
        Ok(before.saturating_sub(self.receipts.len()))
    }

    /// Immediately revokes this host, dropping the active service and clearing
    /// all cached receipts and payloads without allowing wind-down writes.
    pub fn revoke(&mut self, caller: &Principal) -> Result<(), Error> {
        if caller != &self.principal {
            return Err(Error::Unauthorized);
        }
        self.revoked = true;
        self.active = None;
        self.receipts.clear();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use alloc::{format, vec, vec::Vec};

    use super::*;

    struct FakeService {
        label: &'static str,
        calls: Vec<(u64, String, Vec<u8>)>,
        defer_next: bool,
        oversize_next: bool,
    }

    impl FakeService {
        fn new(label: &'static str) -> Self {
            Self {
                label,
                calls: Vec::new(),
                defer_next: false,
                oversize_next: false,
            }
        }
    }

    impl PluginService for FakeService {
        fn invoke(&mut self, action: &BoundAction, payload: &[u8]) -> Result<PluginOutcome, Error> {
            self.calls.push((
                action.generation,
                action.operation_id.clone(),
                payload.to_vec(),
            ));
            if self.oversize_next {
                self.oversize_next = false;
                return Ok(PluginOutcome::Completed(vec![b'x'; MAX_PAYLOAD_BYTES + 1]));
            }
            if self.defer_next {
                self.defer_next = false;
                return Ok(PluginOutcome::Pending);
            }
            let reply = format!(
                "{}:g{}:{}:{}",
                self.label,
                action.generation,
                action.action,
                payload.len()
            );
            Ok(PluginOutcome::Completed(reply.into_bytes()))
        }
    }

    fn principal(user: &str, ws: &str) -> Principal {
        Principal {
            user_id: String::from(user),
            workspace_id: String::from(ws),
        }
    }

    fn manifest(version: &str, digest_byte: u8, action_version: u16) -> Manifest {
        Manifest {
            plugin_id: String::from("test.notes"),
            publisher: String::from("lody-test"),
            version: String::from(version),
            digest: [digest_byte; 32],
            host_api_version: HOST_API_VERSION,
            trusted_test: true,
            actions: vec![
                ActionSpec {
                    id: String::from("readNote"),
                    version: action_version,
                    mode: ActionMode::ReadOnly,
                },
                ActionSpec {
                    id: String::from("unapprovedWrite"),
                    version: action_version,
                    mode: ActionMode::Mutating,
                },
            ],
        }
    }

    fn approval(digest_byte: u8, allowed: &[&str]) -> Approval {
        Approval {
            plugin_id: String::from("test.notes"),
            digest: [digest_byte; 32],
            allowed_actions: allowed.iter().map(|s| String::from(*s)).collect(),
        }
    }

    #[test]
    fn activate_rejects_untrusted_duplicates_mismatches_and_preserves_old_generation() {
        let me = principal("u-alice", "ws-1");
        let other = principal("u-bob", "ws-1");
        let mut host = PluginHost::new(me.clone(), HOST_API_VERSION).unwrap();

        let mut external = manifest("1.0.0", 1, 1);
        external.trusted_test = false;
        assert_eq!(
            host.activate(
                &me,
                external,
                approval(1, &["readNote"]),
                FakeService::new("v1")
            ),
            Err(Error::Unauthorized)
        );

        let mut wrong_api = manifest("1.0.0", 1, 1);
        wrong_api.host_api_version = 2;
        assert_eq!(
            host.activate(
                &me,
                wrong_api,
                approval(1, &["readNote"]),
                FakeService::new("v1")
            ),
            Err(Error::Unsupported)
        );

        assert_eq!(
            host.activate(
                &me,
                manifest("1.0.0", 1, 1),
                approval(1, &["readNote", "ghostAction"]),
                FakeService::new("v1"),
            ),
            Err(Error::Unauthorized)
        );

        assert_eq!(
            host.activate(
                &me,
                manifest("1.0.0", 1, 1),
                approval(1, &["readNote", "readNote"]),
                FakeService::new("v1"),
            ),
            Err(Error::InvalidRequest)
        );

        assert_eq!(
            host.activate(
                &other,
                manifest("1.0.0", 1, 1),
                approval(1, &["readNote"]),
                FakeService::new("v1")
            ),
            Err(Error::Unauthorized)
        );

        let gen1 = host
            .activate(
                &me,
                manifest("1.0.0", 1, 1),
                approval(1, &["readNote"]),
                FakeService::new("v1"),
            )
            .unwrap();
        assert_eq!(gen1, 1);

        // Impersonation, empty approval, and same-digest/same-version swaps leave gen 1 intact.
        assert_eq!(
            host.activate(
                &me,
                manifest("1.1.0", 2, 1),
                approval(2, &[]),
                FakeService::new("v2")
            ),
            Err(Error::InvalidRequest)
        );
        let mut spoofed = manifest("1.1.0", 2, 1);
        spoofed.publisher = String::from("evil");
        assert_eq!(
            host.activate(
                &me,
                spoofed,
                approval(2, &["readNote"]),
                FakeService::new("v2")
            ),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            host.activate(
                &me,
                manifest("1.1.0", 1, 1),
                approval(1, &["readNote"]),
                FakeService::new("v2")
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            host.activate(
                &me,
                manifest("1.0.0", 2, 1),
                approval(2, &["readNote"]),
                FakeService::new("v2")
            ),
            Err(Error::InvalidRequest)
        );
        assert_eq!(host.active_info(&me).unwrap(), Some((1, "1.0.0", &[1; 32])));
    }

    #[test]
    fn invoke_enforces_approval_version_identity_and_output_limits() {
        let me = principal("u-alice", "ws-1");
        let other = principal("u-alice", "ws-2");
        let mut host = PluginHost::new(me.clone(), HOST_API_VERSION).unwrap();
        host.activate(
            &me,
            manifest("1.0.0", 1, 2),
            approval(1, &["readNote"]),
            FakeService::new("v1"),
        )
        .unwrap();

        let ok = host
            .invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-1"),
                    action: String::from("readNote"),
                    action_version: 2,
                    payload: b"hi".to_vec(),
                },
            )
            .unwrap();
        assert_eq!(ok.generation, 1);
        assert_eq!(
            ok.state,
            ReceiptState::Completed(b"v1:g1:readNote:2".to_vec())
        );

        // Cross-workspace caller, unapproved action, and mismatched action version fail.
        assert_eq!(
            host.invoke(
                &other,
                InvokeRequest {
                    operation_id: String::from("op-x"),
                    action: String::from("readNote"),
                    action_version: 2,
                    payload: Vec::new(),
                },
            ),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            host.invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-2"),
                    action: String::from("unapprovedWrite"),
                    action_version: 2,
                    payload: Vec::new(),
                },
            ),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            host.invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-3"),
                    action: String::from("readNote"),
                    action_version: 1,
                    payload: Vec::new(),
                },
            ),
            Err(Error::Stale)
        );

        // Oversized input is rejected before invoking; oversized output fails and records receipt.
        assert_eq!(
            host.invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-big-in"),
                    action: String::from("readNote"),
                    action_version: 2,
                    payload: vec![0; MAX_PAYLOAD_BYTES + 1],
                },
            ),
            Err(Error::BudgetTooSmall)
        );
        host.active.as_mut().unwrap().service.oversize_next = true;
        assert_eq!(
            host.invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-big-out"),
                    action: String::from("readNote"),
                    action_version: 2,
                    payload: Vec::new(),
                },
            ),
            Err(Error::BudgetTooSmall)
        );
        assert_eq!(
            host.receipt(&me, "op-big-out").unwrap().unwrap().state,
            ReceiptState::Failed(Error::BudgetTooSmall)
        );
    }

    #[test]
    fn swap_retains_pending_receipts_without_replay_and_blocks_old_settlement() {
        let me = principal("u-alice", "ws-1");
        let mut host = PluginHost::new(me.clone(), HOST_API_VERSION).unwrap();
        let mut v1 = FakeService::new("v1");
        v1.defer_next = true;
        host.activate(&me, manifest("1.0.0", 1, 1), approval(1, &["readNote"]), v1)
            .unwrap();

        let pending = host
            .invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-pending"),
                    action: String::from("readNote"),
                    action_version: 1,
                    payload: b"draft".to_vec(),
                },
            )
            .unwrap();
        assert_eq!(pending.state, ReceiptState::Pending);

        // Swap to v2 with a new action version; pending receipt stays retained as Interrupted.
        let gen2 = host
            .activate(
                &me,
                manifest("2.0.0", 2, 2),
                approval(2, &["readNote"]),
                FakeService::new("v2"),
            )
            .unwrap();
        assert_eq!(gen2, 2);

        let retained = host.receipt(&me, "op-pending").unwrap().unwrap();
        assert_eq!(retained.generation, 1);
        assert_eq!(retained.digest, [1; 32]);
        assert_eq!(retained.state, ReceiptState::Interrupted);

        // Neither late settlement from gen 1 nor duplicate invoke on gen 2 can run.
        assert_eq!(
            host.settle(&me, "op-pending", 1, Ok(b"late".to_vec())),
            Err(Error::Stale)
        );
        assert_eq!(
            host.invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-pending"),
                    action: String::from("readNote"),
                    action_version: 2,
                    payload: b"draft".to_vec(),
                },
            ),
            Err(Error::Stale)
        );
        assert!(host.active.as_ref().unwrap().service.calls.is_empty());

        // A fresh op on gen 2 runs on v2 only; prune_settled preserves Interrupted receipts.
        let fresh = host
            .invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-v2"),
                    action: String::from("readNote"),
                    action_version: 2,
                    payload: b"ok".to_vec(),
                },
            )
            .unwrap();
        assert_eq!(
            fresh.state,
            ReceiptState::Completed(b"v2:g2:readNote:2".to_vec())
        );
        assert_eq!(host.prune_settled(&me).unwrap(), 1);
        assert!(host.receipt(&me, "op-pending").unwrap().is_some());
        assert!(host.receipt(&me, "op-v2").unwrap().is_none());

        // Retiring Interrupted requires exact caller, generation, digest, and state.
        let other = principal("u-bob", "ws-1");
        assert_eq!(
            host.retire_interrupted(&other, "op-pending", 1, [1; 32]),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            host.retire_interrupted(&me, "op-pending", 2, [1; 32]),
            Err(Error::Stale)
        );
        assert_eq!(
            host.retire_interrupted(&me, "op-pending", 1, [2; 32]),
            Err(Error::Stale)
        );
        let retired = host
            .retire_interrupted(&me, "op-pending", 1, [1; 32])
            .unwrap();
        assert_eq!(retired.state, ReceiptState::Interrupted);
        assert!(host.receipt(&me, "op-pending").unwrap().is_none());
        assert_eq!(
            host.retire_interrupted(&me, "op-pending", 1, [1; 32]),
            Err(Error::Stale)
        );
    }

    #[test]
    fn retired_interrupted_receipts_reclaim_capacity_instead_of_permanent_busy() {
        let me = principal("u-alice", "ws-1");
        let mut host = PluginHost::new(me.clone(), HOST_API_VERSION).unwrap();
        for idx in 0..MAX_RECEIPTS {
            let mut svc = FakeService::new("v");
            svc.defer_next = true;
            let ver = format!("1.{idx}.0");
            let dig = u8::try_from(idx.saturating_add(1)).unwrap_or(u8::MAX);
            host.activate(
                &me,
                manifest(&ver, dig, 1),
                approval(dig, &["readNote"]),
                svc,
            )
            .unwrap();
            let pending = host
                .invoke(
                    &me,
                    InvokeRequest {
                        operation_id: format!("op-int-{idx}"),
                        action: String::from("readNote"),
                        action_version: 1,
                        payload: Vec::new(),
                    },
                )
                .unwrap();
            assert_eq!(pending.state, ReceiptState::Pending);
        }
        // Final swap turns the 64th Pending into Interrupted; host is now full.
        host.activate(
            &me,
            manifest("2.0.0", 200, 1),
            approval(200, &["readNote"]),
            FakeService::new("final"),
        )
        .unwrap();
        assert_eq!(host.prune_settled(&me).unwrap(), 0);
        assert_eq!(
            host.invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-blocked"),
                    action: String::from("readNote"),
                    action_version: 1,
                    payload: Vec::new(),
                },
            ),
            Err(Error::Busy)
        );

        // Retiring one reconciled old receipt frees exactly one slot without fabricating done.
        let retired = host
            .retire_interrupted(&me, "op-int-0", 1, [1; 32])
            .unwrap();
        assert_eq!(retired.state, ReceiptState::Interrupted);
        let ok = host
            .invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-after-retire"),
                    action: String::from("readNote"),
                    action_version: 1,
                    payload: b"ok".to_vec(),
                },
            )
            .unwrap();
        assert_eq!(ok.generation, 65);
        assert_eq!(
            ok.state,
            ReceiptState::Completed(b"final:g65:readNote:2".to_vec())
        );
    }

    #[test]
    fn capacity_limit_and_revocation_fail_closed() {
        let me = principal("u-alice", "ws-1");
        let other = principal("u-bob", "ws-1");
        let mut host = PluginHost::new(me.clone(), HOST_API_VERSION).unwrap();
        host.activate(
            &me,
            manifest("1.0.0", 1, 1),
            approval(1, &["readNote"]),
            FakeService::new("v1"),
        )
        .unwrap();

        for idx in 0..MAX_RECEIPTS {
            host.invoke(
                &me,
                InvokeRequest {
                    operation_id: format!("op-{idx}"),
                    action: String::from("readNote"),
                    action_version: 1,
                    payload: Vec::new(),
                },
            )
            .unwrap();
        }
        assert_eq!(
            host.invoke(
                &me,
                InvokeRequest {
                    operation_id: String::from("op-overflow"),
                    action: String::from("readNote"),
                    action_version: 1,
                    payload: Vec::new(),
                },
            ),
            Err(Error::Busy)
        );

        // Unauthorized caller cannot revoke; authorized revoke clears active service and receipts.
        assert_eq!(host.revoke(&other), Err(Error::Unauthorized));
        host.revoke(&me).unwrap();
        assert_eq!(host.active_info(&me), Err(Error::Unauthorized));
        assert_eq!(host.receipt(&me, "op-0"), Err(Error::Unauthorized));
        assert_eq!(
            host.activate(
                &me,
                manifest("2.0.0", 2, 1),
                approval(2, &["readNote"]),
                FakeService::new("v2"),
            ),
            Err(Error::Unauthorized)
        );
    }
}
