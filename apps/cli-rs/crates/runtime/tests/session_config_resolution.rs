#[path = "../src/session_config_resolution.rs"]
mod session_config_resolution;

use lody_ports::{AgentConfigRecord, ErrorCode};
use serde_json::{Value, json};
use session_config_resolution::{
    legacy_meta_agent_configs, machine_flock_agent_configs, resolve_loro_session_config,
};
use std::collections::BTreeMap;

fn config(id: &str, cli_type: &str, agent_type: &str) -> AgentConfigRecord {
    AgentConfigRecord {
        id: id.to_string(),
        cli_type: cli_type.to_string(),
        agent_type: agent_type.to_string(),
        name: format!("{agent_type} config"),
        env: BTreeMap::from([("TEST_SECRET".to_string(), "kept".to_string())]),
        custom_acp: None,
        runtime_overrides: None,
    }
}

fn exported_row(key: &[&str], value: Value) -> (String, Value) {
    (
        serde_json::to_string(key).expect("serialized key"),
        json!({ "c": "1,0,peer", "d": value }),
    )
}

#[test]
fn legacy_session_without_config_id_resolves_only_one_same_type_config() {
    let expected = config("cfg-codex", "builtin", "codex");
    let result =
        resolve_loro_session_config(None, "builtin", "codex", std::slice::from_ref(&expected))
            .expect("one same-type config resolves");

    assert_eq!(result, expected);
    assert_eq!(
        result.env.get("TEST_SECRET").map(String::as_str),
        Some("kept")
    );
}

#[test]
fn legacy_session_without_matching_config_fails_explicitly() {
    let error = resolve_loro_session_config(None, "builtin", "codex", &[])
        .expect_err("missing same-type config must fail");

    assert_eq!(error.code(), ErrorCode::NotFound);
    assert!(error.message().contains("no machine agent configuration"));
}

#[test]
fn legacy_session_with_multiple_same_type_configs_fails_as_ambiguous() {
    let configs = [
        config("cfg-codex-a", "builtin", "codex"),
        config("cfg-codex-b", "builtin", "codex"),
        config("cfg-claude", "builtin", "claude"),
    ];
    let error = resolve_loro_session_config(None, "builtin", "codex", &configs)
        .expect_err("multiple same-type configs must not be guessed");

    assert_eq!(error.code(), ErrorCode::Conflict);
    assert!(
        error
            .message()
            .contains("multiple machine agent configurations")
    );
}

#[test]
fn specified_config_with_mismatched_provider_type_is_rejected() {
    let error = resolve_loro_session_config(
        Some("cfg-claude"),
        "builtin",
        "codex",
        &[config("cfg-claude", "builtin", "claude")],
    )
    .expect_err("mismatched provider type must fail");

    assert_eq!(error.code(), ErrorCode::InvalidInput);
    assert!(error.message().contains("session requires builtin/codex"));
}

#[test]
fn specified_deleted_or_unmigrated_config_fails_without_fallback() {
    let error = resolve_loro_session_config(
        Some("cfg-deleted"),
        "builtin",
        "codex",
        &[config("cfg-other", "builtin", "codex")],
    )
    .expect_err("missing explicit config must not fall back to another config");

    assert_eq!(error.code(), ErrorCode::NotFound);
    assert!(
        error
            .message()
            .contains("deleted or its migration is incomplete")
    );
}

#[test]
fn explicit_matching_config_is_parsed_and_keeps_its_environment() {
    let expected = config("cfg-codex", "builtin", "codex");
    let result = resolve_loro_session_config(
        Some("cfg-codex"),
        "builtin",
        "codex",
        std::slice::from_ref(&expected),
    )
    .expect("matching config resolves");

    assert_eq!(result, expected);
    assert_eq!(
        result.env.get("TEST_SECRET").map(String::as_str),
        Some("kept")
    );
}

#[test]
fn config_exports_merge_legacy_rows_and_prefer_machine_flock_by_id() {
    let legacy = json!({
        "entries": {
            (exported_row(&["e", "agent-cfg-1"], json!(true)).0): exported_row(&["e", "agent-cfg-1"], json!(true)).1,
            (exported_row(&["m", "agent-cfg-1"], json!({
                "id": "cfg-1",
                "machineId": "machine-1",
                "name": "Legacy",
                "cliType": "builtin",
                "agentType": "codex",
                "env": { "SOURCE": "legacy" }
            })).0): exported_row(&["m", "agent-cfg-1"], json!({
                "id": "cfg-1",
                "machineId": "machine-1",
                "name": "Legacy",
                "cliType": "builtin",
                "agentType": "codex",
                "env": { "SOURCE": "legacy" }
            })).1,
            (exported_row(&["e", "agent-deleted"], json!(false)).0): exported_row(&["e", "agent-deleted"], json!(false)).1,
            (exported_row(&["m", "agent-deleted"], json!({
                "id": "deleted",
                "machineId": "machine-1",
                "name": "Deleted",
                "cliType": "builtin",
                "agentType": "codex"
            })).0): exported_row(&["m", "agent-deleted"], json!({
                "id": "deleted",
                "machineId": "machine-1",
                "name": "Deleted",
                "cliType": "builtin",
                "agentType": "codex"
            })).1
        }
    });
    let machine = json!({
        "entries": {
            (exported_row(&["agentConfig", "cfg-1"], json!({
                "id": "cfg-1",
                "machineId": "machine-1",
                "name": "Current",
                "cliType": "builtin",
                "agentType": "codex",
                "env": { "SOURCE": "machine-flock" }
            })).0): exported_row(&["agentConfig", "cfg-1"], json!({
                "id": "cfg-1",
                "machineId": "machine-1",
                "name": "Current",
                "cliType": "builtin",
                "agentType": "codex",
                "env": { "SOURCE": "machine-flock" }
            })).1
        }
    });

    let mut configs = legacy_meta_agent_configs(&legacy).expect("legacy metadata parses");
    configs.extend(machine_flock_agent_configs(&machine).expect("machine Flock parses"));

    assert_eq!(configs.len(), 1);
    assert_eq!(configs["cfg-1"]["name"], "Current");
    assert_eq!(configs["cfg-1"]["env"]["SOURCE"], "machine-flock");
}
