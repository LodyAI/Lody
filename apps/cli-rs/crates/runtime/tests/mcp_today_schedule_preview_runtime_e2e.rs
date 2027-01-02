#![expect(clippy::disallowed_methods, reason = "test helper task")]
mod support;

use crate::support::DisabledInbox;
use crate::support::StaticBackend;
use crate::support::UnresolvedArtifacts;
use lody_app::{ApplicationService, PortErrorKind};
use lody_engine::{
    EngineScheduleRepo, FlockProjectStore, LoroEngineHub, RepoEngineClient, RoostHistoryStore,
};
use lody_ports::{
    AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
    ControlPlanePort, DataPlaneRoom, DataPlaneSyncPort, MachineAccessCheck, MachineAccessDecision,
    MachineId, PortError, PortResult, ProfileId, SequentialIdGenerator, SessionId,
    StreamsSyncToken, UserId, VerifiedPrincipal, VirtualClock, WellKnownDiscoveryDocument,
    WorkspaceId,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct MockCloudControlPlane {
    authenticated: bool,
}

impl ControlPlanePort for MockCloudControlPlane {
    fn verify_machine_access(&self, _: &MachineAccessCheck) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }
    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("streams"))
    }
    fn verify_session_history_read(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &SessionId,
        _: &str,
    ) -> PortResult<bool> {
        Ok(true)
    }
    fn has_authenticated_session(&self) -> Option<bool> {
        Some(self.authenticated)
    }
    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(self.authenticated.then(|| UserId("user_cloud_1".into())))
    }
}

fn cloud_backend(
    control_api_url: String,
    authenticated: bool,
) -> StaticBackend<MockCloudControlPlane> {
    StaticBackend {
        profile: BackendProfile {
            profile_id: ProfileId("cloud-test".into()),
            server_origin: control_api_url.clone(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "inst-test".into(),
                control_api_url,
                auth_issuer_url: "https://auth.example.test".into(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::default(),
            },
            network: BackendNetworkPolicy::default(),
        },
        control: Arc::new(MockCloudControlPlane { authenticated }),
    }
}

fn build_fixture(
    path: &Path,
    backend: Option<Arc<dyn BackendPort>>,
    catalog_dir: Option<&Path>,
) -> (
    DaemonRuntime,
    Arc<LoroEngineHub>,
    WorkspaceId,
    VerifiedPrincipal,
) {
    let machine = MachineId("machine-p2d2".into());
    let hub = LoroEngineHub::in_memory(machine.clone());
    let workspace = WorkspaceId("ws-p2d2".into());
    // 2026-12-15T00:00:00Z = 1_797_292_800_000 ms
    let clock = Arc::new(VirtualClock::new(1_797_292_800_000));
    let mut runtime = DaemonRuntime::new(DaemonDependencies {
        default_cwd: path.to_path_buf(),
        shell_command: ("unused".into(), vec![]),
        engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
        history: Arc::new(RoostHistoryStore::new(Arc::clone(&hub))),
        inbox: Arc::new(DisabledInbox),
        projects: Arc::new(FlockProjectStore::new(Arc::clone(&hub), workspace.clone())),
        schedule_repo: Arc::new(EngineScheduleRepo::new(Arc::clone(&hub))),
        diff_store: Arc::new(LocalTurnDiffStore::new(path)),
        artifacts: Arc::new(UnresolvedArtifacts(
            lody_ports::ManagedArtifactSource::Disabled,
        )),
        worktree: Arc::new(GitWorktreeManager::new(path)),
        backend,
        clock,
        ids: Arc::new(SequentialIdGenerator::default()),
        ..crate::support::noop_deps(machine.clone())
    })
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    if let Some(dir) = catalog_dir {
        runtime = runtime.with_data_dir(dir.to_path_buf());
    }
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("alice".into())),
    };
    (runtime, hub, workspace, caller)
}

