//! Per-connection, memory-only composer draft store for Lody Next (`specs/rust-app-server-protocol.zh.md` §10.3).

pub(super) use crate::router_helpers::next_commands::DraftStore;
use crate::router_helpers::next_commands::canonical_draft_key;
#[cfg(test)]
use crate::router_helpers::next_commands::{
    DraftResponse, MAX_DRAFT_BODY_BYTES, MAX_DRAFT_SESSIONS, MAX_TOTAL_DRAFT_BYTES,
    validate_draft_session_id as validate_session_id,
};
use lody_app_protocol::commands::{
    DraftClearParams, DraftClearResult, DraftSaveParams, DraftSaveResult,
};
use lody_app_protocol::next::Error;
#[cfg(test)]
use lody_app_protocol::next::SessionId;

impl super::Connection {
    pub(crate) async fn draft_save_canonical(
        &self,
        params: DraftSaveParams,
    ) -> Result<DraftSaveResult, Error> {
        let host = self.current_host().ok_or(Error::Closed)?;
        params.validate()?;
        host.check_target(&params.target)?;
        host.verify().await?;
        host.session(&params.target.session_id)?;
        if host.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        let extra_bytes =
            serde_json::to_vec(&(&params.quotes, &params.attachments, &params.run_config))
                .map_err(|_| Error::InvalidRequest)?
                .len();
        let has_structured = params.quotes.as_deref().is_some_and(|q| !q.is_empty())
            || params.attachments.as_deref().is_some_and(|a| !a.is_empty())
            || params.run_config.is_some();
        let key = canonical_draft_key(&params.target.session_id, &params.draft_id);
        let version = host.drafts.save_versioned(
            &key,
            params.expected_version,
            &params.text,
            extra_bytes,
            has_structured,
        )?;
        Ok(DraftSaveResult {
            draft_id: params.draft_id,
            version,
            updated_at_ms: Some(host.server.ports.clock.now_epoch_ms().as_u64()),
        })
    }

    pub(crate) async fn draft_clear_canonical(
        &self,
        params: DraftClearParams,
    ) -> Result<DraftClearResult, Error> {
        let host = self.current_host().ok_or(Error::Closed)?;
        params.validate()?;
        host.check_target(&params.target)?;
        host.verify().await?;
        host.session(&params.target.session_id)?;
        if host.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        let key = canonical_draft_key(&params.target.session_id, &params.draft_id);
        let cleared = host.drafts.clear_versioned(&key, params.expected_version)?;
        Ok(DraftClearResult {
            draft_id: params.draft_id,
            cleared,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sid(s: &str) -> SessionId {
        SessionId(s.to_string())
    }

    #[test]
    fn windows_are_isolated_and_clear_all_wipes_memory() {
        let win_a = DraftStore::default();
        let win_b = DraftStore::default();
        let session = sid("s1");
        let rev_a = match win_a.save(&session, "", "alpha").expect("save a") {
            DraftResponse::Saved { revision } => revision,
            other => panic!("unexpected {other:?}"),
        };
        let rev_b = match win_b.save(&session, "", "beta").expect("save b") {
            DraftResponse::Saved { revision } => revision,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(
            win_a.load(&session),
            DraftResponse::Ok {
                revision: rev_a,
                body: "alpha".to_string()
            }
        );
        assert_eq!(
            win_b.load(&session),
            DraftResponse::Ok {
                revision: rev_b.clone(),
                body: "beta".to_string()
            }
        );
        win_a.clear_all();
        assert_eq!(
            win_a.load(&session),
            DraftResponse::Ok {
                revision: String::new(),
                body: String::new()
            }
        );
        assert_eq!(
            win_b.load(&session),
            DraftResponse::Ok {
                revision: rev_b,
                body: "beta".to_string()
            }
        );
        assert_eq!(
            validate_session_id(&sid("bad\0id")),
            Err(Error::InvalidRequest)
        );
    }

    #[test]
    fn cas_conflicts_preserve_existing_draft_and_empty_save_clears() {
        let store = DraftStore::default();
        let session = sid("s1");
        assert_eq!(
            store.clear(&session, "deadbeef"),
            DraftResponse::Conflict {
                revision: String::new(),
                body: String::new()
            }
        );
        let rev1 = match store.save(&session, "", "first").expect("save") {
            DraftResponse::Saved { revision } => revision,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(
            store.save(&session, "", "stale").expect("conflict"),
            DraftResponse::Conflict {
                revision: rev1.clone(),
                body: "first".to_string()
            }
        );
        assert_eq!(
            store.clear(&session, "deadbeef"),
            DraftResponse::Conflict {
                revision: rev1.clone(),
                body: "first".to_string()
            }
        );
        assert_eq!(
            store.save(&session, &rev1, "").expect("empty save clears"),
            DraftResponse::Cleared {
                revision: String::new()
            }
        );
        assert_eq!(
            store.clear(&session, ""),
            DraftResponse::Cleared {
                revision: String::new()
            }
        );
    }

    #[test]
    fn enforces_body_escaped_json_session_count_and_total_byte_limits() {
        let store = DraftStore::default();
        assert_eq!(
            store.save(&sid("big"), "", &"a".repeat(MAX_DRAFT_BODY_BYTES + 1)),
            Err(Error::BudgetTooSmall)
        );
        assert_eq!(
            store.save(&sid("esc"), "", &"\u{0000}".repeat(20_000)),
            Err(Error::BudgetTooSmall)
        );
        let chunk = "x".repeat(MAX_DRAFT_BODY_BYTES);
        for i in 0..(MAX_TOTAL_DRAFT_BYTES / MAX_DRAFT_BODY_BYTES) {
            store
                .save(&sid(&format!("b-{i}")), "", &chunk)
                .expect("within total bytes");
        }
        assert_eq!(
            store.save(&sid("b-overflow"), "", "y"),
            Err(Error::BudgetTooSmall)
        );
        store.clear_all();
        for i in 0..MAX_DRAFT_SESSIONS {
            store
                .save(&sid(&format!("s-{i}")), "", "x")
                .expect("within session count");
        }
        assert_eq!(
            store.save(&sid("s-overflow"), "", "x"),
            Err(Error::BudgetTooSmall)
        );
    }
}
