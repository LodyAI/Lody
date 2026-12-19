use lody_client::today::{
    MoveBetweenPagesOptions, TodayNodeBlock, TodayTableEdit, has_today_table_structure,
    read_today_image_ref,
};
use lody_client::today::{
    TODAY_MENTION_CHAR, TODAY_MENTION_STR, TODAY_TYPING_GROUP_IDLE_MS, TodayCommand, TodayEvent,
    TodayFragment, TodayLinkedHistory, TodayManager, TodayMention, TodayMentionTarget,
    TodayMoveTarget, TodayNodeView, TodayOutline, TodayPageUndo, TodayPasteKind,
    TodayPastePosition, TodaySelection, TodayTitleResolverPort, TodayTodoState, build_today_link,
    get_loro_today_stream_id, get_today_doc_id, get_today_doc_id_prefix, is_today_doc_of_user,
    move_today_nodes_between_pages, parse_session_links_in_rich_text, parse_today_date,
    parse_today_doc_id, parse_today_paste, parse_today_paste_text, read_today_text,
};
use lody_ports::VirtualClock;
use loro::{ExportMode, LoroDoc, LoroValue};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

fn session(id: &str) -> TodayMentionTarget {
    TodayMentionTarget {
        kind: "session".to_string(),
        id: id.to_string(),
    }
}

fn label(node: &TodayNodeView) -> String {
    let mut out = String::new();
    let mut cursor_utf16 = 0usize;
    let units: Vec<u16> = node.text.encode_utf16().collect();
    for mention in &node.mentions {
        if mention.start > cursor_utf16 {
            let chunk = String::from_utf16_lossy(&units[cursor_utf16..mention.start]);
            out.push_str(&chunk);
        }
        out.push('@');
        out.push_str(&mention.id);
        cursor_utf16 = mention.start + 1;
    }
    if cursor_utf16 < units.len() {
        out.push_str(&String::from_utf16_lossy(&units[cursor_utf16..]));
    }
    out
}