#[test]
fn today_read_edit_list_search_roundtrip_persists_in_loro() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, _hub, ws, caller) = build_fixture(dir.path(), None, None);

    // 1. Add a root todo and a nested outline subtree on today (2026-12-15).
    let added = runtime
        .today_edit(
            &caller,
            &ws,
            "add",
            json!({ "text": "Ship P2-D2 runtime wiring", "todo": true }),
        )
        .unwrap();
    assert_eq!(added["date"], "2026-12-15");
    assert_eq!(added["userId"], "alice");
    assert_eq!(added["sync"], "offline");
    let root_id = added["createdIds"][0].as_str().unwrap().to_string();
    let root_link = added["createdLinks"][0].as_str().unwrap().to_string();
    assert!(root_link.contains("lody://today/alice/2026-12-15?workspace=ws-p2d2&focus="));

    let outline_added = runtime
        .today_edit(
            &caller,
            &ws,
            "add",
            json!({
                "under": root_id,
                "outline": true,
                "text": "- [ ] Wire Today Loro\n  - [x] Register doc in meta\n- [ ] Wire Schedule options"
            }),
        )
        .unwrap();
    assert_eq!(outline_added["createdIds"].as_array().unwrap().len(), 3);
    let child1_id = outline_added["createdIds"][0].as_str().unwrap().to_string();
    let grandchild_id = outline_added["createdIds"][1].as_str().unwrap().to_string();
    let child2_id = outline_added["createdIds"][2].as_str().unwrap().to_string();

    // 2. Read full page and verify hierarchy + markdown.
    let read_res = runtime.today_read(&caller, &ws, "read", json!({})).unwrap();
    assert_eq!(read_res["exists"], true);
    assert_eq!(read_res["totalNodes"], 4);
    assert_eq!(read_res["returnedNodes"], 4);
    assert_eq!(read_res["truncated"], false);
    let nodes = read_res["nodes"].as_array().unwrap();
    assert_eq!(nodes[0]["text"], "Ship P2-D2 runtime wiring");
    assert_eq!(nodes[0]["todo"], "open");
    assert_eq!(nodes[0]["childCount"], 2);
    assert_eq!(nodes[0]["descendantCount"], 3);
    assert_eq!(nodes[1]["depth"], 1);
    assert_eq!(nodes[1]["text"], "Wire Today Loro");
    assert_eq!(nodes[2]["depth"], 2);
    assert_eq!(nodes[2]["todo"], "done");

    // 3. Seed accessible (alice) and inaccessible (bob) sessions in Meta, then test
    // mention hydration, fail-closed redaction, expectText against rendered text,
    // multiset edit preservation, and allowDropMentions.
    let now_ms = 1_797_292_800_000_i64;
    _hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "session-ses_alice"], &json!(true)),
            (&["m", "session-ses_alice", "id"], &json!("ses_alice")),
            (&["m", "session-ses_alice", "userId"], &json!("alice")),
            (
                &["m", "session-ses_alice", "title"],
                &json!("Alice OAuth [Debug]"),
            ),
            (&["m", "session-ses_alice", "isArchived"], &json!(false)),
            (
                &["m", "session-ses_alice", "lastMessageAt"],
                &json!(now_ms - 1_000),
            ),
            (
                &["m", "session-ses_alice", "lastReadAt"],
                &json!(now_ms - 5_000),
            ),
            (&["e", "session-ses_bob"], &json!(true)),
            (&["m", "session-ses_bob", "id"], &json!("ses_bob")),
            (&["m", "session-ses_bob", "userId"], &json!("bob")),
            (
                &["m", "session-ses_bob", "title"],
                &json!("Bob Secret Review"),
            ),
            (&["m", "session-ses_bob", "isArchived"], &json!(false)),
        ],
    )
    .unwrap();

    let conflict = runtime.today_edit(
        &caller,
        &ws,
        "edit",
        json!({
            "ref": root_link,
            "text": "Updated",
            "expectText": "Wrong text"
        }),
    );
    assert_eq!(conflict.unwrap_err().kind, PortErrorKind::Conflict);

    let edited = runtime
        .today_edit(
            &caller,
            &ws,
            "edit",
            json!({
                "ref": root_link,
                "text": "Ship P2-D2 with lody://member/bob on [@A](lody://session/ses_alice?workspace=ws-p2d2) and lody://session/ses_bob?workspace=ws-p2d2",
                "expectText": "Ship P2-D2 runtime wiring"
            }),
        )
        .unwrap();
    let expected_rendered = "Ship P2-D2 with [@bob](lody://member/bob) on [@Alice OAuth \\[Debug\\]](lody://session/ses_alice?workspace=ws-p2d2) (unread) and [Unavailable session](lody://session/ses_bob?workspace=ws-p2d2)";
    assert_eq!(edited["node"]["text"], expected_rendered);
    assert!(
        !edited["node"]["text"]
            .as_str()
            .unwrap()
            .contains("Bob Secret Review"),
        "inaccessible session title must never leak"
    );
    assert_eq!(
        edited["node"]["mentions"],
        json!([
            {
                "kind": "member",
                "id": "bob",
                "link": "lody://member/bob",
            },
            {
                "kind": "session",
                "id": "ses_alice",
                "accessible": true,
                "title": "Alice OAuth [Debug]",
                "status": "unread",
                "link": "lody://session/ses_alice?workspace=ws-p2d2",
            },
            {
                "kind": "session",
                "id": "ses_bob",
                "accessible": false,
                "link": "lody://session/ses_bob?workspace=ws-p2d2",
            },
        ])
    );

    // Search must match resolved accessible session title, and never match redacted title.
    let mention_search = runtime
        .today_read(
            &caller,
            &ws,
            "search",
            json!({ "query": "Alice OAuth", "date": "2026-12-15" }),
        )
        .unwrap();
    assert_eq!(mention_search["hits"].as_array().unwrap().len(), 1);
    let redacted_search = runtime
        .today_read(
            &caller,
            &ws,
            "search",
            json!({ "query": "Bob Secret", "date": "2026-12-15" }),
        )
        .unwrap();
    assert_eq!(redacted_search["hits"].as_array().unwrap().len(), 0);

    // Dropping or swapping a mention without allowDropMentions must fail.
    let drop_err = runtime.today_edit(
        &caller,
        &ws,
        "edit",
        json!({ "ref": root_id, "text": "No mention", "expectText": expected_rendered }),
    );
    assert_eq!(drop_err.unwrap_err().kind, PortErrorKind::InvalidInput);

    // Re-editing with rendered expectText while preserving all mentions must succeed.
    let preserved_edit = runtime
        .today_edit(
            &caller,
            &ws,
            "edit",
            json!({
                "ref": root_id,
                "text": "Updated P2-D2 with [@bob](lody://member/bob) on [@Alice OAuth \\[Debug\\]](lody://session/ses_alice?workspace=ws-p2d2) and [Unavailable session](lody://session/ses_bob?workspace=ws-p2d2)",
                "expectText": expected_rendered
            }),
        )
        .unwrap();
    assert_eq!(
        preserved_edit["node"]["mentions"].as_array().unwrap().len(),
        3
    );

    // Explicitly allowing drop removes the mention cleanly.
    let dropped_ok = runtime
        .today_edit(
            &caller,
            &ws,
            "edit",
            json!({
                "ref": root_id,
                "text": "Ship P2-D2 with lody://member/bob only",
                "allowDropMentions": true
            }),
        )
        .unwrap();
    assert_eq!(
        dropped_ok["node"]["mentions"],
        json!([{ "kind": "member", "id": "bob", "link": "lody://member/bob" }])
    );

    // 4. Toggle / done / clear todo states.
    let todo_done = runtime
        .today_edit(
            &caller,
            &ws,
            "todo",
            json!({ "refs": [child1_id], "mode": "done" }),
        )
        .unwrap();
    assert_eq!(todo_done["updated"][0]["todo"], "done");

    let todo_clear = runtime
        .today_edit(
            &caller,
            &ws,
            "todo",
            json!({ "refs": [child2_id], "mode": "clear" }),
        )
        .unwrap();
    assert!(todo_clear["updated"][0].get("todo").is_none());

    // 5. Add a note on another date and verify list + search across dates.
    let _yesterday = runtime
        .today_edit(
            &caller,
            &ws,
            "add",
            json!({ "date": "yesterday", "text": "Prepare P2-D2 design notes", "todo": true }),
        )
        .unwrap();

    let listed = runtime.today_read(&caller, &ws, "list", json!({})).unwrap();
    let entries = listed["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["date"], "2026-12-15");
    assert_eq!(entries[1]["date"], "2026-12-14");

    let search_hits = runtime
        .today_read(
            &caller,
            &ws,
            "search",
            json!({ "query": "meta", "todo": "done" }),
        )
        .unwrap();
    let hits = search_hits["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["id"], grandchild_id);
    assert_eq!(hits[0]["ancestors"].as_array().unwrap().len(), 2);

    // 6. Move child2 under root level ("root").
    let moved = runtime
        .today_edit(
            &caller,
            &ws,
            "move",
            json!({ "refs": [child2_id], "under": "root" }),
        )
        .unwrap();
    assert_eq!(moved["movedLinks"].as_array().unwrap().len(), 1);

    // 7. Non-recursive rm of a parent with children fails; recursive rm succeeds.
    let non_rec_err = runtime.today_edit(&caller, &ws, "rm", json!({ "refs": [root_id] }));
    assert_eq!(non_rec_err.unwrap_err().kind, PortErrorKind::InvalidInput);

    let rec_rm = runtime
        .today_edit(
            &caller,
            &ws,
            "rm",
            json!({ "refs": [root_id, "999@1"], "recursive": true }),
        )
        .unwrap();
    assert_eq!(rec_rm["removedLinks"].as_array().unwrap().len(), 1);
    assert_eq!(rec_rm["alreadyMissing"], json!(["999@1"]));

    let after_rm = runtime.today_read(&caller, &ws, "read", json!({})).unwrap();
    assert_eq!(after_rm["totalNodes"], 1);
    assert_eq!(after_rm["nodes"][0]["id"], child2_id);
}

#[test]
fn today_rich_nodes_markdown_code_and_local_images_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, _hub, ws, caller) = build_fixture(dir.path(), None, Some(dir.path()));

    let added = runtime
        .today_edit(
            &caller,
            &ws,
            "add",
            json!({ "text": "# Report\n```TS\nconst a = 1;\n```\n- step", "markdown": true }),
        )
        .unwrap();
    let ids: Vec<String> = added["createdIds"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| id.as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids.len(), 3);
    let read = runtime.today_read(&caller, &ws, "read", json!({})).unwrap();
    let nodes = read["nodes"].as_array().unwrap();
    assert_eq!(nodes[0]["kind"], "text");
    assert_eq!(nodes[1]["kind"], "code");
    assert_eq!(nodes[1]["lang"], "ts");
    assert_eq!(nodes[1]["text"], "const a = 1;");
    assert_eq!(nodes[2]["kind"], "text");
    assert_eq!(nodes[2]["text"], "step");
    // Local-only workspaces have no https address.
    assert!(nodes[0].get("webUrl").is_none());
    // §5: a code node is its fence alone at the node's indent, no bullet.
    let markdown = read["markdown"].as_str().unwrap();
    assert!(
        markdown.contains("- Report\n  ```ts\n  const a = 1;\n  ```\n  - step"),
        "{markdown}"
    );

    let table = runtime.today_edit(
        &caller,
        &ws,
        "add",
        json!({ "text": "| a |", "kind": "table" }),
    );
    assert_eq!(table.unwrap_err().kind, PortErrorKind::InvalidInput);
    let todo = runtime.today_edit(
        &caller,
        &ws,
        "todo",
        json!({ "refs": [ids[1]], "mode": "open" }),
    );
    assert_eq!(todo.unwrap_err().kind, PortErrorKind::InvalidInput);

    // An edit's Markdown describes one node: a fence turns a text node into code, and
    // omitting kind keeps the form.
    let edited = runtime
        .today_edit(
            &caller,
            &ws,
            "edit",
            json!({ "ref": ids[2], "text": "```sh\nls\n```", "markdown": true }),
        )
        .unwrap();
    assert_eq!(
        (&edited["node"]["kind"], &edited["node"]["lang"]),
        (&json!("code"), &json!("sh"))
    );
    let kept = runtime
        .today_edit(
            &caller,
            &ws,
            "edit",
            json!({ "ref": ids[2], "text": "ls -la" }),
        )
        .unwrap();
    assert_eq!(
        (&kept["node"]["kind"], &kept["node"]["text"]),
        (&json!("code"), &json!("ls -la"))
    );
    let back = runtime
        .today_edit(
            &caller,
            &ws,
            "edit",
            json!({ "ref": ids[2], "text": "done", "kind": "text" }),
        )
        .unwrap();
    assert_eq!(back["node"]["kind"], "text");
    assert!(back["node"].get("lang").is_none());

    // Images in a local-only workspace live in the daemon store and come back byte-identical.
    let png_path = dir.path().join("chart.png");
    image::RgbaImage::from_pixel(8, 4, image::Rgba([1, 2, 3, 255]))
        .save(&png_path)
        .unwrap();
    let original = std::fs::read(&png_path).unwrap();
    let uploaded = runtime
        .today_edit(
            &caller,
            &ws,
            "uploadImage",
            json!({ "target": ids[0], "path": png_path.to_str().unwrap(), "displayWidth": 200 }),
        )
        .unwrap();
    let image = &uploaded["node"]["image"];
    assert_eq!(image["mime"], "image/png");
    assert_eq!(
        (image["width"].as_u64(), image["height"].as_u64()),
        (Some(8), Some(4))
    );
    assert_eq!(image["alt"], "chart.png");
    assert_eq!(image["displayWidth"], 200.0);
    let asset_id = image["assetId"].as_str().unwrap().to_string();
    let stored = dir.path().join("today-assets").join(&ws.0).join(&asset_id);
    assert_eq!(std::fs::read(&stored).unwrap(), original);

    // Without out, a local-store image answers with its store file.
    let got = runtime
        .today_read(&caller, &ws, "getImage", json!({ "target": ids[0] }))
        .unwrap();
    assert_eq!(got["path"], stored.to_str().unwrap());
    assert_eq!(got["bytes"], original.len());
    let out = dir.path().join("out.png");
    let got = runtime
        .today_read(
            &caller,
            &ws,
            "getImage",
            json!({ "target": ids[0], "out": out.to_str().unwrap() }),
        )
        .unwrap();
    assert_eq!(got["path"], out.to_str().unwrap());
    assert_eq!(got["image"]["assetId"], asset_id.as_str());
    assert_eq!(std::fs::read(&out).unwrap(), original);
    let read = runtime.today_read(&caller, &ws, "read", json!({})).unwrap();
    assert!(read["markdown"].as_str().unwrap().starts_with(
        "- Report\n  ![chart.png](lody://today/alice/2026-12-15?workspace=ws-p2d2&focus="
    ));
    // A "Convert to task" prompt links an image by the link in that line (or the
    // node's https address in a cloud workspace); getImage takes either as is.
    let markdown = read["markdown"].as_str().unwrap();
    let start = markdown.find("](").unwrap() + 2;
    let link = &markdown[start..start + markdown[start..].find(')').unwrap()];
    let focus = link.rsplit("focus=").next().unwrap();
    let web = format!(
        "https://lody.ai/acme/today?member=alice&date=2026-12-15&workspace=ws-p2d2&focus={focus}"
    );
    for target in [link.to_string(), web] {
        let got = runtime
            .today_read(&caller, &ws, "getImage", json!({ "target": target }))
            .unwrap();
        assert_eq!(got["path"], stored.to_str().unwrap(), "{target}");
        assert_eq!(got["image"]["assetId"], asset_id.as_str());
    }

    // editImage changes alt text and width in place: same asset, no upload.
    let edited = runtime
        .today_edit(
            &caller,
            &ws,
            "editImage",
            json!({ "target": ids[0], "alt": "  Latency chart ", "displayWidth": null }),
        )
        .unwrap();
    let image = &edited["node"]["image"];
    assert_eq!(image["alt"], "Latency chart");
    assert!(image.get("displayWidth").is_none());
    assert_eq!(image["assetId"], asset_id.as_str());
    let edited = runtime
        .today_edit(
            &caller,
            &ws,
            "editImage",
            json!({ "target": ids[0], "displayWidth": 120 }),
        )
        .unwrap();
    assert_eq!(edited["node"]["image"]["displayWidth"], 120.0);
    assert_eq!(edited["node"]["image"]["alt"], "Latency chart");
    let cleared = runtime
        .today_edit(
            &caller,
            &ws,
            "editImage",
            json!({ "target": ids[0], "alt": "" }),
        )
        .unwrap();
    assert!(cleared["node"]["image"].get("alt").is_none());
    assert!(
        runtime
            .today_edit(
                &caller,
                &ws,
                "editImage",
                json!({ "target": ids[1], "alt": "x" })
            )
            .is_err()
    );

    let removed = runtime
        .today_edit(&caller, &ws, "removeImage", json!({ "target": ids[0] }))
        .unwrap();
    assert!(removed["node"].get("image").is_none());
    assert_eq!(removed["removed"], true);
    // Removing an image never deletes the asset (undo and history may restore it).
    assert!(stored.exists());
}

