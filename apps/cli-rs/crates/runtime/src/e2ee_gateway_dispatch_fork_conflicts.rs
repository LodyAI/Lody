//! Encrypted `machine/list-fork-conflicts` and `machine/resolve-fork-claim` handlers.
//!
//! Matches TS `apps/cli/src/lib/e2ee/workspace-legacy.ts` (`makeForkClaimFeatureHandler`).

use super::super::E2eeWorkspaceTrustPort;
use lody_app::{PortError, PortErrorKind, PortResult, WorkspaceId};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

fn is_lowercase_even_hex(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len().is_multiple_of(2)
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub(super) fn handle_machine_list_fork_conflicts(
    trust: Option<&Arc<dyn E2eeWorkspaceTrustPort>>,
    caller_is_owner: bool,
    workspace_id: &WorkspaceId,
    params: &Value,
) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ListForkConflictsParams {}

    let _: ListForkConflictsParams = serde_json::from_value(params.clone()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid machine/list-fork-conflicts params: {err}"),
        )
    })?;
    if !caller_is_owner {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_machine_not_owned",
        ));
    }
    let trust = trust
        .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "e2ee_workspace_unavailable"))?;
    let trust_state = trust
        .workspace_trust(workspace_id)?
        .ok_or_else(|| PortError::new(PortErrorKind::Unauthorized, "e2ee_workspace_unavailable"))?;
    let target_machine_device_id = trust
        .local_machine_device_id(workspace_id)?
        .map(hex::encode)
        .unwrap_or_default();
    // Rust refuses mismatched ledger claims immediately and never records pending conflicts.
    Ok(json!({
        "type": "machine/list-fork-conflicts",
        "workspaceId": workspace_id.0,
        "genesis": hex::encode(trust_state.genesis),
        "targetMachineDeviceId": target_machine_device_id,
        "conflicts": [],
    }))
}

pub(super) fn handle_machine_resolve_fork_claim(params: &Value) -> PortResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ResolveForkClaimParams {
        envelope_hex: String,
    }

    let p: ResolveForkClaimParams = serde_json::from_value(params.clone()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid machine/resolve-fork-claim params: {err}"),
        )
    })?;
    if !is_lowercase_even_hex(&p.envelope_hex) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid-format",
        ));
    }
    Ok(json!({
        "type": "machine/resolve-fork-claim",
        "outcome": "not-found",
        "pendingOwnerConflicts": 0,
        "resumed": false,
    }))
}
