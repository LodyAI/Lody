//! Stored recovery password wraps, read before the vault's master key is known.

use super::recovery::{cloud_read_entry, map_vault_err};
use crate::e2ee::E2eeCloudRpcPort;
use lody_ports::PortResult;
use loro_e2ee::loro_e2ee_core::protocol::vault::{
    VaultCiphertext, password_slot_count, password_wrap_entry_id,
};
use std::sync::Arc;

/// Newest stored password wraps with their generations, latest first. The index revision bounds
/// the generation, so this needs no master key.
pub(super) async fn load_password_wraps(
    cloud: &Arc<dyn E2eeCloudRpcPort>,
    vault_id: &str,
    index_revision: Option<u64>,
    limit: usize,
) -> PortResult<Vec<(u64, VaultCiphertext)>> {
    let mut found = Vec::new();
    for generation in (0..password_slot_count(index_revision.unwrap_or(0))).rev() {
        let eid = password_wrap_entry_id(vault_id, generation).map_err(map_vault_err)?;
        if let Some(entry) = cloud_read_entry(cloud, vault_id, &eid).await? {
            found.push((generation, entry));
            if found.len() == limit {
                break;
            }
        }
    }
    Ok(found)
}

pub(super) fn wrap_refs(wraps: &[(u64, VaultCiphertext)]) -> Vec<(u64, &VaultCiphertext)> {
    wraps.iter().map(|(g, entry)| (*g, entry)).collect()
}
