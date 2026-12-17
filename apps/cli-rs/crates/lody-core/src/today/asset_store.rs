//! Today image assets shared by the daemon store and native disk caches (contract §3):
//! the on-disk layout `today-assets/<workspaceId>/<assetId>`. Encrypted assets wait for
//! the `today-asset` attachment context to be specified.

use super::rich_node::is_today_asset_id;
use lody_ports::{PortError, PortErrorKind, PortResult};
use std::path::PathBuf;

/// Directory name under the Lody data dir (daemon store) or a client cache root.
pub const TODAY_ASSETS_DIR: &str = "today-assets";

/// `today-assets/<workspaceId>/<assetId>`, rejecting ids that could escape the directory.
pub fn today_asset_relative_path(workspace_id: &str, asset_id: &str) -> PortResult<PathBuf> {
    let workspace_ok = !workspace_id.is_empty()
        && workspace_id.len() <= 128
        && workspace_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !workspace_ok || !is_today_asset_id(asset_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid Today asset reference",
        ));
    }
    Ok(PathBuf::from(TODAY_ASSETS_DIR)
        .join(workspace_id)
        .join(asset_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::today::rich_node::create_today_asset_id;

    #[test]
    fn asset_paths_cannot_escape_the_store() {
        let asset = create_today_asset_id(5, [1; 16]);
        assert!(today_asset_relative_path("ws_1", &asset).is_ok());
        assert!(today_asset_relative_path("../x", &asset).is_err());
        assert!(today_asset_relative_path("ws_1", "ta_../../etc").is_err());
    }
}
