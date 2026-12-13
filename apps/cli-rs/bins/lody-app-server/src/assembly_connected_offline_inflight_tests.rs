use super::super::*;
use super::cases::ConnectedTestHub;

#[cfg(feature = "connected")]
pub(super) async fn handle_streams_test_http(
    srv_state: &AsyncMutex<ConnectedTestHub>,
    method: &str,
    req_path: &str,
    tok: String,
    raw_body: Vec<u8>,
) -> Vec<u8> {
    let (path_only, query) = req_path.split_once('?').unwrap_or((req_path, ""));
    let post_pause = {
        let mut g = srv_state.lock().await;
        g.http_calls.push((req_path.to_string(), tok.clone()));
        if method == "POST" {
            g.streams_post_log
                .push((path_only.to_string(), tok.clone()));
        }
        if method == "POST"
            && g.pause
                .as_ref()
                .is_some_and(|(target, _, _)| *target == "streams:POST")
        {
            if g.pause_skip > 0 {
                g.pause_skip -= 1;
                None
            } else {
                g.pause
                    .take()
                    .map(|(_, entered, release)| (entered, release))
            }
        } else {
            None
        }
    };
    if let Some((entered, release)) = post_pause {
        entered.notify_one();
        release.notified().await;
        let mut g = srv_state.lock().await;
        g.streams_failed_posts.push((tok, 401));
        return b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec();
    }
    let mut g = srv_state.lock().await;
    if method == "PUT" {
        let len = g
            .streams_chunks
            .entry(path_only.to_string())
            .or_default()
            .len();
        return format!(
            "HTTP/1.1 201 Created\r\nContent-Type: application/octet-stream\r\nStream-Next-Offset: {len:020}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        .into_bytes();
    }
    if method == "POST" {
        if let Some(code) = g.streams_fail_post_status {
            g.streams_failed_posts.push((tok, code));
            let reason = if code == 401 {
                "Unauthorized"
            } else {
                "Service Unavailable"
            };
            return format!(
                "HTTP/1.1 {code} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .into_bytes();
        }
        let Some(chunks) = g.streams_chunks.get_mut(path_only) else {
            return b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec();
        };
        chunks.push(raw_body.clone());
        let next = chunks.len();
        g.streams_appends.push((path_only.to_string(), raw_body));
        return format!(
            "HTTP/1.1 200 OK\r\nStream-Next-Offset: {next:020}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        .into_bytes();
    }
    if method == "GET"
        && let Some(base) = path_only.strip_suffix("/bootstrap")
        && let Some(chunks) = g.streams_chunks.get(base)
    {
        let b = "lody-boot-b";
        let mut body =
            format!("--{b}\r\nContent-Type: application/octet-stream\r\n\r\n\r\n").into_bytes();
        for chunk in chunks {
            body.extend_from_slice(
                format!("--{b}\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes(),
            );
            body.extend_from_slice(chunk);
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(format!("--{b}--\r\n").as_bytes());
        let next = chunks.len();
        let mut resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: multipart/mixed; boundary={b}\r\nStream-Snapshot-Offset: -1\r\nStream-Next-Offset: {next:020}\r\nStream-Up-To-Date: true\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        resp.extend_from_slice(&body);
        return resp;
    }
    if method == "GET"
        && let Some(chunks) = g.streams_chunks.get(path_only)
    {
        let idx = query
            .split('&')
            .find_map(|p| p.strip_prefix("offset="))
            .filter(|v| *v != "-1")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        let total = chunks.len();
        if idx >= total {
            return format!(
                "HTTP/1.1 204 No Content\r\nStream-Next-Offset: {total:020}\r\nStream-Up-To-Date: true\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .into_bytes();
        }
        let chunk = &chunks[idx];
        let next = idx + 1;
        let up_to_date = next >= total;
        let mut resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nStream-Next-Offset: {next:020}\r\nStream-Up-To-Date: {up_to_date}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            chunk.len()
        )
        .into_bytes();
        resp.extend_from_slice(chunk);
        return resp;
    }
    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
}

#[cfg(test)]
mod cases {
    use super::super::super::*;
    use super::super::cases::*;
    use lody_ports::VirtualClock;
    use tokio::sync::Notify;

    #[cfg(feature = "connected")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_e2ee_offline_switch_during_inflight_streams_post_401() {
        use crate::ports::HostControlPort;
        use lody_app_protocol::ProfileSwitchParams;
        use loro_e2ee::{RotationKind, SimControlCloud};

        let dir_a = tempfile::tempdir().expect("dir_a");
        let dir_b = tempfile::tempdir().expect("dir_b");
        let cloud = Arc::new(SimControlCloud::default());
        let mid = [0x22u8; 16];
        let peers = setup_connected_test_peers(
            &cloud,
            "test-offline-inflight",
            &[("ws-alpha", [0x11u8; 32])],
            mid,
        )
        .await;
        let hub_state = Arc::new(AsyncMutex::new(ConnectedTestHub {
            groups: HashMap::from([("ws-alpha".into(), (peers[0].2, "acct-alpha"))]),
            token_accounts: HashMap::from([
                ("tok-alpha-a".into(), "acct-alpha"),
                ("tok-alpha-b".into(), "acct-alpha"),
            ]),
            member_id: mid,
            ..ConnectedTestHub::default()
        }));
        let (origin, srv_task) =
            spawn_connected_test_hub(Arc::clone(&cloud), Arc::clone(&hub_state)).await;
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = connected_test_profile("test-offline-inflight", &origin);
        let disc_json = serde_json::to_string(&profile.discovery).expect("disc");
        let ws_a = WorkspaceId("ws-alpha".into());
        let doc_a = "ws::ws-alpha::today-alpha-offline-inflight";
        let sid = SessionId("sess-offline-inflight-1".into());
        let host_a = Arc::new(Mutex::new(Some("tok-alpha-a".into())));
        let host_b = Arc::new(Mutex::new(Some("tok-alpha-b".into())));
        let is_peer_b_tok = |t: &str| {
            t == "tok-alpha-b"
                || t.starts_with("stream-tok-alpha-b-")
                || t.starts_with("plain-stream-tok-alpha-b-")
        };
        let (rt_a, engine_a) = Box::pin(start_connected_test_runtime(
            dir_a.path(),
            "m-offline-inflight-a",
            &profile,
            &clock,
            host_a,
            SharedKekPort::default(),
            Some("tok-alpha-a"),
        ))
        .await;
        let (rt_b, _) = Box::pin(start_connected_test_runtime(
            dir_b.path(),
            "m-offline-inflight-b",
            &profile,
            &clock,
            host_b,
            SharedKekPort::default(),
            Some("tok-alpha-b"),
        ))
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
                u32::try_from(i + 1).expect("epoch")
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

        // 1. Establish stream and cached token online before holding the next /streams/ POST.
        let author_a = TestLoroDocAuthor::new(&clock, "ws-alpha", "acct-alpha", "2026-12-13");
        drop(
            rt_a.doc_bridge()
                .open_doc(doc_a)
                .await
                .expect("open A initial doc"),
        );
        rt_a.doc_bridge()
            .apply_local_update(doc_a, author_a.next_update("seed-before-inflight-0"))
            .await
            .expect("seed doc write");
        drop(
            rt_a.execute(ClientCommand::Session {
                action: "create".into(),
                workspace_id: ws_a.clone(),
                session_id: Some(sid.clone()),
                turn_id: None,
                payload: json!({ "title": "Offline Inflight Session" }),
            })
            .await
            .expect("seed session create"),
        );
        Box::pin(test_ws_sync(&rt_a, &ws_a))
            .await
            .expect("seed sync establishes stream and cached bearer");
        wait_hub_inflight_idle(&hub_state).await;

        // 2. Hold first sealed /streams/ POST in-flight, transition A offline while it is pending,
        // then release loopback 401 and record any second HTTP retry emitted by with_bearer_meta.
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let pre_inflight_post_len = {
            let mut g = hub_state.lock().await;
            g.pause_skip = 0;
            g.pause = Some(("streams:POST", Arc::clone(&entered), Arc::clone(&release)));
            g.streams_post_log.len()
        };
        rt_a.doc_bridge()
            .apply_local_update(doc_a, author_a.next_update("inflight-401-doc-1"))
            .await
            .expect("queue doc edit while online");
        drop(
            rt_a.execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws_a.clone(),
                session_id: Some(sid.clone()),
                turn_id: None,
                payload: json!({
                    "turnId": "t-inflight-1",
                    "prompt": "inflight-401-prompt-1",
                }),
            })
            .await
            .expect("queue session turn while online"),
        );
        let rt_sync = Arc::clone(&rt_a);
        let ws_sync = ws_a.clone();
        let sync_task =
            tokio::spawn(async move { Box::pin(test_ws_sync(&rt_sync, &ws_sync)).await });
        tokio::time::timeout(std::time::Duration::from_secs(5), entered.notified())
            .await
            .expect("timed out waiting for in-flight /streams/ POST");
        let (target_post_path, pre_switch_http_len) = {
            let g = hub_state.lock().await;
            assert!(
                g.inflight_watch.count() >= 1,
                "expected first /streams/ POST to be in-flight"
            );
            let held_posts: Vec<&(String, String)> = g.streams_post_log[pre_inflight_post_len..]
                .iter()
                .filter(|(_, t)| !is_peer_b_tok(t))
                .collect();
            assert_eq!(
                held_posts.len(),
                1,
                "expected exactly 1 held /streams/ POST before offline transition (post_count={})",
                held_posts.len()
            );
            assert!(
                !held_posts[0].1.is_empty(),
                "expected held first /streams/ POST to carry a bearer token"
            );
            (held_posts[0].0.clone(), g.http_calls.len())
        };

        // Offline transition does not wait on ns.sync_lock or RepoEngine in_flight.
        drop(
            Box::pin(host_ctrl_a.switch_profile(switch_a(true)))
                .await
                .expect("offline switch must complete without waiting on in-flight HTTP"),
        );
        let (pre_release_post_len, pre_release_http_len) = {
            let mut g = hub_state.lock().await;
            assert!(
                g.inflight_watch.count() >= 1,
                "first /streams/ POST must remain in-flight until 401 is released"
            );
            let switch_post_count = g.streams_post_log[pre_inflight_post_len..]
                .iter()
                .filter(|(_, t)| !is_peer_b_tok(t))
                .count();
            assert_eq!(
                switch_post_count, 1,
                "offline transition must not emit additional /streams/ POST requests (post_count={switch_post_count})"
            );
            let non_b_switch_calls: Vec<(String, String)> = g.http_calls[pre_switch_http_len..]
                .iter()
                .filter(|(_, t)| !is_peer_b_tok(t))
                .cloned()
                .collect();
            assert!(
                non_b_switch_calls.is_empty(),
                "offline transition itself must emit 0 non-B HTTP calls ({})",
                summarize_http_calls("offline_transition", &non_b_switch_calls)
            );
            g.streams_fail_post_status = Some(401);
            (g.streams_post_log.len(), g.http_calls.len())
        };

        release.notify_one();
        let sync_res = tokio::time::timeout(std::time::Duration::from_secs(5), sync_task)
            .await
            .expect("timed out waiting for sync_task after 401")
            .expect("join sync_task");
        assert!(
            sync_res.is_err(),
            "in-flight sync hitting loopback 401 after offline switch must fail"
        );
        // Drain ns.sync_lock directly via a nonexistent remote filter so sync_namespace
        // acquires ns.sync_lock (waiting for push_loop/sync_task + any op(None) retry to exit)
        // and returns RepoError::InvalidQuery at list_effective_remotes without pushing anything.
        let ns_repo = engine_a
            .repo_client()
            .namespace(&ws_a.0, loro_repo_client::NamespaceConfig::default());
        let drain_res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            ns_repo.sync_all(Some("nonexistent-sync-lock-barrier")),
        )
        .await
        .expect("timed out draining ns.sync_lock after offline 401");
        assert!(
            matches!(
                drain_res,
                Err(loro_repo_client::ClientError::Rpc(
                    loro_repo_client::loro_repo_types::RepoError::InvalidQuery(_)
                ))
            ),
            "sync_lock barrier on unconfigured remote must return InvalidQuery without pushing (is_err={})",
            drain_res.is_err()
        );
        wait_hub_inflight_idle(&hub_state).await;

        // 3. Record continuously from offline completion until reconnect: verify offline writes
        // make 0 HTTP calls, verify B has not seen unpushed writes before reconnect, then recover.
        let post_drain_http_len = hub_state.lock().await.http_calls.len();
        drop(
            test_e2ee_json(&rt_a, &ws_a, "unlock", json!({}))
                .await
                .expect("A offline unlock after in-flight 401"),
        );
        drop(
            rt_a.doc_bridge()
                .open_doc(doc_a)
                .await
                .expect("open A offline"),
        );
        rt_a.doc_bridge()
            .apply_local_update(doc_a, author_a.next_update("offline-after-401-2"))
            .await
            .expect("offline doc edit queued after in-flight 401");
        drop(
            rt_a.execute(ClientCommand::Session {
                action: "send_message".into(),
                workspace_id: ws_a.clone(),
                session_id: Some(sid.clone()),
                turn_id: None,
                payload: json!({
                    "turnId": "t-offline-2",
                    "prompt": "offline-after-401-prompt-2",
                }),
            })
            .await
            .expect("offline session turn queued after in-flight 401"),
        );
        Box::pin(test_ws_sync(&rt_b, &ws_a))
            .await
            .expect("peer B sync while A remains offline");
        let snap_b_before_reconnect = rt_b
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("peer B open doc before A reconnect");
        let texts_b_before = decode_today_doc_texts(&clock, &snap_b_before_reconnect);
        assert!(
            texts_b_before.iter().any(|t| t == "seed-before-inflight-0")
                && !texts_b_before.iter().any(|t| t == "inflight-401-doc-1")
                && !texts_b_before.iter().any(|t| t == "offline-after-401-2"),
            "peer B must not observe A's unpushed doc writes before reconnect (text_count={})",
            texts_b_before.len()
        );
        let ClientReply::Json {
            data: sess_b_before,
            ..
        } = rt_b
            .execute(ClientCommand::Session {
                action: "get".into(),
                workspace_id: ws_a.clone(),
                session_id: Some(sid.clone()),
                turn_id: None,
                payload: json!({}),
            })
            .await
            .expect("peer B session get before reconnect")
        else {
            panic!("json");
        };
        let mq_before = sess_b_before["doc"]["mq"].as_array().expect("mq array");
        assert!(
            mq_before.is_empty(),
            "peer B session mq must remain empty before A reconnects (mq_len={})",
            mq_before.len()
        );
        wait_hub_inflight_idle(&hub_state).await;
        let (anon_target_posts, authed_target_posts, other_a_posts, non_b_release_summary) = {
            let mut g = hub_state.lock().await;
            let non_b_off_calls: Vec<(String, String)> = g.http_calls[post_drain_http_len..]
                .iter()
                .filter(|(_, t)| !is_peer_b_tok(t))
                .cloned()
                .collect();
            assert!(
                non_b_off_calls.is_empty(),
                "offline period after drain must make 0 non-B HTTP calls ({})",
                summarize_http_calls("offline_after_inflight_401", &non_b_off_calls)
            );
            let a_posts: Vec<&(String, String)> = g.streams_post_log[pre_release_post_len..]
                .iter()
                .filter(|(_, t)| !is_peer_b_tok(t))
                .collect();
            let anon_target = a_posts
                .iter()
                .filter(|(p, t)| *p == target_post_path && t.is_empty())
                .count();
            let authed_target = a_posts
                .iter()
                .filter(|(p, t)| *p == target_post_path && !t.is_empty())
                .count();
            let other_a = a_posts
                .iter()
                .filter(|(p, _)| *p != target_post_path)
                .count();
            let non_b_calls: Vec<(String, String)> = g.http_calls[pre_release_http_len..]
                .iter()
                .filter(|(_, t)| !is_peer_b_tok(t))
                .cloned()
                .collect();
            g.streams_fail_post_status = None;
            (
                anon_target,
                authed_target,
                other_a,
                summarize_http_calls("post_release_until_recovery", &non_b_calls),
            )
        };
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
            .expect("replay preserved queue on reconnect");
        Box::pin(test_ws_sync(&rt_b, &ws_a))
            .await
            .expect("peer B sync after reconnect");

        let snap_b = rt_b
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("peer B open doc");
        let texts_b = decode_today_doc_texts(&clock, &snap_b);
        let has_seed_0 = texts_b.iter().any(|t| t == "seed-before-inflight-0");
        let has_inflight_1 = texts_b.iter().any(|t| t == "inflight-401-doc-1");
        let has_offline_2 = texts_b.iter().any(|t| t == "offline-after-401-2");
        assert!(
            has_seed_0 && has_inflight_1 && has_offline_2,
            "peer B must read seed, in-flight 401, and offline writes (text_count={} has_seed={has_seed_0} has_inflight={has_inflight_1} has_offline={has_offline_2})",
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
        let has_prompt_1 = mq.iter().any(|m| m["prompt"] == "inflight-401-prompt-1");
        let has_prompt_2 = mq
            .iter()
            .any(|m| m["prompt"] == "offline-after-401-prompt-2");
        assert!(
            has_prompt_1 && has_prompt_2,
            "peer B must read both preserved session turns (mq_len={} has_prompt_1={has_prompt_1} has_prompt_2={has_prompt_2})",
            mq.len()
        );

        rt_a.stop().await.expect("stop A");
        rt_b.stop().await.expect("stop B");
        srv_task.abort();

        // Locked SDK ca24d50 reproduces a violation here: pause_remotes clears stored auth_token
        // to None, so sync.rs:3566-3568 returns Ok(None) != Some(old_tok) and sync.rs:3693-3698
        // retries op(None) -> streams_backend.rs:503-513 without Authorization after 401.
        assert!(
            anon_target_posts == 0 && authed_target_posts == 0,
            "offline transition before loopback 401 must not emit target POSTs for Peer A (anon_target_posts={anon_target_posts} authed_target_posts={authed_target_posts} other_a_posts={other_a_posts} {non_b_release_summary})"
        );
    }
}
