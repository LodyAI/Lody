//! The one gate every remote request of an encrypted workspace passes: a current device in
//! the verified ledger, and a ledger read recent enough to trust it
//! (`specs/e2ee/execution-freshness-outage.md`).
//!
//! Work that has already started is not stopped when a limit passes; its next action asks again.

use super::{
    E2eeLedgerDeviceRecord, E2eeRemoteRpcGateway, E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState,
};
use lody_core::e2ee::is_e2ee_read_query;
use lody_core::e2ee::ledger_authority::{AuthorityAccess, AuthorityBasis, AuthorityGrant};
use lody_core::{E2eeFeatureTarget, e2ee_feature_target};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use serde_json::Value;
use std::fmt;
use std::sync::Arc;

const ACCESS_UNCONFIRMED: &str =
    "e2ee_access_unconfirmed: the latest ledger could not be confirmed";
const DEVICE_NOT_REGISTERED: &str =
    "requester device is not registered in verified workspace ledger";

fn access_unconfirmed() -> PortError {
    PortError::new(PortErrorKind::Unauthorized, ACCESS_UNCONFIRMED)
}

/// Whether the verified ledger itself refuses the device, as opposed to nobody confirming it.
pub(super) fn refuses_device(err: &PortError) -> bool {
    err.kind == PortErrorKind::Forbidden || err.message == DEVICE_NOT_REGISTERED
}

/// The access a remote method needs. Only machine and session-history reads count as reads:
/// anything aimed at a project or an executable session is execution.
pub(crate) fn remote_authority_access(method: &str, params: &Value) -> AuthorityAccess {
    if method.starts_with("plugin/") {
        return AuthorityAccess::Fresh;
    }
    match e2ee_feature_target(method, params) {
        E2eeFeatureTarget::Machine | E2eeFeatureTarget::SessionRead { .. }
            if is_e2ee_read_query(method) =>
        {
            AuthorityAccess::Read
        }
        _ => AuthorityAccess::Execute,
    }
}

/// A remote device the gate admitted for one immediate action.
#[derive(Clone)]
pub(crate) struct AdmittedRemoteDevice {
    pub(super) trust: Arc<dyn E2eeWorkspaceTrustPort>,
    pub(super) trust_state: E2eeWorkspaceTrustState,
    pub(super) device: E2eeLedgerDeviceRecord,
    access: AuthorityAccess,
    grant: AuthorityGrant,
}

impl fmt::Debug for AdmittedRemoteDevice {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AdmittedRemoteDevice")
            .field("device", &self.device)
            .field("access", &self.access)
            .field("grant", &self.grant)
            .finish_non_exhaustive()
    }
}

impl AdmittedRemoteDevice {
    /// Checks again after an await: the limit may have passed or a revocation landed.
    pub(super) fn confirm(&self) -> PortResult<()> {
        if !self.grant.is_current() {
            return Err(access_unconfirmed());
        }
        let workspace_id = &self.trust_state.workspace_id;
        let same_workspace = self
            .trust
            .workspace_trust(workspace_id)?
            .is_some_and(|now| {
                now.genesis == self.trust_state.genesis
                    && now.generation == self.trust_state.generation
                    && now.owner_membership_id == self.trust_state.owner_membership_id
            });
        if !same_workspace
            || self
                .trust
                .resolve_device(workspace_id, &self.device.device_id)?
                .as_ref()
                != Some(&self.device)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "encrypted workspace or requester identity changed during authorization",
            ));
        }
        Ok(())
    }

    /// Forgets the grant once the sharing policy refuses the device.
    pub(super) fn forget(&self) {
        if let Some(authority) = self.trust.ledger_authority() {
            authority.forget_device(
                &self.trust_state.workspace_id,
                self.trust_state.genesis,
                &self.device.device_id,
            );
        }
    }
}

fn verified_workspace(
    trust: &Arc<dyn E2eeWorkspaceTrustPort>,
    workspace_id: &WorkspaceId,
    genesis_hash: &str,
) -> PortResult<E2eeWorkspaceTrustState> {
    let Some(state) = trust.workspace_trust(workspace_id)? else {
        return Err(PortError::new(
            PortErrorKind::Unauthorized,
            "workspace E2EE trust anchor is not verified",
        ));
    };
    if hex::encode(state.genesis) != genesis_hash {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "workspace E2EE genesis hash mismatch",
        ));
    }
    Ok(state)
}

