//! Drive an independent Loro writer through Streams. A large tool response must
//! remain available on paging without being embedded in a live session event.
use super::*;

const SID: &str = "long-loro-history";
const TOOL_BYTES: usize = 700 * 1024;

fn wait_session(
    events: &EventCollector,
    phase: &str,
    predicate: impl Fn(&Value) -> bool,
) -> Result<Value, String> {
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut seen = 0;
    let mut last = String::from("no session events");
    let mut log = events.events.lock().unwrap();
    loop {
        for event in &log[seen..] {
            let MobileClientEventKind::Runtime { event_json } = &event.kind else {
                continue;
            };
            let ev: Value = serde_json::from_str(event_json).map_err(|e| e.to_string())?;
            if ev["method"] != "session" || ev["payload"]["sessionId"] != SID {
                continue;
            }
            let raw = ev["payload"]["session"].as_str().ok_or("missing session")?;
            if raw.len() >= TOOL_BYTES {
                return Err(format!("{phase}: leaked tool payload into session"));
            }
            let env: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
            last = format!(
                "status={} first={} count={} last={} billable={} more={} reason={}",
                env["status"],
                env["entries"][0]["id"],
                env["entries"].as_array().map_or(0, Vec::len),
                env["entries"]
                    .as_array()
                    .and_then(|rows| rows.last())
                    .map_or(&Value::Null, |row| &row["id"]),
                env["billableTurnCount"],
                env["historyHasMore"],
                env["reason"]
            );
            if predicate(&env) {
                return Ok(env);
            }
        }
        seen = log.len();
        let Some(left) = deadline.checked_duration_since(Instant::now()) else {
            return Err(format!("timed out waiting for {phase}: {last}"));
        };
        log = events.changed.wait_timeout(log, left).unwrap().0;
    }
}

pub(super) fn check_long_history(
    rt: &Runtime,
    client: &MobileLodyClient,
    peer: &Namespace,
    events: &EventCollector,
    ws: &str,
    user: &str,
) -> Result<(), String> {
    let id = format!("session-{SID}");
    let doc = peer.doc(id.clone(), Some(session_schema()));
    rt.block_on(async {
        peer.meta().batch(vec![
            flock_put(&["e",&id],json!(true)),
            flock_put(&["m",&id,"id"],json!(SID)),
            flock_put(&["m",&id,"title"],json!("Long history")),
            flock_put(&["m",&id,"userId"],json!(user)),
            flock_put(&["m",&id,"historyBackend"],json!("loro")),
        ],None).await.map_err(|e| e.to_string())?;
        peer.sync_rooms(vec![RoomKey::meta()],Some("default"),false).await.map_err(|e|e.to_string())?;
        // 54 rows, 18.46 MiB of uncompressed tool results. Small independent
        // patches keep the writer below the transport limit for a single op.
        for n in 0..27 {
            let uid = format!("user-{n}");
            apply_doc_json!(doc, json!([{
                "op":"arr_splice", "path":["history"], "at":2*n, "del":0,
                "items":[
                    {"role":"user","id":uid,"status":"handled","items":[{"type":"text","text":format!("request {n}")}]},
                    {"role":"assistant","id":format!("reply-{n}"),"userTurnId":uid,"finished":true,
                     "items":[{"type":"tool_call","toolCallId":format!("tool-{n}"),"title":"test tool",
                         "status":"completed","rawOutput":"x".repeat(TOOL_BYTES)},
                         {"type":"text","text":format!("old {n}")}]}
                ]
            }])).map_err(|e|format!("seed {n}: {e}"))?;
        }
        peer.sync_rooms(vec![RoomKey::doc(&id)],Some("default"),false).await.map_err(|e|e.to_string())?;
        Ok::<(),String>(())
    })?;
    let params = json!({"workspaceId":ws,"sessionId":SID});
    rpc(client, "openSession", params.clone()).map_err(|e| format!("open: {e}"))?;
    let first = wait_session(events, "six latest turns", |env| {
        env["entries"][0]["id"] == "user-21" && env["entries"][11]["id"] == "reply-26"
    })?;
    if first["billableTurnCount"] != 27 || first["historyHasMore"] != true {
        return Err("incorrect cross-window history metadata".into());
    }

    rt.block_on(async {
        for (index, text) in [(39, "edited earlier"), (53, "newest")] {
            apply_doc_json!(
                doc,
                json!([{
                    "op":"set", "path":["history",index,"items",1,"text"], "value":text
                }])
            )
            .map_err(|e| e.to_string())?;
        }
        peer.sync_rooms(vec![RoomKey::doc(&id)], Some("default"), false)
            .await
            .map_err(|e| e.to_string())?;
        Ok::<(), String>(())
    })?;
    wait_session(events, "live text", |env| {
        env["entries"][11]["items"][1]["text"] == "newest"
    })?;
    rpc(client, "loadOlderSession", params).map_err(|e| format!("older: {e}"))?;
    wait_session(events, "paged history and latest text", |env| {
        env["entries"][0]["id"] == "user-15"
            && env["entries"][9]["items"][1]["text"] == "edited earlier"
            && env["entries"][23]["items"][1]["text"] == "newest"
    })?;
    let detail = rpc(
        client,
        "itemDetail",
        json!({"workspaceId":ws,"sessionId":SID,
        "entryId":"reply-19","itemId":"tool-19"}),
    )
    .map_err(|e| format!("detail: {e}"))?;
    if detail["rawOutput"]["value"].as_str().map(str::len) != Some(TOOL_BYTES) {
        return Err("paged tool result truncated or missing".into());
    }
    // A detail-only edit must change the item revision even when title/status
    // are identical. Append another item without displacing the loaded page.
    let rev = first["entries"][11]["items"][0]["rev"]
        .as_u64()
        .ok_or("missing tool revision")?;
    rt.block_on(async {
        apply_doc_json!(
            doc,
            json!([
                {"op":"set","path":["history",53,"items",0,"rawOutput"],"value":"replaced"},
                {"op":"arr_splice","path":["history",53,"items"],"at":2,"del":0,
                 "items":[{"type":"text","text":"appended"}]}
            ])
        )
        .map_err(|e| e.to_string())?;
        peer.sync_rooms(vec![RoomKey::doc(&id)], Some("default"), false)
            .await
            .map_err(|e| e.to_string())?;
        Ok::<(), String>(())
    })?;
    wait_session(events, "updated tool revision and appended item", |env| {
        env["entries"][23]["items"][0]["rev"]
            .as_u64()
            .is_some_and(|v| v > rev)
            && env["entries"][23]["items"][2]["text"] == "appended"
    })?;
    let updated = rpc(
        client,
        "itemDetail",
        json!({"workspaceId":ws,"sessionId":SID,
        "entryId":"reply-26","itemId":"tool-26"}),
    )
    .map_err(|e| format!("updated detail: {e}"))?;
    if updated["rawOutput"]["value"] != "replaced" {
        return Err("tool detail did not reflect the live update".into());
    }
    Ok(())
}
