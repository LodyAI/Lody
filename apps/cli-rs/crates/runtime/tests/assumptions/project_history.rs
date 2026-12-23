//! Importing an agent's own conversations into a local project, from the first list to a new
//! message in an imported session.

use super::session_fork::{Fixture, MID};
use super::*;
use lody_app::{ApplicationService as _, ProjectHistoryRequest, UserId};
use lody_ports::{
    AgentHistorySession, DataPlaneRoom, DataPlaneSyncPort as _, LoroSessionDocMutation,
};
use serde_json::Value;

const SOURCE: &str = "agent-conversation";

/// What the agent now holds: one user message and one answer for each word.
fn agent_holds(fx: &Fixture, words: &str, updated_at: &str) {
    let updates = words
        .split(' ')
        .flat_map(|word| {
            [("user_message_chunk", ""), ("agent_message_chunk", "re: ")].map(|(kind, prefix)| {
                json!({ "sessionId": SOURCE, "update": {
                    "sessionUpdate": kind,
                    "content": { "type": "text", "text": format!("{prefix}{word}") },
                }})
            })
        })
        .collect();
    let info = AgentHistorySession {
        session_id: SOURCE.to_owned(),
        title: Some("Fix  the\nparser".to_owned()),
        updated_at: Some(updated_at.to_owned()),
    };
    *fx.acp.history.lock().expect("history") = vec![(info, updates)];
}

async fn request(fx: &Fixture, kind: &str, extra: Value) -> PortResult<Value> {
    let mut request = json!({
        "type": format!("local-project/{kind}"),
        "localProjectId": fx.project_id,
        "provider": { "cliType": "custom", "agentType": "ok" },
    });
    request
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    let request: ProjectHistoryRequest = serde_json::from_value(request).expect("request");
    let port = fx.runtime.project_history().expect("port");
    let ws = fx.ws.clone();
    tokio::task::spawn_blocking(move || port.run(&ws, &UserId("user-local".into()), &request))
        .await
        .expect("join")
}

/// Imports the conversation and returns the one count that is not zero.
async fn import(fx: &Fixture) -> String {
    let result = request(fx, "import-history", json!({ "acpSessionIds": [SOURCE] }))
        .await
        .expect("import");
    let summary = result["summary"].as_object().unwrap().clone();
    assert_eq!(summary["failures"], json!([]));
    let counted: Vec<_> = summary
        .into_iter()
        .filter(|(key, count)| key != "listed" && count.as_u64().is_some_and(|n| n > 0))
        .collect();
    assert_eq!(counted.len(), 1, "{counted:?}");
    assert_eq!(counted[0].1, 1);
    counted[0].0.clone()
}

fn texts(fx: &Fixture, sid: &str) -> Vec<String> {
    fx.hub
        .read_loro_session_history_entries(&fx.ws, sid)
        .expect("turns")
        .iter()
        .map(|turn| turn["items"][0]["text"].as_str().unwrap().to_owned())
        .collect()
}

fn meta(fx: &Fixture, sid: &str) -> Value {
    let meta = fx.hub.read_session_meta_fields_map(&fx.ws, sid);
    Value::Object(meta.expect("read").expect("meta"))
}

