use super::*;
use serde_json::json;

fn row(id: &str, obj: &Map<String, Value>, filter: &SessionFilter) -> Option<Message> {
    let mut normalized = filter.clone();
    normalize(&mut normalized);
    Candidate::new(id, obj)?
        .select(&normalized)
        .map(|msg| (*msg).clone())
}

fn base_meta() -> Map<String, Value> {
    json!({
        "userId": "local:owner",
        "machineId": "m-1",
        "title": "Fix Router",
        "createdAt": "2026-01-01T00:00:00.000Z",
        "lastMessageAt": 1_767_225_660_000i64,
        "historyBackend":"roost",
        "isArchived": false,
        "status": { "type": "idle" },
        "project": {
            "kind": "local",
            "localProjectId": "proj-1",
            "name": "Lody Core"
        }
    })
    .as_object()
    .expect("base meta")
    .clone()
}

fn empty_filter() -> SessionFilter {
    SessionFilter {
        search: String::new(),
        archived: false,
        project_id: None,
        machine_id: None,
        status: None,
        unread_only: false,
    }
}

#[test]
fn visible_enforces_local_plaintext_owner_and_rejects_fenced_private_or_malformed_rows() {
    let ok = base_meta();
    assert!(visible("s-1", &ok, "local:owner", "m-1"));
    assert!(!visible("", &ok, "local:owner", "m-1"));
    assert!(!visible("ps1_other_secret", &ok, "local:owner", "m-1"));
    assert!(!visible("s-1", &ok, "local:other", "m-1"));
    assert!(!visible("s-1", &ok, "local:owner", "m-other"));

    let mut old = ok.clone();
    for status in [json!("archived"), json!({"type":"archived"})] {
        old.insert("status".into(), status);
        assert!(visible("s-1", &old, "local:owner", "m-1"));
        assert!(archived(&old));
        assert!(row("s-1", &old, &empty_filter()).is_none());
    }
    let mut owner_mismatch = ok.clone();
    owner_mismatch.insert("ownerUserId".to_string(), json!("local:other"));
    assert!(!visible("s-1", &owner_mismatch, "local:owner", "m-1"));

    let mut wrong_id = ok.clone();
    wrong_id.insert("id".to_string(), json!("s-other"));
    assert!(!visible("s-1", &wrong_id, "local:owner", "m-1"));

    for (key, value) in [
        ("historyBackend", json!("loro")),
        ("historyBackend", Value::Null),
        ("deleted", json!(true)),
        ("isDeleted", json!(true)),
        ("deleted", json!("yes")),
        ("importFence", json!({ "workspaceId": "ws-1" })),
        ("importFence", json!("bad")),
        ("encrypted", json!(true)),
        ("contentMode", json!("e2ee")),
        ("visibility", json!("private")),
        ("isPrivate", json!(true)),
        ("isArchived", json!("false")),
        ("project", json!("not-an-object")),
        ("status", json!(42)),
        ("status", json!("deleted")),
        ("status", json!({ "type": "deleted" })),
        ("createdAt", json!(true)),
    ] {
        let mut bad = ok.clone();
        bad.insert(key.to_string(), value);
        assert!(!visible("s-1", &bad, "local:owner", "m-1"), "{key}");
    }
}

#[test]
fn row_projects_meta_filters_children_and_searches_case_insensitively() {
    let mut meta = base_meta();
    meta.insert("processingUserMsgId".to_string(), json!("turn-9"));
    let msg = row("s-1", &meta, &empty_filter()).expect("visible row");
    assert_eq!(msg.id.0, "s-1");
    assert_eq!(msg.body, "Fix Router");
    let Some(RowDetail::Session {
        machine_id,
        project_id,
        project_name,
        updated_at,
        created_at,
        status,
        archived,
        active_turn_id,
        ..
    }) = msg.detail
    else {
        panic!("expected session detail");
    };
    assert_eq!(machine_id, "m-1");
    assert_eq!(project_id.as_deref(), Some("proj-1"));
    assert_eq!(project_name.as_deref(), Some("Lody Core"));
    assert_eq!(created_at, 1_767_225_600_000);
    assert_eq!(updated_at, 1_767_225_660_000);
    assert_eq!(status, "running");
    assert!(!archived);
    assert_eq!(active_turn_id.as_deref(), Some("turn-9"));

    let mut search_proj = empty_filter();
    search_proj.search = "lody core".to_string();
    assert!(row("s-1", &meta, &search_proj).is_some());

    let mut search_title = empty_filter();
    search_title.search = "ROUTER".to_string();
    assert!(row("s-1", &meta, &search_title).is_some());

    let mut miss = empty_filter();
    miss.search = "missing".to_string();
    assert!(row("s-1", &meta, &miss).is_none());

    let mut child = meta.clone();
    child.insert("parentSessionId".to_string(), json!("s-parent"));
    assert!(row("s-child", &child, &empty_filter()).is_none());

    let mut nested = meta.clone();
    nested.insert("parentConversationId".to_string(), json!("s-parent"));
    assert!(row("s-nested", &nested, &empty_filter()).is_none());

    let mut long_meta = base_meta();
    long_meta.insert("title".to_string(), json!("好".repeat(200)));
    let capped = row("s-long", &long_meta, &empty_filter()).expect("capped row");
    assert!(capped.body.len() <= MAX_TITLE_BYTES);
}

#[test]
fn request_permission_status_normalizes_for_badge_sort_and_filter() {
    let mut meta = Map::new();
    meta.insert("machineId".to_string(), json!("m-1"));
    meta.insert("status".to_string(), json!({ "type": "requestPermission" }));
    meta.insert("title".to_string(), json!("Approve tool"));
    meta.insert("createdAt".to_string(), json!(100));
    let row = header("s-perm", &meta).expect("header");
    let Some(RowDetail::Session { status, .. }) = &row.detail else {
        panic!("expected session detail");
    };
    assert_eq!(status, "waiting_permission");
    assert_eq!(status_rank(status), 0);
    assert!(status_rank(status) < status_rank("running"));
    assert!(status_rank(status) < status_rank("archived"));

    let cand = Candidate::new("s-perm", &meta).expect("candidate");
    let mut filter = SessionFilter {
        machine_id: None,
        project_id: None,
        status: Some("waiting_permission".to_string()),
        archived: false,
        search: String::new(),
        unread_only: false,
    };
    normalize(&mut filter);
    assert!(cand.select(&filter).is_some());
}

#[test]
fn order_groups_first_then_sorts_and_breaks_ties_by_id() {
    let make =
        |id: &str, title: &str, proj: Option<&str>, status: &str, upd: u64, crt: u64| Message {
            id: TurnId(id.to_string()),
            version: Revision(1),
            body: title.to_string(),
            detail: Some(RowDetail::Session {
                machine_id: "m-1".to_string(),
                project_id: proj.map(ToOwned::to_owned),
                project_name: proj.map(ToOwned::to_owned),
                updated_at: upd,
                created_at: crt,
                status: status.to_string(),
                archived: status == "archived",
                is_pinned: false,
                unread: false,
                failed_user_msg_id: None,
                active_turn_id: None,
                read_only: false,
            }),
        };
    let mut items = [
        make("s-c", "zebra", None, "idle", 10, 300),
        make("s-b", "Beta", Some("alpha"), "running", 200, 100),
        make("s-a", "beta", Some("alpha"), "idle", 200, 200),
        make("s-d", "Alpha", Some("zeta"), "waiting_permission", 50, 50),
    ];

    items.sort_by(|a, b| order(a, b, SessionSort::Updated, SessionGroup::None));
    let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
    assert_eq!(ids, vec!["s-a", "s-b", "s-d", "s-c"]);

    items.sort_by(|a, b| order(a, b, SessionSort::Created, SessionGroup::None));
    let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
    assert_eq!(ids, vec!["s-c", "s-a", "s-b", "s-d"]);

    items.sort_by(|a, b| order(a, b, SessionSort::Title, SessionGroup::None));
    let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
    assert_eq!(ids, vec!["s-d", "s-b", "s-a", "s-c"]);

    items.sort_by(|a, b| order(a, b, SessionSort::Updated, SessionGroup::Project));
    let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
    assert_eq!(ids, vec!["s-a", "s-b", "s-d", "s-c"]);

    items.sort_by(|a, b| order(a, b, SessionSort::Updated, SessionGroup::Status));
    let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
    assert_eq!(ids, vec!["s-d", "s-b", "s-a", "s-c"]);
}

