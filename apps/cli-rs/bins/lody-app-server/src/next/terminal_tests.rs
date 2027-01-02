#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use serde_json::json;

#[test]
fn project_snapshot_strips_cwd_and_truncates_title() {
    let long_title = "终".repeat(200);
    let projected = project_snapshot(
        TerminalSnapshot {
            terminal_id: "term-1".to_owned(),
            title: long_title,
            cwd: Some("/secret/host/path".to_owned()),
        },
        true,
    );
    assert_eq!(projected.get("terminalId"), Some(&json!("term-1")));
    assert_eq!(projected.get("attached"), Some(&json!(true)));
    assert!(projected.get("cwd").is_none());
    let title = projected["title"].as_str().expect("title string");
    assert!(title.len() <= MAX_TITLE_BYTES);
    assert!(title.is_char_boundary(title.len()));
}

#[test]
fn has_local_project_requires_local_kind_and_non_empty_id() {
    let ok = json!({ "project": { "kind": "local", "localProjectId": "proj-1" } })
        .as_object()
        .cloned()
        .expect("map");
    assert!(has_local_project(&ok));

    let ok_type = json!({ "project": { "type": "local", "localProjectId": "proj-2" } })
        .as_object()
        .cloned()
        .expect("map");
    assert!(has_local_project(&ok_type));

    for bad in [
        json!({}),
        json!({ "project": null }),
        json!({ "project": { "kind": "github", "repoFullName": "a/b" } }),
        json!({ "project": { "kind": "local", "localProjectId": "   " } }),
        json!({ "project": { "kind": "local" } }),
    ] {
        assert!(!has_local_project(bad.as_object().expect("map")), "{bad}");
    }
}

#[test]
fn utf8_tail_and_chunks_preserve_char_boundaries() {
    let text = "界".repeat(120);
    let (tail, truncated) = utf8_tail_bounded(&text, 100);
    assert!(truncated);
    assert!(tail.len() <= 100);
    assert!(tail.chars().all(|c| c == '界'));

    let (full, full_trunc) = utf8_tail_bounded("hello", 100);
    assert!(!full_trunc);
    assert_eq!(full, "hello");

    let repeated = "好".repeat(2000);
    let chunks = split_utf8_chunks(&repeated, MAX_DATA_CHUNK_BYTES);
    assert!(chunks.len() >= 2);
    assert!(chunks.iter().all(|c| c.len() <= MAX_DATA_CHUNK_BYTES));
    assert_eq!(chunks.concat(), repeated);
}

fn bind(inner: &mut Inner, tid: &str, sid: &str) {
    inner.bindings.insert(
        tid.to_owned(),
        TerminalBinding {
            session_id: SessionId(sid.to_owned()),
            last_seq: 0,
        },
    );
}

#[test]
fn queue_overflow_drops_oldest_and_exit_unbinds_terminal() {
    let mut inner = Inner::default();
    bind(&mut inner, "t-1", "s-1");
    bind(&mut inner, "t-2", "s-2");

    // Unbound terminal events are ignored.
    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Data {
            terminal_id: "t-other".to_owned(),
            data: "secret".to_owned(),
            replay: None,
            seq: 1,
        },
    );
    assert!(inner.events.is_empty());

    for i in 0..(MAX_BUFFERED_EVENTS + 5) {
        push_event_locked(
            &mut inner,
            TerminalOutboundEvent::Data {
                terminal_id: "t-1".to_owned(),
                data: format!("line-{i}"),
                replay: None,
                seq: (i + 1) as u64,
            },
        );
    }
    assert_eq!(inner.events.len(), MAX_BUFFERED_EVENTS);
    assert!(inner.truncated);
    assert_eq!(inner.dropped, 5);

    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Exit {
            terminal_id: "t-2".to_owned(),
            exit_code: 0,
            signal: None,
        },
    );
    assert!(!inner.bindings.contains_key("t-2"));
    assert!(inner.bindings.contains_key("t-1"));

    let batch = TerminalState::drain_batch_locked(&mut inner);
    assert!(batch.truncated);
    // The exit notification also occupies one slot in the full queue.
    assert_eq!(batch.dropped, 6);
    assert_eq!(batch.events.len(), MAX_POLL_EVENTS);
    // Subsequent drain reflects cleared truncation/drop counters.
    let batch2 = TerminalState::drain_batch_locked(&mut inner);
    assert!(!batch2.truncated);
    assert_eq!(batch2.dropped, 0);
}

