use super::*;
use lody_client::desktop_workspace::NextPrimary;
use serde_json::json;

const K0: &str = "00000000000000000000000000000008";
const K1: &str = "00000000000000000000000000000010";
pub(super) struct Allow;
impl Authority for Allow {
    fn check(&self, _: &Query) -> Access {
        Access::Allowed(ScopeId(1))
    }
}

fn query(sid: &str) -> Query {
    Query::History {
        workspace_id: WorkspaceId("lw_test".into()),
        session_id: SessionId(sid.into()),
        projection: Projection::Messages,
    }
}

fn sample(body: &str) -> Vec<NextPrimary> {
    vec![
        NextPrimary {
            key: K0.into(),
            entry: Some(json!({"id":"u0","role":"user","items":[{"type":"text","text":body}]})),
        },
        NextPrimary {
            key: K1.into(),
            entry: Some(json!({"id":"u1","role":"user","items":[{"type":"text","text":body}]})),
        },
        NextPrimary {
            key: K1.into(),
            entry: Some(
                json!({"id":"a1","userTurnId":"u1","role":"assistant","items":[{"type":"text","text":body}]}),
            ),
        },
    ]
}

fn raw_slice(
    entries: &[NextPrimary],
    reverse: bool,
    boundary: Option<&str>,
    limit: usize,
    rev: u64,
) -> NextRoostPage {
    let matched: Vec<_> = if reverse {
        entries
            .iter()
            .rev()
            .filter(|e| boundary.is_none_or(|b| e.key.as_str() < b))
            .cloned()
            .collect()
    } else {
        entries
            .iter()
            .filter(|e| boundary.is_none_or(|b| e.key.as_str() > b))
            .cloned()
            .collect()
    };
    let (mut taken, mut keys, mut last) = (Vec::new(), 0usize, None);
    for item in &matched {
        if last != Some(item.key.as_str()) {
            if keys >= limit {
                break;
            }
            keys += 1;
            last = Some(item.key.as_str());
        }
        taken.push(item.clone());
    }
    let more = taken.len() < matched.len();
    let continuation = more.then(|| taken.last().map(|e| e.key.clone())).flatten();
    NextRoostPage {
        scanned: taken.len(),
        entries: taken,
        more,
        continuation,
        partial: false,
        revision: rev,
    }
}

fn fetch(
    cursors: &Arc<Mutex<Cursors>>,
    entries: &[NextPrimary],
    q: &Query,
    window: Window,
    rev: u64,
) -> Result<Page, Error> {
    let seek = cursors.lock().seek(q, &window.at)?;
    let reverse = !matches!(window.at, Position::After(_));
    let boundary = history_boundary(seek.as_ref(), reverse)?;
    let raw = raw_slice(
        entries,
        reverse,
        boundary.as_deref(),
        usize::from(window.rows),
        rev,
    );
    let frame = history_with_projection(raw, reverse, seek.as_ref(), Projection::Messages)?;
    let src = Source {
        frame: Arc::new(Mutex::new(Some(frame))),
        cursors: Arc::clone(cursors),
    };
    let req = PageRequest {
        query: q.clone(),
        window,
    };
    Ok(
        lody_app_service::read(&Allow, &src, super::super::CAPS, 1, &req)?
            .result
            .page,
    )
}

fn ids(page: &Page) -> Vec<&str> {
    page.items.iter().map(|m| m.id.0.as_str()).collect()
}

#[test]
fn an_unconfirmed_edit_preserves_paging_without_exposing_old_text() -> Result<(), Error> {
    let mut entries = sample("healthy");
    entries.truncate(2);
    entries.last_mut().ok_or(Error::Gap)?.entry = None;
    let cursors = Arc::new(Mutex::new(Cursors::default()));
    let q = query("s1");
    let read = |at| {
        fetch(
            &cursors,
            &entries,
            &q,
            Window {
                at,
                rows: 1,
                bytes: MESSAGE_BYTES,
            },
            5,
        )
    };
    let page = read(Position::Tail)?;
    let row = page.items.first().ok_or(Error::Gap)?;
    assert_eq!(row.detail, Some(RowDetail::Unavailable {}));
    assert!(row.body.is_empty());
    let previous = read(Position::Before(
        page.info.before.clone().ok_or(Error::Gap)?,
    ))?;
    assert_eq!(ids(&previous), vec!["u0"]);
    assert_eq!(
        read(Position::After(previous.info.after.ok_or(Error::Gap)?))?.items,
        page.items
    );
    Ok(())
}