fn session_meta(
    title: &str,
    proj: Option<&str>,
    status: &str,
    upd: i64,
    crt: i64,
    is_archived: bool,
) -> Map<String, Value> {
    let mut m = base_meta();
    for (k, v) in [
        ("title", json!(title)),
        ("lastMessageAt", json!(upd)),
        ("createdAt", json!(crt)),
        ("isArchived", json!(is_archived)),
        ("status", json!({ "type": status })),
    ] {
        m.insert(k.into(), v);
    }
    match proj {
        Some(p) => {
            m.insert(
                "project".into(),
                json!({ "kind": "local", "localProjectId": p, "name": p }),
            );
        }
        None => {
            m.remove("project");
        }
    }
    m
}

fn walk_pages(idx: &Ordered, exp: &[Message], reverse: bool) -> Result<Vec<Message>, Error> {
    let mut out = if reverse {
        Vec::new()
    } else {
        exp.last().cloned().into_iter().collect()
    };
    let mut anchor = if reverse {
        None
    } else {
        out.last().map(|m| m.id.0.clone())
    };
    while !reverse || out.len() <= exp.len() {
        let chunk = idx.page(anchor.as_deref(), reverse, 2)?;
        let Some(&(_, last_older, last_newer)) = chunk.last() else {
            break;
        };
        for (msg, older, newer) in chunk {
            let pos = if reverse {
                out.len()
            } else {
                exp.len().checked_sub(out.len() + 1).ok_or(Error::Gap)?
            };
            assert_eq!((older, newer), (pos + 1 < exp.len(), pos > 0));
            out.push(msg);
        }
        assert!(out.len() <= exp.len());
        if !(if reverse { last_older } else { last_newer }) {
            break;
        }
        anchor = out.last().map(|m| m.id.0.clone());
    }
    if !reverse {
        out.reverse();
    }
    Ok(out)
}

#[test]
fn ordered_matches_full_sort_and_bidirectional_pages_across_mutations() -> Result<(), Error> {
    use std::collections::BTreeMap;

    let filter = SessionFilter {
        search: "item".into(),
        machine_id: Some("m-1".into()),
        ..empty_filter()
    };
    let mut indexes: Vec<_> = [
        (SessionSort::Updated, SessionGroup::None),
        (SessionSort::Created, SessionGroup::None),
        (SessionSort::Title, SessionGroup::None),
        (SessionSort::Updated, SessionGroup::Project),
        (SessionSort::Title, SessionGroup::Status),
    ]
    .into_iter()
    .map(|(s, g)| (s, g, Ordered::new(s, g)))
    .collect();
    let mut metas = BTreeMap::new();

    let apply = |metas: &mut BTreeMap<String, Map<String, Value>>,
                 indexes: &mut [(SessionSort, SessionGroup, Ordered)],
                 rows: &[(&str, Option<Map<String, Value>>)]| {
        for (id, next) in rows {
            let proj = next.as_ref().and_then(|m| row(id, m, &filter));
            match next {
                Some(m) => {
                    metas.insert((*id).into(), m.clone());
                }
                None => {
                    metas.remove(*id);
                }
            }
            for (_, _, idx) in indexes.iter_mut() {
                let _changed = idx.update(id, proj.clone().map(Arc::new));
            }
        }
    };
    let check = |metas: &BTreeMap<String, Map<String, Value>>,
                 indexes: &[(SessionSort, SessionGroup, Ordered)]|
     -> Result<(), Error> {
        for (sort, group, idx) in indexes {
            let mut exp: Vec<_> = metas
                .iter()
                .filter_map(|(id, m)| row(id, m, &filter))
                .collect();
            exp.sort_by(|a, b| order(a, b, *sort, *group));
            assert_eq!(walk_pages(idx, &exp, true)?, exp);
            if !exp.is_empty() {
                assert_eq!(walk_pages(idx, &exp, false)?, exp);
            }
        }
        Ok(())
    };

    let seed = [
        (
            "s-c",
            Some(session_meta("Item zebra", None, "idle", 100, 300, false)),
        ),
        (
            "s-b",
            Some(session_meta(
                "Item Beta",
                Some("alpha"),
                "running",
                200,
                100,
                false,
            )),
        ),
        (
            "s-a",
            Some(session_meta(
                "item beta",
                Some("alpha"),
                "idle",
                200,
                100,
                false,
            )),
        ),
        (
            "s-d",
            Some(session_meta(
                "Item Alpha",
                Some("zeta"),
                "waiting_permission",
                200,
                200,
                false,
            )),
        ),
        (
            "s-e",
            Some(session_meta(
                "Item gamma",
                Some("zeta"),
                "error",
                50,
                200,
                false,
            )),
        ),
        (
            "s-miss",
            Some(session_meta(
                "Other",
                Some("alpha"),
                "idle",
                999,
                999,
                false,
            )),
        ),
    ];
    apply(&mut metas, &mut indexes, &seed);
    check(&metas, &indexes)?;

    let resort = [
        (
            "s-c",
            Some(session_meta(
                "Item aaron",
                Some("alpha"),
                "waiting_permission",
                400,
                300,
                false,
            )),
        ),
        (
            "s-d",
            Some(session_meta("Item omega", None, "error", 10, 200, false)),
        ),
        (
            "s-b",
            Some(session_meta(
                "Item beta",
                Some("zeta"),
                "idle",
                200,
                100,
                false,
            )),
        ),
    ];
    apply(&mut metas, &mut indexes, &resort);
    check(&metas, &indexes)?;

    let remove = [
        ("s-e", None),
        (
            "s-a",
            Some(session_meta(
                "item beta",
                Some("alpha"),
                "idle",
                200,
                100,
                true,
            )),
        ),
    ];
    apply(&mut metas, &mut indexes, &remove);
    check(&metas, &indexes)?;
    for (_, _, idx) in &indexes {
        assert!(idx.page(Some("s-e"), true, 2).is_err());
        assert!(idx.page(Some("s-a"), false, 2).is_err());
    }

    let revive = [
        (
            "s-a",
            Some(session_meta(
                "Item beta",
                Some("alpha"),
                "running",
                400,
                50,
                false,
            )),
        ),
        (
            "s-f",
            Some(session_meta(
                "Item beta",
                Some("alpha"),
                "running",
                400,
                50,
                false,
            )),
        ),
    ];
    apply(&mut metas, &mut indexes, &revive);
    check(&metas, &indexes)
}

