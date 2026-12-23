//! Compares the importer with what the TypeScript engine makes of the same conversations.
//! `apps/cli/tests/history-import-goldens.test.ts` records and checks that side.

use chrono::{DateTime, Utc};
use lody_ports::{
    AcpEventSink, AcpLauncherPort, AcpProtocolVersion, AcpSessionPort, AcpSpawnSpec,
    AgentHistoryListQuery, AgentHistoryReplay, AgentHistorySession, PortError, PortResult,
};
use lody_runtime::history_import::{
    HASH_VERSION, HistoryProvider, list_project_history, materialize_replay,
};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;

fn check(name: &str) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/history_import")
        .join(name);
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let replay = AgentHistoryReplay {
        protocol_version: if fixture["protocol"] == 2 {
            AcpProtocolVersion::V2
        } else {
            AcpProtocolVersion::V1
        },
        updates: fixture["updates"].as_array().unwrap().clone(),
        config_options: (!fixture["expected"]["runtimeConfig"].is_null()).then(|| {
            fixture["readResult"]["configOptions"]
                .as_array()
                .cloned()
                .unwrap_or_default()
        }),
    };
    let imported = materialize_replay(
        &replay,
        &HistoryProvider {
            cli_type: text(&fixture["provider"]["cliType"]),
            agent_type: text(&fixture["provider"]["agentType"]),
        },
        fixture["acpSessionId"].as_str().unwrap(),
        "user-1",
        "2026-05-02T03:04:05.678Z".parse::<DateTime<Utc>>().unwrap(),
    );
    let expected = &fixture["expected"];
    let turns = expected["history"].as_array().unwrap();
    for (index, turn) in imported.turns.iter().enumerate() {
        for (at, item) in turn["items"].as_array().unwrap().iter().enumerate() {
            assert_eq!(
                item, &turns[index]["items"][at],
                "{name}: turn {index}, item {at}"
            );
        }
        assert_eq!(turn, &turns[index], "{name}: turn {index}");
    }
    assert_eq!(imported.turns.len(), turns.len(), "{name}");
    assert_eq!(
        json!(imported.turn_hashes),
        expected["turnHashes"],
        "{name}"
    );
    assert_eq!(
        json!(imported.replay_digest),
        expected["replayDigest"],
        "{name}"
    );
    assert_eq!(json!(imported.incomplete), expected["incomplete"], "{name}");
    assert_eq!(json!(HASH_VERSION), expected["hashVersion"], "{name}");
    assert_eq!(
        json!(imported.runtime_config),
        expected["runtimeConfig"],
        "{name}"
    );
}

macro_rules! same_as_typescript {
    ($($test:ident: $file:literal,)*) => {
        $(#[test]
        fn $test() {
            check($file);
        })*
    };
}

same_as_typescript! {
    claude_code_over_protocol_v1: "claude-v1.json",
    claude_code_over_protocol_v2: "claude-v2.json",
    codex_over_protocol_v1: "codex-v1.json",
    codex_over_protocol_v2: "codex-v2.json",
    unusual_updates_over_protocol_v1: "edge-v1.json",
    unusual_updates_over_protocol_v2: "edge-v2.json",
}

/// Holds one conversation started in each directory, named after it.
struct AgentStore;

impl AcpLauncherPort for AgentStore {
    fn max_concurrent_starts(&self) -> usize {
        1
    }
    fn launch_session(
        &self,
        _spec: &AcpSpawnSpec,
        _sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Err(PortError::capability_unavailable("test"))
    }
    fn list_history_sessions(
        &self,
        spec: &AcpSpawnSpec,
        _query: &AgentHistoryListQuery,
    ) -> PortResult<Vec<AgentHistorySession>> {
        let named = |id: String| AgentHistorySession {
            session_id: id,
            title: None,
            updated_at: None,
        };
        let directory = spec.cwd.file_name().unwrap().to_string_lossy().into_owned();
        Ok(vec![named(directory), named("shared".to_owned())])
    }
}

#[cfg(unix)]
#[test]
fn a_linked_project_lists_conversations_started_under_either_path() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    std::fs::create_dir(base.join("real")).unwrap();
    std::os::unix::fs::symlink(base.join("real"), base.join("link")).unwrap();
    let provider = HistoryProvider {
        cli_type: "builtin".to_owned(),
        agent_type: "claude".to_owned(),
    };
    let spec = AcpSpawnSpec {
        adapter_id: provider.key(),
        command: "agent".into(),
        args: Vec::new(),
        cwd: base.clone(),
        env: std::collections::BTreeMap::new(),
        mcp_mounts: Vec::new(),
        resume_session_id: None,
        session_config: None,
    };
    let list = |root: &str| -> Vec<String> {
        list_project_history(&AgentStore, &spec, &base.join(root), &provider, &[])
            .unwrap()
            .into_iter()
            .map(|session| session.session_id)
            .collect()
    };
    assert_eq!(list("link"), ["link", "shared", "real"]);
    assert_eq!(list("real"), ["real", "shared"]);
}