#[test]
fn request_deserialization_rejects_unknown_fields_and_invalid_dims() {
    assert!(
        serde_json::from_value::<TerminalRequest>(json!({
            "op": "open",
            "sessionId": "s-1",
            "cwd": "/tmp",
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<TerminalRequest>(json!({
            "op": "open",
            "sessionId": "s-1",
            "command": "sh",
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<TerminalRequest>(json!({
            "op": "closeSession",
            "sessionId": "s-1",
        }))
        .is_err()
    );
    assert!(valid_dims(0, 24).is_err());
    assert!(valid_dims(80, MAX_ROWS + 1).is_err());
    assert!(valid_dims(MAX_COLS + 1, 24).is_err());
    assert_eq!(valid_dims(80, 24), Ok((80, 24)));
}

#[tokio::test]
async fn poll_enforces_single_consumer_and_cancels_cleanly() {
    let state = TerminalState::default();
    let cancel = CancellationToken::new();
    let cancel_child = cancel.child_token();

    // Hold polling flag to verify concurrent poll fails with Error::Busy.
    state.inner.lock().polling = true;
    assert_eq!(state.poll(&cancel, 100).await.err(), Some(Error::Busy));
    state.inner.lock().polling = false;

    // Event arriving via WindowTerminalSink wakes poll without lost wakeup.
    {
        let mut inner = state.inner.lock();
        inner.sink_id = Some(7);
        bind(&mut inner, "t-wake", "s-1");
    }
    let sink = WindowTerminalSink {
        inner: Arc::downgrade(&state.inner),
        wake: Arc::downgrade(&state.wake),
        sink_id: 7,
    };
    let wake_cancel = cancel.child_token();
    let poll_fut = state.poll(&wake_cancel, 5_000);
    tokio::pin!(poll_fut);
    tokio::task::yield_now().await;
    sink.on_terminal_event(TerminalOutboundEvent::Data {
        terminal_id: "t-wake".to_owned(),
        data: "ping".to_owned(),
        replay: None,
        seq: 1,
    });
    let batch = tokio::time::timeout(Duration::from_secs(2), poll_fut)
        .await
        .expect("event wakes poll promptly")
        .expect("poll succeeds");
    assert_eq!(batch.events.len(), 1);
    assert_eq!(batch.events[0]["data"], json!("ping"));

    // Cancel wakes blocked poll immediately with Error::Closed.
    let cancel_trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::task::yield_now().await;
        cancel_trigger.cancel();
    });
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), state.poll(&cancel_child, 5_000))
            .await
            .expect("poll cancels promptly")
            .err(),
        Some(Error::Closed)
    );

    // clear() transitions state to closed and rejects future polls.
    state.clear();
    assert_eq!(
        state.poll(&CancellationToken::new(), 0).await.err(),
        Some(Error::Closed)
    );
}

#[test]
fn purge_stale_events_clears_old_data_and_preserves_exit() {
    let mut inner = Inner::default();
    bind(&mut inner, "t-1", "s-1");
    bind(&mut inner, "t-other", "s-2");

    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Data {
            terminal_id: "t-1".to_owned(),
            data: "stale-data".to_owned(),
            replay: None,
            seq: 1,
        },
    );
    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Title {
            terminal_id: "t-1".to_owned(),
            title: "old-title".to_owned(),
        },
    );
    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Data {
            terminal_id: "t-other".to_owned(),
            data: "keep-me".to_owned(),
            replay: None,
            seq: 1,
        },
    );
    assert!(!purge_stale_terminal_events_locked(&mut inner, "t-1"));
    assert_eq!(inner.events.len(), 1);
    assert_eq!(inner.events[0].terminal_id, "t-other");
    assert_eq!(inner.buffered_bytes, "keep-me".len());

    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Data {
            terminal_id: "t-1".to_owned(),
            data: "before-exit".to_owned(),
            replay: None,
            seq: 2,
        },
    );
    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Exit {
            terminal_id: "t-1".to_owned(),
            exit_code: 42,
            signal: None,
        },
    );
    assert!(purge_stale_terminal_events_locked(&mut inner, "t-1"));
    assert_eq!(inner.events.len(), 2);
    assert_eq!(inner.events[0].terminal_id, "t-other");
    assert_eq!(inner.events[1].terminal_id, "t-1");
    assert_eq!(inner.events[1].payload["type"], json!("exit"));
    assert_eq!(inner.events[1].payload["exitCode"], json!(42));
    assert_eq!(inner.buffered_bytes, "keep-me".len() + 32);
    assert!(!inner.bindings.contains_key("t-1"));
}

