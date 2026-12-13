#[cfg(test)]
mod cases {
    use super::super::super::*;
    use super::super::cases::*;

    #[cfg(feature = "connected")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_e2ee_outbox_retains_online_failure_and_offline_edits_and_replays_to_peer_on_reconnect()
     {
        use crate::ports::HostControlPort;
        use lody_app_protocol::ProfileSwitchParams;
        use loro_e2ee::{RotationKind, SimControlCloud};

        let dir_a = tempfile::tempdir().expect("dir_a");
        let dir_b = tempfile::tempdir().expect("dir_b");
        let cloud = Arc::new(SimControlCloud::default());
        let mid = [0x22u8; 16];
        let peers = setup_connected_test_peers(
            &cloud,
            "test-outbox-replay",
            &[("ws-alpha", [0x11u8; 32])],
            mid,
        )
        .await;
        let hub_state = Arc::new(AsyncMutex::new(ConnectedTestHub {
            groups: HashMap::from([("ws-alpha".into(), (peers[0].2, "acct-alpha"))]),
            token_accounts: HashMap::from([("tok-alpha-1".into(), "acct-alpha")]),
            member_id: mid,
            ..ConnectedTestHub::default()
        }));
        let (origin, srv_task) =
            spawn_connected_test_hub(Arc::clone(&cloud), Arc::clone(&hub_state)).await;
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = connected_test_profile("test-outbox-replay", &origin);
        let disc_json = serde_json::to_string(&profile.discovery).expect("disc");
        let ws_a = WorkspaceId("ws-alpha".into());
        let doc_a = "ws::ws-alpha::today-alpha-outbox";
        let sid = SessionId("sess-outbox-1".into());
        let host_a = Arc::new(Mutex::new(Some("tok-alpha-1".into())));
        let host_b = Arc::new(Mutex::new(Some("tok-alpha-1".into())));
        let (rt_a, _) = start_connected_test_runtime(
            dir_a.path(),
            "m-outbox-a",
            &profile,
            &clock,
            host_a,
            SharedKekPort::default(),
            Some("tok-alpha-1"),
        )
        .await;
        let (rt_b, _) = start_connected_test_runtime(
            dir_b.path(),
            "m-outbox-b",
            &profile,
            &clock,
            host_b,
            SharedKekPort::default(),
            Some("tok-alpha-1"),
        )
        .await;
        let host_ctrl_a = DefaultHostControlPort::new(
            dir_a.path().to_path_buf(),
            Arc::clone(&rt_a) as Arc<dyn LodyClientPort>,
        );
        let switch_a = |offline: bool| ProfileSwitchParams {
            server_id: profile.server_id.0.clone(),
            server_origin: Some(profile.server_origin.clone()),
            discovery_json: Some(disc_json.clone()),
            initial_workspace_id: None,
            read_only_offline: offline,
        };

        for (i, rt) in [&rt_a, &rt_b].into_iter().enumerate() {
            let init = test_e2ee_json(rt, &ws_a, "pair_initiate", json!({}))
                .await
                .expect("pair_initiate");
            peers[0]
                .1
                .approve_pairing(init["pairingCode"].as_str().expect("code"))
                .await
                .expect("approve");
            assert_eq!(
                Box::pin(peers[0].1.rotate_epoch(RotationKind::PublishEpoch))
                    .await
                    .expect("rotate"),
                (i + 1) as u64
            );
            drop(
                test_e2ee_json(rt, &ws_a, "pair_complete", json!({}))
                    .await
                    .expect("complete"),
            );
            drop(
                test_e2ee_json(rt, &ws_a, "sync_envelopes", json!({}))
                    .await
                    .expect("sync"),
            );
        }
        drop(
            test_e2ee_json(&rt_a, &ws_a, "sync_envelopes", json!({}))
                .await
                .expect("sync e2"),
        );
        assert!(
            rt_a.doc_bridge()
                .open_doc(doc_a)
                .await
                .expect("open A")
                .is_empty()
        );
        assert!(
            rt_b.doc_bridge()
                .open_doc(doc_a)
                .await
                .expect("open B")
                .is_empty()
        );

        // 1. Online transient /streams/ 503 failure keeps writes queued in A's outbox without reaching B.
        hub_state.lock().await.streams_fail_post_status = Some(503);
        let author_a = TestLoroDocAuthor::new(&clock, "ws-alpha", "acct-alpha", "2026-12-13");
        rt_a.doc_bridge()
            .apply_local_update(doc_a, author_a.next_update("outbox-online-fail-1"))
            .await
            .expect("online doc write queued");
        drop(
            rt_a.execute(ClientCommand::Session {
                action: "create".into(),
                workspace_id: ws_a.clone(),
                session_id: Some(sid.clone()),
                turn_id: None,
                payload: json!({ "title": "Outbox Session" }),
            })
            .await
            .expect("session create queued"),
        );
        drop(
            rt_a.execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws_a.clone(),
                session_id: Some(sid.clone()),
                turn_id: None,
                payload: json!({ "turnId": "t-online-1", "prompt": "online-prompt-1" }),
            })
            .await
            .expect("online session msg queued"),
        );
        drop(
            Box::pin(test_ws_sync(&rt_a, &ws_a))
                .await
                .expect_err("503 retains outbox"),
        );
        assert!(hub_state.lock().await.streams_appends.is_empty());
        Box::pin(test_ws_sync(&rt_b, &ws_a))
            .await
            .expect("peer B sync before replay");
        assert!(
            rt_b.doc_bridge()
                .open_doc(doc_a)
                .await
                .expect("B doc empty")
                .is_empty()
        );

        // 2. Switch A offline (0 HTTP calls across transition + edits) and queue second edits locally.
        let pre_off = hub_state.lock().await.http_calls.len();
        drop(
            Box::pin(host_ctrl_a.switch_profile(switch_a(true)))
                .await
                .expect("A offline"),
        );
        drop(
            test_e2ee_json(&rt_a, &ws_a, "unlock", json!({}))
                .await
                .expect("A offline unlock"),
        );
        drop(
            rt_a.doc_bridge()
                .open_doc(doc_a)
                .await
                .expect("open A offline"),
        );
        rt_a.doc_bridge()
            .apply_local_update(doc_a, author_a.next_update("outbox-offline-2"))
            .await
            .expect("offline doc write queued");
        drop(
            rt_a.execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws_a.clone(),
                session_id: Some(sid.clone()),
                turn_id: None,
                payload: json!({ "turnId": "t-offline-2", "prompt": "offline-prompt-2" }),
            })
            .await
            .expect("offline session msg queued"),
        );
        {
            let g = hub_state.lock().await;
            assert!(
                g.http_calls[pre_off..].is_empty(),
                "offline transition/edits made HTTP calls ({})",
                summarize_http_calls(
                    "outbox_offline_transition_and_edits",
                    &g.http_calls[pre_off..]
                )
            );
            assert!(g.streams_appends.is_empty());
        }

        // 3. Reconnect online and replay queued writes; verify loopback frames/offset + B decrypts both.
        hub_state.lock().await.streams_fail_post_status = None;
        drop(
            Box::pin(host_ctrl_a.switch_profile(switch_a(false)))
                .await
                .expect("A online"),
        );
        drop(
            test_e2ee_json(&rt_a, &ws_a, "unlock", json!({}))
                .await
                .expect("A online unlock"),
        );
        Box::pin(test_ws_sync(&rt_a, &ws_a))
            .await
            .expect("replay queued outbox");
        {
            let g = hub_state.lock().await;
            assert!(
                g.streams_appends.len() >= 2,
                "expected replayed stream frames, got {}",
                g.streams_appends.len()
            );
            let non_empty_streams = g.streams_chunks.values().filter(|c| !c.is_empty()).count();
            assert!(
                g.streams_chunks
                    .iter()
                    .any(|(p, c)| p.contains("today-alpha-outbox") && !c.is_empty()),
                "expected advanced doc stream cursor (tracked_streams={} non_empty_streams={non_empty_streams})",
                g.streams_chunks.len()
            );
        }
        Box::pin(test_ws_sync(&rt_b, &ws_a))
            .await
            .expect("peer B sync replayed");
        let snap_b = rt_b
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("peer B open doc");
        let texts_b = decode_today_doc_texts(&clock, &snap_b);
        let has_online_1 = texts_b.iter().any(|t| t == "outbox-online-fail-1");
        let has_offline_2 = texts_b.iter().any(|t| t == "outbox-offline-2");
        assert!(
            has_online_1 && has_offline_2,
            "peer B must read both failed-online and offline writes (text_count={} has_online_write={has_online_1} has_offline_write={has_offline_2})",
            texts_b.len()
        );
        let ClientReply::Json { data: sess_b, .. } = rt_b
            .execute(ClientCommand::Session {
                action: "get".into(),
                workspace_id: ws_a.clone(),
                session_id: Some(sid),
                turn_id: None,
                payload: json!({}),
            })
            .await
            .expect("peer B session get")
        else {
            panic!("json");
        };
        let mq = sess_b["doc"]["mq"].as_array().expect("mq array");
        let has_prompt_1 = mq.iter().any(|m| m["prompt"] == "online-prompt-1");
        let has_prompt_2 = mq.iter().any(|m| m["prompt"] == "offline-prompt-2");
        assert!(
            has_prompt_1 && has_prompt_2,
            "peer B must read both queued session turns (mq_len={} has_online_prompt={has_prompt_1} has_offline_prompt={has_prompt_2})",
            mq.len()
        );
        rt_a.stop().await.expect("stop A");
        rt_b.stop().await.expect("stop B");
        srv_task.abort();
    }
}
