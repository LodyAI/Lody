//! One-shot `Position::Anchor(TurnId)` history locate helper called directly from
//! `Host::capture`. Resolves a message `businessId` (including legacy synthetic
//! `"assistant:<id>"`) via `DesktopWindow::next_roost_anchor` and loads a bounded reverse
//! slice ending at that row with zero tail/full-stream fallback and zero extra locate cursor.

use super::Host;
use super::source::{Frame, anchored_history_frame, history_page_error, inclusive};
use lody_app_protocol::next::*;
use lody_ports::PortErrorKind;

impl Host {
    /// Resolves `target_id` to its verified physical key and reads one bounded reverse page
    /// with `target_id` as the newest (last displayed) row, plus up to `limit - 1` earlier rows.
    /// Does not clone `raw` or insert an extra cursor into `self.cursors`.
    pub(super) async fn locate_history_frame(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        target_id: &str,
        limit: usize,
    ) -> Result<Frame, Error> {
        let anchor_key = self
            .window
            .next_roost_anchor_for_locate(workspace_id, session_id, target_id)
            .await
            .map_err(|err| {
                if err.kind == PortErrorKind::NotFound {
                    Error::Stale
                } else {
                    history_page_error(true, err)
                }
            })?;
        let boundary = inclusive(&anchor_key, true)?;
        let raw = self
            .window
            .next_roost_page(workspace_id, session_id, true, Some(&boundary), limit)
            .await
            .map_err(|err| history_page_error(true, err))?;
        lody_telemetry::tracing::debug!(
            scanned = raw.scanned,
            read = raw.entries.len(),
            partial = raw.partial,
            limit,
            "Next history anchor seek"
        );
        anchored_history_frame(raw, &anchor_key, target_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::next::CAPS;
    use crate::next::source::{
        Cursors, anchor_source_for_test, cursor_count, replay_history_cursor,
    };
    use lody_app_service::{Access, Authority};
    use lody_client::desktop_workspace::{NextPrimary, NextRoostPage};
    use parking_lot::Mutex;
    use serde_json::json;
    use std::sync::Arc;

    const K0: &str = "00000000000000000000000000000008";
    const K1: &str = "00000000000000000000000000000010";
    const K2: &str = "00000000000000000000000000000018";
    const K3: &str = "00000000000000000000000000000020";

    struct Allow;
    impl Authority for Allow {
        fn check(&self, _: &Query) -> Access {
            Access::Allowed(ScopeId(1))
        }
    }

    fn history_query() -> Query {
        Query::History {
            workspace_id: WorkspaceId("lw_test".into()),
            session_id: SessionId("s-1".into()),
            projection: Projection::Messages,
        }
    }

    fn sample_raw() -> NextRoostPage {
        NextRoostPage {
            entries: vec![
                NextPrimary {
                    key: K2.into(),
                    entry: Some(json!({
                        "id": "cmp-1",
                        "lodyTurnId": "cmp-1",
                        "userPrompt": "question",
                        "assistantBlocks": [{ "kind": "text", "text": "answer" }],
                        "outcome": "finished"
                    })),
                },
                NextPrimary {
                    key: K1.into(),
                    entry: Some(json!({
                        "id": "u-older",
                        "role": "user",
                        "items": [{ "type": "text", "text": "older" }]
                    })),
                },
            ],
            scanned: 2,
            more: true,
            continuation: Some(K1.into()),
            partial: false,
            revision: 7,
        }
    }

    fn all_entries() -> Vec<NextPrimary> {
        vec![
            NextPrimary {
                key: K0.into(),
                entry: Some(json!({
                    "id": "u-oldest",
                    "role": "user",
                    "items": [{ "type": "text", "text": "oldest" }]
                })),
            },
            NextPrimary {
                key: K1.into(),
                entry: Some(json!({
                    "id": "u-older",
                    "role": "user",
                    "items": [{ "type": "text", "text": "older" }]
                })),
            },
            NextPrimary {
                key: K2.into(),
                entry: Some(json!({
                    "id": "cmp-1",
                    "lodyTurnId": "cmp-1",
                    "userPrompt": "question",
                    "assistantBlocks": [{ "kind": "text", "text": "answer" }],
                    "outcome": "finished"
                })),
            },
            NextPrimary {
                key: K3.into(),
                entry: Some(json!({
                    "id": "u-newer",
                    "role": "user",
                    "items": [{ "type": "text", "text": "newer" }]
                })),
            },
        ]
    }

    #[test]
    fn anchor_frame_ends_at_target_adds_no_extra_cursor_and_pages_both_ways() -> Result<(), Error> {
        let cursors = Arc::new(Mutex::new(Cursors::default()));
        let q = history_query();
        let all = all_entries();

        // 1. Legacy synthetic assistant is the last displayed row, with N-1 earlier rows.
        let frame = anchored_history_frame(sample_raw(), K2, "assistant:cmp-1")?;
        let src = anchor_source_for_test(frame, Arc::clone(&cursors));
        let req = PageRequest {
            query: q.clone(),
            window: Window {
                at: Position::Anchor(TurnId("assistant:cmp-1".into())),
                rows: 3,
                bytes: MESSAGE_BYTES,
            },
        };
        let reply = lody_app_service::read(&Allow, &src, CAPS, 0, &req)?;
        let ids: Vec<&str> = reply
            .result
            .page
            .items
            .iter()
            .map(|m| m.id.0.as_str())
            .collect();
        assert_eq!(ids, vec!["u-older", "cmp-1", "assistant:cmp-1"]);
        // Only the two delivered page edges (`before` + `after`) are recorded — zero extra cursor.
        assert_eq!(cursor_count(&cursors), 2);
        let before_tok = reply
            .result
            .page
            .info
            .before
            .clone()
            .expect("before cursor");
        let after_tok = reply.result.page.info.after.clone().expect("after cursor");
        for tok in [&before_tok, &after_tok] {
            assert!(
                !tok.contains(K0) && !tok.contains(K1) && !tok.contains(K2) && !tok.contains(K3)
            );
        }
        let (older_page, _) =
            replay_history_cursor(&cursors, &q, &Position::Before(before_tok), &all, 2, 7)?;
        assert_eq!(
            older_page
                .items
                .iter()
                .map(|m| m.id.0.as_str())
                .collect::<Vec<_>>(),
            vec!["u-oldest"]
        );
        let (newer_page, _) =
            replay_history_cursor(&cursors, &q, &Position::After(after_tok), &all, 2, 7)?;
        assert_eq!(
            newer_page
                .items
                .iter()
                .map(|m| m.id.0.as_str())
                .collect::<Vec<_>>(),
            vec!["u-newer"]
        );

        // 2. Legacy compact user `cmp-1` never confuses with `assistant:cmp-1`:
        //    `cmp-1` is placed last, and `after` advances straight to `assistant:cmp-1`.
        let user_cursors = Arc::new(Mutex::new(Cursors::default()));
        let user_frame = anchored_history_frame(sample_raw(), K2, "cmp-1")?;
        let user_src = anchor_source_for_test(user_frame, Arc::clone(&user_cursors));
        let user_req = PageRequest {
            query: q.clone(),
            window: Window {
                at: Position::Anchor(TurnId("cmp-1".into())),
                rows: 2,
                bytes: MESSAGE_BYTES,
            },
        };
        let user_reply = lody_app_service::read(&Allow, &user_src, CAPS, 0, &user_req)?;
        let user_ids: Vec<&str> = user_reply
            .result
            .page
            .items
            .iter()
            .map(|m| m.id.0.as_str())
            .collect();
        assert_eq!(user_ids, vec!["u-older", "cmp-1"]);
        assert_eq!(cursor_count(&user_cursors), 2);
        let user_after = user_reply
            .result
            .page
            .info
            .after
            .clone()
            .expect("after sibling cursor");
        let (after_user, _) =
            replay_history_cursor(&user_cursors, &q, &Position::After(user_after), &all, 4, 7)?;
        assert_eq!(
            after_user
                .items
                .iter()
                .map(|m| m.id.0.as_str())
                .collect::<Vec<_>>(),
            vec!["assistant:cmp-1", "u-newer"]
        );

        // 3. Mismatched anchor key or missing item fails closed with Stale.
        assert!(matches!(
            anchored_history_frame(sample_raw(), K1, "assistant:cmp-1"),
            Err(Error::Stale)
        ));
        assert!(matches!(
            anchored_history_frame(sample_raw(), K2, "missing-id"),
            Err(Error::Stale)
        ));

        // 4. `Unavailable` placeholder fails closed with Busy.
        let unavail = NextRoostPage {
            entries: vec![NextPrimary {
                key: K2.into(),
                entry: None,
            }],
            scanned: 1,
            more: false,
            continuation: None,
            partial: true,
            revision: 7,
        };
        assert!(matches!(
            anchored_history_frame(unavail, K2, "cmp-1"),
            Err(Error::Busy)
        ));
        Ok(())
    }
}
