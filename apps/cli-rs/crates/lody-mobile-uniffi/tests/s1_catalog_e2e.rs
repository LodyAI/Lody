use async_trait::async_trait;
use lody_client::{
    ClientE2eeEngine, ClientHostBridge, ClientStartConfig, LodyClientPort, LodyClientRuntime,
    PlaintextStubE2eeEngine, RuntimeEventEnvelope,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{Catalog, CatalogDeltaEvent, CatalogDeltaTable, CatalogRun};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEventKindV2, MobileClientEventV2,
    MobileEventListenerV2, MobileExternalDocUpdate, MobileProductionConfig,
    open_mobile_lody_client_production,
};
use lody_ports::{
    ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind,
    PortResult, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::ClientOptions;
use loro_repo_client::loro_repo_types::{
    ClientRequest, EncryptionPolicy, FlockKey, FlockOp, RoomKey, WireValue,
};
use loro_repo_engine::{ContentProtector, LodyKeyringProtector, OpenDirOptions, RepoEngine};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

struct StaticAuthBridge {
    token: Option<String>,
}

impl MobileAuthBridge for StaticAuthBridge {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(self.token.clone())
    }
}

struct StubHostBridge;

#[async_trait]
impl ClientHostBridge for StubHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }
}

#[derive(Default)]
struct CapturingListenerV2 {
    events: Mutex<Vec<MobileClientEventV2>>,
    notify: Condvar,
}

impl CapturingListenerV2 {
    fn wait_for_envelopes<F>(
        &self,
        timeout: Duration,
        mut predicate: F,
    ) -> Vec<RuntimeEventEnvelope>
    where
        F: FnMut(&[RuntimeEventEnvelope]) -> bool,
    {
        let mut guard = self.events.lock().expect("events lock");
        loop {
            let envs: Vec<RuntimeEventEnvelope> = guard
                .iter()
                .filter_map(|ev| match &ev.kind {
                    MobileClientEventKindV2::Runtime { event_json } => {
                        serde_json::from_str::<RuntimeEventEnvelope>(event_json).ok()
                    }
                    _ => None,
                })
                .collect();
            if predicate(&envs) {
                return envs;
            }
            let (next_guard, wait_res) = self
                .notify
                .wait_timeout(guard, timeout)
                .expect("wait_timeout lock");
            guard = next_guard;
            if wait_res.timed_out() {
                let envs_after: Vec<RuntimeEventEnvelope> = guard
                    .iter()
                    .filter_map(|ev| match &ev.kind {
                        MobileClientEventKindV2::Runtime { event_json } => {
                            serde_json::from_str::<RuntimeEventEnvelope>(event_json).ok()
                        }
                        _ => None,
                    })
                    .collect();
                assert!(
                    predicate(&envs_after),
                    "timed out waiting for expected runtime envelopes; captured: {envs_after:#?}"
                );
                return envs_after;
            }
        }
    }
}

impl MobileEventListenerV2 for CapturingListenerV2 {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        self.events.lock().expect("events lock").push(event);
        self.notify.notify_all();
    }

    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

struct ListenerAdapter(Arc<CapturingListenerV2>);

impl MobileEventListenerV2 for ListenerAdapter {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        self.0.on_client_event_v2(event);
    }

    fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
        self.0.on_external_doc_update(update);
    }
}

/// Exact mirror of Swift `CatalogDelta.swift` + `CatalogRows.swift` + `CatalogSnapshot.swift`
/// validating that every frame sequence emitted over `ClientEventKind::Runtime` decodes strictly.
#[derive(Default)]
struct SwiftCatalogVerifier {
    revision: u64,
    projects: Vec<String>,
    sessions: Vec<String>,
    metadata: Vec<String>,
    pending_deltas: Vec<CatalogDeltaEvent>,
}