#[test]
fn today_tables_are_structured_and_moved_nodes_follow_redirects() {
    use base64::Engine as _;
    let b64 = base64::engine::general_purpose::STANDARD;
    let dir = tempfile::tempdir().unwrap();
    let (runtime, hub, ws, caller) = build_fixture(dir.path(), None, Some(dir.path()));

    let added = runtime
        .today_edit(
            &caller,
            &ws,
            "add",
            json!({ "text": "| a | b |\n|---|--:|\n| 1 | 2 |", "markdown": true }),
        )
        .unwrap();
    let id = added["createdIds"][0].as_str().unwrap().to_string();
    let read = runtime.today_read(&caller, &ws, "read", json!({})).unwrap();
    let node = &read["nodes"][0];
    assert_eq!(node["kind"], "table");
    assert_eq!(
        node["table"],
        json!({ "header": ["a", "b"], "align": [null, "right"], "rows": [["1", "2"]] })
    );
    assert_eq!(node["text"], "| a | b |\n| --- | --: |\n| 1 | 2 |");

    let cell = runtime
        .today_edit(
            &caller,
            &ws,
            "cell",
            json!({ "target": id, "row": 1, "col": 1, "text": "x|y" }),
        )
        .unwrap();
    assert_eq!(cell["node"]["table"]["rows"], json!([["1", "x|y"]]));
    assert_eq!(
        cell["node"]["text"],
        "| a | b |\n| --- | --: |\n| 1 | x\\|y |"
    );
    let out_of_range = runtime.today_edit(
        &caller,
        &ws,
        "cell",
        json!({ "target": id, "row": 5, "col": 0, "text": "z" }),
    );
    assert_eq!(out_of_range.unwrap_err().kind, PortErrorKind::InvalidInput);

    // Editing a table node with a GFM table replaces it; anything else is refused.
    let replaced = runtime
        .today_edit(
            &caller,
            &ws,
            "edit",
            json!({ "ref": id, "text": "| a |\n|---|\n| 9 |\n| 10 |" }),
        )
        .unwrap();
    assert_eq!(
        replaced["node"]["table"],
        json!({ "header": ["a"], "align": [null], "rows": [["9"], ["10"]] })
    );
    let not_table = runtime.today_edit(&caller, &ws, "edit", json!({ "ref": id, "text": "plain" }));
    assert_eq!(not_table.unwrap_err().kind, PortErrorKind::InvalidInput);

    // A node moved to 2026-12-16 by a client: its old page keeps a redirect record.
    let moved_to = runtime
        .today_edit(
            &caller,
            &ws,
            "add",
            json!({ "text": "wish", "date": "2026-12-16" }),
        )
        .unwrap();
    let new_id = moved_to["createdIds"][0].as_str().unwrap().to_string();
    let new_link = moved_to["createdLinks"][0].as_str().unwrap().to_string();
    let room = DataPlaneRoom::Doc {
        doc_id: "today-alice-2026-12-15".into(),
    };
    let page = loro::LoroDoc::new();
    if let Some(lody_ports::DataPlaneDelta::DocUpdate { data_base64 }) =
        hub.export_room_delta(&ws, &room, None).unwrap().payload
    {
        page.import(&b64.decode(data_base64).unwrap()).unwrap();
    }
    page.get_map("redirects")
        .insert("77@9", new_link.as_str())
        .unwrap();
    page.commit();
    hub.import_room_delta(
        &ws,
        &room,
        lody_ports::DataPlaneDelta::DocUpdate {
            data_base64: b64.encode(page.export(loro::ExportMode::Snapshot).unwrap()),
        },
    )
    .unwrap();

    let edited = runtime
        .today_edit(
            &caller,
            &ws,
            "edit",
            json!({ "ref": "77@9", "text": "wish!" }),
        )
        .unwrap();
    assert_eq!(edited["moved"], true);
    assert!(edited.get("link").is_none());
    assert_eq!(edited["node"]["link"], new_link.as_str());
    assert_eq!(edited["node"]["id"], new_id.as_str());
    assert_eq!(edited["node"]["text"], "wish!");
    let missing = runtime.today_edit(&caller, &ws, "edit", json!({ "ref": "78@9", "text": "x" }));
    assert_eq!(missing.unwrap_err().kind, PortErrorKind::NotFound);

    // Every reference follows the redirect: anchors, `read under` and batch refs. A
    // single-node reply says `moved` + `link`; a multi-ref reply lists only the refs that
    // moved in `movedRefs`, and never carries `moved`.
    let moved_ref = json!([{ "ref": "77@9", "link": new_link }]);
    let child = runtime
        .today_edit(
            &caller,
            &ws,
            "add",
            json!({ "text": "child", "under": "77@9" }),
        )
        .unwrap();
    assert_eq!(child["date"], "2026-12-16");
    assert_eq!(child["movedRefs"], moved_ref);
    assert!(child.get("moved").is_none(), "{child}");
    let under = runtime
        .today_read(&caller, &ws, "read", json!({ "under": "77@9" }))
        .unwrap();
    assert_eq!(under["moved"], true);
    assert_eq!(under["link"], new_link.as_str());
    assert!(under.get("movedRefs").is_none(), "{under}");
    assert_eq!(under["nodes"][0]["text"], "child");

    let add_link = |reply: Value| reply["createdLinks"][0].as_str().unwrap().to_string();
    let stays = add_link(
        runtime
            .today_edit(
                &caller,
                &ws,
                "add",
                json!({ "text": "stays", "date": "2026-12-15" }),
            )
            .unwrap(),
    );
    let other = add_link(
        runtime
            .today_edit(
                &caller,
                &ws,
                "add",
                json!({ "text": "other", "date": "2026-12-16" }),
            )
            .unwrap(),
    );
    let fresh = runtime
        .today_edit(
            &caller,
            &ws,
            "add",
            json!({ "text": "fresh", "after": stays }),
        )
        .unwrap();
    assert!(fresh.get("movedRefs").is_none(), "{fresh}");
    let split_anchors = runtime
        .today_edit(
            &caller,
            &ws,
            "add",
            json!({ "text": "x", "before": "77@9", "after": stays }),
        )
        .unwrap_err();
    assert_eq!(split_anchors.kind, PortErrorKind::InvalidInput);
    assert!(
        split_anchors.message.contains("Conflicting Today pages"),
        "{}",
        split_anchors.message
    );

    // `todo` may span days; only the moved ref is listed.
    let todo = runtime
        .today_edit(
            &caller,
            &ws,
            "todo",
            json!({ "refs": [stays, "77@9"], "mode": "open" }),
        )
        .unwrap();
    assert_eq!(todo["movedRefs"], moved_ref);
    assert!(todo.get("moved").is_none(), "{todo}");
    let updated_links: Vec<&str> = todo["updated"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["link"].as_str().unwrap())
        .collect();
    assert!(updated_links.contains(&new_link.as_str()), "{todo}");
    assert!(updated_links.contains(&stays.as_str()), "{todo}");

    // `move` lands on one day after following the redirect.
    let moved = runtime
        .today_edit(
            &caller,
            &ws,
            "move",
            json!({ "refs": ["77@9"], "after": other }),
        )
        .unwrap();
    assert_eq!(moved["movedRefs"], moved_ref);
    assert!(moved.get("moved").is_none(), "{moved}");
    assert_eq!(moved["movedLinks"], json!([new_link]));
    let cross_day = runtime
        .today_edit(
            &caller,
            &ws,
            "move",
            json!({ "refs": ["77@9"], "after": stays }),
        )
        .unwrap_err();
    assert_eq!(cross_day.kind, PortErrorKind::InvalidInput);

    let removed = runtime
        .today_edit(
            &caller,
            &ws,
            "rm",
            json!({ "refs": ["77@9"], "recursive": true }),
        )
        .unwrap();
    assert_eq!(removed["movedRefs"], moved_ref);
    assert!(removed.get("moved").is_none(), "{removed}");
    assert_eq!(removed["removedLinks"], json!([new_link]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn submit_agent_feedback_rejects_secrets_offline_and_submits_to_cloud() {
    let dir = tempfile::tempdir().unwrap();
    let session = SessionId("sess-fb".into());

    // 1. Local-only (no backend) returns Unauthorized, never silently dropped.
    let (local_rt, _, ws, caller) = build_fixture(dir.path(), None, None);
    let err = local_rt
        .submit_agent_feedback(
            &caller,
            &ws,
            &session,
            "Please add keyboard shortcut for split view.",
            "0.99.0",
        )
        .unwrap_err();
    assert_eq!(err.kind, PortErrorKind::Unauthorized);

    // 2. Secret detection blocks submission even in direct ApplicationService calls.
    let secret_err = local_rt
        .submit_agent_feedback(
            &caller,
            &ws,
            &session,
            "Token leaked: sk-1234567890abcdef",
            "0.99.0",
        )
        .unwrap_err();
    assert_eq!(secret_err.kind, PortErrorKind::InvalidInput);

    // 3. Connected to cloud backend: real HTTP POST /api/mutation roundtrip.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
    let captured_srv = Arc::clone(&captured);

    let server_task = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 8192];
        let mut used = 0;
        loop {
            let n = stream.read(&mut buf[used..]).await.unwrap();
            assert_ne!(n, 0, "incomplete feedback request");
            used += n;
            if let Some((_, body)) = String::from_utf8_lossy(&buf[..used]).split_once("\r\n\r\n")
                && let Ok(parsed) = serde_json::from_str::<Value>(body)
            {
                *captured_srv.lock().unwrap() = Some(parsed);
                break;
            }
        }
        let resp_body = r#"{"status":"success","value":{"ok":true,"feedbackId":"fb_cloud_42"}}"#;
        let http_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            resp_body.len(),
            resp_body
        );
        stream.write_all(http_resp.as_bytes()).await.unwrap();
    });

    let creds_dir = dir.path().join("creds");
    std::fs::create_dir_all(&creds_dir).unwrap();
    std::fs::write(
        creds_dir.join("credentials.json"),
        r#"{"token":"cli_tok_valid_123"}"#,
    )
    .unwrap();

    let backend: Arc<dyn BackendPort> = Arc::new(cloud_backend(
        format!("http://127.0.0.1:{}", addr.port()),
        true,
    ));
    let (cloud_rt, _, ws, caller) = build_fixture(dir.path(), Some(backend), Some(&creds_dir));
    let res = cloud_rt
        .submit_agent_feedback(
            &caller,
            &ws,
            &session,
            "Preview panel should remember zoom level.",
            "0.99.0",
        )
        .unwrap();
    server_task.await.unwrap();

    assert_eq!(res["ok"], true);
    assert_eq!(res["feedbackId"], "fb_cloud_42");
    let req_body = captured.lock().unwrap().clone().unwrap();
    assert_eq!(req_body["path"], "agentFeedback:submitFromCli");
    assert_eq!(req_body["args"]["cliToken"], "cli_tok_valid_123");
    assert_eq!(req_body["args"]["source"], "mcp");
    assert_eq!(
        req_body["args"]["feedback"],
        "Preview panel should remember zoom level."
    );
    assert_eq!(req_body["args"]["systemInfo"]["cliVersion"], "0.99.0");
}

