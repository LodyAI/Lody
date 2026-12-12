use super::*;

#[test]
fn remote_refresh_merges_plain_rows_without_erasing_sessions_or_e2ee_state() {
    let dir = tempfile::tempdir().expect("tempdir");
    let catalog_path = dir.path().join("workspace-catalog.json");
    let sessions = json!([{
        "sessionId": "session-1",
        "workspaceId": "ws-plain",
        "origin": "offline",
        "authorUserId": "user-1",
        "cachedAt": 123
    }]);
    let access_snapshot = json!({"ownerUserId": "owner-1", "verifiedAt": "verified-before"});
    let member_snapshots = json!([{
        "requesterUserId": "member-1",
        "ownerUserId": "owner-1",
        "machineId": "machine-1",
        "verifiedAt": "member-verified"
    }]);
    let e2ee_workspace = json!({
        "workspaceId": "ws-e2ee",
        "name": "Encrypted",
        "slug": "encrypted",
        "role": "owner",
        "contentMode": "e2ee",
        "genesisHash": "11".repeat(32),
        "state": "active",
        "cachedAt": 77,
        "machine": {"machineId": "machine-1", "machineName": "Old Mac", "cachedAt": 77},
        "customNodeField": {"keep": true}
    });
    fs::write(
        &catalog_path,
        serde_json::to_vec(&json!({
            "version": 1,
            "identity": {"userId": "user-1", "identityExtension": "keep"},
            "machine": {"machineId": "machine-1", "machineName": "Old Mac"},
            "workspaces": [
                {
                    "workspaceId": "ws-plain",
                    "name": "Old name",
                    "slug": "plain",
                    "role": "member",
                    "contentMode": "plaintext",
                    "state": "active",
                    "cachedAt": 10,
                    "machine": {"machineId": "machine-1", "machineName": "Old Mac", "cachedAt": 10},
                    "accessSnapshot": access_snapshot,
                    "memberAccessSnapshots": member_snapshots,
                    "nodeExtension": {"preserve": true}
                },
                e2ee_workspace
            ],
            "sessions": sessions,
            "nodeTopLevel": {"preserve": true}
        }))
        .expect("encode catalog"),
    )
    .expect("seed catalog");

    let bootstrap = RemoteCatalogBootstrap {
        user_id: "user-1".to_string(),
        machine_name: Some("New Mac".to_string()),
        workspaces: vec![
            lody_app::RemoteCatalogWorkspace {
                workspace_id: "ws-plain".to_string(),
                name: "Plain updated".to_string(),
                slug: "plain".to_string(),
                role: "owner".to_string(),
            },
            lody_app::RemoteCatalogWorkspace {
                workspace_id: "ws-new".to_string(),
                name: "New plain".to_string(),
                slug: "new-plain".to_string(),
                role: "member".to_string(),
            },
        ],
    };
    write_remote_workspace_catalog(&catalog_path, "machine-1", "Fallback", &bootstrap, 999);

    let written: Value = serde_json::from_slice(&fs::read(&catalog_path).expect("read catalog"))
        .expect("parse catalog");
    assert_eq!(written.get("sessions"), Some(&sessions));
    assert_eq!(
        written.get("nodeTopLevel"),
        Some(&json!({"preserve": true}))
    );
    assert_eq!(
        written.pointer("/identity/identityExtension"),
        Some(&json!("keep"))
    );
    let workspaces = written
        .get("workspaces")
        .and_then(Value::as_array)
        .expect("workspaces");
    let plain = workspaces
        .iter()
        .find(|workspace| workspace.get("workspaceId").and_then(Value::as_str) == Some("ws-plain"))
        .expect("plain workspace");
    assert_eq!(plain.get("accessSnapshot"), Some(&access_snapshot));
    assert_eq!(plain.get("memberAccessSnapshots"), Some(&member_snapshots));
    assert_eq!(plain.get("nodeExtension"), Some(&json!({"preserve": true})));
    assert_eq!(
        plain.get("name").and_then(Value::as_str),
        Some("Plain updated")
    );
    assert_eq!(
        plain.get("contentMode").and_then(Value::as_str),
        Some("plaintext")
    );
    let encrypted = workspaces
        .iter()
        .find(|workspace| workspace.get("workspaceId").and_then(Value::as_str) == Some("ws-e2ee"))
        .expect("encrypted workspace");
    assert_eq!(encrypted, &e2ee_workspace);
    let new_plain = workspaces
        .iter()
        .find(|workspace| workspace.get("workspaceId").and_then(Value::as_str) == Some("ws-new"))
        .expect("new plain workspace");
    assert!(new_plain.get("accessSnapshot").is_none());
    let cached = read_cached_remote_workspace_catalog(&catalog_path).expect("cached catalog");
    assert_eq!(
        cached
            .workspaces
            .iter()
            .map(|workspace| workspace.workspace_id.as_str())
            .collect::<Vec<_>>(),
        ["ws-new", "ws-plain"]
    );
}