#[test]
fn overflow_preserves_queued_exit_events() {
    let mut inner = Inner::default();
    bind(&mut inner, "t-dying", "s-1");
    bind(&mut inner, "t-noisy", "s-2");

    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Exit {
            terminal_id: "t-dying".to_owned(),
            exit_code: 9,
            signal: Some("SIGKILL".to_owned()),
        },
    );
    for i in 0..(MAX_BUFFERED_EVENTS + 32) {
        push_event_locked(
            &mut inner,
            TerminalOutboundEvent::Data {
                terminal_id: "t-noisy".to_owned(),
                data: format!("flood-{i}"),
                replay: None,
                seq: (i + 1) as u64,
            },
        );
    }

    assert_eq!(inner.events.len(), MAX_BUFFERED_EVENTS);
    assert!(inner.truncated);
    assert!(inner.events.iter().any(|ev| {
        ev.terminal_id == "t-dying"
            && ev.payload["type"] == json!("exit")
            && ev.payload["exitCode"] == json!(9)
    }));
}

#[test]
fn attaching_captures_exit_and_prevents_stale_rebind() {
    let state = TerminalState::default();
    {
        let mut inner = state.inner.lock();
        inner.sink_id = Some(42);
        inner.attaching.insert("t-race".to_owned(), 1);
    }
    let sink = WindowTerminalSink {
        inner: Arc::downgrade(&state.inner),
        wake: Arc::downgrade(&state.wake),
        sink_id: 42,
    };
    sink.on_terminal_event(TerminalOutboundEvent::Exit {
        terminal_id: "t-race".to_owned(),
        exit_code: 7,
        signal: None,
    });
    let mut inner = state.inner.lock();
    assert!(!inner.attaching.contains_key("t-race"));
    assert!(purge_stale_terminal_events_locked(&mut inner, "t-race"));
    assert_eq!(inner.events.len(), 1);
    assert_eq!(inner.events[0].payload["exitCode"], json!(7));
}

#[test]
fn utf8_tail_bounded_skips_partial_escape_sequences() {
    let prefix = "a".repeat(20);
    let csi = format!("{prefix}\x1b[31;1mhello");
    let (tail, truncated) = utf8_tail_bounded(&csi, 10);
    assert!(truncated);
    assert_eq!(tail, "hello");

    let osc = format!("{prefix}\x1b]0;title\x07world");
    let (tail_osc, trunc_osc) = utf8_tail_bounded(&osc, 10);
    assert!(trunc_osc);
    assert_eq!(tail_osc, "world");

    // Cut landing right between ESC and '[' must not panic.
    let esc_cut = format!("{prefix}\x1b[31mhi");
    let (tail_cut, trunc_cut) = utf8_tail_bounded(&esc_cut, 6);
    assert!(trunc_cut);
    assert_eq!(tail_cut, "hi");
}

#[test]
fn attach_buffer_cuts_cleanly_at_replay_seq_without_dups_or_loss() {
    let mut inner = Inner::default();
    inner.attaching.insert("t-cut".to_owned(), 1);

    for seq in 1..=5_u64 {
        push_event_locked(
            &mut inner,
            TerminalOutboundEvent::Data {
                terminal_id: "t-cut".to_owned(),
                data: format!("chunk-{seq}"),
                replay: None,
                seq,
            },
        );
    }
    dec_attaching_locked(&mut inner, "t-cut");
    let buf = inner.attach_buffers.remove("t-cut").expect("buffered");
    let max_seq = promote_attach_buffer_locked(&mut inner, "t-cut", buf, 3);
    assert_eq!(max_seq, 5);
    assert!(!inner.truncated);
    let datas: Vec<&str> = inner
        .events
        .iter()
        .map(|ev| ev.payload["data"].as_str().unwrap())
        .collect();
    assert_eq!(datas, vec!["chunk-4", "chunk-5"]);

    inner.bindings.insert(
        "t-cut".to_owned(),
        TerminalBinding {
            session_id: SessionId("s-1".to_owned()),
            last_seq: max_seq,
        },
    );
    // Duplicate chunk <= last_seq is dropped; seq 6 passes through.
    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Data {
            terminal_id: "t-cut".to_owned(),
            data: "dup-3".to_owned(),
            replay: None,
            seq: 3,
        },
    );
    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Data {
            terminal_id: "t-cut".to_owned(),
            data: "chunk-6".to_owned(),
            replay: None,
            seq: 6,
        },
    );
    let datas: Vec<&str> = inner
        .events
        .iter()
        .map(|ev| ev.payload["data"].as_str().unwrap())
        .collect();
    assert_eq!(datas, vec!["chunk-4", "chunk-5", "chunk-6"]);
}

