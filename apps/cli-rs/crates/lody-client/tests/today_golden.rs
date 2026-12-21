use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_client::today::{
    TodayCommand, TodayFragment, TodayManager, TodayMention, TodayMentionTarget, TodayMoveTarget,
    TodayNodeView, TodayOutline, TodayPageUndo, TodayPasteKind, TodayPastePosition, TodaySelection,
    TodaySetTodoState, TodayTitleResolverPort, TodayTodoState, parse_today_paste,
    parse_today_paste_text, read_today_text, serialize_fragments_to_markdown,
};
use lody_ports::VirtualClock;
use loro::{ExportMode, LoroDoc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct GoldenNode {
    id: String,
    parent_id: Option<String>,
    depth: usize,
    text: String,
    mentions: Vec<TodayMention>,
    collapsed: bool,
    has_children: bool,
    todo: Option<TodayTodoState>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoldenState {
    all_nodes: Vec<GoldenNode>,
    visible: Vec<GoldenNode>,
    is_empty: bool,
    can_undo: bool,
    can_redo: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoldenScenario1 {
    peer_id: u64,
    snapshot_base64: String,
    update_base64: String,
    final_state: GoldenState,
    snapshots: HashMap<String, GoldenState>,
    extracted_fragments: Vec<TodayFragment>,
    markdown: String,
    f_mention_offset: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoldenCrossMove {
    source_after_move: Vec<GoldenNode>,
    target_after_move: Vec<GoldenNode>,
    source_snapshot_base64: String,
    target_snapshot_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoldenScenario2 {
    cross_move_result: GoldenCrossMove,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoldenFixture {
    scenario1: GoldenScenario1,
    scenario2: GoldenScenario2,
}

fn load_fixture() -> GoldenFixture {
    let raw = include_str!("fixtures/today_golden.json");
    serde_json::from_str(raw).expect("parse today_golden.json")
}

fn to_golden_nodes(nodes: Vec<TodayNodeView>) -> Vec<GoldenNode> {
    nodes
        .into_iter()
        .map(|n| GoldenNode {
            id: n.id,
            parent_id: n.parent_id,
            depth: n.depth,
            text: n.text,
            mentions: n.mentions,
            collapsed: n.collapsed,
            has_children: n.has_children,
            todo: n.todo,
        })
        .collect()
}

struct GoldenTitleResolver;
impl TodayTitleResolverPort for GoldenTitleResolver {
    fn resolve_session_title(&self, _ws: &str, sid: &str) -> Option<String> {
        match sid {
            "sess-1" => Some("Chat [One]".to_string()),
            "sess-conv" => Some("Conv Title".to_string()),
            _ => None,
        }
    }

    fn resolve_member_name(&self, _ws: &str, uid: &str) -> Option<String> {
        (uid == "u1").then(|| "Alice".to_string())
    }
}

#[test]
fn ts_exported_snapshot_and_updates_decode_identically_in_rust() {
    let fixture = load_fixture();
    let s1 = &fixture.scenario1;

    for (label, b64) in [
        ("snapshot", &s1.snapshot_base64),
        ("update", &s1.update_base64),
    ] {
        let bytes = BASE64_STANDARD.decode(b64).expect("decode ts bytes");
        let doc = LoroDoc::new();
        doc.import(&bytes)
            .unwrap_or_else(|e| panic!("rust failed to import ts {label}: {e}"));
        let outline = TodayOutline::open(doc);

        assert_eq!(
            to_golden_nodes(outline.get_all_nodes()),
            s1.final_state.all_nodes,
            "allNodes mismatch importing TS {label}"
        );
        let snap = outline.get_snapshot();
        assert_eq!(
            to_golden_nodes(snap.visible),
            s1.final_state.visible,
            "visible mismatch importing TS {label}"
        );
        assert_eq!(snap.is_empty, s1.final_state.is_empty);

        let roots = outline.child_ids(None);
        let fragments = outline.extract(&roots);
        assert_eq!(fragments, s1.extracted_fragments);

        let resolver = GoldenTitleResolver;
        let md = serialize_fragments_to_markdown(
            &fragments,
            "ws-golden",
            &|sid| resolver.resolve_session_title("ws-golden", sid),
            &|uid| resolver.resolve_member_name("ws-golden", uid),
            0,
        );
        assert_eq!(md, s1.markdown);
    }

    // Also verify scenario2 TS snapshots import into TodayManager cleanly
    let s2 = &fixture.scenario2;
    let clock = Arc::new(VirtualClock::default());
    let mgr = TodayManager::new(clock);
    let src_open = mgr
        .open_page(
            "ws-golden",
            "u1",
            "2026-12-10",
            Some(&s2.cross_move_result.source_snapshot_base64),
        )
        .expect("open source");
    let tgt_open = mgr
        .open_page(
            "ws-golden",
            "u1",
            "2026-12-11",
            Some(&s2.cross_move_result.target_snapshot_base64),
        )
        .expect("open target");
    assert_eq!(
        src_open
            .visible
            .iter()
            .map(|r| r.text.as_str())
            .collect::<Vec<_>>(),
        s2.cross_move_result
            .source_after_move
            .iter()
            .map(|r| r.text.as_str())
            .collect::<Vec<_>>()
    );
    assert_eq!(
        tgt_open
            .visible
            .iter()
            .map(|r| r.text.as_str())
            .collect::<Vec<_>>(),
        s2.cross_move_result
            .target_after_move
            .iter()
            .map(|r| r.text.as_str())
            .collect::<Vec<_>>()
    );
}

#[test]
fn rust_executes_identical_22_command_sequence_and_produces_same_state_as_ts() {
    let fixture = load_fixture();
    let s1 = &fixture.scenario1;

    let doc = LoroDoc::new();
    doc.set_peer_id(s1.peer_id).expect("set peer_id");
    let outline = TodayOutline::open(doc.clone());
    let clock = Arc::new(VirtualClock::default());
    let undo = TodayPageUndo::new(doc.clone(), clock);

    let assert_state = |label: &str| {
        let expected = s1
            .snapshots
            .get(label)
            .unwrap_or_else(|| panic!("missing snapshot {label}"));
        let snap = outline.get_snapshot();
        assert_eq!(
            to_golden_nodes(outline.get_all_nodes()),
            expected.all_nodes,
            "allNodes mismatch at {label}"
        );
        assert_eq!(
            to_golden_nodes(snap.visible),
            expected.visible,
            "visible mismatch at {label}"
        );
        assert_eq!(snap.is_empty, expected.is_empty, "isEmpty at {label}");
        assert_eq!(undo.can_undo(), expected.can_undo, "canUndo at {label}");
        assert_eq!(undo.can_redo(), expected.can_redo, "canRedo at {label}");
    };

    // 1. insertFirst
    let f1 = undo
        .structural(|| outline.insert_first("alpha", None))
        .expect("insertFirst")
        .expect("focus");
    let n_alpha = match f1 {
        lody_client::today::FocusIntent::Caret { node_id, .. } => node_id,
        _ => panic!("caret"),
    };
    assert_state("insertFirst");

    // 2. split
    let f2 = undo
        .structural(|| outline.split(&n_alpha, 5, false))
        .expect("split")
        .expect("focus");
    let n_second = match f2 {
        lody_client::today::FocusIntent::Caret { node_id, .. } => node_id,
        _ => panic!("caret"),
    };

    // 3. editText with emoji (UTF-16 surrogate pair) + insertMention + adjacent mention
    undo.set_selection(Some(TodaySelection::Caret {
        node_id: n_second.clone(),
        anchor: 0,
        focus: 0,
    }));
    let text_second = outline.get_text(&n_second).expect("text");
    undo.edit_text(&text_second, |t| {
        t.insert_utf16(0, "😀 @qry tail").map_err(|e| {
            lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
        })
    })
    .expect("edit_text");
    undo.end_group();

    let f_mention = undo
        .structural(|| {
            outline.insert_mention(
                &n_second,
                3,
                4,
                &TodayMentionTarget {
                    kind: "session".to_string(),
                    id: "sess-1".to_string(),
                },
            )
        })
        .expect("insertMention")
        .expect("focus");
    match f_mention {
        lody_client::today::FocusIntent::Caret {
            offset: lody_client::today::FocusOffset::Index(off),
            ..
        } => assert_eq!(off, s1.f_mention_offset),
        _ => panic!("expected caret index"),
    }
    undo.structural(|| {
        outline.insert_mention(
            &n_second,
            4,
            0,
            &TodayMentionTarget {
                kind: "session".to_string(),
                id: "sess-1".to_string(),
            },
        )
    })
    .expect("adjacent mention");
    assert_state("emojiAndAdjacentMentions");

    // 4. pasteText
    undo.structural(|| {
        outline.paste(
            &TodayPastePosition::PageEnd,
            &parse_today_paste_text("- [ ] task A\n  - [x] sub done\n- plain B\n```\ncode\n```"),
        )
    })
    .expect("paste");
    let all_after_paste = outline.get_all_nodes();
    let n_task_a = all_after_paste
        .iter()
        .find(|n| n.text == "task A")
        .expect("task A")
        .id
        .clone();
    let n_sub_done = all_after_paste
        .iter()
        .find(|n| n.text == "sub done")
        .expect("sub done")
        .id
        .clone();
    let n_plain_b = all_after_paste
        .iter()
        .find(|n| n.text == "plain B")
        .expect("plain B")
        .id
        .clone();
    assert_state("pasteText");

    // 5. indent, outdent, moveUp, moveDown, moveTo
    undo.structural(|| outline.indent(std::slice::from_ref(&n_plain_b)))
        .expect("indent");
    undo.structural(|| outline.outdent(std::slice::from_ref(&n_plain_b), None))
        .expect("outdent");
    undo.structural(|| outline.move_up(std::slice::from_ref(&n_plain_b)))
        .expect("moveUp");
    undo.structural(|| outline.move_down(std::slice::from_ref(&n_plain_b)))
        .expect("moveDown");
    undo.structural(|| {
        outline.move_to(
            std::slice::from_ref(&n_plain_b),
            &TodayMoveTarget {
                parent_id: Some(n_alpha.clone()),
                index: 0,
            },
        )
    })
    .expect("moveTo");
    assert_state("structuralMoves");

    // 6. cycleTodo, setTodo, setCollapsed
    undo.structural(|| {
        outline.cycle_todo(&[n_alpha.clone(), n_task_a.clone(), n_sub_done.clone()])
    })
    .expect("cycleTodo");
    undo.structural(|| {
        outline.set_todo(std::slice::from_ref(&n_alpha), Some(TodayTodoState::Done))
    })
    .expect("setTodo");
    outline
        .set_collapsed(&n_task_a, true)
        .expect("setCollapsed");
    assert_state("todosAndFold");

    // 7. convertToMention
    let n_convert = match undo
        .structural(|| outline.insert_first("prompt text", None))
        .expect("insert")
        .expect("focus")
    {
        lody_client::today::FocusIntent::Caret { node_id, .. } => node_id,
        _ => panic!("caret"),
    };
    undo.structural(|| outline.insert_first("detail", Some(&n_convert)))
        .expect("child");
    let convert_snap = read_today_text(&outline.get_text(&n_convert).expect("t"));
    undo.structural(|| {
        outline.convert_to_mention(
            &n_convert,
            &TodayMentionTarget {
                kind: "session".to_string(),
                id: "sess-conv".to_string(),
            },
            &convert_snap,
        )
    })
    .expect("convertToMention");
    assert_state("convertToMention");

    // 8. insertMentionNode, split, mergeWithPrevious, enterOnEmpty, deleteNodes, mergeWithNext
    undo.structural(|| {
        outline.insert_mention_node(
            &TodayMoveTarget {
                parent_id: None,
                index: 99,
            },
            &TodayMentionTarget {
                kind: "member".to_string(),
                id: "u1".to_string(),
            },
        )
    })
    .expect("insertMentionNode");
    let n_split_merge = match undo
        .structural(|| outline.split(&n_alpha, 2, false))
        .expect("split")
        .expect("focus")
    {
        lody_client::today::FocusIntent::Caret { node_id, .. } => node_id,
        _ => panic!("caret"),
    };
    undo.structural(|| outline.merge_with_previous(&n_split_merge, None))
        .expect("mergeWithPrevious");
    let n_temp_a = match undo
        .structural(|| outline.insert_first("foo", None))
        .expect("foo")
        .expect("focus")
    {
        lody_client::today::FocusIntent::Caret { node_id, .. } => node_id,
        _ => panic!("caret"),
    };
    let n_temp_b = match undo
        .structural(|| outline.split(&n_temp_a, 3, false))
        .expect("split")
        .expect("focus")
    {
        lody_client::today::FocusIntent::Caret { node_id, .. } => node_id,
        _ => panic!("caret"),
    };
    undo.structural(|| outline.enter_on_empty(&n_temp_b, None))
        .expect("enterOnEmpty");
    let n_empty_after = outline.get_all_nodes().last().expect("last").id.clone();
    undo.structural(|| outline.delete_nodes(&[n_empty_after], None))
        .expect("deleteNodes");
    undo.structural(|| outline.merge_with_next(&n_alpha, None))
        .expect("mergeWithNext");
    assert_state("mergesAndDeletes");

    let assert_structural_shape = |label: &str| {
        #[derive(Debug, PartialEq, Eq)]
        struct NormalizedNodeShape {
            parent_text: Option<String>,
            depth: usize,
            text: String,
            mentions: Vec<TodayMention>,
            collapsed: bool,
            has_children: bool,
            todo: Option<TodayTodoState>,
        }

        let expected = s1
            .snapshots
            .get(label)
            .unwrap_or_else(|| panic!("missing snapshot {label}"));
        let snap = outline.get_snapshot();
        fn shape_of(nodes: &[GoldenNode]) -> Vec<NormalizedNodeShape> {
            let text_by_id: HashMap<&str, &str> = nodes
                .iter()
                .map(|n| (n.id.as_str(), n.text.as_str()))
                .collect();
            nodes
                .iter()
                .map(|n| NormalizedNodeShape {
                    parent_text: n
                        .parent_id
                        .as_deref()
                        .and_then(|pid| text_by_id.get(pid).map(|s| (*s).to_string())),
                    depth: n.depth,
                    text: n.text.clone(),
                    mentions: n.mentions.clone(),
                    collapsed: n.collapsed,
                    has_children: n.has_children,
                    todo: n.todo,
                })
                .collect()
        }
        let actual_all = to_golden_nodes(outline.get_all_nodes());
        let actual_vis = to_golden_nodes(snap.visible);
        assert_eq!(
            shape_of(&actual_all),
            shape_of(&expected.all_nodes),
            "allNodes shape mismatch at {label}"
        );
        assert_eq!(
            shape_of(&actual_vis),
            shape_of(&expected.visible),
            "visible shape mismatch at {label}"
        );
        assert_eq!(snap.is_empty, expected.is_empty, "isEmpty at {label}");
        assert_eq!(undo.can_undo(), expected.can_undo, "canUndo at {label}");
        assert_eq!(undo.can_redo(), expected.can_redo, "canRedo at {label}");
    };

    // 9. undo & redo (loro 1.18.0 UndoManager recreates deleted node with a new TreeID on undo)
    undo.undo().expect("undo");
    assert_structural_shape("afterOneUndo");
    undo.redo().expect("redo");
    assert_state("afterOneRedo");

    // 10. extract + markdown
    let root_ids = outline.child_ids(None);
    let fragments = outline.extract(&root_ids);
    assert_eq!(fragments, s1.extracted_fragments);
    let resolver = GoldenTitleResolver;
    let md = serialize_fragments_to_markdown(
        &fragments,
        "ws-golden",
        &|sid| resolver.resolve_session_title("ws-golden", sid),
        &|uid| resolver.resolve_member_name("ws-golden", uid),
        0,
    );
    assert_eq!(md, s1.markdown);

    // Verify Rust exported snapshot and update bytes round-trip cleanly into a fresh doc
    let rust_snap = doc.export(ExportMode::Snapshot).expect("rust snap");
    let rust_upd = doc.export(ExportMode::all_updates()).expect("rust upd");
    for (kind, bytes) in [("snapshot", rust_snap), ("update", rust_upd)] {
        let fresh = LoroDoc::new();
        fresh
            .import(&bytes)
            .unwrap_or_else(|e| panic!("import rust {kind}: {e}"));
        let fresh_outline = TodayOutline::open(fresh);
        assert_eq!(
            to_golden_nodes(fresh_outline.get_all_nodes()),
            s1.final_state.all_nodes,
            "round-trip {kind} mismatch"
        );
    }
}

#[test]
fn today_manager_24_command_dispatch_covers_every_variant() {
    let clock = Arc::new(VirtualClock::default());
    let mgr = TodayManager::with_ports(
        clock,
        Arc::new(lody_client::today::InMemoryTodayMetaStore::new()),
        Arc::new(GoldenTitleResolver),
    );
    mgr.open_page("ws-golden", "u1", "2026-12-10", None)
        .expect("open 10");
    mgr.open_page("ws-golden", "u1", "2026-12-11", None)
        .expect("open 11");

    let r1 = mgr
        .run_command(
            "ws-golden",
            "u1",
            "2026-12-10",
            TodayCommand::InsertFirst {
                text: Some("first".to_string()),
                parent_id: None,
            },
        )
        .expect("insertFirst");
    let id1 = r1.page.visible[0].id.clone();

    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::SetSelection {
            node_id: Some(id1.clone()),
            anchor: Some(0),
            focus: Some(0),
            block_select: None,
        },
    )
    .expect("setSelection");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::EditText {
            node_id: id1.clone(),
            text: "hello world".to_string(),
            mentions: Vec::new(),
            caret_offset: Some(11),
        },
    )
    .expect("editText");
    let split = mgr
        .run_command(
            "ws-golden",
            "u1",
            "2026-12-10",
            TodayCommand::Split {
                node_id: id1.clone(),
                offset: 5,
                into_children: Some(false),
            },
        )
        .expect("split");
    let id2 = split.page.visible[1].id.clone();
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::Indent {
            ids: vec![id2.clone()],
        },
    )
    .expect("indent");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::SetCollapsed {
            node_id: id1.clone(),
            collapsed: true,
        },
    )
    .expect("setCollapsed");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::SetCollapsed {
            node_id: id1.clone(),
            collapsed: false,
        },
    )
    .expect("unfold");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::Outdent {
            ids: vec![id2.clone()],
            within: None,
        },
    )
    .expect("outdent");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::MoveUp {
            ids: vec![id2.clone()],
        },
    )
    .expect("moveUp");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::MoveDown {
            ids: vec![id2.clone()],
        },
    )
    .expect("moveDown");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::MoveTo {
            ids: vec![id2.clone()],
            parent_id: None,
            index: 0,
        },
    )
    .expect("moveTo");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::CycleTodo {
            ids: vec![id2.clone()],
        },
    )
    .expect("cycleTodo");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::SetTodo {
            ids: vec![id2.clone()],
            state: TodaySetTodoState::Done,
        },
    )
    .expect("setTodo");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::InsertMention {
            node_id: id2.clone(),
            offset: 0,
            delete_count: 0,
            kind: "session".to_string(),
            id: "sess-1".to_string(),
        },
    )
    .expect("insertMention");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::InsertMentionNode {
            parent_id: None,
            index: 2,
            kind: "member".to_string(),
            id: "u1".to_string(),
        },
    )
    .expect("insertMentionNode");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::ConvertToMention {
            node_id: id1.clone(),
            kind: "session".to_string(),
            id: "sess-conv".to_string(),
            expected_text: "hello".to_string(),
            expected_mentions: Vec::new(),
        },
    )
    .expect("convertToMention");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::PasteFragments {
            position_kind: TodayPasteKind::PageEnd,
            node_id: None,
            offset: None,
            fragments_json: serde_json::to_string(&parse_today_paste_text("pasted")).expect("json"),
        },
    )
    .expect("pasteFragments");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::MergeWithNext {
            node_id: id2.clone(),
            within: None,
        },
    )
    .expect("mergeWithNext");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::MergeWithPrevious {
            node_id: id2.clone(),
            within: None,
        },
    )
    .expect("mergeWithPrevious");
    let empty_split = mgr
        .run_command(
            "ws-golden",
            "u1",
            "2026-12-10",
            TodayCommand::Split {
                node_id: id2.clone(),
                offset: 0,
                into_children: None,
            },
        )
        .expect("split empty");
    let empty_id = empty_split.page.visible[0].id.clone();
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::EnterOnEmpty {
            node_id: empty_id.clone(),
            within: None,
        },
    )
    .expect("enterOnEmpty");
    mgr.run_command(
        "ws-golden",
        "u1",
        "2026-12-10",
        TodayCommand::DeleteNodes {
            ids: vec![empty_id],
            within: None,
        },
    )
    .expect("deleteNodes");
    mgr.run_command("ws-golden", "u1", "2026-12-10", TodayCommand::Undo)
        .expect("undo");
    mgr.run_command("ws-golden", "u1", "2026-12-10", TodayCommand::Redo)
        .expect("redo");
    let moved = mgr
        .run_command(
            "ws-golden",
            "u1",
            "2026-12-10",
            TodayCommand::MoveAcross {
                ids: vec![id2],
                target_date: "2026-12-11".to_string(),
                parent_id: None,
                index: Some(0),
                within: None,
            },
        )
        .expect("moveAcross");
    assert!(moved.changed);
    assert!(moved.other_page.is_some());
}

/// Contract §5: code (math as `$$`) and table nodes export as the block alone at the
/// node's indent, so the shared parser rebuilds the same outline.
#[test]
fn block_nodes_export_without_bullets_and_round_trip_through_the_parser() {
    let source = "# Notes\n- step\n  ```ts\n  const a = 1;\n  ```\n$$\nE = mc^2\n$$\n| a | b |\n| --- | --: |\n| 1 | x\\|y |\n- [ ] after";
    let fragments = parse_today_paste(source);
    let md = serialize_fragments_to_markdown(&fragments, "ws", &|_| None, &|_| None, 0);
    assert!(md.contains("\n  $$\n  E = mc^2\n  $$\n"), "{md}");
    assert!(md.contains("\n    ```ts\n"), "{md}");
    assert!(
        !md.contains("- ```") && !md.contains("- $$") && !md.contains("- | a"),
        "{md}"
    );
    assert_eq!(parse_today_paste(&md), fragments, "{md}");
}
