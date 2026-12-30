use super::*;
use crate::next::CAPS;
use crate::next::source::{Cursors, anchor_source_for_test, anchored_history_frame};
use lody_app_protocol::next::{
    MESSAGE_BYTES, PageRequest, Projection, Query, ScopeId, Window, WorkspaceId,
};
use lody_app_service::{Access, Authority};
use lody_client::desktop_workspace::NextPrimary;
use parking_lot::Mutex;
use serde_json::json;
use std::sync::Arc;

struct Allow;
impl Authority for Allow {
    fn check(&self, _: &Query) -> Access {
        Access::Allowed(ScopeId(1))
    }
}

fn key(n: usize) -> String {
    format!("{n:032x}")
}

fn user_entry(id: &str, text: &str) -> NextPrimary {
    NextPrimary {
        key: id.to_string(),
        entry: Some(json!({
            "id": format!("u-{id}"),
            "role": "user",
            "items": [{ "type": "text", "text": text }],
        })),
    }
}

fn compact_entry(k: &str, id: &str, prompt: &str, reply: &str) -> NextPrimary {
    NextPrimary {
        key: k.to_string(),
        entry: Some(json!({
            "id": id,
            "lodyTurnId": id,
            "userPrompt": prompt,
            "assistantBlocks": [{ "kind": "text", "text": reply }],
            "outcome": "finished"
        })),
    }
}

fn make_cfg(
    query: &str,
    reverse: bool,
    limit: usize,
    max_windows: usize,
    byte_budget: usize,
    cursor: Option<CursorState>,
) -> SearchConfig {
    let norm = normalize_query(query).expect("valid query");
    SearchConfig {
        sid_hash: short_hash("sess-1"),
        q_hash: short_hash(&norm),
        overlap_bytes: norm.len().saturating_mul(4),
        needle_chars: norm.chars().collect(),
        reverse,
        limit,
        max_windows,
        byte_budget,
        initial_boundary: cursor.as_ref().map(|c| c.key.clone()),
        expected_revision: cursor.as_ref().map(|c| c.rev),
    }
}

#[test]
fn cursor_roundtrips_and_rejects_cross_session_query_or_direction_mismatch() {
    let sid_h = short_hash("sess-1");
    let q_h = short_hash("needle");
    let state = CursorState {
        v: CURSOR_VERSION,
        sid: sid_h.clone(),
        q: q_h.clone(),
        rev: 42,
        dir: "r".to_string(),
        key: key(9),
    };
    let tok = encode_cursor(&state).expect("encode");
    assert_eq!(
        parse_cursor(&tok, &sid_h, &q_h, true).expect("valid"),
        state
    );
    assert!(parse_cursor(&tok, &short_hash("sess-2"), &q_h, true).is_err());
    assert!(parse_search_error(parse_cursor(
        &tok,
        &sid_h,
        &short_hash("other"),
        true
    )));
    assert!(parse_search_error(parse_cursor(&tok, &sid_h, &q_h, false)));
    assert!(parse_search_error(parse_cursor(
        "bad-prefix",
        &sid_h,
        &q_h,
        true
    )));
}

fn parse_search_error<T>(res: Result<T, Error>) -> bool {
    matches!(res, Err(Error::InvalidRequest))
}

#[tokio::test]
async fn empty_middle_page_returns_continuation_and_resumes_without_drops_or_dupes() {
    let k1 = key(10);
    let k2 = key(9);
    let k3 = key(8);

    // Window 1 has zero hits (more=true), window 2 also empty (more=true),
    // window 3 contains the matching entry.
    let windows = [
        NextRoostPage {
            entries: vec![user_entry(&k1, "no match here")],
            scanned: 1,
            more: true,
            continuation: Some(k1.clone()),
            partial: false,
            revision: 11,
        },
        NextRoostPage {
            entries: vec![user_entry(&k2, "still nothing")],
            scanned: 1,
            more: true,
            continuation: Some(k2.clone()),
            partial: false,
            revision: 11,
        },
        NextRoostPage {
            entries: vec![user_entry(&k3, "found NEEDLE in older page")],
            scanned: 1,
            more: false,
            continuation: None,
            partial: false,
            revision: 11,
        },
    ];

    let mut calls = 0usize;
    let first = execute_bounded_search(
        make_cfg("needle", true, 10, 2, DEFAULT_BYTE_BUDGET, None),
        |_, _, _| {
            let page = windows[calls].clone();
            calls += 1;
            async move { Ok(page) }
        },
    )
    .await
    .expect("first page");
    assert!(first.hits.is_empty());
    assert!(first.empty_page);
    assert!(first.has_more);
    assert!(first.partial);
    assert_eq!(first.scanned_windows, 2);

    let tok = first.next_cursor.expect("continuation cursor");
    let parsed = parse_cursor(&tok, &short_hash("sess-1"), &short_hash("needle"), true)
        .expect("cursor parses");
    assert_eq!(parsed.key, k2);

    let second = execute_bounded_search(
        make_cfg("needle", true, 10, 2, DEFAULT_BYTE_BUDGET, Some(parsed)),
        |boundary, _, rev| {
            assert_eq!(boundary.as_deref(), Some(k2.as_str()));
            assert_eq!(rev, Some(11));
            let page = windows[2].clone();
            async move { Ok(page) }
        },
    )
    .await
    .expect("second page");
    assert_eq!(second.hits.len(), 1);
    assert!(!second.empty_page);
    assert!(!second.has_more);
    assert_eq!(second.hits[0].anchor_key, k3);
    let h = &second.hits[0];
    assert_eq!(&h.snippet[h.match_start..h.match_end], "NEEDLE");
}

