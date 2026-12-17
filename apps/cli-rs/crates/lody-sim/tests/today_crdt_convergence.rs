mod common;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use common::{SharedBlindRepo, SimClientNode, render_today_outline};
use lody_client::today::{
    TODAY_MENTION_CHAR, TodayCommand, TodayManager, TodayMention, TodayNodeView, TodayOutline,
    TodayPasteKind, TodaySetTodoState, get_today_doc_id, parse_today_date,
};
use lody_client::{LodyClientPort, encode_key_bundle_cbor};
use lody_ports::{ClockPort, WorkspaceId};
use lody_sim::SimClock;
use loro::{LoroDoc, VersionVector};
use loro_e2ee::SimControlCloud;
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
    MemberEvidenceFields, sign_member_evidence_with_rnd,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::types::KeyBundle;
use serde_json::json;
use std::sync::Arc;
use tempfile::TempDir;

/// Deterministic 64-bit SplitMix64 PRNG for reproducible CRDT stress simulation.
struct DetRng {
    state: u64,
}

impl DetRng {
    fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn gen_range(&mut self, upper: usize) -> usize {
        if upper == 0 {
            return 0;
        }
        (self.next_u64() as usize) % upper
    }
}

fn snapshot_all_nodes(mgr: &TodayManager, ws: &str, user: &str, date: &str) -> Vec<TodayNodeView> {
    let bytes = mgr
        .export_snapshot_bytes(ws, user, date)
        .expect("export_snapshot_bytes");
    let doc = LoroDoc::new();
    doc.import(&bytes).expect("import snapshot");
    TodayOutline::open(doc).get_all_nodes()
}

fn canonical_crdt_state(
    mgr: &TodayManager,
    ws: &str,
    user: &str,
    date: &str,
) -> (Vec<TodayNodeView>, VersionVector, String) {
    let snap_bytes = mgr
        .export_snapshot_bytes(ws, user, date)
        .expect("export_snapshot_bytes");
    let doc = LoroDoc::new();
    doc.import(&snap_bytes).expect("import snapshot");
    let outline = TodayOutline::open(doc.clone());
    let nodes = outline.get_all_nodes();
    let vv = doc.oplog_vv();
    let deep_json = serde_json::to_string(&doc.get_deep_value()).expect("serialize deep value");
    (nodes, vv, deep_json)
}

