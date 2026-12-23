use lody_mobile_projection::{
    Catalog, CatalogDeltaEmitter, CatalogDeltaTable, CatalogLabels, CatalogRun, FlockRow,
    MachinePresenceState, build_agent_providers_list, build_agent_role_snapshot,
    build_creation_options, build_local_projects_machines, build_mcp_catalog, build_project_groups,
    merge_workspace_catalog, project_machine_presence, project_rows,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Mirrors `CatalogDelta.swift` + `CatalogRows.swift` + `SessionCatalog.swift` strict validation.
struct SwiftCatalogVerifier {
    revision: u64,
    projects: Vec<String>,
    sessions: Vec<String>,
    metadata: Vec<String>,
}

impl SwiftCatalogVerifier {
    fn new() -> Self {
        Self {
            revision: 0,
            projects: Vec::new(),
            sessions: Vec::new(),
            metadata: Vec::new(),
        }
    }

    fn apply_envelopes(
        &mut self,
        envelopes: &[lody_mobile_projection::RuntimeEventEnvelope],
    ) -> Value {
        let mut deltas = Vec::new();
        let mut synced_rev: Option<u64> = None;
        for env in envelopes {
            assert_eq!(env.v, 1);
            assert!(env.generation >= 1);
            assert_eq!(env.kind, "event");
            match env.method.as_str() {
                "catalogDelta" => {
                    let ev: lody_mobile_projection::CatalogDeltaEvent =
                        serde_json::from_value(env.payload.clone())
                            .expect("decode CatalogDeltaEvent");
                    deltas.push(ev);
                }
                "synced" => {
                    let ev: lody_mobile_projection::SyncedEvent =
                        serde_json::from_value(env.payload.clone()).expect("decode SyncedEvent");
                    synced_rev = Some(ev.revision);
                }
                other => panic!("unexpected envelope method in delta batch: {other}"),
            }
        }
        let synced = synced_rev.expect("batch must end with synced");
        if deltas.is_empty() {
            assert!(self.revision > 0 && self.revision == synced);
            return self.saved_catalog_json();
        }
        let first = &deltas[0];
        assert_eq!(first.index, 0);
        assert_eq!(first.total, deltas.len());
        assert!(first.total <= 4096);
        assert_eq!(first.revision, synced);
        assert!(synced > self.revision);

        let reset = first.base_revision == 0;
        let mut tables_seen = std::collections::HashSet::new();
        let mut by_table: BTreeMap<CatalogDeltaTable, Vec<CatalogRun>> = BTreeMap::new();

        for (expected_idx, frame) in deltas.iter().enumerate() {
            assert_eq!(frame.index, expected_idx);
            assert_eq!(frame.total, first.total);
            assert_eq!(frame.revision, first.revision);
            assert_eq!(frame.base_revision, first.base_revision);
            tables_seen.insert(frame.table);
            for run in &frame.runs {
                if let CatalogRun::Insert { rows } = run {
                    // CatalogDelta.swift:43 `guard !insert.rows.isEmpty else { throw Failure.gap }`
                    assert!(
                        !rows.is_empty(),
                        "empty insert run violates CatalogDelta.swift:43"
                    );
                }
            }
            by_table
                .entry(frame.table)
                .or_default()
                .extend(frame.runs.clone());
        }

        if reset {
            assert_eq!(tables_seen.len(), 3, "reset batch must cover all 3 tables");
        } else {
            assert_eq!(first.base_revision, self.revision);
            assert_eq!(synced - 1, self.revision);
        }

        self.projects = apply_runs(
            by_table.get(&CatalogDeltaTable::Projects),
            if reset { &[] } else { &self.projects },
        );
        self.sessions = apply_runs(
            by_table.get(&CatalogDeltaTable::Sessions),
            if reset { &[] } else { &self.sessions },
        );
        self.metadata = apply_runs(
            by_table.get(&CatalogDeltaTable::Metadata),
            if reset { &[] } else { &self.metadata },
        );
        self.revision = synced;
        self.saved_catalog_json()
    }

    fn saved_catalog_json(&self) -> Value {
        let meta = self.metadata.join("");
        assert!(meta.ends_with('}'), "metadata must end with }}: {meta}");
        let prefix = &meta[..meta.len() - 1];
        let projects = self.projects.join(",");
        let sessions = self.sessions.join(",");
        let saved = format!(
            "{{\"catalog\":{prefix},\"projects\":[{projects}],\"sessions\":[{sessions}]}},\"syncedAt\":1765803516000}}"
        );
        let parsed: Value = serde_json::from_str(&saved).expect("CatalogRows.saved must parse");
        assert!(parsed["catalog"]["machineIds"].is_array());
        assert!(parsed["catalog"]["projects"].is_array());
        assert!(parsed["catalog"]["sessions"].is_array());
        parsed["catalog"].clone()
    }
}

fn apply_runs(runs: Option<&Vec<CatalogRun>>, old: &[String]) -> Vec<String> {
    let Some(runs) = runs else {
        return old.to_vec();
    };
    let mut out = Vec::new();
    let mut used = std::collections::HashSet::new();
    for run in runs {
        match run {
            CatalogRun::Insert { rows } => {
                assert!(!rows.is_empty());
                out.extend(rows.iter().cloned());
            }
            CatalogRun::Copy { source, count } => {
                assert!(*count > 0);
                assert!(*source + *count <= old.len());
                for (offset, item) in old[*source..(*source + *count)].iter().enumerate() {
                    let i = *source + offset;
                    assert!(used.insert(i), "duplicate copy index {i}");
                    out.push(item.clone());
                }
            }
        }
    }
    out
}

fn row(key: Value, value: Value) -> FlockRow {
    FlockRow {
        key: key.as_array().expect("key array").clone(),
        value: Some(value),
    }
}

#[test]
fn empty_catalog_emits_three_frames_with_empty_runs_and_passes_swift_decoder() {
    let mut emitter = CatalogDeltaEmitter::new();
    let empty = Catalog::default();
    let (changed, envs) = emitter
        .emit_envelopes(1, Some("ws-empty".into()), Some(1000), &empty, 0, 1)
        .expect("emit empty");
    assert!(changed);
    assert_eq!(envs.len(), 4);
    assert_eq!(envs[0].method, "catalogDelta");
    assert_eq!(envs[0].payload["table"], json!("projects"));
    assert_eq!(envs[0].payload["runs"], json!([]));
    assert_eq!(envs[1].payload["table"], json!("sessions"));
    assert_eq!(envs[1].payload["runs"], json!([]));
    assert_eq!(envs[2].payload["table"], json!("metadata"));
    assert_eq!(envs[3].method, "synced");
    assert_eq!(envs[3].payload["revision"], json!(1));

    let mut verifier = SwiftCatalogVerifier::new();
    let cat = verifier.apply_envelopes(&envs);
    assert_eq!(cat["projects"], json!([]));
    assert_eq!(cat["sessions"], json!([]));
    assert_eq!(cat["machineIds"], json!([]));
}

#[test]
fn projects_sessions_nullable_fields_prs_and_incremental_deltas_match_golden_contract() {
    let mut meta_rows = vec![
        row(json!(["e", "machine-m1"]), json!(true)),
        row(
            json!(["m", "machine-m1"]),
            json!({
                "name": "Mac Studio",
                "os": "darwin",
                "ownerUserId": "user-1",
                "protocolCapabilities": { "iosSimulator": 1, "androidEmulator": 1, "machineAgentConfig": 1 }
            }),
        ),
        // Active pinned local-project session with tri-state nulls, contextWindow, diff, PRs
        row(json!(["e", "session-s1"]), json!(true)),
        row(json!(["m", "session-s1", "id"]), json!("s1")),
        row(json!(["m", "session-s1", "title"]), json!("Fix catalog")),
        row(json!(["m", "session-s1", "machineId"]), json!("m1")),
        row(json!(["m", "session-s1", "userId"]), json!("user-1")),
        row(
            json!(["m", "session-s1", "createdAt"]),
            json!("2026-12-01T10:00:00.000Z"),
        ),
        row(
            json!(["m", "session-s1", "lastMessageAt"]),
            json!(1765000001000i64),
        ),
        row(json!(["m", "session-s1", "unreadMessageAt"]), json!(null)),
        row(
            json!(["m", "session-s1", "parentConversationId"]),
            json!(null),
        ),
        row(json!(["m", "session-s1", "lastModel"]), json!(null)),
        row(json!(["m", "session-s1", "isPinned"]), json!(true)),
        row(json!(["m", "session-s1", "pinSectionId"]), json!("sec-1")),
        row(
            json!(["m", "session-s1", "status"]),
            json!({ "type": "running" }),
        ),
        row(
            json!(["m", "session-s1", "project"]),
            json!({ "kind": "local", "localProjectId": "lp1", "branch": "main" }),
        ),
        row(
            json!(["m", "session-s1", "contextWindowUsage"]),
            json!({ "size": 200000, "used": 45000 }),
        ),
        row(
            json!(["m", "session-s1", "diffStats"]),
            json!({ "allChange": { "add": 12, "del": 3, "files": 2 } }),
        ),
        row(json!(["m", "session-s1", "workspaceDirty"]), json!(true)),
        row(
            json!(["m", "session-s1", "pullRequests"]),
            json!([
                { "url": "https://github.com/LodyAI/Lody/pull/42", "status": "open" },
                { "url": "https://github.com/LodyAI/Lody/pull/43", "status": "open" }
            ]),
        ),
        row(
            json!([
                "m",
                "session-s1",
                "prLink:https://github.com/lodyai/lody/pull/43"
            ]),
            json!({ "k": "u", "o": "u", "t": 100 }),
        ),
        row(
            json!([
                "m",
                "session-s1",
                "prLink:https://github.com/lodyai/lody/pull/44"
            ]),
            json!({ "k": "l", "o": "u", "t": 101 }),
        ),
        row(
            json!(["m", "session-s1", "autoDelivery"]),
            json!({ "state": "ci", "attempt": 1, "prUrl": "https://github.com/LodyAI/Lody/pull/42", "updatedAt": 1765000002000i64 }),
        ),
        // Archived GitHub session with explicit parentConversationId & lastModel object
        row(json!(["e", "session-s2"]), json!(true)),
        row(json!(["m", "session-s2", "title"]), json!("Archived GH")),
        row(json!(["m", "session-s2", "machineId"]), json!("m1")),
        row(json!(["m", "session-s2", "isArchived"]), json!(true)),
        row(
            json!(["m", "session-s2", "createdAt"]),
            json!("2026-12-01T09:00:00.000Z"),
        ),
        row(
            json!(["m", "session-s2", "parentConversationId"]),
            json!("s1"),
        ),
        row(
            json!(["m", "session-s2", "lastModel"]),
            json!({ "modelId": "claude-sonnet", "name": "Sonnet" }),
        ),
        row(
            json!(["m", "session-s2", "project"]),
            json!({ "kind": "github", "repoFullName": "LodyAI/lody-ios", "branch": "main" }),
        ),
        // Soft-deleted session must be filtered out
        row(json!(["e", "session-del"]), json!(false)),
        row(json!(["m", "session-del", "title"]), json!("Ghost")),
    ];

    let mut machine_rows = BTreeMap::new();
    machine_rows.insert(
        "m1".to_string(),
        vec![
            row(json!(["localProject", "lp1"]), json!({ "name": "Lody Repo", "rootPath": "/Users/dev/lody" })),
            row(json!(["agentConfig", "ag1"]), json!({ "id": "ag1", "machineId": "m1", "name": "Claude", "cliType": "builtin", "agentType": "claude" })),
            row(json!(["acpCapability", "ag1"]), json!({
                "cliType": "builtin",
                "agentType": "claude",
                "acknowledgedSteer": true,
                "provenance": "runtime",
                "models": [{ "modelId": "sonnet", "name": "Sonnet" }],
                "modes": [{ "id": "auto", "name": "Auto" }],
                "configOptions": [
                    { "id": "api_key", "name": "Secret", "type": "select", "options": [{ "value": "x", "name": "x" }] },
                    { "id": "effort", "name": "Effort", "type": "select", "category": "thought_level", "options": [{ "value": "high", "name": "High" }] }
                ],
                "modelReasoningEfforts": { "sonnet": ["high"] }
            })),
        ],
    );

    let ws_rows = vec![
        row(
            json!(["pinSection", "sec-1"]),
            json!({ "id": "sec-1", "name": "Urgent", "orderKey": "a0" }),
        ),
        row(
            json!(["mcpServer", "mcp-1"]),
            json!({
                "id": "mcp-1",
                "name": "GitHub",
                "transport": "http",
                "connection": { "transport": "http", "url": "https://mcp.example/github" },
                "enabledByDefault": true
            }),
        ),
        row(
            json!([
                "projectMcpDefault",
                "[\"v1\",\"github\",\"LodyAI/lody-ios\"]"
            ]),
            json!({ "ids": ["mcp-1"] }),
        ),
    ];

    let cat1 = merge_workspace_catalog(
        &meta_rows,
        &machine_rows,
        &ws_rows,
        &[],
        &CatalogLabels::default(),
    );
    assert_eq!(cat1.sessions.len(), 2);
    let s1 = &cat1.sessions[0];
    assert_eq!(s1.id, "s1");
    assert_eq!(s1.project_id, "m1:local:lp1");
    assert_eq!(s1.status, "running");
    assert!(s1.pinned);
    assert_eq!(s1.pin_section_id.as_deref(), Some("sec-1"));
    assert_eq!(s1.last_model, Some(None));
    assert_eq!(s1.parent_conversation_id, Some(None));
    assert_eq!(s1.unread_message_at, Some(None));
    assert_eq!(s1.pull_requests.len(), 1);
    assert_eq!(s1.pull_requests[0].number, 42);
    assert_eq!(s1.pull_request_links.as_ref().map(Vec::len), Some(1));
    assert_eq!(s1.workspace_dirty, Some(true));

    let s2 = &cat1.sessions[1];
    assert_eq!(s2.id, "s2");
    assert_eq!(s2.project_id, "github:LodyAI/lody-ios");
    assert!(s2.archived);
    assert_eq!(s2.parent_conversation_id, Some(Some("s1".to_string())));

    let lp1 = cat1
        .projects
        .iter()
        .find(|p| p.id == "m1:local:lp1")
        .expect("lp1");
    assert_eq!(lp1.name, "Lody Repo");
    assert_eq!(lp1.root_path, "/Users/dev/lody");

    // Emit baseline and verify with Swift decoder
    let mut emitter = CatalogDeltaEmitter::new();
    let mut verifier = SwiftCatalogVerifier::new();
    let (_, envs1) = emitter
        .emit_envelopes(2, Some("ws-1".into()), Some(1000), &cat1, 0, 3)
        .expect("emit baseline");
    let decoded1 = verifier.apply_envelopes(&envs1);
    assert_eq!(decoded1["sessions"].as_array().map(Vec::len), Some(2));
    assert_eq!(decoded1["sessions"][0]["lastModel"], json!(null));
    assert_eq!(decoded1["sessions"][0]["unreadMessageAt"], json!(null));
    assert_eq!(decoded1["sessions"][0]["parentConversationId"], json!(null));

    // Rename s1 -> incremental delta must copy s2 and insert s1 without touching projects
    meta_rows.push(row(
        json!(["m", "session-s1", "title"]),
        json!("Renamed catalog"),
    ));
    let cat2 = merge_workspace_catalog(
        &meta_rows,
        &machine_rows,
        &ws_rows,
        &cat1.projects,
        &CatalogLabels::default(),
    );
    let (changed2, envs2) = emitter
        .emit_envelopes(2, Some("ws-1".into()), Some(2000), &cat2, 0, 3)
        .expect("emit incremental");
    assert!(changed2);
    assert_eq!(envs2[0].payload["baseRevision"], json!(1));
    assert_eq!(envs2[0].payload["revision"], json!(2));
    assert_eq!(envs2[0].payload["table"], json!("sessions"));
    let decoded2 = verifier.apply_envelopes(&envs2);
    assert_eq!(decoded2["sessions"][0]["title"], json!("Renamed catalog"));

    // Reset + emit -> baseRevision: 0, revision: 3, all 3 tables
    emitter.reset();
    let (_, envs3) = emitter
        .emit_envelopes(2, Some("ws-1".into()), Some(3000), &cat2, 0, 3)
        .expect("emit reset");
    assert_eq!(envs3[0].payload["baseRevision"], json!(0));
    assert_eq!(envs3[0].payload["revision"], json!(3));
    let decoded3 = verifier.apply_envelopes(&envs3);
    assert_eq!(decoded3["sessions"][0]["title"], json!("Renamed catalog"));

    // Presence + S1 creationOptions / localProjects / agentProviders / agentRoles / mcpCatalog
    let pres_val = json!({ "kind": "machine", "machineId": "m1", "instanceId": "i1", "updatedAt": 1765000000000i64 });
    let presence =
        project_machine_presence([("machine:m1:i1", Some(&pres_val))], 1765000005000, true);
    assert_eq!(presence.state, MachinePresenceState::Live);
    assert_eq!(presence.online_machine_ids, vec!["m1".to_string()]);

    let opts = build_creation_options(
        Some("m1:local:lp1"),
        "00000000-0000-4000-8000-000000000099".to_string(),
        &meta_rows,
        &machine_rows,
        Some("user-1"),
        &presence,
        false,
        false,
    )
    .expect("creationOptions");
    assert_eq!(opts.availability.as_deref(), Some("online"));
    assert_eq!(opts.agents.len(), 1);
    assert_eq!(opts.capabilities.len(), 1);
    let cap_opts = opts.capabilities[0]
        .config_options
        .as_ref()
        .expect("configOptions");
    assert!(cap_opts.iter().all(|o| match o {
        lody_mobile_projection::ConfigOption::Select { id, .. }
        | lody_mobile_projection::ConfigOption::Boolean { id, .. } => id != "api_key",
    }));

    let lp_machines =
        build_local_projects_machines("ws-1", "user-1", false, false, &meta_rows, &presence);
    assert_eq!(lp_machines.len(), 1);
    assert!(lp_machines[0].can_add);

    let providers =
        build_agent_providers_list(&meta_rows, &machine_rows, Some("user-1"), &presence, None)
            .expect("agentProviders");
    assert_eq!(providers.providers.len(), 1);

    let roles = build_agent_role_snapshot(&ws_rows, &meta_rows, &machine_rows, "user-1", &presence);
    assert!(roles.roles.is_empty());
    assert_eq!(roles.agents.len(), 1);

    let groups = build_project_groups(&ws_rows, &machine_rows);
    assert!(groups.groups.is_empty());

    let mcp = build_mcp_catalog(&ws_rows, true);
    assert_eq!(mcp.servers.len(), 1);
    assert_eq!(
        mcp.project_defaults.get("github:lodyai/lody-ios"),
        Some(&vec!["mcp-1".to_string()])
    );
}

/// GitHub merge queue (`m = 'q'`): only an open PR is queued. A merged/closed lifecycle or a
/// draft drops the stale mark, and `status` never carries a queued value so older apps that
/// ignore unknown merge codes still show Open.
#[test]
fn merge_queue_mark_reaches_apps_only_for_open_pull_requests() {
    let url = |n: u64| format!("https://github.com/LodyAI/Lody/pull/{n}");
    let mut meta_rows = vec![
        row(json!(["e", "session-s1"]), json!(true)),
        row(json!(["m", "session-s1", "id"]), json!("s1")),
        row(json!(["m", "session-s1", "title"]), json!("Queue")),
        row(json!(["m", "session-s1", "machineId"]), json!("m1")),
        row(
            json!(["m", "session-s1", "createdAt"]),
            json!("2026-12-01T10:00:00.000Z"),
        ),
        row(
            json!(["m", "session-s1", "pullRequests"]),
            json!([
                { "url": url(1), "status": "open" },
                { "url": url(2), "status": "open" },
                { "url": url(3), "status": "merged" },
                { "url": url(4), "status": "draft" },
                { "url": url(5), "status": "open" },
                { "url": url(6), "status": "open" }
            ]),
        ),
        row(
            json!(["m", "session-s1", "pullRequestState"]),
            json!({
                url(1): { "s": "s", "m": "q" },
                url(2): { "s": "s", "m": "q" },
                url(3): { "m": "q" },
                url(4): { "m": "q" },
                url(5): { "m": "c" },
                url(6): { "m": "z" }
            }),
        ),
    ];
    // PR 2's association still says open, but the machine lifecycle register says closed.
    meta_rows.push(row(
        json!([
            "m",
            "session-s1",
            "prLifecycle:machine:https://github.com/lodyai/lody/pull/2"
        ]),
        json!({ "s": "closed", "u": 10 }),
    ));

    let cat = merge_workspace_catalog(
        &meta_rows,
        &BTreeMap::new(),
        &[],
        &[],
        &CatalogLabels::default(),
    );
    let prs = serde_json::to_value(&cat.sessions[0].pull_requests).expect("serialize PRs");
    let wire: Vec<(Value, Value, Value)> = prs
        .as_array()
        .expect("PR array")
        .iter()
        .map(|pr| {
            (
                pr["number"].clone(),
                pr["status"].clone(),
                pr["merge"].clone(),
            )
        })
        .collect();
    assert_eq!(
        wire,
        vec![
            (json!(1), json!("open"), json!("q")),
            (json!(2), json!("closed"), Value::Null),
            (json!(3), json!("merged"), Value::Null),
            (json!(4), json!("draft"), Value::Null),
            (json!(5), json!("open"), json!("c")),
            (json!(6), json!("open"), Value::Null),
        ]
    );
    assert_eq!(prs[0]["ci"], json!("s"));
}

#[test]
fn project_rows_preserves_smoke_default_labels() {
    let meta_rows = vec![
        row(json!(["e", "session-plain"]), json!(true)),
        row(json!(["m", "session-plain", "machineId"]), json!("m1")),
    ];
    let cat = project_rows(&meta_rows, "meta", &CatalogLabels::default());
    assert_eq!(cat.sessions[0].title, "Untitled session");
    assert_eq!(cat.sessions[0].status, "Unknown");
    assert_eq!(cat.sessions[0].project_id, "m1:unassigned");
}