#[test]
fn same_key_pair_pages_and_truncates_and_rejects_bad_cursors() -> Result<(), Error> {
    let entries = sample(&"x".repeat(48));
    let cursors = Arc::new(Mutex::new(Cursors::default()));
    let (q, other) = (query("s1"), query("s2"));
    let w = |at, rows, bytes| Window { at, rows, bytes };

    // Backward limit=1 splits same-key user + assistant without skipping or duplicating.
    let p_a1 = fetch(
        &cursors,
        &entries,
        &q,
        w(Position::Tail, 1, MESSAGE_BYTES),
        5,
    )?;
    let b1 = p_a1.info.before.clone().ok_or(Error::Gap)?;
    assert_eq!((ids(&p_a1), p_a1.info.after.as_deref()), (vec!["a1"], None));
    let p_u1 = fetch(
        &cursors,
        &entries,
        &q,
        w(Position::Before(b1.clone()), 1, MESSAGE_BYTES),
        5,
    )?;
    let b2 = p_u1.info.before.clone().ok_or(Error::Gap)?;
    assert_eq!(ids(&p_u1), vec!["u1"]);
    let p_u0 = fetch(
        &cursors,
        &entries,
        &q,
        w(Position::Before(b2), 1, MESSAGE_BYTES),
        5,
    )?;
    let a0 = p_u0.info.after.clone().ok_or(Error::Gap)?;
    assert_eq!(
        (ids(&p_u0), p_u0.info.before.as_deref()),
        (vec!["u0"], None)
    );

    // Forward limit=1 walks back through the same-key pair in display order.
    let f_u1 = fetch(
        &cursors,
        &entries,
        &q,
        w(Position::After(a0), 1, MESSAGE_BYTES),
        5,
    )?;
    let a1 = f_u1.info.after.clone().ok_or(Error::Gap)?;
    assert_eq!(ids(&f_u1), vec!["u1"]);
    let f_a1 = fetch(
        &cursors,
        &entries,
        &q,
        w(Position::After(a1), 1, MESSAGE_BYTES),
        5,
    )?;
    assert_eq!((ids(&f_a1), f_a1.info.after.as_deref()), (vec!["a1"], None));

    // Byte truncation splits the same-key pair cleanly with identical rows/bytes.
    let one_row = Reply {
        id: u32::MAX,
        result: Snapshot {
            scope_id: ScopeId(1),
            push: None,
            page: p_u1,
        },
    };
    let budget = encoded_len(&one_row, MESSAGE_BYTES)? + 16;
    let t1 = fetch(&cursors, &entries, &q, w(Position::Tail, 4, budget), 5)?;
    let tb1 = t1.info.before.clone().ok_or(Error::Gap)?;
    assert_eq!(ids(&t1), vec!["a1"]);
    let t2 = fetch(
        &cursors,
        &entries,
        &q,
        w(Position::Before(tb1), 4, budget),
        5,
    )?;
    let tb2 = t2.info.before.clone().ok_or(Error::Gap)?;
    assert_eq!(ids(&t2), vec!["u1"]);
    let t3 = fetch(
        &cursors,
        &entries,
        &q,
        w(Position::Before(tb2), 4, budget),
        5,
    )?;
    assert_eq!((ids(&t3), t3.info.before.as_deref()), (vec!["u0"], None));

    // Cross-query, wrong-direction, stale-revision, and unknown tokens are rejected.
    assert_eq!(
        fetch(
            &cursors,
            &entries,
            &other,
            w(Position::Before(b1.clone()), 1, MESSAGE_BYTES),
            5
        ),
        Err(Error::Stale)
    );
    assert_eq!(
        fetch(
            &cursors,
            &entries,
            &q,
            w(Position::After(b1.clone()), 1, MESSAGE_BYTES),
            5
        ),
        Err(Error::Stale)
    );
    assert_eq!(
        fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before(b1), 1, MESSAGE_BYTES),
            6
        ),
        Err(Error::Stale)
    );
    assert_eq!(
        fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before("bogus".into()), 1, MESSAGE_BYTES),
            5
        ),
        Err(Error::Stale)
    );
    Ok(())
}

#[test]
fn empty_page_continuation_is_preserved_in_frame_snapshot() -> Result<(), Error> {
    let cursors = Arc::new(Mutex::new(Cursors::default()));
    let q = query("s1");
    let anchor = Anchor::History {
        key: K0.to_owned(),
        include_sibling: false,
    };
    for (at, expect_before) in [
        (Position::Tail, true),
        (Position::After("resume".into()), false),
    ] {
        let src = Source {
            frame: Arc::new(Mutex::new(Some(Frame {
                revision: 7,
                rows: Vec::new(),
                partial: true,
                continuation: Some(anchor.clone()),
            }))),
            cursors: Arc::clone(&cursors),
        };
        let req = PageRequest {
            query: q.clone(),
            window: Window {
                at,
                rows: 10,
                bytes: MESSAGE_BYTES,
            },
        };
        let page = lody_app_service::read(&Allow, &src, super::super::CAPS, 1, &req)?
            .result
            .page;
        assert!(page.items.is_empty());
        assert_eq!(page.info.coverage, Coverage::Partial);
        if expect_before {
            assert!(page.info.before.is_some());
            assert!(page.info.after.is_none());
        } else {
            assert!(page.info.after.is_some());
            assert!(page.info.before.is_none());
        }
    }
    Ok(())
}

#[test]
fn badge_revision_is_monotonic_and_suppresses_unchanged_counts() {
    assert_eq!(next_badge_revision(None, (0, 0)), (1, (0, 0)));
    // Initial revision is fixed at 1, independent of Meta cut.
    let initial = next_badge_revision(None, (1, 0));
    assert_eq!(initial, (1, (1, 0)));

    // Unrelated Meta edits leaving counts unchanged keep the revision stable across views.
    let unchanged = next_badge_revision(Some(initial), (1, 0));
    assert_eq!(unchanged, (1, (1, 0)));

    // Count changes bump strictly monotonically and never regress on revert.
    let bumped = next_badge_revision(Some(unchanged), (2, 0));
    assert_eq!(bumped, (2, (2, 0)));
    let reverted = next_badge_revision(Some(bumped), (1, 0));
    assert_eq!(reverted, (3, (1, 0)));
    assert_eq!(
        next_badge_revision(Some((u32::MAX, (0, 0))), (0, 1)),
        (1, (0, 1))
    );

    let frame = badge_frame(reverted.0, reverted.1.0, reverted.1.1);
    assert_eq!(frame.revision, 3);
    assert!(!frame.partial);
    assert!(frame.continuation.is_none());
    assert_eq!(frame.rows.len(), 1);
    let row = &frame.rows[0];
    assert_eq!(row.message.id, TurnId(BADGE_ROW_ID.to_owned()));
    assert_eq!(row.message.version, Revision(3));
    assert!(row.message.body.is_empty());
    assert_eq!(
        row.message.detail,
        Some(RowDetail::Badge {
            unread: 1,
            waiting: 0
        })
    );
    assert!(row.before.is_none());
    assert!(row.after.is_none());
}