#[test]
fn simulator_preview_control_returns_structured_host_gated_responses() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, _hub, ws, caller) = build_fixture(dir.path(), None, None);
    let sid = SessionId("sess-sim".into());

    // Invalid platform is rejected cleanly.
    let bad_platform =
        runtime.simulator_preview_control(&caller, &ws, &sid, "webos", json!({ "action": "list" }));
    assert_eq!(bad_platform.unwrap_err().kind, PortErrorKind::InvalidInput);

    // Status without an active preview succeeds with no preview handle.
    let status_idle = runtime
        .simulator_preview_control(&caller, &ws, &sid, "android", json!({ "action": "status" }))
        .unwrap();
    assert_eq!(status_idle["type"], "android-emulator/control_response");
    assert_eq!(status_idle["success"], true);
    assert!(status_idle.get("preview").is_none());

    // Stop is idempotent: an unknown operationId has nothing left to stop.
    let stop_missing = runtime
        .simulator_preview_control(
            &caller,
            &ws,
            &sid,
            "android",
            json!({ "action": "stop", "operationId": "op-nonexistent" }),
        )
        .unwrap();
    assert_eq!(stop_missing["success"], true);
    assert!(stop_missing.get("preview").is_none());

    // List on android returns either a real device array or structured `environment` error.
    let android_list = runtime
        .simulator_preview_control(&caller, &ws, &sid, "android", json!({ "action": "list" }))
        .unwrap();
    assert_eq!(android_list["type"], "android-emulator/control_response");
    if android_list["success"] == true {
        assert!(android_list["devices"].is_array());
    } else {
        assert_eq!(android_list["error"], "environment");
    }

    // List on ios: on macOS either real devices or `environment`, on non-macOS `unsupported`.
    let ios_list = runtime
        .simulator_preview_control(&caller, &ws, &sid, "ios", json!({ "action": "list" }))
        .unwrap();
    assert_eq!(ios_list["type"], "ios-simulator/control_response");
    if cfg!(target_os = "macos") {
        if ios_list["success"] == true {
            assert!(ios_list["devices"].is_array());
        } else {
            assert_eq!(ios_list["error"], "environment");
        }
    } else {
        assert_eq!(ios_list["success"], false);
        assert_eq!(ios_list["error"], "unsupported");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn propose_schedule_with_options_persists_destination_and_target_losslessly() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, hub, ws, caller) = build_fixture(dir.path(), None, None);
    let invoking_session = SessionId("sess-sched-1".into());
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(&["e", "session-sess-sched-1"], &json!(true))],
    )
    .unwrap();
    hub.update_loro_session_meta_fields(
        &ws,
        "sess-sched-1",
        &BTreeMap::from([
            ("userId".into(), json!("alice")),
            ("machineId".into(), json!("machine-p2d2")),
        ]),
    )
    .unwrap();
    let registry_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };

    // 1. new_session + full target object.
    let dest_new = json!({ "kind": "new_session" });
    let target_full = json!({
        "machineId": "machine-p2d2",
        "agentConfigId": "cfg-claude",
        "agentRoleId": "role-reviewer",
        "projectId": "proj-1",
        "project": { "kind": "local", "localProjectId": "proj-1" }
    });
    let out1 = runtime
        .propose_schedule_with_options(
            &caller,
            &ws,
            &invoking_session,
            "req_new_1".to_string(),
            "Daily Review".to_string(),
            "Summarize open PRs".to_string(),
            json!({ "kind": "daily", "hour": 9, "minute": 0, "timeZone": "UTC" }),
            Some(dest_new.clone()),
            Some(target_full.clone()),
        )
        .unwrap();
    assert_eq!(out1.status, "pending_confirmation");

    let persisted1 = hub
        .flock_get_value(&ws, &registry_room, &["proposal", &out1.proposal_id])
        .unwrap()
        .expect("proposal card persisted");
    assert_eq!(persisted1["destination"], dest_new);
    assert_eq!(persisted1["target"], target_full);
    assert_eq!(persisted1["title"], "Daily Review");

    // 2. own_session.
    let dest_own = json!({ "kind": "own_session" });
    let out2 = runtime
        .propose_schedule_with_options(
            &caller,
            &ws,
            &invoking_session,
            "req_own_2".to_string(),
            "Own Session Check".to_string(),
            "Check CI".to_string(),
            json!({ "kind": "interval", "everyMinutes": 30 }),
            Some(dest_own.clone()),
            None,
        )
        .unwrap();
    let persisted2 = hub
        .flock_get_value(&ws, &registry_room, &["proposal", &out2.proposal_id])
        .unwrap()
        .expect("own_session proposal persisted");
    assert_eq!(persisted2["destination"], dest_own);
    assert!(persisted2.get("target").is_none());

    // 3. existing_session.
    let dest_existing = json!({ "kind": "existing_session", "sessionId": "sess-target-9" });
    let out3 = runtime
        .propose_schedule_with_options(
            &caller,
            &ws,
            &invoking_session,
            "req_existing_3".to_string(),
            "Existing Session Ping".to_string(),
            "Post status update".to_string(),
            json!({ "kind": "daily", "hour": 18, "minute": 30, "timeZone": "UTC" }),
            Some(dest_existing.clone()),
            Some(json!({ "machineId": "machine-p2d2" })),
        )
        .unwrap();
    let persisted3 = hub
        .flock_get_value(&ws, &registry_room, &["proposal", &out3.proposal_id])
        .unwrap()
        .expect("existing_session proposal persisted");
    assert_eq!(persisted3["destination"], dest_existing);
    assert_eq!(persisted3["target"], json!({ "machineId": "machine-p2d2" }));

    // 4. Idempotent replay with same requestId returns identical proposal_id and preserves fields.
    let out1_replay = runtime
        .propose_schedule_with_options(
            &caller,
            &ws,
            &invoking_session,
            "req_new_1".to_string(),
            "Daily Review".to_string(),
            "Summarize open PRs".to_string(),
            json!({ "kind": "daily", "hour": 9, "minute": 0, "timeZone": "UTC" }),
            Some(json!({ "kind": "own_session" })),
            None,
        )
        .unwrap();
    assert_eq!(out1_replay.proposal_id, out1.proposal_id);
    let persisted1_after = hub
        .flock_get_value(&ws, &registry_room, &["proposal", &out1.proposal_id])
        .unwrap()
        .unwrap();
    assert_eq!(persisted1_after["destination"], dest_new);
    assert_eq!(persisted1_after["target"], target_full);

    let history = hub
        .read_loro_session_history_entries(&ws, &invoking_session.0)
        .unwrap();
    assert_eq!(history.len(), 3, "replay should not add a card");
    let card = history
        .iter()
        .find(|entry| entry["id"] == "schedule-proposal-req_new_1")
        .unwrap();
    assert_eq!(card["role"], "system");
    assert_eq!(card["items"][0]["name"], "schedule_proposal");
    let meta = &card["items"][0]["meta"];
    assert_eq!(meta["proposalId"], "req_new_1");
    assert_eq!(meta["prompt"], "Summarize open PRs");
    assert_eq!(meta["destination"], dest_new);
    assert_eq!(meta["target"]["project"], target_full["project"]);
    assert!(meta["target"].get("projectId").is_none());
    let interval = history
        .iter()
        .find(|entry| entry["id"] == "schedule-proposal-req_own_2")
        .unwrap();
    assert_eq!(
        interval["items"][0]["meta"]["rule"],
        json!({"kind":"minutes", "every":30})
    );
    let invalid = runtime
        .propose_schedule_with_options(
            &caller,
            &ws,
            &invoking_session,
            "invalid".into(),
            "Invalid".into(),
            "No-op".into(),
            json!({"kind":"minutes", "every":0}),
            None,
            None,
        )
        .unwrap_err();
    assert_eq!(invalid.kind, PortErrorKind::InvalidInput);
    assert_eq!(
        hub.read_loro_session_history_entries(&ws, &invoking_session.0)
            .unwrap(),
        history
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn schedule_proposal_replay_returns_the_confirmation_from_roost() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, hub, ws, caller) = build_fixture(dir.path(), None, None);
    let sid = SessionId("sched-roost".into());
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(&["e", "session-sched-roost"], &json!(true))],
    )
    .unwrap();
    hub.update_loro_session_meta_fields(
        &ws,
        &sid.0,
        &BTreeMap::from([
            ("userId".into(), json!("alice")),
            ("machineId".into(), json!("machine-p2d2")),
            ("historyBackend".into(), json!("roost")),
        ]),
    )
    .unwrap();
    let propose = || {
        runtime
            .propose_schedule_with_options(
                &caller,
                &ws,
                &sid,
                "rr1".into(),
                "Review".into(),
                "Summarize".into(),
                json!({"kind":"manual"}),
                None,
                None,
            )
            .unwrap()
    };
    assert_eq!(propose().status, "pending_confirmation");
    let mut entries = hub.roost_read_raw_entries(&ws, &sid.0).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["id"], "schedule-proposal-rr1");
    entries[0]["items"][0]["meta"]["outcome"] = json!("created");
    entries[0]["items"][0]["meta"]["scheduleId"] = json!("created-schedule");
    hub.roost_upsert_raw_entry(&ws, &sid.0, &entries[0])
        .unwrap();
    let replay = propose();
    assert_eq!(replay.status, "created");
    assert_eq!(replay.schedule_id.as_deref(), Some("created-schedule"));
    assert_eq!(hub.roost_read_raw_entries(&ws, &sid.0).unwrap(), entries);
}