#[test]
fn attach_buffer_overflow_marks_truncated_only_for_unreplayed_drops() {
    let mut inner = Inner::default();
    inner.attaching.insert("t-ovf".to_owned(), 1);
    for seq in 1..=(MAX_ATTACH_BUFFER_EVENTS as u64 + 4) {
        push_event_locked(
            &mut inner,
            TerminalOutboundEvent::Data {
                terminal_id: "t-ovf".to_owned(),
                data: format!("d-{seq}"),
                replay: None,
                seq,
            },
        );
    }
    let buf = inner.attach_buffers.remove("t-ovf").expect("buffered");
    // Dropping seq 1..=4 when replay_seq already covers them must not flag truncation.
    promote_attach_buffer_locked(&mut inner, "t-ovf", buf, 10);
    assert!(!inner.truncated);

    let mut inner2 = Inner::default();
    inner2.attaching.insert("t-ovf2".to_owned(), 1);
    for seq in 1..=(MAX_ATTACH_BUFFER_EVENTS as u64 + 4) {
        push_event_locked(
            &mut inner2,
            TerminalOutboundEvent::Data {
                terminal_id: "t-ovf2".to_owned(),
                data: format!("d-{seq}"),
                replay: None,
                seq,
            },
        );
    }
    let buf2 = inner2.attach_buffers.remove("t-ovf2").expect("buffered");
    // Dropping seq 1..=4 when replay_seq is 2 leaves a real gap -> truncated must be set.
    promote_attach_buffer_locked(&mut inner2, "t-ovf2", buf2, 2);
    assert!(inner2.truncated);
    assert_eq!(inner2.dropped, 4);
}

#[test]
fn attaching_captures_exit_and_preserves_delta_before_exit() {
    let mut inner = Inner::default();
    inner.attaching.insert("t-ex".to_owned(), 1);
    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Data {
            terminal_id: "t-ex".to_owned(),
            data: "already-in-scrollback".to_owned(),
            replay: None,
            seq: 2,
        },
    );
    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Data {
            terminal_id: "t-ex".to_owned(),
            data: "final-delta".to_owned(),
            replay: None,
            seq: 3,
        },
    );
    push_event_locked(
        &mut inner,
        TerminalOutboundEvent::Exit {
            terminal_id: "t-ex".to_owned(),
            exit_code: 13,
            signal: None,
        },
    );
    assert!(!inner.attaching.contains_key("t-ex"));
    let buf = inner
        .attach_buffers
        .remove("t-ex")
        .expect("buffer retained");
    let has_exit = purge_stale_terminal_events_locked(&mut inner, "t-ex");
    assert!(has_exit);
    let saved_exit = inner.events.pop_back().expect("exit event");
    promote_attach_buffer_locked(&mut inner, "t-ex", buf, 2);
    push_raw_event_locked(
        &mut inner,
        saved_exit.terminal_id,
        saved_exit.payload,
        saved_exit.byte_len,
    );
    assert_eq!(inner.events.len(), 2);
    assert_eq!(inner.events[0].payload["data"], json!("final-delta"));
    assert_eq!(inner.events[1].payload["type"], json!("exit"));
    assert_eq!(inner.events[1].payload["exitCode"], json!(13));
}

#[test]
fn stale_sink_callback_ignores_events_and_clear_resets_state() {
    let state = TerminalState::default();
    let stale_sink = WindowTerminalSink {
        inner: Arc::downgrade(&state.inner),
        wake: Arc::downgrade(&state.wake),
        sink_id: 99,
    };
    {
        let mut inner = state.inner.lock();
        inner.sink_id = Some(100);
        bind(&mut inner, "t-1", "s-1");
    }
    stale_sink.on_terminal_event(TerminalOutboundEvent::Data {
        terminal_id: "t-1".to_owned(),
        data: "dropped".to_owned(),
        replay: None,
        seq: 1,
    });
    assert!(state.inner.lock().events.is_empty());
    assert_eq!(state.inner.lock().buffered_bytes, 0);

    state.clear();
    let inner = state.inner.lock();
    assert!(inner.closed);
    assert!(inner.bindings.is_empty());
    assert!(inner.sink_id.is_none());
    assert!(inner.runtime.is_none());
    assert_eq!(inner.buffered_bytes, 0);
}