#[test]
fn history_page_error_maps_catching_up_only_for_bounded_unavailable() {
    let catching_up = || {
        PortError::with_code(
            lody_ports::ErrorCode::RoostCatchingUp,
            "next_roost_catching_up",
        )
    };
    assert_eq!(history_page_error(true, catching_up()), Error::CatchingUp);
    assert_eq!(history_page_error(false, catching_up()), Error::Busy);
    assert_eq!(
        history_page_error(
            true,
            PortError::new(PortErrorKind::Unavailable, "next_roost_catching_up"),
        ),
        Error::Busy
    );
    assert_eq!(
        history_page_error(
            true,
            PortError::new(PortErrorKind::Unavailable, "next_roost_index_busy"),
        ),
        Error::Busy
    );
    assert_eq!(
        history_page_error(
            true,
            PortError::new(PortErrorKind::Conflict, "next_roost_catching_up"),
        ),
        Error::Stale
    );
    assert_eq!(
        history_page_error(
            true,
            PortError::new(PortErrorKind::Forbidden, "next_roost_catching_up"),
        ),
        Error::Unauthorized
    );
    assert_eq!(
        history_page_error(
            true,
            PortError::new(PortErrorKind::InvalidInput, "next_roost_catching_up"),
        ),
        Error::InvalidRequest
    );
}

#[test]
fn cancelled_sync_preserves_existing_shared_catalog_state() {
    let mut catalog = list::Catalog::default();
    let make_row = |id: &str, title: &str, unread: bool| {
        let mut m = serde_json::Map::new();
        m.insert("userId".into(), serde_json::json!("local:owner"));
        m.insert("machineId".into(), serde_json::json!("m-1"));
        m.insert("historyBackend".into(), serde_json::json!("roost"));
        m.insert("title".into(), serde_json::json!(title));
        m.insert("createdAt".into(), serde_json::json!(100));
        m.insert(
            "lastMessageAt".into(),
            serde_json::json!(if unread { 200 } else { 100 }),
        );
        m.insert("lastReadAt".into(), serde_json::json!(100));
        if unread {
            m.insert("unreadMessageAt".into(), serde_json::json!(200));
        }
        (id.to_owned(), list::ProjectedRow::from_meta(id, &m))
    };

    let live = CancellationToken::new();
    let changed = apply_sync(
        &mut catalog,
        true,
        1,
        vec![make_row("s-old", "Old", true)],
        &live,
    )
    .expect("initial snapshot");
    assert_eq!(changed, 1);
    assert_eq!(catalog.through, Some(1));
    assert_eq!(catalog.badge(), (1, 0));
    assert_eq!(catalog.len(), 1);

    // A cancelled full rebuild or delta must return Closed without corrupting the shared catalog.
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert_eq!(
        apply_sync(
            &mut catalog,
            true,
            2,
            vec![make_row("s-new", "New", false)],
            &cancelled,
        ),
        Err(Error::Closed)
    );
    assert_eq!(catalog.through, Some(1));
    assert_eq!(catalog.badge(), (1, 0));
    assert_eq!(catalog.len(), 1);

    assert_eq!(
        apply_sync(
            &mut catalog,
            false,
            2,
            vec![("s-old".to_owned(), None)],
            &cancelled,
        ),
        Err(Error::Closed)
    );
    assert_eq!(catalog.through, Some(1));
    assert_eq!(catalog.badge(), (1, 0));
    assert_eq!(catalog.len(), 1);

    // An uncancelled rebuild cleanly replaces the snapshot.
    let replaced = apply_sync(
        &mut catalog,
        true,
        2,
        vec![make_row("s-new", "New", false)],
        &live,
    )
    .expect("uncancelled rebuild");
    assert_eq!(replaced, 1);
    assert_eq!(catalog.through, Some(2));
    assert_eq!(catalog.badge(), (0, 0));
    assert_eq!(catalog.len(), 1);
}

