use super::LoroE2eeRuntimeEngine;
use lody_ports::WorkspaceId;
use loro_e2ee::RuntimeStatusSnapshot;
use std::fs::symlink_metadata;

pub(super) const PHASE: &str = "local-data-incompatible";
pub(super) const REASON: &str = "This device has local encryption data from the previous engine. Pair this device again or restore it from a Recovery Vault.";

impl LoroE2eeRuntimeEngine {
    pub(super) fn has_legacy_ts_marker(&self, workspace_id: &WorkspaceId) -> bool {
        if self.legacy_ts_workspaces.read().contains(workspace_id) {
            return true;
        }
        let id = &workspace_id.0;
        // Same path-component rules as cliE2eeIdentityDirectory in retained-binding.ts.
        if !(1..=128).contains(&id.len())
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return false;
        }
        let Some(root) = self.legacy_ts_data_dir.read().clone() else {
            return false;
        };

        // Account directories are named by SHA-256. The marker is only a hint for
        // an already identified encrypted workspace, never proof of an identity.
        let Ok(accounts) = root.join("e2ee").read_dir() else {
            return false;
        };
        accounts.flatten().any(|account| {
            let name = account.file_name();
            let hash = name.as_encoded_bytes();
            let workspace_dir = account.path().join(id);
            hash.len() == 64
                && hash
                    .iter()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
                && account.file_type().is_ok_and(|kind| kind.is_dir())
                && symlink_metadata(&workspace_dir).is_ok_and(|info| info.is_dir())
                && symlink_metadata(workspace_dir.join("binding.json"))
                    .is_ok_and(|info| info.is_file())
        })
    }

    pub(super) fn local_data_incompatible(
        &self,
        workspace_id: &WorkspaceId,
        snap: &RuntimeStatusSnapshot,
    ) -> bool {
        snap.scope.is_some()
            && snap.persisted_revision.is_none()
            && snap.pending_wipe.is_none()
            && snap.wiped_reason.is_none()
            && snap.upgrade_required.is_none()
            && self.has_legacy_ts_marker(workspace_id)
    }
}
