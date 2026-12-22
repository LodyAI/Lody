use super::*;

pub(super) struct EncryptedFixture {
    pub(super) dir: std::path::PathBuf,
    pub(super) cloud: Arc<SimStreamsCloud>,
    pub(super) rpc: Arc<ScriptedRpcPort>,
    pub(super) rt: Arc<LodyClientRuntime>,
    pub(super) ns: Namespace,
    pub(super) ws: WorkspaceId,
    pub(super) _engine: Arc<RepoEngine>,
    pub(super) _client: Arc<RepoClient>,
    pub(super) _e2ee: Arc<LoroE2eeRuntimeEngine>,
}

pub(super) async fn encrypted_fixture(label: &str, workspace: &str) -> EncryptedFixture {
    let dir = make_temp_dir(label);
    let cloud = SimStreamsCloud::new();
    let rpc = Arc::new(ScriptedRpcPort::new());
    let profile = test_profile(Some("https://sim-streams.invalid".to_string()));
    let (engine, client, e2ee, rt) = start_encrypted_sim_runtime(
        &dir,
        Arc::clone(&cloud),
        Arc::clone(&rpc),
        Arc::new(MemKekPort::default()),
        Arc::new(SimControlCloud::default()),
        profile,
        "u-enc",
        "tok-enc-sim",
        1_760_000_000_000,
    )
    .await;

    let ws = WorkspaceId(workspace.to_string());
    let _ = e2ee
        .execute_e2ee_command(
            &ws,
            "create_group",
            json!({ "userId": "u-enc", "membershipId": hex::encode([0x55u8; 16]) }),
        )
        .await
        .expect("create encrypted group");
    let enc_mode = e2ee.workspace_security_mode(&ws);
    attach_workspace(&rt, &ws).await;
    let ns_cfg = VerifiedNamespaceEncryption::from_security_mode(&ws, &enc_mode)
        .expect("verified enc")
        .into_namespace_config(None);
    let ns = client.namespace(&ws.0, ns_cfg);
    seed_machine(
        &ns,
        &ws,
        "m-enc",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;

    EncryptedFixture {
        dir,
        cloud,
        rpc,
        rt,
        ns,
        ws,
        _engine: engine,
        _client: client,
        _e2ee: e2ee,
    }
}

async fn role_proposal(f: &EncryptedFixture) -> (SessionId, RoostHandle) {
    let sid = SessionId("22222222-2222-4222-8222-222222222291".into());
    seed_session_meta(&f.ns, &sid, "m-enc", "roost").await;
    let room = session_roost_id(&f.ws, &sid);
    let roost = f.ns.roost(room.clone());
    seal_roost_turn(
        &roost,
        [0x99; 32],
        "message",
        "sys-role",
        "primary",
        json!({
            "id": "sys-role", "role": "system", "timestamp": "2026-12-18T00:00:00.000Z",
            "items": [{
                "type": "system_notice", "itemId": "item-role", "name": "agent_role_proposal",
                "meta": {
                    "roleId": "role-roost-1", "requesterUserId": "u-enc",
                    "command": {
                        "action": "create", "name": "Reviewer", "description": "Roost role",
                        "promptPrefix": "Review carefully", "machineId": "m-enc", "agentConfigId": "cfg-1"
                    }
                }
            }]
        }),
        vec![],
    ).await;
    sync_rooms_ok(
        &f.ns,
        vec![
            RoomKey::meta(),
            RoomKey::flock(machine_flock_id(&f.ws, "m-enc")),
            RoomKey::new(RoomKind::RoostStream, room),
        ],
    )
    .await;
    (sid, roost)
}

async fn decide(f: &EncryptedFixture, sid: &SessionId, decision: &str) -> PortResult<Value> {
    f.rt.runtime_call(
        Some(&f.ws),
        "decideProposal",
        json!({
            "workspaceId": f.ws.0, "sessionId": sid.0, "entryId": "sys-role",
            "itemId": "item-role", "decision": decision
        }),
    )
    .await
}

async fn assert_saved(roost: &RoostHandle, count: usize) {
    let raw = read_all_roost_turns(roost).await;
    assert_eq!(raw.len(), count);
    assert!(
        read_supp_table_records(roost, b"supp:", b"supp;")
            .await
            .is_empty()
    );
    let entries = reconstruct_roost_entries_with_options(
        &raw,
        &RoostProjectionOptions {
            encrypted: true,
            ..Default::default()
        },
    );
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["items"][0]["meta"]["outcome"], "saved");
}