#[test]
fn rebuild_catalog_streaming_matches_batch_and_is_atomic_on_cancel_or_error() {
    let meta = |title: &str, status: &str, parent: Option<&str>, unread: bool| {
        let mut m = serde_json::Map::new();
        m.insert("machineId".into(), serde_json::json!("m-1"));
        m.insert("title".into(), serde_json::json!(title));
        m.insert("status".into(), serde_json::json!({ "type": status }));
        m.insert("isArchived".into(), serde_json::json!(false));
        m.insert("createdAt".into(), serde_json::json!(100));
        m.insert("lastMessageAt".into(), serde_json::json!(200));
        m.insert(
            "lastReadAt".into(),
            serde_json::json!(if unread { 100 } else { 200 }),
        );
        if unread {
            m.insert("unreadMessageAt".into(), serde_json::json!(200));
        }
        if let Some(pid) = parent {
            m.insert("parentSessionId".into(), serde_json::json!(pid));
        }
        m
    };
    let rows = [
        (
            "c-1",
            Some(meta("Child", "waiting_permission", Some("s-1"), false)),
        ),
        ("s-1", Some(meta("Parent", "idle", None, true))),
        ("s-2", Some(meta("Second", "idle", None, false))),
        ("s-skip", None),
    ];

    let mut expected = list::Catalog::default();
    let batch: Vec<_> = rows
        .iter()
        .filter_map(|(id, m)| {
            m.as_ref()
                .and_then(|obj| list::ProjectedRow::from_meta(id, obj))
                .map(|r| ((*id).to_owned(), Some(r)))
        })
        .collect();
    let exp_changed = expected.advance_with_children(9, batch);

    let live = CancellationToken::new();
    let mut streamed = list::Catalog::default();
    let (visited, changed) = rebuild_catalog_streaming(&mut streamed, &live, |apply| {
        for (id, m) in &rows {
            let proj = m
                .as_ref()
                .and_then(|obj| list::ProjectedRow::from_meta(id, obj));
            apply(id, proj)?;
        }
        Ok(9)
    })
    .expect("streaming rebuild");
    assert_eq!((visited, changed), (rows.len(), exp_changed));
    assert_eq!(streamed.through, Some(9));
    assert_eq!(streamed.len(), expected.len());
    assert_eq!(streamed.badge(), expected.badge());
    assert_eq!(streamed.badge(), (0, 1));
    assert_eq!(
        streamed.children_page("s-1", None, 10),
        expected.children_page("s-1", None, 10)
    );
    assert_eq!(streamed.children_page("s-1", None, 10).expect("kids").0, 9);
    let (view, examined) = streamed
        .select(
            SessionFilter::default(),
            SessionSort::Updated,
            SessionGroup::None,
        )
        .expect("default view");
    assert_eq!((view.revision, examined, view.rows.len()), (9, 0, 2));

    // Cancel mid-visit leaves the previous snapshot untouched.
    let mid_cancel = CancellationToken::new();
    assert_eq!(
        rebuild_catalog_streaming(&mut streamed, &mid_cancel, |apply| {
            apply(
                "s-other",
                list::ProjectedRow::from_meta("s-other", &meta("Other", "idle", None, true)),
            )?;
            mid_cancel.cancel();
            apply("s-never", None)?;
            Ok(10)
        }),
        Err(Error::Closed)
    );
    assert_eq!(streamed.through, Some(9));
    assert_eq!(streamed.len(), 2);
    assert_eq!(streamed.badge(), (0, 1));

    // Error mid-visit also leaves the previous snapshot untouched.
    assert_eq!(
        rebuild_catalog_streaming(&mut streamed, &live, |apply| {
            apply(
                "s-other",
                list::ProjectedRow::from_meta("s-other", &meta("Other", "idle", None, true)),
            )?;
            Err(Error::Busy)
        }),
        Err(Error::Busy)
    );
    assert_eq!(streamed.through, Some(9));
    assert_eq!(streamed.len(), 2);
    assert_eq!(streamed.badge(), (0, 1));
}

#[test]
fn reader_group_revokes_once_rejects_late_joiners_and_prunes_closed_members() {
    let group: ReaderGroup<u8> = ReaderGroup::default();
    let h1 = Arc::new(1u8);
    let h2 = Arc::new(2u8);
    let h3 = Arc::new(3u8);
    let ephemeral = Arc::new(4u8);

    assert!(group.is_active());
    assert!(group.register(&h1));
    assert!(group.register(&h2));
    assert!(group.register(&ephemeral));
    drop(ephemeral);

    // Unregistering one closed window prunes dead entries and never retires the group.
    group.unregister(&h1);
    assert!(group.is_active());
    assert!(group.register(&h1));
    assert!(group.register(&h1));

    // Revocation detaches the entire group once and permanently blocks new admissions.
    let revoked = group.revoke();
    assert_eq!(revoked.len(), 2);
    assert!(!group.is_active());
    assert!(!group.register(&h3));
    assert!(group.revoke().is_empty());
}

fn loro_msg(id: &str, role: &str, text: &str) -> serde_json::Value {
    json!({"id":id,"role":role,"items":[{"type":"text","text":text}]})
}