#[test]
fn catalog_caches_narrows_and_advances_revisions_with_clipped_labels() -> Result<(), Error> {
    let cand = |id: &str, title: &str, pid: &str, upd: i64| {
        let m = session_meta(title, Some(pid), "idle", upd, 1_767_225_600_000, false);
        (id.to_owned(), Candidate::new(id, &m))
    };
    let ids = |view: &View| -> Result<Vec<String>, Error> {
        Ok(view
            .rows
            .page(None, true, 10)?
            .into_iter()
            .map(|(m, _, _)| m.id.0)
            .collect())
    };
    let q = |catalog: &mut Catalog,
             f: &SessionFilter|
     -> Result<(u64, usize, Vec<String>), Error> {
        let (v, n) = catalog.select(f.clone(), SessionSort::Updated, SessionGroup::None)?;
        Ok((v.revision, n, ids(v)?))
    };

    let long_title = format!("{} tail-needle", "x".repeat(MAX_TITLE_BYTES + 20));
    let long_pid = "p".repeat(MAX_PROJECT_BYTES + 16);
    let all_f = empty_filter();
    let alpha_f = SessionFilter {
        search: "  ALPHA ".into(),
        ..empty_filter()
    };
    let narrow_f = SessionFilter {
        search: "alpha two".into(),
        ..empty_filter()
    };
    let tail_f = SessionFilter {
        search: "TAIL-NEEDLE".into(),
        ..empty_filter()
    };
    let proj_f = SessionFilter {
        project_id: Some(long_pid.clone()),
        ..empty_filter()
    };

    let mut catalog = Catalog::default();
    assert_eq!(q(&mut catalog, &all_f).err(), Some(Error::Busy));

    let seed = vec![
        cand("s-1", "alpha one", "proj-a", 100),
        cand("s-2", "alpha two", "proj-a", 200),
        cand("s-3", "beta three", "proj-b", 300),
        cand("s-4", &long_title, &long_pid, 400),
        cand("s-5", "gamma five", "proj-c", 500),
    ];
    assert_eq!(catalog.advance(1, seed), 5);

    // Cold advance pre-seeds the default (empty/updated/none) view in the same pass.
    let (rev, examined, all_ids) = q(&mut catalog, &all_f)?;
    assert_eq!((rev, examined, all_ids.len()), (1, 0, 5));
    assert_eq!(
        q(&mut catalog, &alpha_f)?,
        (1, 5, vec!["s-2".into(), "s-1".into()])
    );
    // Second window reading the same cached view examines zero candidates.
    assert_eq!(
        q(&mut catalog, &alpha_f)?,
        (1, 0, vec!["s-2".into(), "s-1".into()])
    );
    // Narrower search scans only `alpha`'s 2 rows instead of all 5.
    assert_eq!(q(&mut catalog, &narrow_f)?, (1, 2, vec!["s-2".into()]));
    // Clipped title suffix and over-length project ID still match exactly.
    assert_eq!(q(&mut catalog, &tail_f)?.2, vec!["s-4".to_string()]);
    assert_eq!(q(&mut catalog, &proj_f)?.2, vec!["s-4".to_string()]);

    // Identical projection keeps every cached view's revision unchanged.
    assert_eq!(
        catalog.advance(2, vec![cand("s-1", "alpha one", "proj-a", 100)]),
        0
    );
    for f in [&all_f, &alpha_f, &narrow_f, &tail_f, &proj_f] {
        let (rev, examined, _) = q(&mut catalog, f)?;
        assert_eq!((rev, examined), (1, 0));
    }
    // Deleting a row filtered out of other views advances only `all`.
    assert_eq!(catalog.advance(3, vec![("s-5".into(), None)]), 1);
    assert_eq!(q(&mut catalog, &all_f)?.0, 3);
    for f in [&alpha_f, &narrow_f, &tail_f, &proj_f] {
        assert_eq!(q(&mut catalog, f)?.0, 1);
    }
    // Updating s-1 re-sorts `alpha`, adds it to `narrow`, and leaves unrelated views at rev 1.
    assert_eq!(
        catalog.advance(4, vec![cand("s-1", "alpha two updated", "proj-a", 600)]),
        1
    );
    assert_eq!(
        q(&mut catalog, &alpha_f)?,
        (4, 0, vec!["s-1".into(), "s-2".into()])
    );
    assert_eq!(
        q(&mut catalog, &narrow_f)?,
        (4, 0, vec!["s-1".into(), "s-2".into()])
    );
    assert_eq!(q(&mut catalog, &tail_f)?.0, 1);
    assert_eq!(q(&mut catalog, &proj_f)?.0, 1);

    // Tightening several filters hits the smallest facet bucket (0 running rows).
    let scoped = SessionFilter {
        project_id: Some(" proj-a ".into()),
        status: Some(" RUNNING ".into()),
        ..alpha_f.clone()
    };
    assert_eq!(q(&mut catalog, &scoped)?, (4, 0, vec![]));
    let canonical = SessionFilter {
        project_id: Some("proj-a".into()),
        status: Some("running".into()),
        ..alpha_f.clone()
    };
    assert_eq!(q(&mut catalog, &canonical)?, (4, 0, vec![]));

    // Selecting 8 new queries evicts older views; re-fetching `alpha` rebuilds accurately.
    for i in 0..8 {
        let f = SessionFilter {
            search: format!("miss-{i}"),
            ..empty_filter()
        };
        assert!(q(&mut catalog, &f)?.2.is_empty());
    }
    assert_eq!(
        q(&mut catalog, &alpha_f)?,
        (4, 4, vec!["s-1".into(), "s-2".into()])
    );
    Ok(())
}

