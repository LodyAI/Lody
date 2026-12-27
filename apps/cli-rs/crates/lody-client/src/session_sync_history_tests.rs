use super::*;
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, RpcResult, ServerMessage, decode_json_body,
    encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

fn project(doc: &Value, tracker: &mut SessionProjectionTracker) -> SessionProjectionOutput {
    render_window(
        tracker,
        true,
        SessionProjectionInput {
            doc: Some(doc),
            roost_turns: &[],
            roost_options: Default::default(),
            session_meta: None,
            presence_live_status: None,
            status: "live",
            reason: None,
            synced: true,
            history_loading: false,
            roost_has_more: None,
            roost_total_billable_user_turns: None,
            last_known_user_mcp_server_ids: None,
            history_sync: None,
            history_start: None,
            history_anchor_id: None,
            steer_receipts: &HashMap::new(),
            rpc_delivered_turns: &HashSet::new(),
            context_window: None,
            model_id: None,
            model_label: None,
        },
    )
    .unwrap()
    .0
}

#[test]
fn oversized_window_keeps_the_latest_complete_turn_and_global_billing_count() {
    let doc = json!({"history":[
        {"role":"user","id":"old","items":[{"type":"text","text":"earlier"}]},
        {"role":"assistant","id":"a","userTurnId":"old","items":[{"type":"text","text":"x".repeat(SESSION_BYTES)}]},
        {"role":"user","id":"new","items":[{"type":"text","text":"later"}]},
        {"role":"assistant","id":"b","userTurnId":"new","items":[{"type":"text","text":"latest"}]}
    ]});
    let output = project(&doc, &mut Default::default());
    assert_eq!(output.history_start, Some(2));
    assert_eq!(output.history_anchor_id.as_deref(), Some("new"));
    assert_eq!(output.envelope.history_has_more, Some(true));
    assert_eq!(output.envelope.billable_turn_count, Some(2));
    assert_eq!(output.envelope.entries.len(), 2);
    assert_eq!(output.envelope.entries[1]["items"][0]["text"], "latest");
}

#[test]
fn cold_history_keeps_cross_window_metadata_without_retaining_unloaded_tool_results() {
    let mut history = Vec::new();
    for i in 0..27 {
        let uid = format!("u{i}");
        let mut user = json!({"id":uid, "role":"user","status":"handled","items":[{"type":"text","text":uid}]});
        if i == 0 {
            user["inputConfig"] =
                json!({"mcpServerIds":["server"],"agentRoleId":"role","modelId":"model"});
        }
        history.push(user);
        let mut assistant = json!({"role":"assistant","id":format!("a{i}"),"userTurnId":uid,"finished":true,
            "items":[{"type":"tool_call","status":"completed","toolCallId":format!("tool-{i}"),
                "rawOutput":"x".repeat(700*1024)}]});
        if i == 1 {
            assistant["items"][0]["activityKind"] = json!("context_compaction");
            assistant["items"][0]["status"] = json!("in_progress");
        }
        history.push(assistant);
    }
    let mut doc = json!({"mq":[]});
    doc["history"] = Value::Array(history);
    let expected = project(&doc, &mut Default::default());
    let mut st = TrackedSession::new(1, None, None, false);
    st.install_display(doc, Some(TxId(1)));
    let display = st.doc_value.as_ref().unwrap();
    assert_eq!(project(display, &mut st.tracker), expected);
    assert_eq!(expected.envelope.billable_turn_count, Some(27));
    assert!(expected.envelope.usage.is_context_compacting);
    assert_eq!(st.display.first_loaded, 42);
    assert!(serde_json::to_vec(display).unwrap().len() < 64 * 1024);
    let mut batch = Batch {
        history_len: 54,
        ..Default::default()
    };
    batch
        .record(
            &json!([{"kind":"map","path":["history",1,"items",0],"keys":["rawOutput"]}]),
            display,
            42,
        )
        .unwrap();
    assert!(batch.targets.is_empty());
}