impl SwiftCatalogVerifier {
    fn apply_envelope(&mut self, env: &RuntimeEventEnvelope) -> Option<u64> {
        match env.method.as_str() {
            "catalogDelta" => {
                let delta: CatalogDeltaEvent =
                    serde_json::from_value(env.payload.clone()).expect("decode CatalogDeltaEvent");
                for run in &delta.runs {
                    if let CatalogRun::Insert { rows } = run {
                        assert!(
                            !rows.is_empty(),
                            "CatalogDelta.swift:43 forbids empty insert runs! delta={delta:?}"
                        );
                    }
                }
                self.pending_deltas.push(delta);
                None
            }
            "synced" => {
                let synced_rev = env.payload["revision"]
                    .as_u64()
                    .expect("synced.revision must be u64");
                if !self.pending_deltas.is_empty() {
                    let deltas = std::mem::take(&mut self.pending_deltas);
                    self.apply_deltas(&deltas, synced_rev);
                }
                assert_eq!(self.revision, synced_rev, "revision must equal synced");
                Some(synced_rev)
            }
            _ => None,
        }
    }

    fn apply_deltas(&mut self, deltas: &[CatalogDeltaEvent], synced_rev: u64) {
        assert!(!deltas.is_empty());
        let first = &deltas[0];
        let rev = first.revision;
        assert_eq!(rev, synced_rev);
        let reset = first.base_revision == 0;
        if !reset {
            assert_eq!(
                first.base_revision, self.revision,
                "non-reset delta baseRevision must match prior revision"
            );
        }
        assert!(rev > self.revision, "revision must advance strictly");
        assert_eq!(deltas.len(), first.total, "missing catalogDelta frame");

        let mut by_table: BTreeMap<CatalogDeltaTable, Vec<CatalogDeltaEvent>> = BTreeMap::new();
        for (idx, d) in deltas.iter().enumerate() {
            assert_eq!(d.index, idx, "out-of-order catalogDelta frame index");
            assert_eq!(d.total, first.total);
            assert_eq!(d.revision, rev);
            assert_eq!(d.base_revision, first.base_revision);
            by_table.entry(d.table).or_default().push(d.clone());
        }

        if reset {
            assert_eq!(by_table.len(), 3, "reset batch must cover all 3 tables");
            self.projects.clear();
            self.sessions.clear();
            self.metadata.clear();
        }

        for (table, frames) in by_table {
            let old = match table {
                CatalogDeltaTable::Projects => &self.projects,
                CatalogDeltaTable::Sessions => &self.sessions,
                CatalogDeltaTable::Metadata => &self.metadata,
            };
            let mut next = Vec::new();
            for frame in frames {
                for run in frame.runs {
                    match run {
                        CatalogRun::Copy { source, count } => {
                            assert!(
                                source + count <= old.len(),
                                "copy run out of bounds: {source}..{} > {}",
                                source + count,
                                old.len()
                            );
                            next.extend(old[source..source + count].iter().cloned());
                        }
                        CatalogRun::Insert { rows } => {
                            assert!(!rows.is_empty());
                            next.extend(rows);
                        }
                    }
                }
            }
            match table {
                CatalogDeltaTable::Projects => self.projects = next,
                CatalogDeltaTable::Sessions => self.sessions = next,
                CatalogDeltaTable::Metadata => self.metadata = next,
            }
        }
        self.revision = rev;
    }

    fn decode_catalog(&self) -> Catalog {
        let joined_meta = self.metadata.join("");
        let mut meta_val: Value =
            serde_json::from_str(&joined_meta).expect("metadata fragments join into valid JSON");
        let projects_val: Vec<Value> = self
            .projects
            .iter()
            .map(|r| serde_json::from_str(r).expect("project row valid JSON"))
            .collect();
        let sessions_val: Vec<Value> = self
            .sessions
            .iter()
            .map(|r| serde_json::from_str(r).expect("session row valid JSON"))
            .collect();
        meta_val["projects"] = Value::Array(projects_val);
        meta_val["sessions"] = Value::Array(sessions_val);
        serde_json::from_value(meta_val).expect("reconstructed Catalog decodes cleanly")
    }
}

fn wire_val(v: Value) -> WireValue {
    serde_json::from_value(v).expect("WireValue from json")
}