#[test]
fn pin_stays_within_groups_and_unread_respects_quiet_turns_and_read_receipts()
-> Result<(), Error> {
    let flags = |msg: &Message| match msg.detail {
        Some(RowDetail::Session {
            is_pinned, unread, ..
        }) => (is_pinned, unread),
        _ => panic!("expected session detail"),
    };
    let ids = |view: &View| -> Result<Vec<String>, Error> {
        Ok(view
            .rows
            .page(None, true, 10)?
            .into_iter()
            .map(|(m, _, _)| m.id.0)
            .collect())
    };

    let a1 = session_meta("A older", Some("alpha"), "idle", 100, 100, false);
    let a2 = session_meta("A newer", Some("alpha"), "idle", 200, 200, false);
    let r1 = session_meta("Running", Some("alpha"), "running", 50, 50, false);
    let z1 = session_meta("Z newest", Some("zeta"), "idle", 300, 300, false);

    let mut catalog = Catalog::default();
    assert_eq!(
        catalog.advance(
            1,
            vec![
                ("s-a1".into(), Candidate::new("s-a1", &a1)),
                ("s-a2".into(), Candidate::new("s-a2", &a2)),
                ("s-r1".into(), Candidate::new("s-r1", &r1)),
                ("s-z1".into(), Candidate::new("s-z1", &z1)),
            ],
        ),
        4
    );

    let proj = (SessionSort::Updated, SessionGroup::Project);
    let stat = (SessionSort::Updated, SessionGroup::Status);
    assert_eq!(
        ids(catalog.select(empty_filter(), proj.0, proj.1)?.0)?,
        vec!["s-a2", "s-a1", "s-r1", "s-z1"]
    );
    assert_eq!(
        ids(catalog.select(empty_filter(), stat.0, stat.1)?.0)?,
        vec!["s-r1", "s-z1", "s-a2", "s-a1"]
    );

    // Pinning keeps each row inside its project/status group and moves it to the top of it.
    let mut z1_pinned = z1.clone();
    z1_pinned.insert("isPinned".into(), json!(true));
    let mut a1_pinned = a1.clone();
    a1_pinned.insert("isPinned".into(), json!(true));
    assert_eq!(
        catalog.advance(
            2,
            vec![
                ("s-z1".into(), Candidate::new("s-z1", &z1_pinned)),
                ("s-a1".into(), Candidate::new("s-a1", &a1_pinned)),
            ],
        ),
        2
    );
    let (pv, _) = catalog.select(empty_filter(), proj.0, proj.1)?;
    assert_eq!(pv.revision, 2);
    assert_eq!(ids(pv)?, vec!["s-a1", "s-a2", "s-r1", "s-z1"]);
    let pinned_z = pv
        .rows
        .page(None, true, 10)?
        .into_iter()
        .find(|(m, _, _)| m.id.0 == "s-z1")
        .expect("s-z1")
        .0;
    assert!(flags(&pinned_z).0);
    let (sv, _) = catalog.select(empty_filter(), stat.0, stat.1)?;
    assert_eq!(sv.revision, 2);
    assert_eq!(ids(sv)?, vec!["s-r1", "s-z1", "s-a1", "s-a2"]);

    // Unpinning restores update order and advances the cached view revision.
    assert_eq!(
        catalog.advance(3, vec![("s-a1".into(), Candidate::new("s-a1", &a1))]),
        1
    );
    let (pv, _) = catalog.select(empty_filter(), proj.0, proj.1)?;
    assert_eq!(pv.revision, 3);
    assert_eq!(ids(pv)?, vec!["s-a2", "s-a1", "s-r1", "s-z1"]);

    // Explicit null unreadMessageAt suppresses unread badges for quiet turns.
    let mut quiet = session_meta("Quiet", Some("alpha"), "idle", 2_000, 100, false);
    quiet.insert("unreadMessageAt".into(), Value::Null);
    quiet.insert("lastReadAt".into(), json!(1_000));
    assert!(!flags(&row("s-q", &quiet, &empty_filter()).expect("quiet row")).1);

    // Missing unreadMessageAt falls back to lastMessageAt until lastReadAt catches up.
    let mut fallback = session_meta("Fallback", Some("alpha"), "idle", 2_000, 100, false);
    fallback.remove("unreadMessageAt");
    assert!(flags(&row("s-u", &fallback, &empty_filter()).expect("unread row")).1);
    fallback.insert("lastReadAt".into(), json!(1_999));
    assert_eq!(
        catalog.advance(4, vec![("s-u".into(), Candidate::new("s-u", &fallback))]),
        1
    );
    let read_check = |c: &mut Catalog| -> Result<bool, Error> {
        let (v, _) = c.select(empty_filter(), proj.0, proj.1)?;
        let row = v
            .rows
            .page(None, true, 10)?
            .into_iter()
            .find(|(m, _, _)| m.id.0 == "s-u")
            .expect("s-u")
            .0;
        Ok(flags(&row).1)
    };
    assert!(read_check(&mut catalog)?);
    fallback.insert("lastReadAt".into(), json!(2_000));
    assert_eq!(
        catalog.advance(5, vec![("s-u".into(), Candidate::new("s-u", &fallback))]),
        1
    );
    assert!(!read_check(&mut catalog)?);

    // Explicit unreadMessageAt newer than lastReadAt lights up and clears once read.
    fallback.insert("unreadMessageAt".into(), json!(2_500));
    assert!(flags(&row("s-u", &fallback, &empty_filter()).expect("re-unread row")).1);
    fallback.insert("lastReadAt".into(), json!(2_500));
    assert!(!flags(&row("s-u", &fallback, &empty_filter()).expect("cleared row")).1);

    let failed_id =
        |meta: &Map<String, Value>| match header("s-f", meta).expect("session row").detail {
            Some(RowDetail::Session {
                failed_user_msg_id, ..
            }) => failed_user_msg_id,
            other => panic!("unexpected detail: {other:?}"),
        };
    let mut failing = session_meta("Fail", Some("alpha"), "idle", 2_000, 100, false);
    assert_eq!(failed_id(&failing), None);
    failing.insert("lastFailedUserMsgId".into(), json!("err-1"));
    assert_eq!(failed_id(&failing).as_deref(), Some("err-1"));
    failing.insert("lastSeenFailedUserMsgId".into(), json!("err-0"));
    assert_eq!(failed_id(&failing).as_deref(), Some("err-1"));
    failing.insert("lastSeenFailedUserMsgId".into(), json!("err-1"));
    assert_eq!(failed_id(&failing), None);
    failing.insert("lastFailedUserMsgId".into(), json!("err-2"));
    assert_eq!(failed_id(&failing).as_deref(), Some("err-2"));
    failing.insert("isArchived".into(), json!(true));
    assert_eq!(failed_id(&failing), None);
    failing.insert("isArchived".into(), json!(false));
    failing.insert("lastFailedUserMsgId".into(), json!("bad\nid"));
    assert_eq!(failed_id(&failing), None);
    failing.insert("lastFailedUserMsgId".into(), json!(" err-2 "));
    assert_eq!(failed_id(&failing), None);
    failing.insert(
        "lastFailedUserMsgId".into(),
        json!("x".repeat(MAX_ID_BYTES + 1)),
    );
    assert_eq!(failed_id(&failing), None);
    Ok(())
}