#[tokio::test]
async fn overlapping_windows_and_legacy_compact_pair_never_duplicate_or_split() {
    let k_new = key(20);
    let k_cmp = key(19);
    let raw_cmp = compact_entry(&k_cmp, "cmp-1", "alpha query", "beta query");

    // Window 1 contains both k_new (1 hit) and k_cmp (2 hits). With limit=2,
    // search must stop BEFORE k_cmp so the next call returns BOTH halves cleanly.
    let page1 = NextRoostPage {
        entries: vec![user_entry(&k_new, "top query"), raw_cmp.clone()],
        scanned: 2,
        more: true,
        continuation: Some(k_cmp.clone()),
        partial: false,
        revision: 5,
    };
    let page2 = NextRoostPage {
        entries: vec![user_entry(&k_new, "top query"), raw_cmp.clone()],
        scanned: 2,
        more: false,
        continuation: None,
        partial: false,
        revision: 5,
    };

    let first = execute_bounded_search(
        make_cfg("query", true, 2, 1, DEFAULT_BYTE_BUDGET, None),
        |_, _, _| {
            let p = page1.clone();
            async move { Ok(p) }
        },
    )
    .await
    .expect("page 1");
    assert_eq!(first.hits.len(), 1);
    assert_eq!(first.hits[0].anchor_key, k_new);
    assert!(first.has_more);

    let tok = first.next_cursor.expect("cursor before k_cmp");
    let parsed =
        parse_cursor(&tok, &short_hash("sess-1"), &short_hash("query"), true).expect("cursor");
    assert_eq!(parsed.key, k_new);

    let second = execute_bounded_search(
        make_cfg("query", true, 2, 1, DEFAULT_BYTE_BUDGET, Some(parsed)),
        |_, _, _| {
            let p = page2.clone();
            async move { Ok(p) }
        },
    )
    .await
    .expect("page 2");
    assert_eq!(second.hits.len(), 2);
    assert_eq!(
        second
            .hits
            .iter()
            .map(|h| h.message_id.as_str())
            .collect::<Vec<_>>(),
        vec!["assistant:cmp-1", "cmp-1"]
    );

    // Jump position resolves directly via existing `anchored_history_frame`.
    assert_eq!(
        jump_position(&second.hits[0]),
        Position::Anchor(TurnId("assistant:cmp-1".into()))
    );
    let located = anchored_history_frame(
        NextRoostPage {
            entries: vec![raw_cmp],
            scanned: 1,
            more: false,
            continuation: None,
            partial: false,
            revision: 5,
        },
        &k_cmp,
        &second.hits[0].message_id,
    )
    .expect("locate succeeds");
    let src = anchor_source_for_test(located, Arc::new(Mutex::new(Cursors::default())));
    let req = PageRequest {
        query: Query::History {
            workspace_id: WorkspaceId("lw_test".into()),
            session_id: SessionId("sess-1".into()),
            projection: Projection::Messages,
        },
        window: Window {
            at: jump_position(&second.hits[0]),
            rows: 1,
            bytes: MESSAGE_BYTES,
        },
    };
    let reply = lody_app_service::read(&Allow, &src, CAPS, 0, &req).expect("read located page");
    assert_eq!(
        reply
            .result
            .page
            .items
            .iter()
            .map(|m| m.id.0.as_str())
            .collect::<Vec<_>>(),
        vec!["assistant:cmp-1"]
    );
}

#[tokio::test]
async fn revision_change_fails_closed_with_stale_and_unavailable_marks_partial() {
    let k1 = key(3);
    let stale_res = execute_bounded_search(
        make_cfg(
            "hi",
            true,
            10,
            1,
            DEFAULT_BYTE_BUDGET,
            Some(CursorState {
                v: CURSOR_VERSION,
                sid: short_hash("sess-1"),
                q: short_hash("hi"),
                rev: 1,
                dir: "r".to_string(),
                key: key(4),
            }),
        ),
        |_, _, _| {
            let k1 = k1.clone();
            async move {
                Ok(NextRoostPage {
                    entries: vec![user_entry(&k1, "hi")],
                    scanned: 1,
                    more: false,
                    continuation: None,
                    partial: false,
                    revision: 2,
                })
            }
        },
    )
    .await;
    assert!(matches!(stale_res, Err(Error::Stale)));

    let partial_res = execute_bounded_search(
        make_cfg("hi", true, 10, 1, DEFAULT_BYTE_BUDGET, None),
        |_, _, _| {
            let k1 = k1.clone();
            async move {
                Ok(NextRoostPage {
                    entries: vec![
                        NextPrimary {
                            key: key(4),
                            entry: None,
                        },
                        user_entry(&k1, "hi"),
                    ],
                    scanned: 2,
                    more: false,
                    continuation: None,
                    partial: false,
                    revision: 2,
                })
            }
        },
    )
    .await
    .expect("partial ok");
    assert!(partial_res.partial);
    assert_eq!(partial_res.hits.len(), 1);
}

#[test]
fn finds_match_across_32k_preview_boundary_via_bounded_chunk_streaming() {
    let prefix = "a".repeat(32 * 1024 - 10);
    let full = format!("{prefix}CROSS_BOUNDARY_HIT tail");
    let entry = json!({
        "id": "long-1",
        "role": "assistant",
        "userTurnId": "u-1",
        "items": [{ "type": "text", "text": full }]
    });
    let msg = message::project(&entry).pop().expect("projected");
    let needle = "cross_boundary_hit";
    let (snippet, start, end) = scan_message_match(
        &entry,
        &msg,
        &needle.chars().collect::<Vec<_>>(),
        needle.len() * 4,
    )
    .expect("scan ok")
    .expect("match found");
    assert_eq!(&snippet[start..end], "CROSS_BOUNDARY_HIT");
}