fn flock_put(parts: &[Value], value: Value) -> FlockOp {
    let key: FlockKey = parts.iter().cloned().map(wire_val).collect();
    FlockOp::Put {
        key,
        value: wire_val(value),
    }
}

fn call_runtime(
    client: &lody_mobile_uniffi::MobileLodyClient,
    method: &str,
    params: Value,
) -> Value {
    let raw = client
        .runtime_call(method.to_string(), params.to_string())
        .unwrap_or_else(|err| panic!("runtime_call {method} failed: {err:?}"));
    serde_json::from_str(&raw).expect("parse runtime_call json result")
}

fn create_room(engine: &RepoEngine, ws_id: &str, room: RoomKey) {
    engine
        .execute(ClientRequest::CreateRoom {
            namespace: ws_id.to_string(),
            room,
            encryption: EncryptionPolicy::Plaintext,
            root_containers: BTreeMap::new(),
            doc_schema: None,
        })
        .expect("create room");
}

fn seed_flocks(engine: &RepoEngine, ws_id: &str) {
    create_room(engine, ws_id, RoomKey::meta());
    create_room(
        engine,
        ws_id,
        RoomKey::flock(format!("{ws_id}:wf:workspace")),
    );
    create_room(engine, ws_id, RoomKey::flock(format!("{ws_id}:mf:m-mac")));

    engine
        .execute(ClientRequest::FlockBatch {
            namespace: ws_id.to_string(),
            room: RoomKey::meta(),
            ops: vec![
                flock_put(&[json!("e"), json!("machine-m-mac")], json!(true)),
                flock_put(
                    &[json!("m"), json!("machine-m-mac"), json!("name")],
                    json!("Mac Studio"),
                ),
                flock_put(
                    &[json!("m"), json!("machine-m-mac"), json!("os")],
                    json!("darwin"),
                ),
                flock_put(
                    &[json!("m"), json!("machine-m-mac"), json!("ownerUserId")],
                    json!("user-s1"),
                ),
                flock_put(
                    &[
                        json!("m"),
                        json!("machine-m-mac"),
                        json!("protocolCapabilities"),
                    ],
                    json!({ "localProjectCreateDirectory": 1, "iosSimulator": 1 }),
                ),
                flock_put(
                    &[json!("m"), json!("machine-m-mac"), json!("localProjects")],
                    json!({
                        "proj-1": {
                            "name": "lody",
                            "rootPath": "/Users/dev/lody",
                            "repoFullName": "LodyAI/Lody"
                        }
                    }),
                ),
                flock_put(&[json!("e"), json!("session-s1")], json!(true)),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("title")],
                    json!("Initial Session"),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("project")],
                    json!({
                        "kind": "local",
                        "localProjectId": "proj-1",
                        "repoFullName": "LodyAI/Lody"
                    }),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("machineId")],
                    json!("m-mac"),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("createdAt")],
                    json!(1_000),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("updatedAt")],
                    json!(1_500),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("lastMessageAt")],
                    json!(2_000),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("lastReadAt")],
                    json!(1_500),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("isPinned")],
                    json!(false),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("isArchived")],
                    json!(false),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("status")],
                    json!({ "type": "idle" }),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("lastModel")],
                    json!({ "modelId": "claude-sonnet-4" }),
                ),
                flock_put(
                    &[json!("m"), json!("session-s1"), json!("pullRequests")],
                    json!([{
                        "url": "https://github.com/LodyAI/Lody/pull/42",
                        "repository": "LodyAI/Lody",
                        "number": 42,
                        "status": "open"
                    }]),
                ),
                flock_put(&[json!("e"), json!("session-s2")], json!(true)),
                flock_put(
                    &[json!("m"), json!("session-s2"), json!("parentSessionId")],
                    json!("s1"),
                ),
                flock_put(
                    &[json!("m"), json!("session-s2"), json!("title")],
                    json!("Child Tab"),
                ),
                flock_put(
                    &[json!("m"), json!("session-s2"), json!("createdAt")],
                    json!(1_100),
                ),
                flock_put(
                    &[json!("m"), json!("session-s2"), json!("updatedAt")],
                    json!(1_200),
                ),
                flock_put(
                    &[json!("m"), json!("session-s2"), json!("status")],
                    json!({ "type": "idle" }),
                ),
            ],
            precondition: None,
            writer: None,
        })
        .expect("seed meta flock");

    engine
        .execute(ClientRequest::FlockBatch {
            namespace: ws_id.to_string(),
            room: RoomKey::flock(format!("{ws_id}:wf:workspace")),
            ops: vec![
                flock_put(
                    &[json!("pinSection"), json!("sec-1")],
                    json!({ "id": "sec-1", "name": "Work", "orderKey": "a0" }),
                ),
                flock_put(
                    &[json!("project"), json!("grp-1")],
                    json!({
                        "v": 1,
                        "id": "grp-1",
                        "name": "Lody Repo",
                        "ownerUserId": "user-s1",
                        "members": [{
                            "id": "mem-1",
                            "source": {
                                "kind": "local",
                                "machineId": "m-mac",
                                "localProjectId": "proj-1"
                            },
                            "placement": {
                                "kind": "root",
                                "dir": "/Users/dev/lody"
                            }
                        }]
                    }),
                ),
                flock_put(
                    &[json!("mcpServer"), json!("mcp-gh")],
                    json!({
                        "id": "mcp-gh",
                        "name": "GitHub",
                        "transport": "stdio",
                        "enabledByDefault": true
                    }),
                ),
                flock_put(
                    &[json!("agentRole"), json!("role-1")],
                    json!({
                        "v": 2,
                        "id": "role-1",
                        "ownerUserId": "user-s1",
                        "name": "Reviewer",
                        "description": "Code reviewer",
                        "promptPrefix": "Review carefully.",
                        "visibility": "workspace",
                        "revision": 1,
                        "createdAt": 1000,
                        "updatedAt": 1000,
                        "targets": [{
                            "machineId": "m-mac",
                            "agentConfigId": "cfg-claude"
                        }]
                    }),
                ),
            ],
            precondition: None,
            writer: None,
        })
        .expect("seed workspace flock");

    engine
        .execute(ClientRequest::FlockBatch {
            namespace: ws_id.to_string(),
            room: RoomKey::flock(format!("{ws_id}:mf:m-mac")),
            ops: vec![
                flock_put(
                    &[json!("localProject"), json!("proj-1")],
                    json!({
                        "id": "proj-1",
                        "name": "lody",
                        "rootPath": "/Users/dev/lody",
                        "repositories": [{ "repoFullName": "LodyAI/Lody" }]
                    }),
                ),
                flock_put(
                    &[json!("agentConfig"), json!("cfg-claude")],
                    json!({
                        "id": "cfg-claude",
                        "machineId": "m-mac",
                        "name": "Claude Code",
                        "cliType": "builtin",
                        "agentType": "claude"
                    }),
                ),
                flock_put(
                    &[json!("acpCapability"), json!("cfg-claude")],
                    json!({
                        "cliType": "builtin",
                        "agentType": "claude",
                        "fetchedAt": 1000,
                        "configOptions": [{
                            "type": "select",
                            "id": "model",
                            "name": "Model",
                            "category": "model",
                            "options": [{ "id": "claude-sonnet-4", "name": "Claude Sonnet 4" }],
                            "currentValue": "claude-sonnet-4"
                        }]
                    }),
                ),
            ],
            precondition: None,
            writer: None,
        })
        .expect("seed machine flock");
}

