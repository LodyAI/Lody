//! Mobile RPCs shared by the chat and parity journeys.
use lody_mobile_projection::session_input::host_queue;
use lody_mobile_uniffi::MobileLodyClient;
use serde_json::{Value, json};

pub fn call(client: &MobileLodyClient, method: &str, params: Value) -> Result<Value, String> {
    client
        .runtime_call(method.into(), params.to_string())
        .map(|raw| serde_json::from_str(&raw).expect("reply json"))
        .map_err(|e| format!("{e:?}"))
}

pub fn must(client: &MobileLodyClient, method: &str, params: Value) -> Value {
    call(client, method, params).unwrap_or_else(|e| panic!("{method} failed: {e}"))
}

pub fn command(client: &MobileLodyClient, cmd: Value) -> Result<Value, String> {
    let raw = client
        .execute_json(json!({ "schemaVersion": 1, "command": cmd }).to_string())
        .map_err(|e| format!("{e:?}"))?;
    Ok(serde_json::from_str::<Value>(&raw).expect("command reply")["reply"]["data"].clone())
}

/// The raw session document and Meta fields exactly as persisted in the Repo.
pub fn session_raw(client: &MobileLodyClient, ws: &str, sid: &str) -> Value {
    command(
        client,
        json!({ "domain": "session", "action": "get", "workspace_id": ws,
                "session_id": sid, "payload": {} }),
    )
    .unwrap_or_else(|e| panic!("session get {sid}: {e}"))
}

/// A prepared reply freezes the request. Only the second call can dispatch it.
pub fn send_turn(client: &MobileLodyClient, mut params: Value) -> Result<Value, String> {
    let prepared = call(client, "sendTurn", params.clone())?;
    if prepared["state"] != "prepared" {
        return Ok(prepared);
    }
    assert_eq!(prepared["id"], params["id"]);
    for key in ["ownedRequest", "ownedRevision"] {
        assert!(prepared[key].is_string());
        params[key] = prepared[key].clone();
    }
    let sent = call(client, "sendTurn", params)?;
    assert_ne!(sent["state"], "prepared");
    Ok(sent)
}

/// Read the saved input, never the request echoed by the sender.
pub fn saved_config(raw: &Value, id: &str) -> Option<Value> {
    let doc = &raw["doc"];
    if let Some(row) = doc["history"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["role"] == "user" && row["id"] == id)
    {
        return row.get("inputConfig").cloned();
    }
    host_queue(doc)
        .chain(doc["mq"].as_array().into_iter().flatten().cloned())
        .find(|row| row["userTurnId"] == id)
        .and_then(|row| row.get("acpSessionConfig").cloned())
}