#[allow(clippy::too_many_arguments)]
fn run_random_today_op(
    mgr: &TodayManager,
    ws: &str,
    user: &str,
    date: &str,
    client_tag: &str,
    step: usize,
    rng: &mut DetRng,
    op_counts: &mut [usize; 7],
) {
    let nodes = snapshot_all_nodes(mgr, ws, user, date);
    let op_kind = if nodes.is_empty() {
        0
    } else {
        rng.gen_range(7)
    };

    match op_kind {
        // 0: add (InsertFirst / Split / PasteText)
        0 => {
            op_counts[0] += 1;
            let variant = rng.gen_range(3);
            let cmd = if nodes.is_empty() || variant == 0 {
                let parent_id = if nodes.is_empty() || rng.gen_range(2) == 0 {
                    None
                } else {
                    Some(nodes[rng.gen_range(nodes.len())].id.clone())
                };
                TodayCommand::InsertFirst {
                    text: Some(format!("{client_tag}-node-{step}")),
                    parent_id,
                }
            } else if variant == 1 {
                let target = &nodes[rng.gen_range(nodes.len())];
                let utf16_len = target.text.encode_utf16().count();
                let offset = rng.gen_range(utf16_len.saturating_add(1));
                TodayCommand::Split {
                    node_id: target.id.clone(),
                    offset,
                    into_children: Some(rng.gen_range(2) == 1),
                }
            } else {
                let anchor = &nodes[rng.gen_range(nodes.len())];
                TodayCommand::PasteText {
                    position_kind: TodayPasteKind::After,
                    node_id: Some(anchor.id.clone()),
                    offset: None,
                    text: format!("{client_tag}-p1-{step}\n  {client_tag}-p2-{step}"),
                }
            };
            drop(mgr.run_command(ws, user, date, cmd));
        }
        // 1: update (EditText, including Unicode & @mention)
        1 => {
            op_counts[1] += 1;
            let target = &nodes[rng.gen_range(nodes.len())];
            let (text, mentions) = if rng.gen_range(4) == 0 {
                (
                    format!("✨ {TODAY_MENTION_CHAR} {client_tag}-upd-{step}"),
                    vec![TodayMention {
                        start: 3,
                        kind: "session".to_string(),
                        id: format!("sess-{client_tag}-{step}"),
                    }],
                )
            } else {
                (format!("{client_tag}-edited-{step}"), Vec::new())
            };
            drop(mgr.run_command(
                ws,
                user,
                date,
                TodayCommand::EditText {
                    node_id: target.id.clone(),
                    text,
                    mentions,
                    caret_offset: None,
                },
            ));
        }
        // 2: toggle_todo (CycleTodo / SetTodo)
        2 => {
            op_counts[2] += 1;
            let target = &nodes[rng.gen_range(nodes.len())];
            let cmd = if rng.gen_range(2) == 0 {
                TodayCommand::CycleTodo {
                    ids: vec![target.id.clone()],
                }
            } else {
                let state = match rng.gen_range(3) {
                    0 => TodaySetTodoState::Todo,
                    1 => TodaySetTodoState::Done,
                    _ => TodaySetTodoState::None,
                };
                TodayCommand::SetTodo {
                    ids: vec![target.id.clone()],
                    state,
                }
            };
            drop(mgr.run_command(ws, user, date, cmd));
        }
        // 3: move (MoveUp / MoveDown / MoveTo)
        3 => {
            op_counts[3] += 1;
            let target = &nodes[rng.gen_range(nodes.len())];
            let cmd = match rng.gen_range(3) {
                0 => TodayCommand::MoveUp {
                    ids: vec![target.id.clone()],
                },
                1 => TodayCommand::MoveDown {
                    ids: vec![target.id.clone()],
                },
                _ => {
                    let parent_id = if rng.gen_range(2) == 0 {
                        None
                    } else {
                        Some(nodes[rng.gen_range(nodes.len())].id.clone())
                    };
                    TodayCommand::MoveTo {
                        ids: vec![target.id.clone()],
                        parent_id,
                        index: rng.gen_range(3),
                    }
                }
            };
            drop(mgr.run_command(ws, user, date, cmd));
        }
        // 4: indent
        4 => {
            op_counts[4] += 1;
            let target = &nodes[rng.gen_range(nodes.len())];
            drop(mgr.run_command(
                ws,
                user,
                date,
                TodayCommand::Indent {
                    ids: vec![target.id.clone()],
                },
            ));
        }
        // 5: outdent
        5 => {
            op_counts[5] += 1;
            let target = &nodes[rng.gen_range(nodes.len())];
            drop(mgr.run_command(
                ws,
                user,
                date,
                TodayCommand::Outdent {
                    ids: vec![target.id.clone()],
                    within: None,
                },
            ));
        }
        // 6: delete (keep >= 3 nodes so randomized tree stays non-trivial)
        _ => {
            op_counts[6] += 1;
            if nodes.len() > 3 {
                let target = &nodes[rng.gen_range(nodes.len())];
                drop(mgr.run_command(
                    ws,
                    user,
                    date,
                    TodayCommand::DeleteNodes {
                        ids: vec![target.id.clone()],
                        within: None,
                    },
                ));
            } else {
                drop(mgr.run_command(
                    ws,
                    user,
                    date,
                    TodayCommand::InsertFirst {
                        text: Some(format!("{client_tag}-replenish-{step}")),
                        parent_id: None,
                    },
                ));
            }
        }
    }
}