#[test]
fn badge_tracks_top_level_and_physical_children_without_double_counting() -> Result<(), Error> {
    let mut catalog = Catalog::default();
    assert_eq!(catalog.badge(), (0, 0));

    let mut s1_unread = session_meta("Unread", Some("alpha"), "idle", 2_000, 100, false);
    s1_unread.remove("unreadMessageAt");
    let mut s2_wait_read = session_meta(
        "Waiting",
        Some("beta"),
        "requestPermission",
        1_000,
        100,
        false,
    );
    s2_wait_read.insert("lastReadAt".into(), json!(1_000));
    let mut quiet = session_meta("Quiet", Some("alpha"), "idle", 3_000, 100, false);
    quiet.insert("unreadMessageAt".into(), Value::Null);
    let mut closed_top_unread =
        session_meta("ClosedTop", Some("alpha"), "idle", 3_500, 100, false);
    closed_top_unread.remove("unreadMessageAt");
    closed_top_unread.insert("isTabClosed".into(), json!(true));
    let mut archived_wait = session_meta(
        "Archived",
        Some("alpha"),
        "waiting_permission",
        4_000,
        100,
        true,
    );
    archived_wait.remove("unreadMessageAt");

    // Physical active child waiting upgrades `s-1` from unread -> waiting (no double count).
    let mut child_phys = session_meta(
        "ChildTab",
        Some("alpha"),
        "waiting_permission",
        5_000,
        100,
        false,
    );
    child_phys.insert("parentSessionId".into(), json!("s-1"));
    child_phys.insert("lastReadAt".into(), json!(5_000));

    // Logical child waiting does NOT roll up into physical parent badge.
    let mut child_logic = session_meta(
        "ChildLogic",
        Some("alpha"),
        "requestPermission",
        6_000,
        100,
        false,
    );
    child_logic.insert("parentConversationId".into(), json!("s-1"));

    catalog.advance_with_children(
        1,
        vec![
            ("s-1".into(), ProjectedRow::from_meta("s-1", &s1_unread)),
            ("s-2".into(), ProjectedRow::from_meta("s-2", &s2_wait_read)),
            ("s-q".into(), ProjectedRow::from_meta("s-q", &quiet)),
            (
                "s-c".into(),
                ProjectedRow::from_meta("s-c", &closed_top_unread),
            ),
            ("s-a".into(), ProjectedRow::from_meta("s-a", &archived_wait)),
            ("c-1".into(), ProjectedRow::from_meta("c-1", &child_phys)),
            ("c-2".into(), ProjectedRow::from_meta("c-2", &child_logic)),
        ],
    );
    // s-1 -> waiting (child overrides unread), s-2 -> waiting; quiet/closed/archived/logical excluded.
    assert_eq!(catalog.badge(), (0, 2));

    // Second waiting child under s-2 keeps waiting counted once.
    let mut child_s2_a = child_phys.clone();
    child_s2_a.insert("parentSessionId".into(), json!("s-2"));
    let mut child_s2_b = child_phys.clone();
    child_s2_b.insert("parentSessionId".into(), json!("s-2"));
    catalog.advance_with_children(
        2,
        vec![
            (
                "c-s2a".into(),
                ProjectedRow::from_meta("c-s2a", &child_s2_a),
            ),
            (
                "c-s2b".into(),
                ProjectedRow::from_meta("c-s2b", &child_s2_b),
            ),
        ],
    );
    assert_eq!(catalog.badge(), (0, 2));

    // Narrow filters never affect global badge.
    let filtered = SessionFilter {
        search: "Archived".to_string(),
        archived: true,
        project_id: Some("beta".to_string()),
        machine_id: Some("m-1".to_string()),
        status: Some("idle".to_string()),
        unread_only: false,
    };
    let _ = catalog.select(filtered, SessionSort::Updated, SessionGroup::Project)?;
    assert_eq!(catalog.badge(), (0, 2));

    // Closing c-1 drops its waiting contribution, so s-1 reverts to unread.
    let mut c1_closed = child_phys.clone();
    c1_closed.insert("isTabClosed".into(), json!(true));
    catalog.advance_with_children(
        3,
        vec![("c-1".into(), ProjectedRow::from_meta("c-1", &c1_closed))],
    );
    assert_eq!(catalog.badge(), (1, 1));

    // Moving waiting child from s-2 to s-3 (read idle top-level) transfers waiting only when active.
    let mut s3_idle = session_meta("IdleRoot", Some("alpha"), "idle", 100, 100, false);
    s3_idle.insert("lastReadAt".into(), json!(100));
    let mut c_s2a_moved = child_s2_a.clone();
    c_s2a_moved.insert("parentSessionId".into(), json!("s-3"));
    catalog.advance_with_children(
        4,
        vec![
            ("s-3".into(), ProjectedRow::from_meta("s-3", &s3_idle)),
            (
                "c-s2a".into(),
                ProjectedRow::from_meta("c-s2a", &c_s2a_moved),
            ),
        ],
    );
    // s-1 unread, s-2 waiting (self + c-s2b), s-3 waiting (c-s2a).
    assert_eq!(catalog.badge(), (1, 2));

    // Deleting c-s2a clears s-3 waiting; deleting c-s2b keeps s-2 waiting (self).
    catalog.advance_with_children(5, vec![("c-s2a".into(), None), ("c-s2b".into(), None)]);
    assert_eq!(catalog.badge(), (1, 1));

    // Deleting s-1 and changing s-2 to running clears all counts.
    let mut s2_running = s2_wait_read.clone();
    s2_running.insert("status".into(), json!({ "type": "running" }));
    catalog.advance_with_children(
        6,
        vec![
            ("s-1".into(), None),
            ("s-2".into(), ProjectedRow::from_meta("s-2", &s2_running)),
        ],
    );
    assert_eq!(catalog.badge(), (0, 0));

    // TopLevel -> Child (unread under s-3) rolls up once; Child -> TopLevel counts directly.
    catalog.advance_with_children(
        7,
        vec![("s-4".into(), ProjectedRow::from_meta("s-4", &s1_unread))],
    );
    assert_eq!(catalog.badge(), (1, 0));
    let mut s4_under_s3 = s1_unread.clone();
    s4_under_s3.insert("parentSessionId".into(), json!("s-3"));
    catalog.advance_with_children(
        8,
        vec![("s-4".into(), ProjectedRow::from_meta("s-4", &s4_under_s3))],
    );
    assert_eq!(catalog.badge(), (1, 0));
    // Archiving s-3 hides its rolled-up child unread.
    let mut s3_arch = s3_idle.clone();
    s3_arch.insert("isArchived".into(), json!(true));
    catalog.advance_with_children(
        9,
        vec![("s-3".into(), ProjectedRow::from_meta("s-3", &s3_arch))],
    );
    assert_eq!(catalog.badge(), (0, 0));
    // Promoting s-4 back to top-level restores unread independently.
    catalog.advance_with_children(
        10,
        vec![("s-4".into(), ProjectedRow::from_meta("s-4", &s1_unread))],
    );
    assert_eq!(catalog.badge(), (1, 0));
    // Reopening s-c (top-level closed -> open) immediately surfaces unread.
    let mut s_c_open = closed_top_unread.clone();
    s_c_open.insert("isTabClosed".into(), json!(false));
    catalog.advance_with_children(
        11,
        vec![("s-c".into(), ProjectedRow::from_meta("s-c", &s_c_open))],
    );
    assert_eq!(catalog.badge(), (2, 0));
    // Remaining top-level sessions: s-2, s-q, s-c, s-a, s-3, s-4.
    assert_eq!(catalog.len(), 6);
    Ok(())
}

#[test]
fn badge_first_cold_rebuild_serves_default_list_without_rescan() -> Result<(), Error> {
    let mut catalog = Catalog::default();
    let mut seed = Vec::with_capacity(61);
    for i in 0..60_u32 {
        let mut m = session_meta(
            &format!("Session {i:02}"),
            Some("alpha"),
            "idle",
            1_000 + i64::from(i),
            1_000,
            false,
        );
        m.insert("lastReadAt".into(), json!(1_058));
        seed.push((
            format!("s-{i:02}"),
            ProjectedRow::from_meta(&format!("s-{i:02}"), &m),
        ));
    }
    let arch = session_meta("Archived", Some("alpha"), "idle", 9_999, 1_000, true);
    seed.push(("s-arch".into(), ProjectedRow::from_meta("s-arch", &arch)));

    assert_eq!(catalog.advance_with_children(7, seed), 61);
    // Simulate `badge()` running first before the default list query.
    assert_eq!(catalog.badge(), (1, 0));
    assert_eq!(catalog.len(), 61);

    let (view, examined) = catalog.select(
        SessionFilter::default(),
        SessionSort::Updated,
        SessionGroup::None,
    )?;
    assert_eq!(examined, 0);
    assert_eq!(view.revision, 7);
    assert_eq!(view.rows.len(), 60);
    let first_page = view.rows.page(None, true, 2)?;
    assert_eq!(first_page[0].0.id.0, "s-59");
    assert_eq!(first_page[1].0.id.0, "s-58");
    Ok(())
}