fn seed_repo_dir(repo_dir: &Path, ws_id: &str) {
    std::fs::create_dir_all(repo_dir).expect("create repo dir");
    let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
    let engine = RepoEngine::open_dir_with(
        repo_dir,
        OpenDirOptions {
            lock_directory: true,
            protector: Some(protector),
            default_streams_url: None,
        },
    )
    .expect("open seed RepoEngine");
    seed_flocks(&engine, ws_id);
}

#[test]
fn real_repo_engine_s1_catalog_projection_mutations_and_fail_closed_contract() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let ws_id = "ws-s1-e2e";
    seed_repo_dir(&dir.path().join("repo"), ws_id);

    let config = MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: dir.path().to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: true,
        instance_id: "inst-s1-e2e".to_string(),
        control_api_url: "https://control.invalid/api".to_string(),
        auth_issuer_url: "https://auth.invalid".to_string(),
        streams_sync_url: None,
        user_id: Some("user-s1".to_string()),
    };
    let client = open_mobile_lody_client_production(config).expect("open production client");
    let listener = Arc::new(CapturingListenerV2::default());
    client
        .start_v2(
            Box::new(StaticAuthBridge { token: None }),
            None,
            None,
            Box::new(ListenerAdapter(Arc::clone(&listener))),
        )
        .expect("start_v2");

    client
        .verify_plaintext_workspace(ws_id.to_string())
        .expect("pin plaintext workspace");

    let hello = call_runtime(
        &client,
        "hello",
        json!({ "protocol": 1, "gen": 7, "workspaceId": ws_id }),
    );
    assert_eq!(
        hello["supportedMethods"],
        json!(lody_mobile_projection::supported_methods())
    );

    let mut verifier = SwiftCatalogVerifier::default();
    let mut processed = 0usize;

    let mut sync_catalog_step = |min_synced_count: usize| -> Catalog {
        let envs = listener.wait_for_envelopes(Duration::from_secs(3), |all| {
            all.iter().filter(|e| e.method == "synced").count() >= min_synced_count
        });
        for env in &envs[processed..] {
            assert_eq!(
                env.generation, 7,
                "envelope generation must honor hello gen=7"
            );
            verifier.apply_envelope(env);
        }
        processed = envs.len();
        verifier.decode_catalog()
    };

    // 1. requestCatalog -> 3 catalogDelta frames + synced + machinePresence
    let req_res = call_runtime(&client, "requestCatalog", json!({ "workspaceId": ws_id }));
    assert_eq!(req_res, json!({}));

    let base_synced_count = listener
        .wait_for_envelopes(Duration::from_secs(3), |all| {
            all.iter().any(|e| e.method == "synced")
                && all.iter().any(|e| e.method == "machinePresence")
                && all
                    .iter()
                    .filter(|e| e.method == "catalogDelta" && e.payload["baseRevision"] == 0)
                    .count()
                    >= 3
        })
        .iter()
        .filter(|e| e.method == "synced")
        .count();

    let catalog0 = sync_catalog_step(base_synced_count);
    assert_eq!(catalog0.machine_ids, vec!["m-mac".to_string()]);
    assert!(
        catalog0.projects.iter().any(|p| {
            p.id == "m-mac:local:proj-1" && p.repo_full_name.as_deref() == Some("LodyAI/Lody")
        }),
        "expected merged local+repo project, got {:?}",
        catalog0.projects
    );
    let s1 = catalog0
        .sessions
        .iter()
        .find(|s| s.id == "s1")
        .expect("session s1 in catalog");
    assert_eq!(s1.title, "Initial Session");
    assert!(!s1.pinned);
    assert!(!s1.archived);
    assert_eq!(s1.last_message_at, Some(serde_json::Number::from(2_000)));
    assert_eq!(s1.last_read_at, Some(serde_json::Number::from(1_500)));
    assert_eq!(s1.pull_requests.len(), 1);
    assert_eq!(
        s1.last_model
            .as_ref()
            .and_then(|m| m.as_ref())
            .and_then(|m| m.model_id.as_deref()),
        Some("claude-sonnet-4")
    );
    assert!(
        catalog0
            .pin_sections
            .as_ref()
            .is_some_and(|secs| secs.iter().any(|s| s.id == "sec-1")),
        "expected pinSection sec-1 in metadata"
    );

    // 2. renameSession
    call_runtime(
        &client,
        "renameSession",
        json!({ "workspaceId": ws_id, "sessionId": "s1", "title": "  Updated S1 Title  " }),
    );
    let mut synced_seen = base_synced_count + 1;
    let cat = sync_catalog_step(synced_seen);
    assert_eq!(
        cat.sessions
            .iter()
            .find(|s| s.id == "s1")
            .expect("s1")
            .title,
        "Updated S1 Title"
    );

    // 3. pinSession
    call_runtime(
        &client,
        "pinSession",
        json!({ "workspaceId": ws_id, "sessionId": "s1", "pinned": true }),
    );
    synced_seen += 1;
    let cat = sync_catalog_step(synced_seen);
    assert!(
        cat.sessions
            .iter()
            .find(|s| s.id == "s1")
            .expect("s1")
            .pinned
    );

    // 4. markSessionRead -> lastReadAt == 2500 (>= lastMessageAt 2000)
    call_runtime(
        &client,
        "markSessionRead",
        json!({ "workspaceId": ws_id, "sessionId": "s1", "lastReadAt": 2_500 }),
    );
    synced_seen += 1;
    let cat = sync_catalog_step(synced_seen);
    assert_eq!(
        cat.sessions
            .iter()
            .find(|s| s.id == "s1")
            .expect("s1")
            .last_read_at,
        Some(serde_json::Number::from(2_500))
    );

    // 5. markSessionUnread -> lastReadAt == 1999 (< lastMessageAt 2000)
    call_runtime(
        &client,
        "markSessionUnread",
        json!({ "workspaceId": ws_id, "sessionId": "s1" }),
    );
    synced_seen += 1;
    let cat = sync_catalog_step(synced_seen);
    assert_eq!(
        cat.sessions
            .iter()
            .find(|s| s.id == "s1")
            .expect("s1")
            .last_read_at,
        Some(serde_json::Number::from(1_999))
    );

    // 6. archiveSession -> parent & child both archived
    call_runtime(
        &client,
        "archiveSession",
        json!({ "workspaceId": ws_id, "sessionId": "s1", "archived": true }),
    );
    synced_seen += 1;
    let cat = sync_catalog_step(synced_seen);
    assert!(
        cat.sessions
            .iter()
            .find(|s| s.id == "s1")
            .expect("s1")
            .archived
    );
    assert!(
        cat.sessions
            .iter()
            .find(|s| s.id == "s2")
            .expect("s2")
            .archived
    );

    // 7. restoreSessions (unarchive)
    call_runtime(
        &client,
        "restoreSessions",
        json!({ "workspaceId": ws_id, "ids": ["s1", "s2"] }),
    );
    synced_seen += 1;
    let cat = sync_catalog_step(synced_seen);
    assert!(
        !cat.sessions
            .iter()
            .find(|s| s.id == "s1")
            .expect("s1")
            .archived
    );
    assert!(
        !cat.sessions
            .iter()
            .find(|s| s.id == "s2")
            .expect("s2")
            .archived
    );

    // 8. deleteSession -> removes s1 and child s2
    let del_res = call_runtime(
        &client,
        "deleteSession",
        json!({ "workspaceId": ws_id, "sessionId": "s1", "sessionIds": ["s1", "s2"] }),
    );
    assert_eq!(del_res["sessionIds"], json!(["s1", "s2"]));
    synced_seen += 1;
    let cat = sync_catalog_step(synced_seen);
    assert!(!cat.sessions.iter().any(|s| s.id == "s1"));
    assert!(!cat.sessions.iter().any(|s| s.id == "s2"));

    // 9. restoreSessions (undelete s1)
    call_runtime(
        &client,
        "restoreSessions",
        json!({ "workspaceId": ws_id, "ids": ["s1"] }),
    );
    synced_seen += 1;
    let cat = sync_catalog_step(synced_seen);
    assert!(cat.sessions.iter().any(|s| s.id == "s1"));

    // 10. Read-only S1 catalog & settings projections
    let opts = call_runtime(
        &client,
        "creationOptions",
        json!({ "workspaceId": ws_id, "projectId": "m-mac:local:proj-1", "includeOffline": true }),
    );
    assert_eq!(opts["agents"].as_array().map(Vec::len), Some(1));
    assert_eq!(opts["agents"][0]["id"], json!("cfg-claude"));

    let local_machines = call_runtime(
        &client,
        "localProjects",
        json!({ "workspaceId": ws_id, "action": "machines", "browserId": "b-1" }),
    );
    assert_eq!(local_machines["outcome"], json!("machines"));
    assert_eq!(local_machines["machines"][0]["id"], json!("m-mac"));

    let roots_err = client
        .runtime_call(
            "localProjects".to_string(),
            json!({ "workspaceId": ws_id, "action": "roots", "browserId": "b-1", "machineId": "m-mac" })
                .to_string(),
        )
        .expect_err("localProjects.roots must not fake data without machine RPC");
    assert!(matches!(roots_err, MobileClientError::Failed { .. }));

    let groups = call_runtime(
        &client,
        "projectGroups",
        json!({ "workspaceId": ws_id, "userId": "user-s1" }),
    );
    assert_eq!(groups["groups"][0]["id"], json!("grp-1"));

    let providers = call_runtime(
        &client,
        "agentProviders",
        json!({ "workspaceId": ws_id, "action": "list", "userId": "user-s1" }),
    );
    assert_eq!(providers["machines"][0]["id"], json!("m-mac"));
    assert_eq!(providers["providers"][0]["id"], json!("cfg-claude"));

    let roles = call_runtime(
        &client,
        "agentRoles",
        json!({ "workspaceId": ws_id, "action": "list", "userId": "user-s1" }),
    );
    assert_eq!(roles["roles"][0]["name"], json!("Reviewer"));

    let mcp = call_runtime(&client, "mcpCatalog", json!({ "workspaceId": ws_id }));
    assert_eq!(mcp["synced"], json!(true));
    assert_eq!(mcp["servers"][0]["id"], json!("mcp-gh"));

    // 11. Unsupported non-mobile host methods remain fail-closed with unsupported_method
    for unsupported in [
        "androidEmulatorControl",
        "iosSimulatorControl",
        "decideProposal",
        "inspectProposal",
    ] {
        let err = client
            .runtime_call(unsupported.to_string(), "{}".to_string())
            .expect_err("S5 must fail closed");
        assert!(
            matches!(err, MobileClientError::Failed { ref code, .. } if code == "unsupported_method"),
            "expected unsupported_method for {unsupported}, got {err:?}"
        );
    }

    client.stop().expect("stop client");
}