/// Decides from the current ledger, so a known revocation wins over any remaining window.
fn admit_from_ledger(
    trust: Arc<dyn E2eeWorkspaceTrustPort>,
    trust_state: E2eeWorkspaceTrustState,
    device_id: &[u8; 32],
    access: AuthorityAccess,
    basis: Option<AuthorityBasis>,
) -> PortResult<AdmittedRemoteDevice> {
    let workspace_id = &trust_state.workspace_id;
    let authority = trust.ledger_authority().ok_or_else(access_unconfirmed)?;
    let Some(device) = trust.resolve_device(workspace_id, device_id)? else {
        // An old ledger cannot rule out a device added since.
        return Err(if basis.is_none_or(|basis| basis.is_relaxed()) {
            access_unconfirmed()
        } else {
            PortError::new(PortErrorKind::Unauthorized, DEVICE_NOT_REGISTERED)
        });
    };
    if device.is_recovery || device.revoked {
        authority.forget_device(workspace_id, trust_state.genesis, device_id);
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "recovery or revoked device cannot invoke remote E2EE RPC",
        ));
    }
    let grant = authority
        .admit(
            workspace_id,
            trust_state.genesis,
            device_id,
            basis.ok_or_else(access_unconfirmed)?,
            device.membership_id == trust_state.owner_membership_id,
            access,
        )
        .ok_or_else(access_unconfirmed)?;
    Ok(AdmittedRemoteDevice {
        trust,
        trust_state,
        device,
        access,
        grant,
    })
}

impl E2eeRemoteRpcGateway {
    /// Admits `device_id`, reading the latest ledger first when its last grant has expired.
    pub(crate) async fn admit_remote_device(
        &self,
        workspace_id: &WorkspaceId,
        genesis_hash: &str,
        device_id: &[u8; 32],
        access: AuthorityAccess,
    ) -> PortResult<AdmittedRemoteDevice> {
        if let Some(admitted) =
            self.admit_remote_device_cached(workspace_id, genesis_hash, device_id, access)?
        {
            return Ok(admitted);
        }
        let trust = self.trust_port();
        trust.read_latest_ledger(workspace_id).await;
        let trust_state = verified_workspace(&trust, workspace_id, genesis_hash)?;
        let basis = trust
            .ledger_authority()
            .and_then(|authority| authority.basis_after_read(workspace_id, trust_state.genesis));
        admit_from_ledger(trust, trust_state, device_id, access, basis)
    }

    /// Like [`Self::admit_remote_device`], but `None` when a latest ledger read is due.
    pub(super) fn admit_remote_device_cached(
        &self,
        workspace_id: &WorkspaceId,
        genesis_hash: &str,
        device_id: &[u8; 32],
        access: AuthorityAccess,
    ) -> PortResult<Option<AdmittedRemoteDevice>> {
        let trust = self.trust_port();
        let trust_state = verified_workspace(&trust, workspace_id, genesis_hash)?;
        let authority = trust.ledger_authority().ok_or_else(access_unconfirmed)?;
        match authority.basis(workspace_id, trust_state.genesis, device_id) {
            Some(basis) => {
                admit_from_ledger(trust, trust_state, device_id, access, Some(basis)).map(Some)
            }
            None => Ok(None),
        }
    }

    /// Checks before a finished result leaves the machine. A write needs the authority that
    /// admitted it; a read may take a newer one.
    pub(super) async fn confirm_reply(&self, admitted: &AdmittedRemoteDevice) -> PortResult<()> {
        if admitted.access != AuthorityAccess::Read {
            return admitted.confirm();
        }
        self.admit_remote_device(
            &admitted.trust_state.workspace_id,
            &hex::encode(admitted.trust_state.genesis),
            &admitted.device.device_id,
            admitted.access,
        )
        .await
        .map(drop)
    }

    /// Whether a write admitted for this machine's own member may still commit. Never reads.
    pub(crate) fn owner_write_still_admitted(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        device_id: &[u8; 32],
    ) -> bool {
        self.trust_port()
            .ledger_authority()
            .is_some_and(|authority| {
                authority.still_holds(
                    workspace_id,
                    genesis,
                    device_id,
                    true,
                    AuthorityAccess::Execute,
                )
            })
    }
}