#[tokio::test]
async fn loro_history_pages_bidirectionally_skips_non_messages_and_enforces_stale()
-> Result<(), Error> {
    let rows = vec![
        loro_msg("u0", "user", "first"),
        json!({"id":"c0","userPrompt":"legacy","assistantBlocks":[{"kind":"text","text":"x"}]}),
        json!({"id":"x0","role":"tool","items":[]}),
        loro_msg("a0", "assistant", "reply"),
        json!({"id":"s0","role":"system","items":[
            {"type":"text","text":"internal only"},
            {"type":"system_notice","text":"note"}
        ]}),
    ];
    let room_tx_id = 42u64;
    let cursors = Arc::new(Mutex::new(Cursors::default()));
    let q = query("loro-1");
    let read = |at: Position, limit: u16, rev: u64| {
        let cursors = Arc::clone(&cursors);
        let rows = rows.clone();
        let q = q.clone();
        async move {
            let seek = cursors.lock().seek(&q, &at)?;
            let reverse = !matches!(at, Position::After(_));
            let frame =
                fetch_loro_history_frame(reverse, seek.as_ref(), usize::from(limit), |req| {
                    let rows = rows.clone();
                    async move {
                        if req
                            .expected_room_tx_id
                            .is_some_and(|expected| expected != rev)
                        {
                            return Err(PortError::new(
                                PortErrorKind::Conflict,
                                "next_loro_history_revision_changed",
                            ));
                        }
                        let len = rows.len() as u64;
                        let (start, end) = match (req.start, req.end) {
                            (None, None) => (len.saturating_sub(req.limit), len),
                            (None, Some(e)) => (e.saturating_sub(req.limit), e),
                            (Some(s), None) => (s, s.saturating_add(req.limit).min(len)),
                            (Some(s), Some(e)) => (s, e),
                        };
                        Ok(NextLoroHistoryWindow {
                            len,
                            start,
                            end,
                            room_tx_id: rev,
                            rows: rows[start as usize..end as usize].to_vec(),
                            truncated: false,
                        })
                    }
                })
                .await?;
            let src = Source {
                frame: Arc::new(Mutex::new(Some(frame))),
                cursors,
            };
            let req = PageRequest {
                query: q,
                window: Window {
                    at,
                    rows: limit,
                    bytes: MESSAGE_BYTES,
                },
            };
            Ok(
                lody_app_service::read(&Allow, &src, super::super::CAPS, 1, &req)?
                    .result
                    .page,
            )
        }
    };

    // LocalRead returns a backward scan in chronological order.
    let tail = read(Position::Tail, 2, room_tx_id).await?;
    assert_eq!(ids(&tail), vec!["a0", "s0"]);
    assert_eq!(tail.items[1].body, "note");
    assert!(tail.info.after.is_none());
    let b1 = tail.info.before.clone().ok_or(Error::Gap)?;

    // Empty page over non-message rows preserves a progressing backward continuation.
    let empty = read(Position::Before(b1.clone()), 2, room_tx_id).await?;
    assert!(empty.items.is_empty());
    assert_eq!(empty.info.coverage, Coverage::Partial);
    let b2 = empty.info.before.clone().ok_or(Error::Gap)?;

    let oldest = read(Position::Before(b2), 2, room_tx_id).await?;
    assert_eq!(ids(&oldest), vec!["u0"]);
    assert!(oldest.info.before.is_none());
    let a0 = oldest.info.after.clone().ok_or(Error::Gap)?;

    // Forward paging walks back through the empty window to assistant + system.
    let fwd_empty = read(Position::After(a0), 2, room_tx_id).await?;
    assert!(fwd_empty.items.is_empty());
    assert_eq!(fwd_empty.info.coverage, Coverage::Partial);
    let a1 = fwd_empty.info.after.clone().ok_or(Error::Gap)?;

    let fwd_end = read(Position::After(a1), 2, room_tx_id).await?;
    assert_eq!(fwd_end.items, tail.items);
    assert!(fwd_end.info.after.is_none());

    // Revision change invalidates Loro cursor; Roost/list anchors reject Loro and vice versa.
    assert_eq!(
        read(Position::Before(b1.clone()), 2, room_tx_id + 1).await,
        Err(Error::Stale)
    );
    assert_eq!(
        history_boundary(Some(&(room_tx_id, Anchor::Loro(2))), true),
        Err(Error::Stale)
    );
    assert_eq!(
        loro_seek(Some(&(
            room_tx_id,
            Anchor::History {
                key: K0.to_owned(),
                include_sibling: false,
            }
        ))),
        Err(Error::Stale)
    );
    Ok(())
}

#[tokio::test]
async fn loro_history_narrows_reverse_truncation_and_marks_oversized_row_unavailable()
-> Result<(), Error> {
    let mut requested = Vec::new();
    let frame = fetch_loro_history_frame(true, None, 100, |req| {
        requested.push((req.start, req.end, req.limit, req.expected_room_tx_id));
        async move {
            assert!(req.limit <= MAX_NEXT_LORO_WINDOW_ROWS);
            if req.limit > 2 {
                Ok(NextLoroHistoryWindow {
                    len: 10,
                    start: 0,
                    end: 3,
                    room_tx_id: 9,
                    rows: vec![
                        loro_msg("m0", "user", "a"),
                        loro_msg("m1", "user", "b"),
                        loro_msg("m2", "user", "c"),
                    ],
                    truncated: true,
                })
            } else {
                let end = req.end.unwrap_or(10);
                Ok(NextLoroHistoryWindow {
                    len: 10,
                    start: end - 2,
                    end,
                    room_tx_id: 9,
                    rows: vec![
                        loro_msg("m8", "user", "h"),
                        loro_msg("m9", "assistant", "i"),
                    ],
                    truncated: false,
                })
            }
        }
    })
    .await?;
    // First request clamped to 64; narrowed reverse retries keep end=10 and room_tx_id=9.
    assert_eq!(requested[0], (None, None, MAX_NEXT_LORO_WINDOW_ROWS, None));
    assert_eq!(
        requested.last().copied(),
        Some((None, Some(10), 2, Some(9)))
    );
    assert_eq!(
        frame
            .rows
            .iter()
            .map(|r| r.message.id.0.as_str())
            .collect::<Vec<_>>(),
        vec!["m9", "m8"]
    );
    assert_eq!(frame.rows[1].before, Some(Anchor::Loro(8)));
    assert!(frame.rows[0].after.is_none());

    // Oversized single row narrows to limit=1, probes (len, room_tx_id), emits Unavailable.
    let mut oversized_calls = Vec::new();
    let seek = (9u64, Anchor::Loro(4));
    let unavailable = fetch_loro_history_frame(true, Some(&seek), 4, |req| {
        oversized_calls.push((req.start, req.end, req.limit));
        async move {
            if req.start == Some(0) && req.end == Some(0) {
                return Ok(NextLoroHistoryWindow {
                    len: 5,
                    start: 0,
                    end: 0,
                    room_tx_id: 9,
                    rows: Vec::new(),
                    truncated: false,
                });
            }
            Err(PortError::with_code(
                lody_ports::ErrorCode::HistoryBudgetExceeded,
                "next_loro_history_budget_exceeded",
            ))
        }
    })
    .await?;
    assert_eq!(oversized_calls.last().copied(), Some((Some(0), Some(0), 1)));
    assert_eq!(unavailable.rows.len(), 1);
    assert_eq!(
        unavailable.rows[0].message.detail,
        Some(RowDetail::Unavailable {})
    );
    assert_eq!(unavailable.rows[0].before, Some(Anchor::Loro(3)));
    assert_eq!(unavailable.rows[0].after, Some(Anchor::Loro(4)));
    Ok(())
}

