//! Bounded, authorized, plaintext-only window reader for Next in-session search.
//!
//! Reuses `DesktopWindow::next_roost_page` (existing derived MC index / bounded cold tail)
//! with zero plaintext secondary search DB and zero full-stream reads.

use std::sync::Arc;

use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};

use super::next::{NextRoostPage, authorize_local_session};
use super::{DesktopWindow, invalid_input, validate_roost_session_id, validate_workspace_id};
use crate::rpc::roost_write::is_hex_bytes;

pub const SEARCH_WINDOW_MAX_LIMIT: usize = 48;

fn validate_search_window_args(
    ws: &WorkspaceId,
    sid: &SessionId,
    boundary: Option<&str>,
    limit: usize,
) -> PortResult<Option<String>> {
    validate_workspace_id(&ws.0)?;
    validate_roost_session_id(&sid.0)?;
    if limit == 0 || limit > SEARCH_WINDOW_MAX_LIMIT {
        return Err(invalid_input("next roost search window limit out of range"));
    }
    match boundary {
        None => Ok(None),
        Some(raw) if is_hex_bytes(raw, 16) => Ok(Some(raw.to_ascii_lowercase())),
        Some(_) => Err(invalid_input("invalid next roost search boundary")),
    }
}

fn check_expected_revision(actual: u64, expected: Option<u64>) -> PortResult<()> {
    if let Some(wanted) = expected
        && actual != wanted
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "next_roost_revision_changed",
        ));
    }
    Ok(())
}

impl DesktopWindow {
    /// Reads one bounded, authorized plaintext Roost window for in-session search.
    ///
    /// - Enforces local plaintext owner read access on every window.
    /// - Rejects revision drift when `expected_revision` is supplied.
    /// - Never creates or writes any plaintext secondary search index.
    pub async fn next_roost_search_window(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
        expected_revision: Option<u64>,
    ) -> PortResult<NextRoostPage> {
        let normalized_boundary = validate_search_window_args(ws, sid, boundary, limit)?;
        let _session = authorize_local_session(self, ws, sid).await?;
        let page = self
            .next_roost_page(ws, sid, reverse, normalized_boundary.as_deref(), limit)
            .await?;
        check_expected_revision(page.revision, expected_revision)?;
        Ok(page)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_search_window_args_and_revision_check() {
        let ws = WorkspaceId("lw_local".to_string());
        let sid = SessionId("sess-1".to_string());
        let upper = "ABCDEF0123456789ABCDEF0123456789";

        assert_eq!(
            validate_search_window_args(&ws, &sid, None, 1).expect("min limit"),
            None
        );
        assert_eq!(
            validate_search_window_args(&ws, &sid, Some(upper), SEARCH_WINDOW_MAX_LIMIT)
                .expect("max limit"),
            Some(upper.to_ascii_lowercase())
        );
        assert!(validate_search_window_args(&ws, &sid, None, 0).is_err());
        assert!(validate_search_window_args(&ws, &sid, None, SEARCH_WINDOW_MAX_LIMIT + 1).is_err());
        assert!(validate_search_window_args(&ws, &sid, Some("bad-hex"), 10).is_err());

        assert!(check_expected_revision(7, None).is_ok());
        assert!(check_expected_revision(7, Some(7)).is_ok());
        assert_eq!(
            check_expected_revision(8, Some(7))
                .expect_err("conflict")
                .kind,
            PortErrorKind::Conflict
        );
    }
}