fn render(outline: &TodayOutline) -> String {
    outline
        .get_all_nodes()
        .iter()
        .map(|node| {
            format!(
                "{}{}{}",
                "  ".repeat(node.depth),
                label(node),
                if node.collapsed { " [x]" } else { "" }
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn build(lines: &str) -> (LoroDoc, TodayOutline, HashMap<String, String>) {
    let doc = LoroDoc::new();
    let outline = TodayOutline::open(doc.clone());
    outline
        .paste(
            &TodayPastePosition::PageStart,
            &parse_today_paste_text(lines),
        )
        .expect("paste");
    let ids = outline
        .get_all_nodes()
        .into_iter()
        .map(|n| (n.text, n.id))
        .collect();
    (doc, outline, ids)
}

fn id_of(ids: &HashMap<String, String>, text: &str) -> String {
    ids.get(text)
        .unwrap_or_else(|| panic!("missing node '{text}'"))
        .clone()
}

#[test]
fn today_page_identity_round_trips_and_rejects_invalid() {
    let d = parse_today_date("2026-11-20").expect("valid date");
    let doc_id = get_today_doc_id("local:abc-1", &d).expect("doc id");
    assert_eq!(doc_id, "today-local%3Aabc-1-2026-11-20");
    let parsed = parse_today_doc_id(&doc_id).expect("parsed");
    assert_eq!(parsed.user_id, "local:abc-1");
    assert_eq!(parsed.date.as_str(), "2026-11-20");
    assert_eq!(
        get_loro_today_stream_id("ws1", "local:abc-1", &d),
        "ws1:td:local%3Aabc-1:2026-11-20"
    );
    assert_eq!(
        build_today_link("ws1", "local:abc-1", &d),
        "lody://today/local%3Aabc-1/2026-11-20?workspace=ws1"
    );

    let other = get_today_doc_id("abc-def", &d).expect("other doc id");
    assert!(other.starts_with(&get_today_doc_id_prefix("abc")));
    assert!(!is_today_doc_of_user(&other, "abc"));
    assert!(is_today_doc_of_user(&other, "abc-def"));

    assert!(parse_today_date("2026-02-30").is_none());
    assert!(parse_today_date("2026-1-05").is_none());
    assert!(parse_today_doc_id("today-local%3aabc-2026-11-20").is_none());
    assert!(parse_today_doc_id("today--2026-11-20").is_none());
    assert!(parse_today_doc_id("today-abc-2026-11-2x").is_none());
    assert!(get_today_doc_id("", &d).is_err());
}

#[test]
fn outline_structure_splits_indents_outdents_merges_and_moves() {
    let (_doc, outline, _) = build("a\n  b\n    c\nd");
    assert_eq!(render(&outline), "a\n  b\n    c\nd");

    // Split middle & expanded children & start
    let (_doc, outline, ids) = build("hello world\nnext");
    let focus = outline
        .split(&id_of(&ids, "hello world"), 5, false)
        .expect("split");
    assert_eq!(render(&outline), "hello\n world\nnext");
    assert_eq!(
        outline
            .get_node(&id_of(&ids, "hello world"))
            .expect("node")
            .text,
        "hello"
    );
    assert!(matches!(
        focus,
        Some(lody_client::today::FocusIntent::Caret {
            offset: lody_client::today::FocusOffset::Index(0),
            ..
        })
    ));

    let (_doc, outline, ids) = build("parent\n  child");
    outline
        .split(&id_of(&ids, "parent"), 6, false)
        .expect("split parent");
    assert_eq!(render(&outline), "parent\n  \n  child");

    let (_doc, outline, ids) = build("keep");
    let keep_id = id_of(&ids, "keep");
    outline.split(&keep_id, 0, false).expect("split at 0");
    assert_eq!(render(&outline), "\nkeep");
    assert_eq!(outline.get_node(&keep_id).expect("keep").text, "keep");

    // Enter on empty nested last child outdents
    let (_doc, outline, ids) = build("p\n  x\n  y");
    outline.split(&id_of(&ids, "y"), 1, false).expect("split y");
    let empty_id = outline
        .get_all_nodes()
        .into_iter()
        .find(|n| n.text.is_empty() && n.depth == 1)
        .expect("empty")
        .id;
    outline.enter_on_empty(&empty_id, None).expect("enter");
    assert_eq!(render(&outline), "p\n  x\n  y\n");
    let last_id = outline.get_all_nodes().last().expect("last").id.clone();
    outline.enter_on_empty(&last_id, None).expect("enter 2");
    assert_eq!(render(&outline), "p\n  x\n  y\n\n");

    // Indent unfolds collapsed prev sibling
    let (_doc, outline, ids) = build("a\n  a1\nb");
    outline
        .set_collapsed(&id_of(&ids, "a"), true)
        .expect("fold");
    outline.indent(&[id_of(&ids, "b")]).expect("indent");
    assert_eq!(render(&outline), "a\n  a1\n  b");

    // Outdent adopts following siblings
    let (_doc, outline, ids) = build("p\n  a\n  b\n  c\nq");
    outline.outdent(&[id_of(&ids, "b")], None).expect("outdent");
    assert_eq!(render(&outline), "p\n  a\nb\n  c\nq");

    // Multi-parent selection indent & outdent
    let tree_src = "a\n  a1\n  a2\nb\nc";
    let (_d1, ind_out, ind_ids) = build(tree_src);
    ind_out
        .indent(&[id_of(&ind_ids, "a2"), id_of(&ind_ids, "b")])
        .expect("indent multi");
    assert_eq!(render(&ind_out), "a\n  a1\n    a2\n  b\nc");

    let (_d2, out_out, out_ids) = build(tree_src);
    out_out
        .outdent(&[id_of(&out_ids, "a2"), id_of(&out_ids, "b")], None)
        .expect("outdent multi");
    assert_eq!(render(&out_out), "a\n  a1\na2\nb\nc");

    // moveUp / moveDown refuse multi-parent selection
    let (_d3, mv_out, mv_ids) = build(tree_src);
    let sel = vec![id_of(&mv_ids, "a2"), id_of(&mv_ids, "b")];
    assert!(!mv_out.move_up(&sel).expect("move_up"));
    assert!(!mv_out.move_down(&sel).expect("move_down"));
    assert_eq!(render(&mv_out), tree_src);

    // Merging into folded node unfolds it
    let (_d4, m_out, m_ids) = build("a\n  a1\nb\n  b1");
    m_out
        .set_collapsed(&id_of(&m_ids, "a"), true)
        .expect("fold");
    m_out
        .merge_with_previous(&id_of(&m_ids, "b"), None)
        .expect("merge prev");
    assert_eq!(render(&m_out), "ab\n  a1\n  b1");

    // moveTo rejects descendant cycle
    let (_d5, c_out, c_ids) = build("a\n  a1\nb");
    c_out.move_down(&[id_of(&c_ids, "a")]).expect("move down");
    assert_eq!(render(&c_out), "b\na\n  a1");
    assert!(
        !c_out
            .move_to(
                &[id_of(&c_ids, "a")],
                &TodayMoveTarget {
                    parent_id: Some(id_of(&c_ids, "a1")),
                    index: 0,
                }
            )
            .expect("move_to cycle")
    );
    assert_eq!(render(&c_out), "b\na\n  a1");
}

#[test]
fn mentions_preserve_boundaries_and_utf16_offsets() {
    let (doc, outline, ids) = build("ab");
    let id = id_of(&ids, "ab");
    outline
        .insert_mention(&id, 1, 0, &session("s1"))
        .expect("insert mention");

    let peer = LoroDoc::new();
    peer.import(&doc.export(ExportMode::Snapshot).expect("export"))
        .expect("import");
    let peer_outline = TodayOutline::open(peer.clone());
    let text = peer_outline.get_text(&id).expect("text");
    text.insert(2, "Z").expect("insert Z");
    text.insert(1, "W").expect("insert W");
    peer.commit();

    let rich = read_today_text(&text);
    assert_eq!(rich.text, format!("aW{TODAY_MENTION_CHAR}Zb"));
    assert_eq!(
        rich.mentions,
        vec![TodayMention {
            start: 2,
            kind: "session".to_string(),
            id: "s1".to_string(),
        }]
    );

    // Adjacent mentions of same target read as two
    let (_d2, out2, ids2) = build("x");
    let xid = id_of(&ids2, "x");
    out2.insert_mention(&xid, 1, 0, &session("s1")).expect("m1");
    out2.insert_mention(&xid, 2, 0, &session("s1")).expect("m2");
    assert_eq!(
        out2.get_node(&xid).expect("node").mentions,
        vec![
            TodayMention {
                start: 1,
                kind: "session".to_string(),
                id: "s1".to_string(),
            },
            TodayMention {
                start: 2,
                kind: "session".to_string(),
                id: "s1".to_string(),
            }
        ]
    );

    // Bare U+FFFC and stray mark on ordinary text
    let (_d3, out3, ids3) = build("ab");
    let t3 = out3.get_text(&id_of(&ids3, "ab")).expect("t3");
    t3.insert(1, TODAY_MENTION_STR).expect("insert fffc");
    t3.mark(
        0..1,
        "mention",
        LoroValue::from(
            [
                ("kind".to_string(), "session".into()),
                ("id".to_string(), "stray".into()),
            ]
            .into_iter()
            .collect::<HashMap<_, _>>(),
        ),
    )
    .expect("mark");
    assert_eq!(
        read_today_text(&t3).mentions,
        vec![TodayMention {
            start: 1,
            kind: String::new(),
            id: String::new(),
        }]
    );

    // UTF-16 offset with emoji before mention
    let (_d4, out4, ids4) = build("😀hi");
    let eid = id_of(&ids4, "😀hi");
    out4.insert_mention(&eid, 2, 0, &session("s-emoji"))
        .expect("mention after emoji");
    assert_eq!(
        out4.get_node(&eid).expect("node").mentions,
        vec![TodayMention {
            start: 2,
            kind: "session".to_string(),
            id: "s-emoji".to_string(),
        }]
    );
}

#[test]
fn convert_to_mention_and_paste_and_todos_and_subtree() {
    let (_doc, outline, ids) = build("prompt\n  detail");
    let pid = id_of(&ids, "prompt");
    let snapshot = read_today_text(&outline.get_text(&pid).expect("text"));
    assert!(
        outline
            .convert_to_mention(&pid, &session("s9"), &snapshot)
            .expect("convert")
    );
    assert_eq!(render(&outline), "@s9 [x]\n  detail");

    // Edited prompt prefixes mention
    let (_d2, out2, ids2) = build("prompt");
    let p2 = id_of(&ids2, "prompt");
    let snap2 = read_today_text(&out2.get_text(&p2).expect("t"));
    out2.get_text(&p2).expect("t").insert(6, "!").expect("ins");
    assert!(
        out2.convert_to_mention(&p2, &session("s9"), &snap2)
            .expect("convert edited")
    );
    assert_eq!(render(&out2), "@s9 prompt!");

    // Paste at caret keeps head, pasted lines, and tail mentions
    let (_d3, out3, ids3) = build("AB");
    let ab = id_of(&ids3, "AB");
    out3.insert_mention(&ab, 2, 0, &session("tail"))
        .expect("tail mention");
    out3.paste(
        &TodayPastePosition::Text {
            node_id: ab,
            offset: 1,
        },
        &[
            TodayFragment {
                text: format!("x{TODAY_MENTION_CHAR}"),
                mentions: vec![TodayMention {
                    start: 1,
                    kind: "session".to_string(),
                    id: "p1".to_string(),
                }],
                collapsed: None,
                todo: None,
                block: None,
                image: None,
                children: Vec::new(),
            },
            TodayFragment {
                text: "y".to_string(),
                mentions: Vec::new(),
                collapsed: None,
                todo: None,
                block: None,
                image: None,
                children: Vec::new(),
            },
        ],
    )
    .expect("paste");
    assert_eq!(render(&out3), "Ax@p1\nyB@tail");

    // Todos and zoomed subtree
    let (_d4, out4, ids4) = build("[ ] not a task\n- [X] done\n- [] text");
    let rows: Vec<_> = out4
        .get_snapshot()
        .visible
        .into_iter()
        .map(|n| (n.text, n.todo))
        .collect();
    assert_eq!(
        rows,
        vec![
            ("[ ] not a task".to_string(), None),
            ("done".to_string(), Some(TodayTodoState::Done)),
            ("[] text".to_string(), None),
        ]
    );
    assert!(out4.cycle_todo(&[id_of(&ids4, "done")]).expect("cycleTodo"));
    assert_eq!(out4.get_node(&id_of(&ids4, "done")).expect("n").todo, None);

    // Zoomed subtree shows descendants of folded root at depth 0
    let (_d5, out5, ids5) = build("a\n  b\n    c\n  d\ne");
    out5.set_collapsed(&id_of(&ids5, "a"), true).expect("fold");
    let sub: Vec<_> = out5
        .get_subtree(&id_of(&ids5, "a"))
        .expect("subtree")
        .visible
        .into_iter()
        .map(|n| (n.text, n.depth))
        .collect();
    assert_eq!(
        sub,
        vec![
            ("b".to_string(), 0),
            ("c".to_string(), 1),
            ("d".to_string(), 0)
        ]
    );
    assert!(out5.get_subtree("9@9").is_none());
}

#[test]
fn snapshot_caches_match_fresh_page_across_200_randomized_steps() {
    let mut seed: u64 = 11;
    let mut next_rand = || -> usize {
        seed = (seed * 16807) % 2_147_483_647;
        seed as usize
    };

    let doc = LoroDoc::new();
    doc.set_peer_id(1).expect("peer 1");
    let outline = TodayOutline::open(doc.clone());
    outline
        .paste(
            &TodayPastePosition::PageStart,
            &parse_today_paste_text("a\n  b\n    c\n  d\ne\n  f"),
        )
        .expect("seed paste");
    let clock = Arc::new(VirtualClock::default());
    let undo = TodayPageUndo::new(doc.clone(), clock);

    let peer_doc = LoroDoc::new();
    peer_doc.set_peer_id(2).expect("peer 2");
    peer_doc
        .import(&doc.export(ExportMode::Snapshot).expect("snap"))
        .expect("import");
    let peer = TodayOutline::open(peer_doc.clone());

    let shape = |snap: lody_client::today::TodayPageSnapshot| {
        let rows: Vec<_> = snap
            .visible
            .into_iter()
            .map(|n| {
                (
                    n.id,
                    n.parent_id,
                    n.depth,
                    n.text,
                    n.mentions,
                    n.collapsed,
                    n.has_children,
                    n.todo,
                )
            })
            .collect();
        (snap.is_empty, rows)
    };

    for step in 0..200 {
        let all = outline.get_all_nodes();
        let action = next_rand() % 14;
        if all.len() < 3 {
            outline
                .paste(
                    &TodayPastePosition::PageEnd,
                    &parse_today_paste_text("n\n  m"),
                )
                .expect("refill");
        } else {
            let node = &all[next_rand() % all.len()];
            let id = &node.id;
            match action {
                0 => {
                    let off = next_rand() % 3;
                    undo.structural(|| outline.split(id, off, false))
                        .expect("split");
                }
                1 => {
                    if let Some(t) = outline.get_text(id) {
                        undo.edit_text(&t, |tx| {
                            tx.insert(0, "x").map_err(|e| {
                                lody_ports::PortError::new(
                                    lody_ports::PortErrorKind::Internal,
                                    e.to_string(),
                                )
                            })
                        })
                        .expect("insert");
                    }
                }
                2 => {
                    if let Some(t) = outline.get_text(id)
                        && !t.is_empty()
                    {
                        undo.edit_text(&t, |tx| {
                            tx.delete(0, 1).map_err(|e| {
                                lody_ports::PortError::new(
                                    lody_ports::PortErrorKind::Internal,
                                    e.to_string(),
                                )
                            })
                        })
                        .expect("delete");
                    }
                }
                3 => {
                    undo.structural(|| outline.merge_with_previous(id, None))
                        .expect("merge prev");
                }
                4 => {
                    undo.structural(|| outline.indent(std::slice::from_ref(id)))
                        .expect("indent");
                }
                5 => {
                    undo.structural(|| outline.outdent(std::slice::from_ref(id), None))
                        .expect("outdent");
                }
                6 => {
                    undo.structural(|| outline.move_down(std::slice::from_ref(id)))
                        .expect("move down");
                }
                7 => {
                    outline
                        .set_collapsed(id, !node.collapsed)
                        .expect("collapse");
                }
                8 => {
                    undo.structural(|| outline.cycle_todo(std::slice::from_ref(id)))
                        .expect("cycle todo");
                }
                9 if all.len() > 6 => {
                    undo.structural(|| outline.delete_nodes(std::slice::from_ref(id), None))
                        .expect("delete");
                }
                10 => {
                    undo.structural(|| {
                        outline.paste(
                            &TodayPastePosition::After {
                                node_id: id.clone(),
                            },
                            &parse_today_paste_text("p\n  q"),
                        )
                    })
                    .expect("paste after");
                }
                11 => {
                    undo.undo().expect("undo");
                }
                12 => {
                    undo.redo().expect("redo");
                }
                _ => {
                    let theirs = peer.get_all_nodes();
                    if !theirs.is_empty() {
                        let target = &theirs[next_rand() % theirs.len()].id;
                        if next_rand() % 2 == 0 {
                            peer.split(target, 1, false).expect("peer split");
                        } else {
                            peer.indent(std::slice::from_ref(target))
                                .expect("peer indent");
                        }
                        if let Some(t) = peer.get_text(target) {
                            t.insert(0, "y").expect("peer insert");
                        }
                        peer_doc.commit();
                    }
                    doc.import(
                        &peer_doc
                            .export(ExportMode::updates(&doc.oplog_vv()))
                            .expect("peer export"),
                    )
                    .expect("doc import");
                    peer_doc
                        .import(
                            &doc.export(ExportMode::updates(&peer_doc.oplog_vv()))
                                .expect("doc export"),
                        )
                        .expect("peer import");
                }
            }
        }

        let fresh = TodayOutline::open(doc.clone());
        assert_eq!(
            shape(outline.get_snapshot()),
            shape(fresh.get_snapshot()),
            "snapshot mismatch at step {step} action {action}"
        );
        let current_all = outline.get_all_nodes();
        if !current_all.is_empty() {
            let zoomed = &current_all[next_rand() % current_all.len()].id;
            assert_eq!(
                shape(outline.get_subtree(zoomed).expect("sub")),
                shape(fresh.get_subtree(zoomed).expect("fresh sub")),
                "subtree mismatch at step {step}"
            );
        }
        fresh.dispose();
    }
}

#[test]
fn viewer_folds_ignore_peer_refolds_until_viewer_acts_and_are_not_undo_steps() {
    let (doc, outline, ids) = build("a\n  a1\nb");
    let peer_doc = LoroDoc::new();
    peer_doc
        .import(&doc.export(ExportMode::Snapshot).expect("snap"))
        .expect("import");
    let peer = TodayOutline::open(peer_doc.clone());
    let a_id = id_of(&ids, "a");
    peer.set_collapsed(&a_id, true).expect("peer fold");
    doc.import(
        &peer_doc
            .export(ExportMode::updates(&doc.oplog_vv()))
            .expect("export"),
    )
    .expect("sync");

    assert_eq!(render(&outline), "a\n  a1\nb");
    assert_eq!(
        outline
            .get_snapshot()
            .visible
            .into_iter()
            .map(|n| n.text)
            .collect::<Vec<_>>(),
        vec!["a", "a1", "b"]
    );
    assert_eq!(render(&TodayOutline::open(doc.clone())), "a [x]\n  a1\nb");

    let view_changes = Arc::new(Mutex::new(0usize));
    let vc_clone = Arc::clone(&view_changes);
    outline.on_view_change(Arc::new(move || {
        *vc_clone.lock().expect("vc lock") += 1;
    }));
    outline.set_collapsed(&a_id, true).expect("viewer fold");
    assert_eq!(*view_changes.lock().expect("vc lock"), 1);
    assert_eq!(
        outline
            .get_snapshot()
            .visible
            .into_iter()
            .map(|n| n.text)
            .collect::<Vec<_>>(),
        vec!["a", "b"]
    );
}

#[test]
fn undo_uses_clock_port_idle_window_restores_caret_and_recovers_after_checkout() {
    let doc = LoroDoc::new();
    let outline = TodayOutline::open(doc.clone());
    let clock = Arc::new(VirtualClock::default());
    let undo = TodayPageUndo::new(
        doc.clone(),
        Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
    );
    let restores = Arc::new(Mutex::new(Vec::new()));
    let r_clone = Arc::clone(&restores);
    undo.on_restore(Arc::new(move |intent| {
        r_clone.lock().expect("restores").push(intent);
    }));

    let created = outline.insert_first("x", None).expect("first").expect("f");
    let node_id = match created {
        lody_client::today::FocusIntent::Caret { node_id, .. } => node_id,
        _ => panic!("expected caret"),
    };
    undo.clear();

    // Typing within idle window merges; advancing clock beyond idle splits steps
    undo.set_selection(Some(TodaySelection::Caret {
        node_id: node_id.clone(),
        anchor: 1,
        focus: 1,
    }));
    let text = outline.get_text(&node_id).expect("text");
    undo.edit_text(&text, |t| {
        t.insert_utf16(1, "a").map_err(|e| {
            lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
        })
    })
    .expect("type a");
    clock.advance_ms(TODAY_TYPING_GROUP_IDLE_MS);
    undo.edit_text(&text, |t| {
        t.insert_utf16(2, "b").map_err(|e| {
            lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
        })
    })
    .expect("type b");
    undo.undo().expect("undo");
    assert_eq!(outline.get_node(&node_id).expect("n").text, "xa");
    undo.undo().expect("undo first");
    assert_eq!(outline.get_node(&node_id).expect("n").text, "x");
    assert!(matches!(
        restores.lock().expect("r").last().cloned().flatten(),
        Some(lody_client::today::FocusIntent::Caret {
            offset: lody_client::today::FocusOffset::Index(1),
            ..
        })
    ));

    // Checkout recovery
    let peer_doc = LoroDoc::new();
    let peer_outline = TodayOutline::open(peer_doc.clone());
    let peer_first = peer_outline
        .insert_first("from-peer", None)
        .expect("peer")
        .expect("f");
    let peer_id = match peer_first {
        lody_client::today::FocusIntent::Caret { node_id, .. } => node_id,
        _ => panic!("caret"),
    };
    let fresh_doc = LoroDoc::new();
    let fresh_outline = TodayOutline::open(fresh_doc.clone());
    let fresh_undo = TodayPageUndo::new(fresh_doc.clone(), clock);
    fresh_doc
        .import(&peer_doc.export(ExportMode::all_updates()).expect("exp"))
        .expect("imp");
    fresh_doc.checkout(&Default::default()).expect("checkout");
    fresh_doc.try_checkout_to_latest().expect("reattach");
    let fresh_text = fresh_outline.get_text(&peer_id).expect("ft");
    fresh_undo
        .edit_text(&fresh_text, |t| {
            t.insert(9, "+local").map_err(|e| {
                lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
            })
        })
        .expect("edit after checkout");
    assert_eq!(
        fresh_outline.get_node(&peer_id).expect("fn").text,
        "from-peer+local"
    );
    assert!(fresh_undo.can_undo());
}

struct MockResolver;
impl TodayTitleResolverPort for MockResolver {
    fn resolve_session_title(&self, _ws: &str, session_id: &str) -> Option<String> {
        (session_id == "s-chat").then(|| "My [Chat]".to_string())
    }
    fn resolve_member_name(&self, _ws: &str, user_id: &str) -> Option<String> {
        (user_id == "u-1").then(|| "Alice".to_string())
    }
}

#[test]
fn today_manager_exercises_8_commands_and_2_events_and_session_link_hydration() {
    let clock = Arc::new(VirtualClock::default());
    let meta = Arc::new(lody_client::today::InMemoryTodayMetaStore::new());
    let resolver = Arc::new(MockResolver);
    let mgr = TodayManager::with_ports(clock, meta, resolver);

    let events: Arc<Mutex<Vec<TodayEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev_clone = Arc::clone(&events);
    mgr.add_event_listener(Arc::new(move |ev| {
        ev_clone.lock().expect("events").push(ev);
    }));

    assert_eq!(
        mgr.list_dates("ws1", "u1").expect("list").dates,
        Vec::<String>::new()
    );

    // 1. append_session on closed page -> registers date & emits TodayDatesChanged + returns snapshot
    let app = mgr
        .append_session("ws1", "u1", "2026-12-10", "s-chat", None)
        .expect("append_session");
    assert!(!app.node_id.is_empty());
    assert!(app.snapshot_base64.is_some());
    assert_eq!(
        mgr.list_dates("ws1", "u1").expect("list").dates,
        vec!["2026-12-10"]
    );

    // 2. open_page with cachedSnapshotBase64 from append_session
    let opened = mgr
        .open_page("ws1", "u1", "2026-12-10", app.snapshot_base64.as_deref())
        .expect("open");
    assert_eq!(opened.visible.len(), 1);
    assert_eq!(opened.visible[0].mentions[0].id, "s-chat");

    // 3. pasteText with lody://session/... hydration & extract with ancestors
    let pasted = mgr
        .run_command(
            "ws1",
            "u1",
            "2026-12-10",
            TodayCommand::PasteText {
                position_kind: TodayPasteKind::PageEnd,
                node_id: None,
                offset: None,
                text: "- [ ] parent\n  - check [link](lody://session/s-chat?workspace=ws1)"
                    .to_string(),
            },
        )
        .expect("pasteText");
    assert!(pasted.changed);
    assert_eq!(pasted.page.visible.len(), 3);
    let child_id = pasted.page.visible[2].id.clone();

    let extracted = mgr
        .extract(
            "ws1",
            "u1",
            "2026-12-10",
            std::slice::from_ref(&child_id),
            true,
        )
        .expect("extract");
    assert_eq!(
        extracted.markdown,
        "- check [@My [Chat\\]](lody://session/s-chat?workspace=ws1)"
    );
    assert_eq!(
        extracted.markdown_with_ancestors.as_deref(),
        Some("- [ ] parent\n  - check [@My [Chat\\]](lody://session/s-chat?workspace=ws1)")
    );

    // 4. get_subtree
    let parent_id = pasted.page.visible[1].id.clone();
    let subtree = mgr
        .get_subtree("ws1", "u1", "2026-12-10", &child_id)
        .expect("subtree");
    assert!(subtree.exists);
    assert_eq!(subtree.breadcrumbs.len(), 1);
    assert_eq!(subtree.breadcrumbs[0].id, parent_id);

    // 5. moveAcross + linked undo
    mgr.open_page("ws1", "u1", "2026-12-11", None)
        .expect("open today");
    let moved = mgr
        .run_command(
            "ws1",
            "u1",
            "2026-12-10",
            TodayCommand::MoveAcross {
                ids: vec![parent_id.clone()],
                target_date: "2026-12-11".to_string(),
                parent_id: None,
                index: Some(0),
                within: None,
            },
        )
        .expect("moveAcross");
    assert!(moved.changed);
    assert_eq!(moved.page.visible.len(), 1);
    let target_page = moved.other_page.expect("other page");
    assert_eq!(target_page.visible.len(), 2);
    assert_eq!(target_page.visible[0].text, "parent");

    let undone = mgr
        .run_command("ws1", "u1", "2026-12-11", TodayCommand::Undo)
        .expect("linked undo from target");
    assert!(undone.changed);
    assert_eq!(undone.page.visible.len(), 0);
    assert_eq!(undone.other_page.expect("source").visible.len(), 3);

    // Verify TodayDatesChanged event fired and TodayPageUpdated on remote update
    let update_bytes = mgr
        .export_all_updates_bytes("ws1", "u1", "2026-12-10")
        .expect("export updates");
    mgr.open_page("ws1", "u2", "2026-12-10", None)
        .expect("open u2");
    mgr.apply_remote_update("ws1", "u2", "2026-12-10", &update_bytes)
        .expect("remote update");

    let recorded = events.lock().expect("events");
    assert!(
        recorded
            .iter()
            .any(|e| matches!(e, TodayEvent::TodayDatesChanged(_)))
    );
    assert!(
        recorded
            .iter()
            .any(|e| matches!(e, TodayEvent::TodayPageUpdated(_)))
    );

    mgr.close_page("ws1", "u1", "2026-12-10").expect("close");
    mgr.close_all().expect("close_all");
}

#[test]
fn parse_session_links_matches_runtime_regex_rules() {
    let r = parse_session_links_in_rich_text(
        "see [abc](lody://session/s-1?workspace=ws%3A1) and lody://ws%3A1/sessions/s-2 and [bad](lody://session/s-3?workspace=other and (lody://session/s-4?workspace=ws%3A1)",
        "ws:1",
    );
    assert_eq!(r.mentions.len(), 3);
    assert_eq!(r.mentions[0].id, "s-1");
    assert_eq!(r.mentions[1].id, "s-2");
    assert_eq!(r.mentions[2].id, "s-4");
}

#[test]
fn cross_day_linked_history_standalone_matches_ts_spec() {
    let d1 = LoroDoc::new();
    let o1 = TodayOutline::open(d1.clone());
    let clock = Arc::new(VirtualClock::default());
    let u1 = TodayPageUndo::new(d1, Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>);
    o1.paste(
        &TodayPastePosition::PageStart,
        &parse_today_paste_text("keep\nwish\n  step 1"),
    )
    .expect("p1");
    u1.clear();

    let d2 = LoroDoc::new();
    let o2 = TodayOutline::open(d2.clone());
    let u2 = TodayPageUndo::new(d2, clock);
    o2.paste(
        &TodayPastePosition::PageStart,
        &parse_today_paste_text("first"),
    )
    .expect("p2");
    u2.clear();

    let wish = o1
        .get_all_nodes()
        .into_iter()
        .find(|n| n.text == "wish")
        .expect("wish")
        .id;
    let p1 = (&o1, &u1);
    let p2 = (&o2, &u2);
    move_today_nodes_between_pages(
        &p1,
        &[wish],
        &p2,
        &TodayMoveTarget {
            parent_id: None,
            index: 1,
        },
        Default::default(),
    )
    .expect("move");

    let mut linked = TodayLinkedHistory::new();
    linked.record("day1", &u1, "day2", &u2);
    assert_eq!(
        linked
            .step(
                &"day2",
                lody_client::today::LinkedStepDirection::Undo,
                &u1,
                &u2
            )
            .expect("step"),
        Some("day1")
    );
    assert_eq!(render(&o1), "keep\nwish\n  step 1");
    assert_eq!(render(&o2), "first");
}

#[test]
fn extract_and_move_across_dedup_descendants_covered_by_ancestor() {
    let clock = Arc::new(VirtualClock::default());
    let mgr = TodayManager::new(clock);
    mgr.open_page("ws1", "u1", "2026-12-10", None)
        .expect("open source");
    mgr.open_page("ws1", "u1", "2026-12-11", None)
        .expect("open target");

    let pasted = mgr
        .run_command(
            "ws1",
            "u1",
            "2026-12-10",
            TodayCommand::PasteText {
                position_kind: TodayPasteKind::PageEnd,
                node_id: None,
                offset: None,
                text: "- parent\n  - child\n    - grandchild\n- sibling".to_string(),
            },
        )
        .expect("paste hierarchy");
    assert_eq!(pasted.page.visible.len(), 4);
    let parent_id = pasted.page.visible[0].id.clone();
    let child_id = pasted.page.visible[1].id.clone();
    let grandchild_id = pasted.page.visible[2].id.clone();

    // Extracting parent + child + grandchild together must emit only the ancestor subtree once.
    let extracted = mgr
        .extract(
            "ws1",
            "u1",
            "2026-12-10",
            &[parent_id.clone(), child_id.clone(), grandchild_id.clone()],
            false,
        )
        .expect("extract");
    assert_eq!(extracted.markdown, "- parent\n  - child\n    - grandchild");

    // Moving [parent, child, grandchild] across days must produce 3 nodes (never duplicated).
    let moved = mgr
        .run_command(
            "ws1",
            "u1",
            "2026-12-10",
            TodayCommand::MoveAcross {
                ids: vec![parent_id, child_id, grandchild_id],
                target_date: "2026-12-11".to_string(),
                parent_id: None,
                index: Some(0),
                within: None,
            },
        )
        .expect("moveAcross");
    assert_eq!(moved.page.visible.len(), 1);
    assert_eq!(moved.page.visible[0].text, "sibling");
    let target = moved.other_page.expect("target page");
    assert_eq!(target.visible.len(), 3);
    assert_eq!(target.visible[0].text, "parent");
    assert_eq!(target.visible[1].text, "child");
    assert_eq!(target.visible[2].text, "grandchild");
}

#[test]
fn rich_nodes_keep_block_and_image_contract_across_peers() {
    let doc = LoroDoc::new();
    let outline = TodayOutline::open(doc.clone());
    // Markdown paste: a fenced block becomes a code node, a GFM table a table node.
    outline
        .paste(
            &TodayPastePosition::PageEnd,
            &parse_today_paste("# Title\n```Rust x\nfn a() {}\n```\n| a |\n|---|\n| 1 |"),
        )
        .expect("paste");
    let nodes = outline.get_all_nodes();
    let code = nodes
        .iter()
        .find(|node| node.text == "fn a() {}")
        .expect("code node");
    assert_eq!(
        code.block,
        Some(TodayNodeBlock::Code {
            lang: "rust".into()
        })
    );
    let table = nodes.iter().find(|node| node.text.starts_with("| a |"));
    assert_eq!(
        table.map(|node| node.block.clone()),
        Some(Some(TodayNodeBlock::Table))
    );

    // A block never carries a to-do state.
    assert!(
        !outline
            .set_todo(std::slice::from_ref(&code.id), Some(TodayTodoState::Todo))
            .expect("todo")
    );

    // A peer writes an image (valid, then malformed); the cached snapshot follows both.
    let peer = LoroDoc::new();
    peer.import(&doc.export(ExportMode::Snapshot).expect("export"))
        .expect("import");
    let peer_outline = TodayOutline::open(peer.clone());
    let image = serde_json::json!({
        "assetId": "ta_01JFZ8Y8Q0000000000000000A", "transport": "cloud",
        "mime": "image/png", "bytes": 10, "width": 4, "height": 2, "alt": "chart",
    });
    let image_ref = read_today_image_ref(&image).expect("valid image");
    assert!(
        peer_outline
            .set_image(&code.id, Some(&image_ref))
            .expect("image")
    );
    let _ = outline.get_snapshot();
    doc.import(&peer.export(ExportMode::Snapshot).expect("export"))
        .expect("sync");
    let snapshot = outline.get_snapshot();
    let row = snapshot
        .visible
        .iter()
        .find(|row| row.id == code.id)
        .expect("row");
    assert_eq!(row.image.as_ref(), Some(&image_ref));
    let extracted = outline.extract(std::slice::from_ref(&code.id));
    assert_eq!(extracted[0].image.as_ref(), Some(&image_ref));

    let tree = peer.get_tree("outline");
    let tid = loro::TreeID::try_from(code.id.as_str()).expect("tree id");
    let mut broken = image;
    broken["mime"] = serde_json::json!("image/bmp");
    tree.get_meta(tid)
        .expect("meta")
        .insert("image", LoroValue::from(broken))
        .expect("insert");
    peer.commit();
    doc.import(&peer.export(ExportMode::Snapshot).expect("export"))
        .expect("sync");
    let snapshot = outline.get_snapshot();
    let row = snapshot
        .visible
        .iter()
        .find(|row| row.id == code.id)
        .expect("row");
    assert_eq!(row.image, None);
}

#[test]
fn structured_tables_follow_peer_edits_and_drop_their_structure_as_text() {
    const GFM: &str = "| a | b |\n| --- | --: |\n| 1 | 2 |";
    let doc = LoroDoc::new();
    doc.set_peer_id(1).expect("peer");
    let outline = TodayOutline::open(doc.clone());
    outline
        .paste(&TodayPastePosition::PageEnd, &parse_today_paste(GFM))
        .expect("paste");
    let id = outline.get_all_nodes()[0].id.clone();
    let tid = loro::TreeID::try_from(id.as_str()).expect("tree id");
    assert!(has_today_table_structure(
        &doc.get_tree("outline").get_meta(tid).expect("meta")
    ));

    // A peer edits a cell; the open outline's cached row follows the structure.
    let peer = LoroDoc::new();
    peer.set_peer_id(2).expect("peer");
    peer.import(&doc.export(ExportMode::Snapshot).expect("export"))
        .expect("import");
    let peer_outline = TodayOutline::open(peer.clone());
    assert!(
        peer_outline
            .edit_table(
                &id,
                &TodayTableEdit::Cell {
                    row: 1,
                    col: 1,
                    value: "x|y".into()
                }
            )
            .expect("edit")
    );
    let _ = outline.get_snapshot();
    doc.import(&peer.export(ExportMode::all_updates()).expect("export"))
        .expect("sync");
    let expected = "| a | b |\n| --- | --: |\n| 1 | x\\|y |";
    assert_eq!(outline.get_snapshot().visible[0].text, expected);

    // Rows read the structure, not the projection, which can lag after a merge: a cell
    // written without touching `text` still shows.
    let cells = match peer
        .get_tree("outline")
        .get_meta(tid)
        .expect("meta")
        .get("table")
    {
        Some(loro::ValueOrContainer::Container(table)) => {
            match table.into_map().expect("table map").get("cells") {
                Some(loro::ValueOrContainer::Container(cells)) => cells.into_map().expect("cells"),
                _ => panic!("cells"),
            }
        }
        _ => panic!("table"),
    };
    let first_cell = cells.keys().next().expect("a cell").to_string();
    match cells.get(&first_cell) {
        Some(loro::ValueOrContainer::Container(text)) => {
            text.into_text()
                .expect("text")
                .insert(0, "!")
                .expect("insert");
        }
        _ => panic!("cell text"),
    }
    peer.commit();
    doc.import(&peer.export(ExportMode::all_updates()).expect("export"))
        .expect("sync");
    assert_eq!(
        outline.get_snapshot().visible[0].text.matches('!').count(),
        1
    );
    let expected = outline.get_snapshot().visible[0].text.clone();
    assert!(
        !outline
            .edit_table(&id, &TodayTableEdit::DeleteRow { row: 0 })
            .expect("header row")
    );

    // Text again: the structure goes, the projection stays as the node's text.
    assert!(outline.set_block(&id, None).expect("text"));
    let meta = doc.get_tree("outline").get_meta(tid).expect("meta");
    assert!(meta.get("table").is_none());
    assert_eq!(outline.get_node(&id).expect("node").text, expected);
}

#[test]
fn cross_day_moves_leave_redirects_that_undo_removes() {
    let clock = Arc::new(VirtualClock::default());
    let d1 = LoroDoc::new();
    let o1 = TodayOutline::open(d1.clone());
    let u1 = TodayPageUndo::new(d1, Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>);
    o1.paste(
        &TodayPastePosition::PageStart,
        &parse_today_paste_text("wish\n  step"),
    )
    .expect("p1");
    u1.clear();
    let d2 = LoroDoc::new();
    let o2 = TodayOutline::open(d2.clone());
    let u2 = TodayPageUndo::new(d2, clock);
    let old: Vec<String> = o1.get_all_nodes().into_iter().map(|n| n.id).collect();

    let link = |id: &str| format!("lody://today/u1/2026-12-11?workspace=ws1&focus={id}");
    let moved = move_today_nodes_between_pages(
        &(&o1, &u1),
        std::slice::from_ref(&old[0]),
        &(&o2, &u2),
        &TodayMoveTarget {
            parent_id: None,
            index: 0,
        },
        MoveBetweenPagesOptions {
            node_link: Some(&link),
            ..Default::default()
        },
    )
    .expect("move");
    let new: Vec<String> = o2.get_all_nodes().into_iter().map(|n| n.id).collect();
    assert_eq!(moved, vec![new[0].clone()]);
    // Every node of the moved subtree redirects to its counterpart.
    assert_eq!(o1.redirect_of(&old[0]), Some(link(&new[0])));
    assert_eq!(o1.redirect_of(&old[1]), Some(link(&new[1])));
    u1.undo().expect("undo");
    assert_eq!(o1.redirect_of(&old[0]), None);
}