struct StubAuthAccess;

#[async_trait]
impl AuthAndAccessPort for StubAuthAccess {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("user-s1".to_string())))
    }
}

struct StubStreamsTokens;

#[async_trait]
impl StreamsTokenPort for StubStreamsTokens {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "local test streams disabled",
        ))
    }
}

struct StubControlBackend {
    profile: ServerProfile,
    auth: StubAuthAccess,
    streams: StubStreamsTokens,
}

impl LodyControlBackend for StubControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        &self.auth
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        &self.streams
    }
}

#[test]
fn real_repo_engine_live_machine_presence_and_empty_catalog_deltas() {
    let tokio_rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let dir = tempfile::tempdir().expect("tempdir");
    let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
    let engine = RepoEngine::open_dir_with(
        dir.path(),
        OpenDirOptions {
            lock_directory: true,
            protector: Some(protector),
            default_streams_url: None,
        },
    )
    .expect("open RepoEngine");
    let repo_client = {
        let _guard = tokio_rt.enter();
        engine.connect_in_process(ClientOptions::default())
    };

    let now_ms = 1_765_803_516_000u64;
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(now_ms));
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-live-pres".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };
    let control = Arc::new(StubControlBackend {
        profile: profile.clone(),
        auth: StubAuthAccess,
        streams: StubStreamsTokens,
    });
    let e2ee: Arc<dyn ClientE2eeEngine> = Arc::new(PlaintextStubE2eeEngine::new());
    let ws = WorkspaceId("ws-s1-presence".to_string());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");

    let runtime = Arc::new(LodyClientRuntime::new(
        repo_client,
        control,
        Arc::new(StubHostBridge),
        e2ee,
        clock,
    ));

    let base_data_dir = dir.path().to_path_buf();
    tokio_rt.block_on(async move {
        let mut rx = runtime.subscribe_events().await.expect("subscribe");
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir,
                initial_workspace_id: Some(ws.clone()),
                read_only_offline: true,
            })
            .await
            .expect("start runtime");

        // Request empty catalog -> must emit 3 frames with runs: [] and decode cleanly
        let req = runtime
            .runtime_call(Some(&ws), "requestCatalog", json!({}))
            .await
            .expect("requestCatalog on empty workspace");
        assert_eq!(req, json!({}));

        // Push ephemeral presence directly via RepoEngine
        engine
            .execute(ClientRequest::EphemeralSet {
                namespace: ws.0.clone(),
                room: RoomKey::meta(),
                channel: "presence".to_string(),
                key: "machine:m-live:inst-1".to_string(),
                value: Some(wire_val(json!({
                    "kind": "machine",
                    "machineId": "m-live",
                    "instanceId": "inst-1",
                    "updatedAt": now_ms,
                    "r": { "cpuCount": 12, "memFreeBytes": 8_000_000_000u64, "memTotalBytes": 32_000_000_000u64 }
                }))),
                connection_bound: false,
                ttl_ms: 90_000,
            })
            .expect("ephemeral presence set");

        let mut verifier = SwiftCatalogVerifier::default();
        let mut saw_live_presence = false;
        let deadline = tokio::time::timeout(Duration::from_secs(3), async {
            while let Ok(ev) = rx.recv().await {
                if let lody_client::ClientEventKind::Runtime { event_json } = ev.kind {
                    let env: RuntimeEventEnvelope =
                        serde_json::from_str(&event_json).expect("decode envelope");
                    verifier.apply_envelope(&env);
                    if env.method == "machinePresence"
                        && env.payload["state"] == json!("live")
                        && env.payload["onlineMachineIds"] == json!(["m-live"])
                    {
                        saw_live_presence = true;
                        break;
                    }
                }
            }
        })
        .await;
        assert!(deadline.is_ok(), "timed out waiting for machinePresence");
        assert!(saw_live_presence);
        let empty_cat = verifier.decode_catalog();
        assert!(empty_cat.projects.is_empty());
        assert!(empty_cat.sessions.is_empty());

        runtime.stop().await.expect("stop");
    });
}