#[test]
fn loop_8_today_three_client_crdt_deterministic_fuzz_converges_100_percent() {
    let clock: Arc<dyn ClockPort> = Arc::new(SimClock::default());
    let ws = "ws-today-fuzz";
    let user = "alice@lody";
    let date = "2026-12-11";

    for seed in [
        0x5EED_2026_1211_0001u64,
        0x5EED_2026_1211_0002u64,
        0x5EED_2026_1211_0003u64,
    ] {
        let mut rng = DetRng::new(seed);
        let mgr_a = TodayManager::new(Arc::clone(&clock));
        let mgr_b = TodayManager::new(Arc::clone(&clock));
        let mgr_c = TodayManager::new(Arc::clone(&clock));

        mgr_a.open_page(ws, user, date, None).expect("open A");
        mgr_a
            .run_command(
                ws,
                user,
                date,
                TodayCommand::PasteText {
                    position_kind: TodayPasteKind::PageStart,
                    node_id: None,
                    offset: None,
                    text: "root-alpha\n  child-a1\n  child-a2\n- [ ] root-beta\nroot-gamma".into(),
                },
            )
            .expect("seed tree");

        let seed_snap = mgr_a
            .export_snapshot_bytes(ws, user, date)
            .expect("seed snap");
        let seed_b64 = BASE64_STANDARD.encode(&seed_snap);
        mgr_b
            .open_page(ws, user, date, Some(&seed_b64))
            .expect("open B");
        mgr_c
            .open_page(ws, user, date, Some(&seed_b64))
            .expect("open C");

        let mut op_counts = [0usize; 7];
        let clients = [(&mgr_a, "A"), (&mgr_b, "B"), (&mgr_c, "C")];

        // 10 rounds x 3 clients x 15 ops = 450 concurrent CRDT ops per seed!
        for round in 0..10 {
            for (mgr, tag) in &clients {
                for step in 0..15 {
                    run_random_today_op(
                        mgr,
                        ws,
                        user,
                        date,
                        tag,
                        round * 100 + step,
                        &mut rng,
                        &mut op_counts,
                    );
                }
            }

            // Export raw binary updates and snapshots from all 3 peers and deliver in shuffled order.
            let mut frames = vec![
                mgr_a
                    .export_all_updates_bytes(ws, user, date)
                    .expect("upd A"),
                mgr_b
                    .export_all_updates_bytes(ws, user, date)
                    .expect("upd B"),
                mgr_c
                    .export_all_updates_bytes(ws, user, date)
                    .expect("upd C"),
                mgr_a.export_snapshot_bytes(ws, user, date).expect("snap A"),
                mgr_b.export_snapshot_bytes(ws, user, date).expect("snap B"),
                mgr_c.export_snapshot_bytes(ws, user, date).expect("snap C"),
            ];
            for i in (1..frames.len()).rev() {
                let j = rng.gen_range(i + 1);
                frames.swap(i, j);
            }
            for (mgr, _) in &clients {
                for frame in &frames {
                    mgr.apply_remote_update(ws, user, date, frame)
                        .expect("apply_remote_update");
                }
            }

            let state_a = canonical_crdt_state(&mgr_a, ws, user, date);
            let state_b = canonical_crdt_state(&mgr_b, ws, user, date);
            let state_c = canonical_crdt_state(&mgr_c, ws, user, date);
            assert_eq!(state_a.0, state_b.0, "A vs B tree nodes mismatch");
            assert_eq!(state_b.0, state_c.0, "B vs C tree nodes mismatch");
            assert_eq!(state_a.1, state_b.1, "A vs B oplog_vv mismatch");
            assert_eq!(state_b.1, state_c.1, "B vs C oplog_vv mismatch");
            assert_eq!(state_a.2, state_b.2, "A vs B deep_value mismatch");
            assert_eq!(state_b.2, state_c.2, "B vs C deep_value mismatch");
        }

        // Ensure every single one of the 7 operation categories was exercised.
        assert!(op_counts.iter().all(|&c| c > 0), "all 7 op kinds must run");

        // Verify pure 0-WebView snapshot byte round-trip convergence on fresh LoroDocs.
        let snap_a = mgr_a.export_snapshot_bytes(ws, user, date).expect("snap A");
        let snap_b = mgr_b.export_snapshot_bytes(ws, user, date).expect("snap B");
        let snap_c = mgr_c.export_snapshot_bytes(ws, user, date).expect("snap C");
        assert!(!snap_a.is_empty());

        let fresh_a = LoroDoc::new();
        let fresh_b = LoroDoc::new();
        let fresh_c = LoroDoc::new();
        fresh_a.import(&snap_a).expect("fresh import A");
        fresh_b.import(&snap_b).expect("fresh import B");
        fresh_c.import(&snap_c).expect("fresh import C");
        assert_eq!(fresh_a.oplog_vv(), fresh_b.oplog_vv());
        assert_eq!(fresh_b.oplog_vv(), fresh_c.oplog_vv());
        assert_eq!(
            render_today_outline(&TodayOutline::open(fresh_a)),
            render_today_outline(&TodayOutline::open(fresh_b.clone()))
        );
        assert_eq!(
            render_today_outline(&TodayOutline::open(fresh_b)),
            render_today_outline(&TodayOutline::open(fresh_c))
        );
    }
}