#[test]
fn appending_items_and_rows_preserves_existing_content_and_reorders_invalidate_indexes() {
    let mut doc = json!({"history":[{"role":"assistant","id":"a","items":[{"type":"text","text":"original"}]}]});
    let mut batch = Batch {
        history_len: 1,
        ..Default::default()
    };
    batch
        .record(
            &json!([
                {"path":["history",0,"items"],"kind":"list","ops":[{"retain":1},{"insert":1}]},
                {"path":["history",0],"kind":"map","keys":["finished"]},
                {"path":["history"],"kind":"list","ops":[{"retain":1},{"insert":1}]},
                {"path":["history",1],"kind":"map","keys":["role","id"]},
                {"path":["mq"],"kind":"list","ops":[{"delete":1}]}
            ]),
            &doc,
            0,
        )
        .unwrap();
    let patch = BTreeMap::from([
        (Target::Root("mq".into()), json!([])),
        (Target::Item(0, 1), json!({"type":"text","text":"appended"})),
        (Target::Field(0, "finished".into()), json!(true)),
        (
            Target::Row(1),
            json!({"id":"u","role":"user","status":"pending"}),
        ),
    ]);
    assert_eq!(batch.targets, patch.keys().cloned().collect());
    apply_patch(&mut doc, 0, patch, None);
    assert_eq!(doc["history"][0]["items"][0]["text"], "original");
    assert_eq!(doc["history"][0]["items"][1]["text"], "appended");
    assert_eq!(doc["history"][1]["id"], "u");
    assert!(
        batch
            .record(
                &json!([{"path":["history"],"kind":"list","ops":[{"delete":1},{"insert":1}]}]),
                &doc,
                0
            )
            .is_none()
    );
}

// Exercise the actual RepoClient wire request. An accidental empty-path read
// would transfer every historical tool response across the transport.
#[tokio::test]
async fn streaming_an_item_reads_it_once_and_rejects_a_future_room_version() {
    let (client_io, mut server) = duplex(4096);
    let client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ns = client.namespace("ws", NamespaceConfig::default());
    let handle = session_doc(&ns, &SessionId("stream".into()));
    let task = tokio::spawn(async move {
        let mut reads = Vec::new();
        while reads.len() < 2 {
            let len = server.read_u32().await.unwrap();
            let mut bytes = vec![0; len as usize];
            server.read_exact(&mut bytes).await.unwrap();
            let req = decode_json_body::<ClientEnvelope>(&bytes).unwrap();
            let data = match req.request {
                ClientRequest::DocRead { path, .. } => {
                    reads.push(serde_json::to_value(path).unwrap());
                    RpcResult::DocSnapshot {
                        tx_id: TxId(100),
                        room_tx_id: TxId(8 + reads.len() as u64),
                        value: serde_json::from_value(json!({"type":"text","text":"latest"}))
                            .unwrap(),
                    }
                }
                ClientRequest::SyncRooms { .. } => panic!("projection must remain local"),
                _ => RpcResult::Ack {
                    tx_id: TxId(8),
                    room_tx_id: TxId(8),
                    receiving_held: false,
                },
            };
            server
                .write_all(
                    &encode_length_prefixed(&ServerMessage::Ok {
                        req_id: req.req_id,
                        data,
                    })
                    .unwrap(),
                )
                .await
                .unwrap();
        }
        reads
    });
    let mut doc = json!({"history":[{"role":"assistant","items":[{"type":"tool_call","rawOutput":"large"},{"type":"text","text":"before"}]}]});
    let mut batch = Batch {
        room: Some(TxId(9)),
        history_len: 1,
        ..Default::default()
    };
    for _ in 0..100 {
        batch
            .record(
                &json!([{"path":["history",0,"items",1],"kind":"map","keys":["text"]}]),
                &doc,
                0,
            )
            .unwrap();
    }
    let Ok(ReadResult::Patch(_, patch)) = read_batch(&handle, &batch).await else {
        panic!("expected one consistent patch")
    };
    apply_patch(&mut doc, 0, patch, None);
    assert_eq!(doc["history"][0]["items"][1]["text"], "latest");
    assert!(matches!(
        read_batch(&handle, &batch).await,
        Ok(ReadResult::Ahead)
    ));
    assert_eq!(
        task.await.unwrap(),
        vec![json!(["history", 0, "items", 1]); 2]
    );
}