fn send(fx: &Fixture, sid: &str, turn: &str, status: &str) {
    fx.hub
        .mutate_loro_session_doc(
            &fx.ws,
            sid,
            false,
            &LoroSessionDocMutation::AppendUserTurn {
                turn_id: turn.to_owned(),
                user_id: "user-local".to_owned(),
                author: None,
                status: status.to_owned(),
                text: turn.to_owned(),
                items: None,
                input_config: json!({ "prompt": turn }),
                timestamp: "2026-01-01T00:00:00.000Z".to_owned(),
            },
        )
        .expect("send");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_conversation_is_imported_once_follows_its_source_and_can_be_continued() {
    let fx = Fixture::new();
    agent_holds(&fx, "one", "2026-05-01T00:00:00Z");

    let listed = request(&fx, "sync-history", json!({})).await.expect("list");
    assert_eq!(listed["listed"], 1);
    assert_eq!(
        listed["sessions"][0],
        json!({ "acpSessionId": SOURCE, "title": "Fix the parser",
                "status": "available", "updatedAt": "2026-05-01T00:00:00Z" })
    );

    assert_eq!(import(&fx).await, "imported");
    let project = fx
        .hub
        .read_local_project_entry(&fx.ws, MID, &fx.project_id)
        .expect("read")
        .expect("project");
    let item = &project["history"]["custom:ok"]["sessions"][SOURCE];
    assert_eq!(item["status"], "imported");
    let sid = item["importedSessionId"].as_str().unwrap().to_owned();
    assert_eq!(meta(&fx, &sid)["agentConfigId"], "cfg-fork");
    assert_eq!(texts(&fx, &sid), ["one", "re: one"]);

    // Nothing new, then a new answer at the source.
    assert_eq!(import(&fx).await, "skipped");
    agent_holds(&fx, "one two", "2026-05-02T00:00:00Z");
    assert_eq!(import(&fx).await, "refreshed");
    assert_eq!(texts(&fx, &sid), ["one", "re: one", "two", "re: two"]);

    // The source was rewritten: nothing changes until the user picks its version.
    agent_holds(&fx, "changed", "2026-05-03T00:00:00Z");
    assert_eq!(import(&fx).await, "conflicted");
    assert_eq!(texts(&fx, &sid).len(), 4);
    assert_eq!(
        meta(&fx, &sid)["externalHistory"]["conflictReason"],
        "prefix_mismatch"
    );
    agent_holds(&fx, "changed again more", "2026-05-04T00:00:00Z");
    let ids = json!({ "sessionId": sid, "acpSessionId": SOURCE });
    let resolved = request(&fx, "resolve-history-conflict", ids.clone())
        .await
        .expect("resolve");
    assert_eq!(resolved["status"], "resolved");
    assert_eq!(resolved["catalog"]["sessions"][0]["status"], "imported");
    assert_eq!(texts(&fx, &sid)[0], "changed");
    assert_eq!(texts(&fx, &sid).len(), 6);
    assert_eq!(meta(&fx, &sid)["externalHistory"]["status"], "synced");

    // A new message continues the agent's own conversation.
    send(&fx, &sid, "u-new", "pending");
    let error = request(&fx, "resolve-history-conflict", ids)
        .await
        .expect_err("busy");
    assert!(error.message().contains("pending local turn"), "{error:?}");
    fx.runtime.notify_data_plane_room_changed(
        &fx.ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
    );
    fx.wait_until("the agent to be prompted", || {
        !fx.acp.prompts.lock().expect("prompts").is_empty()
    })
    .await;
    assert_eq!(fx.acp.prompts.lock().expect("prompts")[0].0, SOURCE);

    // Lody's own turns are never overwritten by the source.
    agent_holds(&fx, "changed again more other", "2026-05-05T00:00:00Z");
    assert_eq!(import(&fx).await, "conflicted");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_provider_with_its_own_account_never_lists_the_default_accounts_conversations() {
    let fx = Fixture::new();
    agent_holds(&fx, "private", "2026-05-01T00:00:00Z");
    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{MID}", fx.ws.0),
    };
    let config = json!({
        "id": "cfg-other", "machineId": MID, "name": "Other account",
        "cliType": "custom", "agentType": "ok", "env": {},
        "accountProfile": { "mode": "oauth", "profileId": "other" },
    });
    fx.hub
        .flock_put_batch(&fx.ws, &room, &[(&["agentConfig", "cfg-other"], &config)])
        .expect("seed agent config");
    let provider = json!({ "cliType": "custom", "agentType": "ok", "agentConfigId": "cfg-other" });
    let error = request(&fx, "sync-history", json!({ "provider": provider }))
        .await
        .expect_err("refused");
    assert!(error.message().contains("its own account"), "{error:?}");
}