#[test]
fn facet_index_bounds_narrow_scans_and_tracks_cross_page_mutations() -> Result<(), Error> {
    use std::collections::BTreeMap;

    let make = |title: &str,
                pid: Option<&str>,
                status: &str,
                machine: &str,
                upd: i64,
                is_archived: bool| {
        let mut m = session_meta(title, pid, status, upd, 1_000, is_archived);
        m.insert("machineId".into(), json!(machine));
        m
    };
    let check = |catalog: &mut Catalog,
                 metas: &BTreeMap<String, Map<String, Value>>,
                 filter: SessionFilter,
                 max_examined: usize|
     -> Result<usize, Error> {
        let mut expected_filter = filter.clone();
        normalize(&mut expected_filter);
        let mut expected: Vec<_> = metas
            .iter()
            .filter_map(|(id, m)| row(id, m, &expected_filter))
            .collect();
        expected.sort_by(|a, b| order(a, b, SessionSort::Updated, SessionGroup::None));
        let (view, examined) =
            catalog.select(filter, SessionSort::Updated, SessionGroup::None)?;
        assert!(
            examined <= max_examined,
            "examined {examined} exceeded bound {max_examined}"
        );
        assert_eq!(walk_pages(&view.rows, &expected, true)?, expected);
        if !expected.is_empty() {
            assert_eq!(walk_pages(&view.rows, &expected, false)?, expected);
        }
        Ok(examined)
    };

    let mut catalog = Catalog::default();
    let mut metas = BTreeMap::new();
    let mut seed = Vec::new();
    for i in 0..600_u32 {
        let id = format!("s-{i:04}");
        let pid = format!("proj-{:02}", i % 30);
        let status = if i == 17 || i == 317 {
            "waiting_permission"
        } else if i % 10 == 0 {
            "running"
        } else {
            "idle"
        };
        let machine = if i == 5 || i == 305 { "m-edge" } else { "m-1" };
        let is_archived = i >= 596;
        let meta = make(
            &format!("Session {i:04}"),
            Some(&pid),
            status,
            machine,
            10_000 + i64::from(i),
            is_archived,
        );
        seed.push((id.clone(), ProjectedRow::from_meta(&id, &meta)));
        metas.insert(id, meta);
    }
    // Custom mixed-case status and over-length clipped project/machine IDs.
    let long_pid = "p".repeat(MAX_PROJECT_BYTES + 12);
    let long_mid = "m".repeat(MAX_ID_BYTES + 12);
    let custom = make(
        "Clipped custom",
        Some(&long_pid),
        "Custom_Phase",
        &long_mid,
        20_000,
        false,
    );
    seed.push(("s-clip".into(), ProjectedRow::from_meta("s-clip", &custom)));
    metas.insert("s-clip".into(), custom);
    catalog.advance_with_children(1, seed);

    // Single-facet narrow queries stay tightly bounded instead of scanning 601 rows.
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some(" proj-03 ".into()),
                ..empty_filter()
            },
            20,
        )?,
        20
    );
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                status: Some(" WAITING_PERMISSION ".into()),
                ..empty_filter()
            },
            2,
        )?,
        2
    );
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                status: Some("custom_phase".into()),
                ..empty_filter()
            },
            1,
        )?,
        1
    );
    // Machine filtering keeps exact semantics without a near-N `by_machine` bucket;
    // do not couple this assertion to whether the default active view is still in `recent`.
    let _ = check(
        &mut catalog,
        &metas,
        SessionFilter {
            machine_id: Some("m-edge".into()),
            ..empty_filter()
        },
        601,
    )?;
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                archived: true,
                ..empty_filter()
            },
            4,
        )?,
        4
    );
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some(long_pid.clone()),
                machine_id: Some(long_mid),
                ..empty_filter()
            },
            1,
        )?,
        1
    );
    // Combined project + status picks the smaller status bucket (2 < 20).
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some("proj-17".into()),
                status: Some("waiting_permission".into()),
                ..empty_filter()
            },
            2,
        )?,
        2
    );
    // Unknown project proves empty in O(1).
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some("proj-missing".into()),
                ..empty_filter()
            },
            0,
        )?,
        0
    );
    // A narrower recent search view (1 row) beats a wider project bucket (20 rows).
    // Pure search depends on whether the default view was evicted, so cap only the upper bound.
    let _ = check(
        &mut catalog,
        &metas,
        SessionFilter {
            search: "session 0003".into(),
            ..empty_filter()
        },
        601,
    )?;
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                search: "session 0003".into(),
                project_id: Some("proj-03".into()),
                ..empty_filter()
            },
            1,
        )?,
        1
    );

    // Keep `proj-03` hot in `recent` right before mutations to verify live updates.
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some("proj-03".into()),
                ..empty_filter()
            },
            20,
        )?,
        20
    );

    // Cross-page mutations: move project, change status, archive, demote to child, delete.
    let mut moved = make(
        "Moved",
        Some("proj-new"),
        "waiting_permission",
        "m-2",
        30_000,
        false,
    );
    let mut archived_now = make("Archived now", Some("proj-03"), "idle", "m-1", 30_001, true);
    let mut child_now = make(
        "Became child",
        Some("proj-03"),
        "idle",
        "m-1",
        30_002,
        false,
    );
    child_now.insert("parentSessionId".into(), json!("s-0001"));
    let added = make("Added", Some("proj-new"), "idle", "m-2", 30_003, false);
    let added_page2 = make("Added p2", Some("proj-new"), "idle", "m-2", 500, false);

    moved.insert("revision".into(), json!(2));
    archived_now.insert("revision".into(), json!(2));
    child_now.insert("revision".into(), json!(2));

    catalog.advance_with_children(
        2,
        vec![
            ("s-0003".into(), ProjectedRow::from_meta("s-0003", &moved)),
            (
                "s-0033".into(),
                ProjectedRow::from_meta("s-0033", &archived_now),
            ),
            (
                "s-0063".into(),
                ProjectedRow::from_meta("s-0063", &child_now),
            ),
            ("s-0093".into(), None),
            ("s-clip".into(), None),
            ("s-new-1".into(), ProjectedRow::from_meta("s-new-1", &added)),
            (
                "s-new-2".into(),
                ProjectedRow::from_meta("s-new-2", &added_page2),
            ),
        ],
    );
    metas.insert("s-0003".into(), moved);
    metas.insert("s-0033".into(), archived_now);
    metas.remove("s-0063");
    metas.remove("s-0093");
    metas.remove("s-clip");
    metas.insert("s-new-1".into(), added);
    metas.insert("s-new-2".into(), added_page2);

    // Old cached view already updated incrementally (0 examined) and matches full scan.
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some("proj-03".into()),
                ..empty_filter()
            },
            0,
        )?,
        0
    );
    // Evict `recent` so facet buckets themselves are re-queried after mutations.
    for i in 0..8 {
        let _ = catalog.select(
            SessionFilter {
                search: format!("evict-{i}"),
                ..empty_filter()
            },
            SessionSort::Updated,
            SessionGroup::None,
        )?;
    }
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some("proj-03".into()),
                ..empty_filter()
            },
            16,
        )?,
        16
    );
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some("proj-new".into()),
                ..empty_filter()
            },
            3,
        )?,
        3
    );
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some("proj-03".into()),
                archived: true,
                ..empty_filter()
            },
            1,
        )?,
        1
    );
    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                status: Some("custom_phase".into()),
                ..empty_filter()
            },
            0,
        )?,
        0
    );
    // Same session ID shares a single `Arc<str>` allocation across buckets.
    let arch_id = catalog.facets.archived.get("s-0033").expect("archived id");
    let proj_id = catalog
        .facets
        .by_project
        .get(true, "proj-03")
        .and_then(|set| set.get("s-0033"))
        .expect("project id");
    let status_id = catalog
        .facets
        .by_status
        .get(true, "archived")
        .and_then(|set| set.get("s-0033"))
        .expect("status id");
    assert!(Arc::ptr_eq(arch_id, proj_id));
    assert!(Arc::ptr_eq(arch_id, status_id));

    assert_eq!(
        check(
            &mut catalog,
            &metas,
            SessionFilter {
                project_id: Some(long_pid),
                ..empty_filter()
            },
            0,
        )?,
        0
    );
    // Deleted/moved buckets are fully evicted.
    assert!(!catalog.facets.by_status.active.contains_key("custom_phase"));
    assert!(
        !catalog
            .facets
            .by_project
            .active
            .contains_key(&"p".repeat(MAX_PROJECT_BYTES + 12))
    );
    Ok(())
}