#[tokio::test]
async fn history_backend_guard_rejects_switch_before_and_after_read_including_errors() {
    let empty = || Frame {
        revision: 1,
        rows: Vec::new(),
        partial: false,
        continuation: None,
    };

    // Pre-read switch refuses to touch the wrong backend.
    let mut called = false;
    let err = read_history_with_backend_guard(
        Some(HistoryBackend::Loro),
        || Ok(HistoryBackend::Roost),
        |_| async {
            called = true;
            Ok(empty())
        },
    )
    .await;
    assert_eq!(err.err(), Some(Error::Stale));
    assert!(!called);

    // Mid-read switch turns both Ok and Err from the old backend into Stale.
    for read_err in [None, Some(Error::Busy), Some(Error::CatchingUp)] {
        let mut checks = [Ok(HistoryBackend::Loro), Ok(HistoryBackend::Roost)].into_iter();
        let res = read_history_with_backend_guard(
            Some(HistoryBackend::Loro),
            || checks.next().unwrap_or(Err(Error::InvalidRequest)),
            |backend| async move {
                assert_eq!(backend, HistoryBackend::Loro);
                match read_err {
                    Some(e) => Err(e),
                    None => Ok(empty()),
                }
            },
        )
        .await;
        assert_eq!(res.err(), Some(Error::Stale));
    }

    // Mid-read revocation overrides the backend's error instead of leaking Busy.
    let mut checks = [Ok(HistoryBackend::Loro), Err(Error::Unauthorized)].into_iter();
    let revoked = read_history_with_backend_guard(
        None,
        || checks.next().unwrap_or(Err(Error::InvalidRequest)),
        |_| async { Err(Error::Busy) },
    )
    .await;
    assert_eq!(revoked.err(), Some(Error::Unauthorized));

    // Stable backend preserves the original backend error.
    let unchanged = read_history_with_backend_guard(
        Some(HistoryBackend::Roost),
        || Ok(HistoryBackend::Roost),
        |_| async { Err(Error::CatchingUp) },
    )
    .await;
    assert_eq!(unchanged.err(), Some(Error::CatchingUp));
}

#[tokio::test]
async fn initial_loro_tail_narrowing_maps_known_revision_conflict_to_stale() {
    let mut calls = 0usize;
    let err = fetch_loro_history_frame(true, None, 100, |req| {
        calls += 1;
        let n = calls;
        async move {
            if n == 1 {
                assert_eq!(req.expected_room_tx_id, None);
                Ok(NextLoroHistoryWindow {
                    len: 10,
                    start: 0,
                    end: 3,
                    room_tx_id: 7,
                    rows: vec![
                        loro_msg("m0", "user", "a"),
                        loro_msg("m1", "user", "b"),
                        loro_msg("m2", "user", "c"),
                    ],
                    truncated: true,
                })
            } else {
                assert_eq!(req.expected_room_tx_id, Some(7));
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    "next_loro_history_revision_changed",
                ))
            }
        }
    })
    .await;
    assert_eq!(calls, 2);
    assert_eq!(err.err(), Some(Error::Stale));

    // Same when Conflict arrives on the single-row probe after `known_rev` is pinned.
    let mut probe_calls = 0usize;
    let probe_err = fetch_loro_history_frame(true, None, 2, |req| {
        probe_calls += 1;
        let n = probe_calls;
        async move {
            match n {
                1 => Ok(NextLoroHistoryWindow {
                    len: 10,
                    start: 0,
                    end: 1,
                    room_tx_id: 7,
                    rows: vec![loro_msg("m0", "user", "a")],
                    truncated: true,
                }),
                2 => {
                    assert_eq!(req.limit, 1);
                    assert_eq!(req.expected_room_tx_id, Some(7));
                    Err(PortError::with_code(
                        lody_ports::ErrorCode::HistoryBudgetExceeded,
                        "next_loro_history_budget_exceeded",
                    ))
                }
                _ => {
                    assert_eq!((req.start, req.end, req.limit), (Some(0), Some(0), 1));
                    assert_eq!(req.expected_room_tx_id, Some(7));
                    Err(PortError::new(
                        PortErrorKind::Conflict,
                        "next_loro_history_revision_changed",
                    ))
                }
            }
        }
    })
    .await;
    assert_eq!(probe_calls, 3);
    assert_eq!(probe_err.err(), Some(Error::Stale));
}