#[tokio::test]
async fn role_must_reach_workspace_before_roost_acceptance() {
    let f = encrypted_fixture("role-first", "ews-role-first").await;
    let (sid, roost) = role_proposal(&f).await;
    let filter = "%3Awf%3Aworkspace";
    f.cloud
        .set_sticky_fault(SimOp::AppendBatch, filter, Some(SimFault::Forbidden))
        .await;
    assert_eq!(
        decide(&f, &sid, "accept").await.unwrap_err().message,
        "workspace_read_only"
    );
    assert_eq!(read_all_roost_turns(&roost).await.len(), 1);
    f.cloud
        .set_sticky_fault(SimOp::AppendBatch, filter, None)
        .await;
    assert_eq!(
        decide(&f, &sid, "accept").await.unwrap()["outcome"],
        "saved"
    );
    assert_saved(&roost, 2).await;
    drop(std::fs::remove_dir_all(&f.dir));
}

#[tokio::test]
async fn retry_dismiss_then_change_to_accept_on_encrypted_roost() {
    let f = encrypted_fixture("role-change", "ews-role-change").await;
    let (sid, roost) = role_proposal(&f).await;
    let filter = format!("%3Ash%3A{}", sid.0);
    f.cloud
        .set_sticky_fault(SimOp::AppendBatch, &filter, Some(SimFault::Retryable))
        .await;
    for _ in 0..2 {
        assert_eq!(
            decide(&f, &sid, "dismiss").await.unwrap_err().message,
            "proposal_write_unknown"
        );
        assert_eq!(
            read_supp_table_records(&roost, b"supp:", b"supp;")
                .await
                .len(),
            1
        );
        assert_eq!(read_all_roost_turns(&roost).await.len(), 2);
    }
    f.cloud
        .set_sticky_fault(SimOp::AppendBatch, &filter, None)
        .await;
    assert_eq!(
        decide(&f, &sid, "accept").await.unwrap()["outcome"],
        "saved"
    );
    assert_saved(&roost, 3).await;
    drop(std::fs::remove_dir_all(&f.dir));
}

#[tokio::test]
async fn encrypted_permission_refusal_and_retry_reuse_one_signed_response() {
    let f = encrypted_fixture("permission-retry", "ews-permission-retry").await;
    let sid = SessionId("22222222-2222-4222-8222-222222222292".into());
    seed_session_meta(&f.ns, &sid, "m-enc", "roost").await;
    let room = session_roost_id(&f.ws, &sid);
    let roost = f.ns.roost(room.clone());
    seal_roost_turn(&roost, [0x99; 32], "message", "asst-perm", "primary", json!({
        "id":"asst-perm","role":"assistant","userTurnId":"u-0","timestamp":"2026-12-18T00:00:00.000Z",
        "items":[{"type":"tool_call","toolCallId":"tc-1","title":"Run tool",
            "permissionRequest":{"requestId":"req-retry","options":[
                {"optionId":"allow-once","name":"Allow once","kind":"allow_once"},
                {"optionId":"deny-once","name":"Deny","kind":"reject_once"}
            ]}
        }]
    }), vec![]).await;
    sync_rooms_ok(
        &f.ns,
        vec![
            RoomKey::meta(),
            RoomKey::flock(machine_flock_id(&f.ws, "m-enc")),
            RoomKey::new(RoomKind::RoostStream, room),
        ],
    )
    .await;
    let answer =
        |option: &str| {
            f.rt.runtime_call(Some(&f.ws),"respondPermission",json!({
        "workspaceId":f.ws.0, "sessionId":sid.0, "requestId":"req-retry", "optionId":option
    }))
        };
    let filter = format!("%3Ash%3A{}", sid.0);
    f.cloud
        .set_sticky_fault(SimOp::AppendBatch, &filter, Some(SimFault::Forbidden))
        .await;
    assert_eq!(
        answer("allow-once").await.unwrap_err().message,
        "workspace_read_only"
    );
    let records = read_supp_table_records(&roost, b"supp:", b"supp;").await;
    assert_eq!(records.len(), 1);
    assert_eq!(records[0]["last_error_403"], true);
    assert_eq!(answer("deny-once").await.unwrap()["state"], "conflict");
    f.cloud
        .set_sticky_fault(SimOp::AppendBatch, &filter, None)
        .await;
    assert_eq!(answer("allow-once").await.unwrap()["state"], "accepted");
    assert!(
        read_supp_table_records(&roost, b"supp:", b"supp;")
            .await
            .is_empty()
    );
    let turns = read_all_roost_turns(&roost).await;
    assert_eq!(turns.len(), 2);
    assert_eq!(
        turns[1].content["lodyHistory"]["segmentId"],
        format!("response:{}", turns[1].owner_hex)
    );
    assert!(turns[1].content["content"]["outcome"]["e2eeIntent"].is_string());
    drop(std::fs::remove_dir_all(&f.dir));
}