#[tokio::test]
async fn loop_8_today_three_client_zero_webview_e2ee_encrypted_convergence() {
    tokio::time::pause();
    let tmp = TempDir::new().expect("tempdir");
    let cloud = Arc::new(SimControlCloud::default());
    let repo = Arc::new(SharedBlindRepo::open(tmp.path()));
    let clock = Arc::new(SimClock::default());
    let ws = WorkspaceId("ws-today-e2ee-3way".to_string());

    let client_a = SimClientNode::create(
        "today_a",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;
    let client_b = SimClientNode::create(
        "today_b",
        tmp.path(),
        "alice@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        false,
        None,
    )
    .await;
    let client_c = SimClientNode::create(
        "today_c",
        tmp.path(),
        "carol@lody",
        Arc::clone(&cloud),
        &repo,
        Arc::clone(&clock),
        true,
        None,
    )
    .await;

    // 1. Setup 3 E2EE clients (Owner A, paired Device B, admitted Member C).
    let owner_member_hex = "11".repeat(16);
    let genesis_res = client_a
        .exec_e2ee(
            &ws,
            "create_group",
            json!({ "userId": "alice@lody", "membershipId": owner_member_hex }),
        )
        .await
        .expect("create_group");
    let genesis_hash = genesis_res["genesisHash"]
        .as_str()
        .expect("genesisHash")
        .to_string();
    let genesis: [u8; 32] = hex::decode(&genesis_hash)
        .expect("hex")
        .try_into()
        .expect("32B");

    let pair_init = client_b
        .exec_e2ee(
            &ws,
            "pair_initiate",
            json!({
                "genesisHash": genesis_hash,
                "account": "alice@lody",
                "deviceName": "Tablet-B",
                "memberId": owner_member_hex,
            }),
        )
        .await
        .expect("pair_initiate B");
    client_a
        .exec_e2ee(
            &ws,
            "pair_approve",
            json!({ "pairingCode": pair_init["pairingCode"] }),
        )
        .await
        .expect("pair_approve B");
    client_b
        .exec_e2ee(
            &ws,
            "pair_complete",
            json!({ "userId": "alice@lody", "memberId": owner_member_hex }),
        )
        .await
        .expect("pair_complete B");

    let c_secrets = NodeDeviceSecrets {
        transport_seed: [0x41u8; 32],
        encryption_seed: [0x42u8; 32],
        signature_seed: [0x43u8; 32],
    };
    let c_id = c_secrets
        .derive_identity(&ProtocolProfile::LODY_V1)
        .expect("derive C");
    let c_kb = KeyBundle::from_parts(
        &c_id.control_public_key,
        &c_id.signing_public_key,
        &c_id.encryption_public_key,
        &c_id.transport_public_key,
    )
    .expect("kb C");
    let c_user = [0x44u8; 32];
    let c_req = [0x55u8; 16];
    let c_member = [0x66u8; 16];
    let (c_ev, _) = sign_member_evidence_with_rnd(
        &c_secrets.signature_seed,
        &MemberEvidenceFields {
            genesis,
            request_id: c_req,
            user_id: c_user,
            key_bundle: c_kb.clone(),
            expires_at: None,
        },
        &[0x77u8; 32],
        &ProtocolProfile::LODY_V1,
    )
    .expect("sign C");
    client_a
        .exec_e2ee(
            &ws,
            "admit_member",
            json!({
                "membershipId": hex::encode(c_member),
                "userId": hex::encode(c_user),
                "requestId": hex::encode(c_req),
                "keyBundleCborB64": BASE64_STANDARD.encode(encode_key_bundle_cbor(&c_kb).expect("cbor")),
                "evidenceCborB64": BASE64_STANDARD.encode(c_ev),
            }),
        )
        .await
        .expect("admit_member C");
    client_a
        .exec_e2ee(&ws, "rotate_epoch", json!({ "kind": "publish_epoch" }))
        .await
        .expect("rotate 1");

    client_b
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("B sync_ledger");
    client_b
        .exec_e2ee(&ws, "sync_envelopes", json!({}))
        .await
        .expect("B sync_envelopes");

    client_c
        .seed_custody_for_device(&ws, genesis, c_member, c_user, &c_secrets)
        .await;
    client_c
        .exec_e2ee(&ws, "unlock", json!({}))
        .await
        .expect("C unlock");
    client_c
        .exec_e2ee(&ws, "sync_ledger", json!({}))
        .await
        .expect("C sync_ledger");
    client_c
        .exec_e2ee(&ws, "sync_envelopes", json!({}))
        .await
        .expect("C sync_envelopes");

    // 2. All 3 clients edit Today page via 0-WebView TodayManager and sync via E2EE ExternalDocBridge!
    let page_user = "team@lody";
    let date = parse_today_date("2026-12-11").expect("date");
    let doc_id = get_today_doc_id(page_user, &date).expect("doc id");

    for node in [&client_a, &client_b, &client_c] {
        node.runtime
            .set_active(Some(ws.clone()))
            .await
            .expect("set active");
        node.today
            .open_page(&ws.0, page_user, date.as_str(), None)
            .expect("open today page");
    }

    // Client A seeds initial outline and pushes through E2EE doc_bridge.
    client_a
        .today
        .run_command(
            &ws.0,
            page_user,
            date.as_str(),
            TodayCommand::PasteText {
                position_kind: TodayPasteKind::PageStart,
                node_id: None,
                offset: None,
                text: "E2EE_SHARED_ROOT\n  E2EE_TASK_ONE\n  E2EE_TASK_TWO".into(),
            },
        )
        .expect("A seed");
    client_a
        .runtime
        .doc_bridge()
        .apply_local_update(
            &doc_id,
            client_a
                .today
                .export_snapshot_bytes(&ws.0, page_user, date.as_str())
                .expect("A snap"),
        )
        .await
        .expect("A push encrypted");

    // Clients B and C pull encrypted baseline through doc_bridge.
    for node in [&client_b, &client_c] {
        let bytes = node
            .runtime
            .doc_bridge()
            .open_doc(&doc_id)
            .await
            .expect("open encrypted doc");
        node.today
            .apply_remote_update(&ws.0, page_user, date.as_str(), &bytes)
            .expect("apply baseline");
    }

    // Concurrent offline mutations across all 3 clients covering add/update/toggle_todo/move/indent/outdent/delete.
    let mut rng = DetRng::new(0xE2EE_3CAF_2026_1211);
    let mut op_counts = [0usize; 7];
    for (node, tag) in [(&client_a, "EA"), (&client_b, "EB"), (&client_c, "EC")] {
        for step in 0..12 {
            run_random_today_op(
                &node.today,
                &ws.0,
                page_user,
                date.as_str(),
                tag,
                step,
                &mut rng,
                &mut op_counts,
            );
        }
        let delta = node
            .today
            .export_all_updates_bytes(&ws.0, page_user, date.as_str())
            .expect("export updates");
        node.runtime
            .doc_bridge()
            .apply_local_update(&doc_id, delta)
            .await
            .expect("push encrypted delta");
    }

    // All 3 clients pull the merged encrypted state from SharedBlindRepo and converge 100%!
    for node in [&client_a, &client_b, &client_c] {
        let merged = node
            .runtime
            .doc_bridge()
            .open_doc(&doc_id)
            .await
            .expect("open merged encrypted doc");
        node.today
            .apply_remote_update(&ws.0, page_user, date.as_str(), &merged)
            .expect("apply merged");
    }

    let sa = canonical_crdt_state(&client_a.today, &ws.0, page_user, date.as_str());
    let sb = canonical_crdt_state(&client_b.today, &ws.0, page_user, date.as_str());
    let sc = canonical_crdt_state(&client_c.today, &ws.0, page_user, date.as_str());
    assert_eq!(sa.0, sb.0);
    assert_eq!(sb.0, sc.0);
    assert_eq!(sa.1, sb.1);
    assert_eq!(sb.1, sc.1);
    assert_eq!(sa.2, sb.2);
    assert_eq!(sb.2, sc.2);

    // Confirm blind_repo.sqlite on disk never leaked any Today plaintext strings.
    let blind_disk = repo.raw_disk_bytes();
    assert!(
        !blind_disk
            .windows(b"E2EE_SHARED_ROOT".len())
            .any(|w| w == b"E2EE_SHARED_ROOT"),
        "Today plaintext leaked into blind_repo.sqlite!"
    );
}