#[test]
fn loro_body_hints_record_only_delivered_truncated_rows_and_fail_closed() -> Result<(), Error> {
    let q = query("loro-body-1");
    let Query::History { ref session_id, .. } = q else {
        unreachable!();
    };
    let long_text = "x".repeat(40_000);
    let short_entry = loro_msg("s1", "assistant", "short");
    let long_entry = loro_msg("l1", "assistant", &long_text);
    let long_msg = project_loro_row(&long_entry).ok_or(Error::Stale)?;
    let long_ver = long_msg.version;
    let long_preview_len = long_msg.body.len() as u32;
    assert!(matches!(
        long_msg.detail,
        Some(RowDetail::Message {
            truncated: true,
            ..
        })
    ));

    let cursors = Arc::new(Mutex::new(Cursors::default()));
    let deliver_rows = |rows: Vec<serde_json::Value>, rev: u64, max_rows: u16, bytes: u32| {
        let win = NextLoroHistoryWindow {
            len: rows.len() as u64,
            start: 0,
            end: rows.len() as u64,
            room_tx_id: rev,
            rows,
            truncated: false,
        };
        let frame = loro_frame(&win, true, None)?;
        let src = Source {
            frame: Arc::new(Mutex::new(Some(frame))),
            cursors: Arc::clone(&cursors),
        };
        let req = PageRequest {
            query: q.clone(),
            window: Window {
                at: Position::Tail,
                rows: max_rows,
                bytes,
            },
        };
        Ok::<_, Error>(
            lody_app_service::read(&Allow, &src, super::super::CAPS, 1, &req)?
                .result
                .page,
        )
    };
    let deliver =
        |rows: Vec<serde_json::Value>, rev: u64, bytes: u32| deliver_rows(rows, rev, 10, bytes);

    // Non-truncated user row is not cached; delivered assistant row and truncated row are.
    let short_user = loro_msg("u1", "user", "hi");
    let page = deliver(
        vec![short_user, short_entry.clone(), long_entry.clone()],
        10,
        MESSAGE_BYTES,
    )?;
    assert_eq!(page.items.len(), 3);
    let short_user_ver = page.items[0].version;
    let short_asst_ver = page.items[1].version;
    assert_eq!(
        cursors
            .lock()
            .seek_loro_body(session_id, "u1", short_user_ver),
        Err(Error::Stale)
    );
    assert_eq!(
        cursors
            .lock()
            .seek_loro_body(session_id, "s1", short_asst_ver),
        Ok((10, 1))
    );
    let (rev, idx, req) = seek_loro_body_request(&cursors.lock(), session_id, "l1", long_ver)?;
    assert_eq!(
        (rev, idx, req.start, req.end, req.limit),
        (10, 2, Some(2), Some(3), 1)
    );
    assert_eq!(req.expected_room_tx_id, Some(10));

    // Duplicate short assistant `(id, version)` at the same revision also poisons lookup.
    // Cap delivered rows to 1 so `validate_page` accepts the single delivered item while
    // `staged_loro` observes both duplicate rows in the same frame.
    deliver_rows(
        vec![short_entry.clone(), short_entry.clone()],
        10,
        1,
        MESSAGE_BYTES,
    )?;
    assert_eq!(
        cursors
            .lock()
            .seek_loro_body(session_id, "s1", short_asst_ver),
        Err(Error::Stale)
    );

    assert!(matches!(
        deliver(vec![short_entry.clone(), short_entry], 10, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    ));

    // Single-row extraction returns remainder and rejects drift/bounds/version mismatches.
    let one = NextLoroHistoryWindow {
        len: 2,
        start: 1,
        end: 2,
        room_tx_id: 10,
        rows: vec![long_entry.clone()],
        truncated: false,
    };
    let (tail_text, more) = extract_loro_body_chunk(&one, 10, 1, "l1", long_preview_len, long_ver)?;
    assert!(!more);
    assert_eq!(tail_text.len() + long_preview_len as usize, long_text.len());
    assert_eq!(
        extract_loro_body_chunk(&one, 11, 1, "l1", 0, long_ver),
        Err(Error::Stale)
    );
    assert_eq!(
        extract_loro_body_chunk(&one, 10, 1, "other", 0, long_ver),
        Err(Error::Stale)
    );
    assert_eq!(
        extract_loro_body_chunk(&one, 10, 1, "l1", 0, Revision(long_ver.0.wrapping_add(1))),
        Err(Error::Stale)
    );
    let oob = NextLoroHistoryWindow {
        len: 1,
        ..one.clone()
    };
    assert_eq!(
        extract_loro_body_chunk(&oob, 10, 1, "l1", 0, long_ver),
        Err(Error::Stale)
    );

    // Duplicate `(id, version)` at the same revision poisons lookup.
    deliver(
        vec![long_entry.clone(), long_entry.clone()],
        10,
        MESSAGE_BYTES,
    )?;
    assert_eq!(
        cursors.lock().seek_loro_body(session_id, "l1", long_ver),
        Err(Error::Stale)
    );

    // Stale older revision cannot overwrite; newer revision restores unique entry.
    deliver(vec![long_entry.clone()], 9, MESSAGE_BYTES)?;
    assert_eq!(
        cursors.lock().seek_loro_body(session_id, "l1", long_ver),
        Err(Error::Stale)
    );
    deliver(vec![long_entry.clone()], 11, MESSAGE_BYTES)?;
    assert_eq!(
        cursors.lock().seek_loro_body(session_id, "l1", long_ver),
        Ok((11, 0))
    );

    // Cross-page duplicate at same revision poisons again.
    cursors
        .lock()
        .upsert_loro_body(session_id, "l1".to_owned(), long_ver, 11, Some(3));
    assert_eq!(
        cursors.lock().seek_loro_body(session_id, "l1", long_ver),
        Err(Error::Stale)
    );

    // Bounded eviction at 256 entries and `clear()` drops all hints.
    for i in 0..=MAX_LORO_BODY_HINTS {
        cursors.lock().upsert_loro_body(
            session_id,
            format!("cap-{i}"),
            Revision(1),
            12,
            Some(i as u64),
        );
    }
    assert_eq!(cursors.lock().loro_body_count(), MAX_LORO_BODY_HINTS);
    assert_eq!(
        cursors
            .lock()
            .seek_loro_body(session_id, "cap-0", Revision(1)),
        Err(Error::Stale)
    );
    assert_eq!(
        cursors.lock().seek_loro_body(
            session_id,
            &format!("cap-{MAX_LORO_BODY_HINTS}"),
            Revision(1)
        ),
        Ok((12, MAX_LORO_BODY_HINTS as u64))
    );
    cursors.lock().clear();
    assert_eq!(cursors.lock().loro_body_count(), 0);

    // Missing/unknown history backend fails closed with Unauthorized (never falls back).
    let empty = serde_json::Map::new();
    assert_eq!(history_backend(&empty), Err(Error::Unauthorized));
    Ok(())
}

#[test]
fn extract_loro_entry_enforces_revision_range_id_and_version() -> Result<(), Error> {
    let entry = loro_msg("m-7", "assistant", "hello");
    let projected = project_loro_row(&entry).ok_or(Error::Stale)?;
    let win = |room_tx_id: u64, start: u64, end: u64, len: u64, rows| NextLoroHistoryWindow {
        len,
        start,
        end,
        room_tx_id,
        rows,
        truncated: false,
    };
    let ok = extract_loro_entry(
        &win(9, 3, 4, 10, vec![entry.clone()]),
        9,
        3,
        "m-7",
        projected.version,
    )?;
    assert_eq!(ok, entry);
    assert_eq!(
        extract_loro_entry(
            &win(8, 3, 4, 10, vec![entry.clone()]),
            9,
            3,
            "m-7",
            projected.version
        ),
        Err(Error::Stale)
    );
    assert_eq!(
        extract_loro_entry(
            &win(9, 2, 4, 10, vec![entry.clone()]),
            9,
            3,
            "m-7",
            projected.version
        ),
        Err(Error::Stale)
    );
    assert_eq!(
        extract_loro_entry(
            &win(9, 3, 4, 10, vec![entry.clone()]),
            9,
            3,
            "other",
            projected.version
        ),
        Err(Error::Stale)
    );
    assert_eq!(
        extract_loro_entry(
            &win(9, 3, 4, 10, vec![entry]),
            9,
            3,
            "m-7",
            Revision(projected.version.0.wrapping_add(1)),
        ),
        Err(Error::Stale)
    );
    assert_eq!(
        extract_loro_entry(
            &win(9, 3, 4, 10, Vec::new()),
            9,
            3,
            "m-7",
            projected.version
        ),
        Err(Error::Stale)
    );
    Ok(())
}

#[test]
fn canonical_runtime_state_and_interaction_rows_roundtrip_without_secrets() {
    let rt = RuntimeStateRow {
        agent: RuntimeAgentPhase::Running,
        access: RuntimeAccessState::Owner,
        meta: RuntimeMetaState::Ready,
        permissions: RuntimePermissionState::ReadWrite,
        cloud: RuntimeCloudState::NotApplicable,
    };
    let rt_json = serde_json::to_value(rt).expect("runtime state json");
    assert_eq!(
        rt_json,
        serde_json::json!({
            "agent": "running",
            "access": "owner",
            "meta": "ready",
            "permissions": "readWrite",
            "cloud": "notApplicable"
        })
    );
    let rt_detail = RowDetail::RuntimeState(Box::new(rt));
    assert_eq!(
        decode::<RowDetail>(
            &encode(&rt_detail, MESSAGE_BYTES).expect("enc"),
            MESSAGE_BYTES
        )
        .expect("dec"),
        rt_detail
    );

    let sanitized = crate::router_helpers::next_commands::sanitize_interaction_list(
        serde_json::json!({
            "sessionId": "s-1",
            "items": [{
                "requestId": "req-1",
                "toolCallId": "tc-hidden",
                "userTurnId": "u-hidden",
                "assistantId": "a-hidden",
                "generation": 4,
                "requestedAtMs": 1_767_225_600_000u64,
                "deadlineMs": 1_767_225_660_000u64,
                "title": "Run test",
                "kind": "execute",
                "options": [{ "optionId": "allow_once", "name": "Allow", "kind": "allow_once" }],
                "rawInput": { "secret": "sk-never" }
            }]
        }),
        "s-1",
        Some(("conn-1", ScopeId(7))),
    )
    .expect("sanitize");
    let rows = InteractionRow::list_from_sanitized(&sanitized).expect("project rows");
    assert_eq!(rows.len(), 1);
    assert!(rows[0].binding_token.starts_with("bt_"));
    assert!(
        crate::router_helpers::next_commands::lookup_binding(
            "conn-1",
            ScopeId(7),
            "s-1",
            "req-1",
            &rows[0].binding_token,
        )
        .is_some()
    );
    let encoded = encode(
        &RowDetail::Interaction(Box::new(rows[0].clone())),
        MESSAGE_BYTES,
    )
    .expect("encode interaction");
    let wire_str = std::str::from_utf8(&encoded).expect("utf8");
    for forbidden in [
        "toolCallId",
        "userTurnId",
        "assistantId",
        "generation",
        "sk-never",
    ] {
        assert!(!wire_str.contains(forbidden), "leaked {forbidden}");
    }
    assert_eq!(
        decode::<RowDetail>(&encoded, MESSAGE_BYTES).expect("decode interaction"),
        RowDetail::Interaction(Box::new(rows[0].clone()))
    );
}