#[test]
fn visible_history_allows_explicit_loro_as_read_only_and_keeps_visible_roost_only() {
    let roost = base_meta();
    assert!(visible("s-1", &roost, "local:owner", "m-1"));
    assert!(visible_history("s-1", &roost, "local:owner", "m-1"));
    let Some(RowDetail::Session { read_only, .. }) =
        header("s-1", &roost).and_then(|m| m.detail)
    else {
        panic!("expected roost session detail");
    };
    assert!(!read_only);

    let mut loro = base_meta();
    loro.insert("historyBackend".into(), json!("loro"));
    assert!(!visible("s-1", &loro, "local:owner", "m-1"));
    assert!(visible_history("s-1", &loro, "local:owner", "m-1"));
    let Some(RowDetail::Session { read_only, .. }) =
        header("s-1", &loro).and_then(|m| m.detail)
    else {
        panic!("expected loro session detail");
    };
    assert!(read_only);

    let mut missing = base_meta();
    missing.remove("historyBackend");
    assert!(!visible("s-1", &missing, "local:owner", "m-1"));
    assert!(!visible_history("s-1", &missing, "local:owner", "m-1"));

    for (key, value) in [
        ("historyBackend", Value::Null),
        ("historyBackend", json!("LORO")),
        ("historyBackend", json!("other")),
        ("ownerUserId", json!("local:other")),
        ("importFence", json!({ "workspaceId": "ws-1" })),
        ("visibility", json!("private")),
        ("encrypted", json!(true)),
        ("deleted", json!(true)),
    ] {
        let mut bad = loro.clone();
        bad.insert(key.into(), value);
        assert!(!visible_history("s-1", &bad, "local:owner", "m-1"), "{key}");
    }
}

#[test]
fn contains_lowercased_preserves_unicode_and_label_boundaries() {
    for (label, raw_needle, expected) in [
        ("proj-1", "proj", true),
        ("Fix Router", "router", true),
        ("café 路由", "路由", true),
        ("ΑΣ", "ας", true),
        ("ΑΣ", "ασ", false),
        ("İstanbul", "i\u{0307}stanbul", true),
        ("\u{212a}elvin", "kelvin", true),
        ("\u{01c5}ub", "\u{01c6}ub", true),
    ] {
        let needle = raw_needle.to_lowercase();
        assert_eq!(contains_lowercased(label, &needle), expected, "{label:?}");
    }
    let meta = base_meta();
    let search = |raw: &str| {
        let mut f = SessionFilter {
            search: raw.into(),
            ..empty_filter()
        };
        normalize(&mut f);
        row("s-1", &meta, &f).is_some()
    };
    assert!(!search("Router proj-1"));
    assert!(search("lody core"));
}

#[test]
fn unread_only_filters_facets_recent_reuse_and_incremental_updates() -> Result<(), Error> {
    let with_read = |id: &str, arch: bool, unread_at: Value, read_at: i64| {
        let mut m = session_meta(id, Some("p1"), "idle", 200, 100, arch);
        m.insert("unreadMessageAt".into(), unread_at);
        m.insert("lastReadAt".into(), json!(read_at));
        (id.to_owned(), Candidate::new(id, &m))
    };
    let mut child = session_meta("c1", Some("p1"), "idle", 200, 100, false);
    child.insert("parentSessionId".into(), json!("r-read"));
    let mut catalog = Catalog::default();
    catalog.advance_with_children(
        1,
        vec![
            (
                "u1".into(),
                with_read("u1", false, json!(200), 100)
                    .1
                    .map(ProjectedRow::TopLevel),
            ),
            (
                "r-read".into(),
                with_read("r-read", false, json!(100), 100)
                    .1
                    .map(ProjectedRow::TopLevel),
            ),
            (
                "au".into(),
                with_read("au", true, json!(200), 100)
                    .1
                    .map(ProjectedRow::TopLevel),
            ),
            (
                "ar".into(),
                with_read("ar", true, json!(100), 100)
                    .1
                    .map(ProjectedRow::TopLevel),
            ),
            ("c1".into(), ProjectedRow::from_meta("c1", &child)),
        ],
    );
    let ids = |c: &mut Catalog, f: SessionFilter| -> Result<(u64, usize, Vec<String>), Error> {
        let (v, ex) = c.select(f, SessionSort::Updated, SessionGroup::None)?;
        Ok((
            v.revision,
            ex,
            v.rows
                .page(None, true, 10)?
                .into_iter()
                .map(|(m, _, _)| m.id.0)
                .collect(),
        ))
    };
    let unread_f = SessionFilter {
        unread_only: true,
        ..empty_filter()
    };
    let arch_unread = SessionFilter {
        archived: true,
        unread_only: true,
        ..empty_filter()
    };
    // Querying unread_only first must not cause unread_only=false to drop read rows.
    assert_eq!(
        ids(&mut catalog, unread_f.clone())?,
        (1, 1, vec!["u1".into()])
    );
    assert_eq!(
        ids(&mut catalog, empty_filter())?.2,
        vec!["r-read".to_string(), "u1".to_string()]
    );
    assert_eq!(
        ids(&mut catalog, arch_unread.clone())?,
        (1, 1, vec!["au".into()])
    );
    assert_eq!(catalog.badge(), (2, 0));
    // Incremental mark-read / mark-unread updates unread facets and cached views.
    catalog.advance(
        2,
        vec![
            with_read("u1", false, json!(200), 200),
            with_read("r-read", false, json!(250), 100),
        ],
    );
    assert_eq!(
        ids(&mut catalog, unread_f.clone())?,
        (2, 0, vec!["r-read".into()])
    );
    assert_eq!(catalog.facets.unread_bucket(false).len(), 1);
    assert_eq!(catalog.facets.unread_bucket(true).len(), 1);
    assert!(catalog.facets.unread_bucket(false).contains("r-read"));
    Ok(())
}