/// The next session turn can arrive before the registry watch or the definition watch.
#[tokio::test]
async fn immediate_edit_after_mobile_accept_before_registry_arrives() {
    Box::pin(check_immediate_edit(false)).await;
}

#[tokio::test]
async fn immediate_edit_after_mobile_accept_before_definition_arrives() {
    Box::pin(check_immediate_edit(true)).await;
}

async fn check_immediate_edit(registry_arrived: bool) {
    use base64::Engine as _;
    use lody_app::{AppCommand, AppResponse};
    use lody_ports::{
        DataPlaneDelta, DataPlanePushSink, RemoteSyncHandle, ScheduleEditPatch, ScheduleRepoPort,
    };
    use sha2::{Digest, Sha256};

    use std::sync::atomic::{AtomicBool, Ordering};

    struct AcceptedSchedule {
        online: AtomicBool,
        hub: Arc<LoroEngineHub>,
        ws: WorkspaceId,
        registry: DataPlaneRoom,
        row: Value,
        doc: String,
    }

    impl RemoteSyncHandle for AcceptedSchedule {
        fn shutdown(&self) {}
    }

    impl DataPlanePushSink for AcceptedSchedule {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}

        fn sync_bundle_room_for_read_blocking(
            &self,
            ws: &str,
            room: DataPlaneRoom,
            _: u64,
        ) -> PortResult<()> {
            assert_eq!(ws, self.ws.0);
            if !self.online.load(Ordering::SeqCst) {
                return Err(PortError::retryable("disconnected", None));
            }
            if room == self.registry {
                self.hub
                    .flock_put_batch(&self.ws, &room, &[(&["schedule", "g3prop1"], &self.row)])
            } else {
                assert_eq!(
                    room,
                    DataPlaneRoom::Doc {
                        doc_id: "schedule-g3prop1".into()
                    }
                );
                self.hub.import_room_delta(
                    &self.ws,
                    &room,
                    DataPlaneDelta::DocUpdate {
                        data_base64: self.doc.clone(),
                    },
                )?;
                Ok(())
            }
        }
    }

    let mut definition = json!({
        "scheduleId":"g3prop1", "ownerId":"alice", "machineId":"machine-p2d2", "enabled":true,
        "activationId":"activation", "activeFrom":1234, "destination":{"kind":"new_session"},
        "agent":{"agentConfigId":"agent"}, "misfirePolicy":{"kind":"run_once"}, "overlapPolicy":"queue_one",
        "trigger":{"kind":"cron","expression":"0 8 * * *","timeZone":"UTC"},
        "retryPolicy":{"dispatchMaxAttempts":5,"dispatchMaxAgeMs":86400000}
    });
    let mut content = json!({"definition":definition,"prompt":"Collect open PRs"});
    content.sort_all_objects();
    let fingerprint = hex::encode(Sha256::digest(content.to_string()));
    definition["title"] = json!("Proposed digest");
    let doc = loro::LoroDoc::new();
    for (key, value) in definition.as_object().unwrap() {
        let value: loro::LoroValue = serde_json::from_value(value.clone()).unwrap();
        doc.get_map("definition").insert(key, value).unwrap();
    }
    doc.get_text("prompt")
        .insert(0, "Collect open PRs")
        .unwrap();
    let event: loro::LoroValue = serde_json::from_value(json!({
        "id":"proposal-g3prop1","kind":"created","actorId":"alice","createdAt":1234
    }))
    .unwrap();
    doc.get_list("timeline").push(event).unwrap();
    let mut row = definition;
    row["definitionFingerprint"] = json!(fingerprint);
    row["agentConfigId"] = json!("agent");

    let dir = tempfile::tempdir().unwrap();
    let (runtime, hub, ws, _) = build_fixture(dir.path(), None, None);
    let sid = SessionId("proposals".into());
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(&["e", "session-proposals"], &json!(true))],
    )
    .unwrap();
    hub.update_loro_session_meta_fields(
        &ws,
        &sid.0,
        &BTreeMap::from([
            ("userId".into(), json!("alice")),
            ("machineId".into(), json!("machine-p2d2")),
        ]),
    )
    .unwrap();
    let registry = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", ws.0),
    };
    let remote = Arc::new(AcceptedSchedule {
        online: AtomicBool::new(true),
        hub: hub.clone(),
        ws: ws.clone(),
        registry: registry.clone(),
        row: row.clone(),
        doc: base64::engine::general_purpose::STANDARD
            .encode(doc.export(loro::ExportMode::Snapshot).unwrap()),
    });
    if registry_arrived {
        hub.flock_put_batch(&ws, &registry, &[(&["schedule", "g3prop1"], &row)])
            .unwrap();
    }
    let repo = EngineScheduleRepo::new(hub.clone());
    assert!(repo.get_schedule(&ws, "g3prop1").unwrap().is_none());
    runtime.set_remote_sync_handle(remote.clone());
    let principal = |workspace: &str, session: &str, user: &str| VerifiedPrincipal::AgentSession {
        workspace_id: WorkspaceId(workspace.into()),
        session_id: SessionId(session.into()),
        machine_id: MachineId("machine-p2d2".into()),
        account_id: Some(UserId(user.into())),
    };
    let edit = AppCommand::ProposeScheduleEdit {
        workspace_id: ws.clone(),
        invoking_session_id: sid.clone(),
        schedule_id: "g3prop1".into(),
        request_id: "g3edit1".into(),
        patch: ScheduleEditPatch {
            title: Some("Edited digest".into()),
            prompt_text: Some("Collect merged PRs".into()),
            rule: None,
        },
    };
    for foreign in [
        principal("another", &sid.0, "alice"),
        principal(&ws.0, "another", "alice"),
        principal(&ws.0, &sid.0, "bob"),
    ] {
        assert_eq!(
            runtime
                .execute_async(&foreign, edit.clone())
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert!(repo.get_schedule(&ws, "g3prop1").unwrap().is_none());
    }
    let caller = principal(&ws.0, &sid.0, "alice");
    for _ in 0..2 {
        let AppResponse::ScheduleProposed(out) =
            runtime.execute_async(&caller, edit.clone()).await.unwrap()
        else {
            panic!("expected edit proposal")
        };
        assert_eq!(out.schedule_id.as_deref(), Some("g3prop1"));
        assert_eq!(out.status, "pending_confirmation");
        // Replaying a complete record must still work after the connection drops.
        remote.online.store(false, Ordering::SeqCst);
    }
    let entries = hub.read_loro_session_history_entries(&ws, &sid.0).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["id"], "schedule-edit-proposal-g3edit1");
    let meta = &entries[0]["items"][0]["meta"];
    assert_eq!(meta["baseActivityId"], "proposal-g3prop1");
    assert_eq!(meta["patch"]["prompt"], "Collect merged PRs");
    assert_eq!(
        repo.get_schedule(&ws, "g3prop1").unwrap().unwrap().title,
        "Proposed digest"
    );

    hub.flock_put_batch(&ws, &registry, &[(&["tombstone", "g3prop1"], &json!(true))])
        .unwrap();
    assert_eq!(
        runtime.execute_async(&caller, edit).await.unwrap_err().kind,
        PortErrorKind::NotFound
    );
}