#[test]
fn real_repo_engine_sync_failure_emits_sync_error_and_never_fakes_synced() {
    let dir = tempfile::tempdir().expect("create tempdir");
    let config = MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: dir.path().to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-s1-err".to_string(),
        control_api_url: "http://127.0.0.1:9/api".to_string(),
        auth_issuer_url: "http://127.0.0.1:9".to_string(),
        streams_sync_url: Some("http://127.0.0.1:9/streams".to_string()),
        user_id: Some("user-s1".to_string()),
    };
    let client = open_mobile_lody_client_production(config).expect("open production client");
    let listener = Arc::new(CapturingListenerV2::default());
    client
        .start_v2(
            Box::new(StaticAuthBridge {
                token: Some("tok-1".to_string()),
            }),
            None,
            None,
            Box::new(ListenerAdapter(Arc::clone(&listener))),
        )
        .expect("start_v2");

    let ws_id = "ws-s1-err";
    client
        .verify_plaintext_workspace(ws_id.to_string())
        .expect("pin plaintext workspace");

    let err = client
        .runtime_call(
            "requestCatalog".to_string(),
            json!({ "workspaceId": ws_id }).to_string(),
        )
        .expect_err("unreachable remote must fail requestCatalog");
    assert!(matches!(err, MobileClientError::Failed { .. }));

    let envs = listener.wait_for_envelopes(Duration::from_secs(3), |all| {
        all.iter().any(|e| e.method == "syncError")
    });
    assert!(
        !envs.iter().any(|e| e.method == "synced"),
        "sync failure must NEVER emit fake synced: {envs:?}"
    );
    let sync_err = envs
        .iter()
        .find(|e| e.method == "syncError")
        .expect("syncError envelope");
    assert_eq!(sync_err.payload["stream"], json!("meta"));

    client.stop().expect("stop client");
}