#[test]
fn ten_thousand_sessions_hot_update_and_keyword_filters_stay_isolated() -> Result<(), Error> {
    let base_ts = 1_767_225_660_000i64;
    let row = |i: usize, title: &str, status: &str, user: &str, machine: &str| {
        let mut m = base_meta();
        m.insert("userId".into(), json!(user));
        m.insert("machineId".into(), json!(machine));
        m.insert("title".into(), json!(title));
        m.insert("lastMessageAt".into(), json!(base_ts + i as i64 * 1_000));
        m.insert("status".into(), json!({ "type": status }));
        m.insert(
            "project".into(),
            json!({ "kind": "local", "localProjectId": format!("proj-{:02}", i % 20) }),
        );
        m
    };
    let ids = |v: &View, n: usize| -> Result<Vec<String>, Error> {
        Ok(v.rows
            .page(None, true, n)?
            .into_iter()
            .map(|(m, _, _)| m.id.0)
            .collect())
    };
    let mut catalog = Catalog::default();
    let mut batch = Vec::with_capacity(10_002);
    for i in 0..10_000usize {
        let id = format!("s-{i:05}");
        let title = if i == 77 || i == 8_888 {
            "needle"
        } else {
            "regular"
        };
        let status = if i == 123 || i == 456 {
            "error"
        } else {
            "idle"
        };
        let m = row(i, title, status, "local:owner", "m-1");
        if visible(&id, &m, "local:owner", "m-1") {
            batch.push((id.clone(), ProjectedRow::from_meta(&id, &m)));
        }
    }
    for (id, m) in [
        (
            "s-other-user",
            row(17, "needle", "error", "local:other", "m-1"),
        ),
        (
            "s-other-box",
            row(37, "needle", "error", "local:owner", "m-2"),
        ),
    ] {
        if visible(id, &m, "local:owner", "m-1") {
            batch.push((id.into(), ProjectedRow::from_meta(id, &m)));
        }
    }
    catalog.advance_with_children(1, batch);
    assert_eq!(catalog.len(), 10_000);

    let err_f = SessionFilter {
        status: Some("error".into()),
        ..empty_filter()
    };
    let hit_f = SessionFilter {
        search: "needle".into(),
        ..empty_filter()
    };
    let miss_f = SessionFilter {
        search: "no-such-needle".into(),
        ..empty_filter()
    };
    let proj_f = SessionFilter {
        project_id: Some("proj-17".into()),
        search: "needle".into(),
        ..empty_filter()
    };
    let q = |c: &mut Catalog,
             f: &SessionFilter,
             n: usize,
             max_ex: usize|
     -> Result<(u64, Vec<String>), Error> {
        let (v, ex) = c.select(f.clone(), SessionSort::Updated, SessionGroup::None)?;
        assert!(ex <= max_ex, "examined {ex} > {max_ex} for {f:?}");
        Ok((v.revision, ids(v, n)?))
    };

    let (_, top20) = q(&mut catalog, &empty_filter(), 20, 0)?;
    assert_eq!(
        (top20[0].as_str(), top20[19].as_str()),
        ("s-09999", "s-09980")
    );
    assert_eq!(
        q(&mut catalog, &err_f, 10, 2)?.1,
        vec!["s-00456", "s-00123"]
    );
    assert_eq!(
        q(&mut catalog, &hit_f, 10, 10_000)?.1,
        vec!["s-08888", "s-00077"]
    );
    assert!(q(&mut catalog, &miss_f, 10, 2)?.1.is_empty());
    assert_eq!(q(&mut catalog, &proj_f, 10, 2)?.1, vec!["s-00077"]);

    let mut moved = row(42, "Updated needle", "idle", "local:owner", "m-1");
    moved.insert("lastMessageAt".into(), json!(base_ts + 20_000_000));
    assert_eq!(
        catalog.advance_with_children(
            2,
            vec![("s-00042".into(), ProjectedRow::from_meta("s-00042", &moved))]
        ),
        1
    );

    let (_, top21) = q(&mut catalog, &empty_filter(), 21, 0)?;
    assert_eq!(top21[0], "s-00042");
    assert_eq!(&top21[1..], top20.as_slice());
    assert_eq!(
        q(&mut catalog, &err_f, 10, 0)?,
        (1, vec!["s-00456".into(), "s-00123".into()])
    );
    assert_eq!(
        q(&mut catalog, &hit_f, 10, 0)?.1,
        vec!["s-00042", "s-08888", "s-00077"]
    );
    assert_eq!(q(&mut catalog, &miss_f, 10, 0)?, (1, Vec::new()));
    assert_eq!(
        q(&mut catalog, &proj_f, 10, 0)?,
        (1, vec!["s-00077".into()])
    );
    let miss2_f = SessionFilter {
        search: "needle-missing-2".into(),
        ..empty_filter()
    };
    assert!(q(&mut catalog, &miss2_f, 10, 3)?.1.is_empty());
    Ok(())
}

#[test]
fn unread_parses_rfc3339_timestamps_suppresses_attached_logical_children_and_retains_children() {
    let mut rfc_unread = base_meta();
    rfc_unread.insert("lastMessageAt".into(), json!("2026-01-01T00:02:00.000Z"));
    rfc_unread.insert("lastReadAt".into(), json!("2026-01-01T00:01:00.000Z"));
    let msg = header("s-rfc", &rfc_unread).expect("header");
    assert!(matches!(
        msg.detail,
        Some(RowDetail::Session { unread: true, .. })
    ));

    // Mixed RFC3339 unreadMessageAt vs numeric ms lastReadAt (equal => read).
    let mut rfc_read = base_meta();
    rfc_read.insert("unreadMessageAt".into(), json!("2026-01-01T00:00:00.000Z"));
    rfc_read.insert("lastReadAt".into(), json!(1_767_225_600_000i64));
    let msg_read = header("s-rfc-read", &rfc_read).expect("header");
    assert!(matches!(
        msg_read.detail,
        Some(RowDetail::Session { unread: false, .. })
    ));

    // Explicit null unreadMessageAt still suppresses unread even with RFC3339 lastMessageAt.
    let mut quiet = rfc_unread.clone();
    quiet.insert("unreadMessageAt".into(), Value::Null);
    let msg_quiet = header("s-quiet", &quiet).expect("header");
    assert!(matches!(
        msg_quiet.detail,
        Some(RowDetail::Session { unread: false, .. })
    ));

    // Attached logical child (parentConversationId or openedBySessionId) suppresses unread.
    let mut logic_child = rfc_unread.clone();
    logic_child.insert("parentConversationId".into(), json!("s-rfc"));
    assert!(matches!(
        header("c-logic", &logic_child).expect("header").detail,
        Some(RowDetail::Session { unread: false, .. })
    ));
    let mut opened_child = rfc_unread.clone();
    opened_child.insert("openedBySessionId".into(), json!("s-rfc"));
    assert!(matches!(
        header("c-opened", &opened_child).expect("header").detail,
        Some(RowDetail::Session { unread: false, .. })
    ));

    // Explicitly detached (parentConversationId: null) restores unread even with openedBySessionId.
    let mut detached = opened_child.clone();
    detached.insert("parentConversationId".into(), Value::Null);
    assert!(matches!(
        header("c-detached", &detached).expect("header").detail,
        Some(RowDetail::Session { unread: true, .. })
    ));

    // Physical Tab keeps its own unread receipt so it rolls up to its parent.
    let mut phys_tab = rfc_unread.clone();
    phys_tab.insert("parentSessionId".into(), json!("s-rfc"));
    assert!(matches!(
        header("t-phys", &phys_tab).expect("header").detail,
        Some(RowDetail::Session { unread: true, .. })
    ));

    // Catalog retains logical children for navigation/children queries while excluding them from top-level & badge.
    let mut catalog = Catalog::default();
    catalog.advance_with_children(
        1,
        vec![
            ("s-rfc".into(), ProjectedRow::from_meta("s-rfc", &rfc_read)),
            (
                "c-logic".into(),
                ProjectedRow::from_meta("c-logic", &logic_child),
            ),
        ],
    );
    assert_eq!(catalog.len(), 1);
    assert_eq!(catalog.badge(), (0, 0));
    assert_eq!(catalog.children_len(), 1);
    assert_eq!(
        catalog.child("c-logic").map(|c| (c.kind, c.parent_id.as_str())),
        Some((ChildKind::Logical, "s-rfc"))
    );
    assert_eq!(catalog.iter_children().count(), 1);
}
