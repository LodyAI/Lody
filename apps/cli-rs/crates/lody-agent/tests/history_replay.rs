//! Lists and replays stored conversations through a synthetic ACP agent process.

use lody_agent::StdioAcpLauncher;
use lody_ports::{AcpLauncherPort, AcpProtocolVersion, AcpSpawnSpec, AgentHistoryListQuery};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../runtime/tests/fixtures/history_import")
}

fn load(name: &str) -> Value {
    serde_json::from_slice(&std::fs::read(fixtures().join(name)).unwrap()).unwrap()
}

/// Runs the synthetic agent on `fixture` as `adapter_id`.
#[allow(clippy::disallowed_methods)] // the fake agent needs PATH to find node
fn spec(dir: &Path, adapter_id: &str, fixture: &Value) -> AcpSpawnSpec {
    let file = dir.join("fixture.json");
    std::fs::write(&file, fixture.to_string()).unwrap();
    AcpSpawnSpec {
        adapter_id: adapter_id.to_owned(),
        command: PathBuf::from("node"),
        args: vec![
            fixtures()
                .join("fake-agent.mjs")
                .to_string_lossy()
                .into_owned(),
            file.to_string_lossy().into_owned(),
        ],
        cwd: dir.to_path_buf(),
        env: BTreeMap::from([("PATH".to_owned(), std::env::var("PATH").unwrap())]),
        mcp_mounts: Vec::new(),
        resume_session_id: None,
        session_config: None,
    }
}

#[test]
fn replays_every_stored_update_over_both_protocol_versions() {
    let launcher = StdioAcpLauncher::default();
    for (name, adapter_id, version, opens) in [
        (
            "claude-v2.json",
            "builtin:claude",
            AcpProtocolVersion::V2,
            true,
        ),
        (
            "codex-v2.json",
            "builtin:codex",
            AcpProtocolVersion::V2,
            true,
        ),
        (
            "claude-v1.json",
            "builtin:claude",
            AcpProtocolVersion::V1,
            true,
        ),
        (
            "codex-v1.json",
            "builtin:codex",
            AcpProtocolVersion::V1,
            false,
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let fixture = load(name);
        let replay = launcher
            .read_history_session(
                &spec(dir.path(), adapter_id, &fixture),
                fixture["acpSessionId"].as_str().unwrap(),
            )
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        assert_eq!(replay.protocol_version, version, "{name}");
        assert_eq!(Value::Array(replay.updates), fixture["updates"], "{name}");
        assert_eq!(replay.config_options.is_some(), opens, "{name}");
    }
}

#[test]
fn listing_follows_pages_and_keeps_required_conversations_past_the_limit() {
    let launcher = StdioAcpLauncher::default();
    let dir = tempfile::tempdir().unwrap();
    let mut fixture = load("claude-v2.json");
    let item = |id: &str| json!({ "sessionId": id, "cwd": "/w", "title": null });
    fixture["list"] = json!({
        "first": { "sessions": [item("a"), item("b")], "nextCursor": "p2" },
        "p2": { "sessions": [item("c")], "nextCursor": "p3" },
        "p3": { "sessions": [item("d"), item("e")] },
    });
    let spec = spec(dir.path(), "builtin:claude", &fixture);
    let list = |max_sessions, required: &[&str]| -> Vec<String> {
        launcher
            .list_history_sessions(
                &spec,
                &AgentHistoryListQuery {
                    max_sessions,
                    required_session_ids: required.iter().map(|id| (*id).to_owned()).collect(),
                },
            )
            .unwrap()
            .into_iter()
            .map(|session| session.session_id)
            .collect()
    };
    assert_eq!(list(None, &[]), ["a", "b", "c", "d", "e"]);
    assert_eq!(list(Some(2), &[]), ["a", "b"]);
    assert_eq!(list(Some(2), &["d"]), ["a", "b", "d"]);
}

#[test]
fn agents_that_cannot_list_or_replay_are_refused() {
    let launcher = StdioAcpLauncher::default();
    let dir = tempfile::tempdir().unwrap();
    let mut fixture = load("claude-v1.json");
    fixture["initialize"]["agentCapabilities"] = json!({});
    let spec = spec(dir.path(), "builtin:claude", &fixture);
    let list = launcher.list_history_sessions(&spec, &AgentHistoryListQuery::default());
    assert!(
        list.unwrap_err()
            .to_string()
            .contains("sessionCapabilities.list")
    );
    let read = launcher.read_history_session(&spec, "s");
    assert!(read.unwrap_err().to_string().contains("loadSession"));
}

#[test]
fn an_agent_that_exits_at_startup_fails_without_waiting() {
    let dir = tempfile::tempdir().unwrap();
    let mut spec = spec(dir.path(), "builtin:claude", &json!({}));
    spec.args = vec!["-e".to_owned(), "process.exit(3)".to_owned()];
    let error = StdioAcpLauncher::default()
        .list_history_sessions(&spec, &AgentHistoryListQuery::default())
        .unwrap_err();
    assert!(!error.to_string().is_empty());
}
