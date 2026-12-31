use super::*;
use crate::workspace::FleetWorkspaceTable;
use lody_agent::UnavailableSorbetControl;
use lody_core::{
    MACHINE_SHARING_V4_DOMAIN, MACHINE_SHARING_V4_VERSION, MachineSharingOuterEnvelope,
    seal_machine_sharing_frame_v1_with_nonce,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::VirtualClock;
use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
use loro_e2ee_core::pq_sig::{
    RND_LEN, composite_sign, derive_control_public_key, derive_device_id, derive_device_p384_key,
    ed25519_public_key,
};
use loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;
use sha2::{Digest, Sha256};

pub(super) struct TestKeys {
    seed: [u8; 32],
    pub(super) device_id: [u8; 32],
    signing_pk: Vec<u8>,
    ctrl_pk: Vec<u8>,
    enc_pk: Vec<u8>,
    tr_pk: Vec<u8>,
}

fn make_test_keys(byte: u8) -> TestKeys {
    let profile = ProtocolProfile::lody_v1();
    let seed = [byte; 32];
    let enc_seed = [byte.wrapping_add(0x40); 32];
    let tr_seed = [byte.wrapping_add(0x80); 32];
    let ctrl_pk = derive_control_public_key(&seed, &profile);
    let p384 = derive_device_p384_key(&seed, &profile);
    let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
    let tr_pk = ed25519_public_key(&tr_seed);
    let device_id = derive_device_id(&profile, &ctrl_pk, p384.public_key(), &enc_pk, &tr_pk);
    TestKeys {
        seed,
        device_id,
        signing_pk: p384.public_key().to_vec(),
        ctrl_pk: ctrl_pk.to_vec(),
        enc_pk: enc_pk.to_vec(),
        tr_pk: tr_pk.to_vec(),
    }
}

fn build_policy_envelope(
    owner: &TestKeys,
    scope: &MachineSharingScope,
    shared_with_team: bool,
) -> MachineSharingOuterEnvelope {
    let profile = ProtocolProfile::lody_v1();
    let req_id = hex::encode([0x1Au8; 16]);
    let body = MachineSharingPolicyBody {
        scope: scope.clone(),
        revision: 1,
        previous_digest: None,
        shared_with_team,
        projects: Vec::new(),
        signer: hex::encode(owner.device_id),
        issued_at: 1_760_000_000_001,
        request_id: req_id,
        sessions: Vec::new(),
    };
    let policy_bytes = body.encode_cbor().expect("encode policy");
    let sig = composite_sign(
        &owner.seed,
        &profile,
        &[0u8; RND_LEN],
        MACHINE_SHARING_V4_DOMAIN,
        &policy_bytes,
    )
    .expect("composite sign");
    MachineSharingOuterEnvelope {
        policy_bytes,
        control_public_key: owner.ctrl_pk.clone(),
        device_signing_public_key: owner.signing_pk.clone(),
        encryption_public_key: owner.enc_pk.clone(),
        transport_public_key: owner.tr_pk.clone(),
        composite_signature: sig.to_vec(),
    }
}

pub(super) struct TestContext {
    pub(super) clock: Arc<VirtualClock>,
    _tmp: tempfile::TempDir,
    pub(super) gateway: E2eeRemoteRpcGateway,
    pub(super) trust: Arc<InMemoryE2eeWorkspaceTrust>,
    pub(super) ws: WorkspaceId,
    pub(super) machine: MachineId,
    pub(super) genesis: [u8; 32],
    pub(super) owner_mem: String,
    pub(super) generation: String,
    pub(super) owner: TestKeys,
    pub(super) member: TestKeys,
    ledger_head: [u8; 32],
}

pub(super) fn setup_gateway() -> TestContext {
    let ws = WorkspaceId("ws-gw-test".to_string());
    let machine = MachineId("m-gw-test".to_string());
    let genesis = [0x11u8; 32];
    let owner_mem = hex::encode([0x22u8; 16]);
    let member_mem = hex::encode([0x33u8; 16]);
    let generation = hex::encode([0xAAu8; 32]);
    let owner = make_test_keys(0x01);
    let member = make_test_keys(0x02);
    let ledger_head = [0x77u8; 32];

    let tmp = tempfile::tempdir().expect("tempdir");
    let hub = LoroEngineHub::open_dir(tmp.path(), machine.clone()).expect("open hub");
    hub.configure_workspace_e2ee(&ws, genesis, [0x09u8; 32], &[])
        .expect("configure workspace e2ee");
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

    let virtual_clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let clock: Arc<dyn ClockPort> = Arc::clone(&virtual_clock) as _;
    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::with_clock(Arc::clone(&clock)));
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: ws.clone(),
        genesis,
        owner_membership_id: owner_mem.clone(),
        generation: generation.clone(),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.upsert_device(
        ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: owner.device_id,
            membership_id: owner_mem.clone(),
            user_id: UserId("u-owner".to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: owner.signing_pk.clone(),
        },
    );
    trust.upsert_device(
        ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: member.device_id,
            membership_id: member_mem,
            user_id: UserId("u-member".to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: member.signing_pk.clone(),
        },
    );
    trust.set_device_transport_key_hex(ws.clone(), owner.device_id, hex::encode(&owner.tr_pk));
    trust.insert_ledger_head(ws.clone(), 1, ledger_head);
    trust.insert_epoch_key(ws.clone(), 1, Zeroizing::new([0x42u8; 32]));

    let save_res = hub
        .control_machine_agents(
            &ws,
            json!({
                "action": "save",
                "operationId": "11111111-1111-4111-8111-111111111111",
                "id": "cfg-sorbet-gw",
                "expectedRevision": null,
                "config": {
                    "id": "cfg-sorbet-gw",
                    "machineId": machine.0,
                    "cliType": "builtin",
                    "agentType": "sorbet",
                    "name": "Sorbet",
                    "env": {},
                }
            }),
        )
        .expect("save sorbet config in owner private store");
    assert_eq!(save_res["ok"], true, "save sorbet config: {save_res}");

    let data_plane = Arc::new(RwLock::new(Some(hub as Arc<dyn DataPlaneSyncPort>)));
    let workspaces = Arc::new(RwLock::new(FleetWorkspaceTable::default()));
    let push_sink = Arc::new(RwLock::new(None));
    let mirror_sink = Arc::new(DaemonStoreMirrorSink::new(
        machine.clone(),
        Arc::clone(&clock),
        workspaces,
        Arc::clone(&data_plane),
        push_sink,
    ));
    let gateway = E2eeRemoteRpcGateway::new(
        machine.clone(),
        clock,
        engine,
        data_plane,
        Arc::clone(&trust) as Arc<dyn E2eeWorkspaceTrustPort>,
        Arc::new(UnavailableSorbetControl),
        mirror_sink,
    );
    TestContext {
        _tmp: tmp,
        clock: virtual_clock,
        gateway,
        trust,
        ws,
        machine,
        genesis,
        owner_mem,
        generation,
        owner,
        member,
        ledger_head,
    }
}

pub(super) fn publish_active_v4(
    ctx: &TestContext,
    scope: &MachineSharingScope,
    shared_with_team: bool,
    use_content_v1: bool,
) {
    let profile = ProtocolProfile::lody_v1();
    let outer = build_policy_envelope(&ctx.owner, scope, shared_with_team);
    let frame = if use_content_v1 {
        let p384 = derive_device_p384_key(&ctx.owner.seed, &profile);
        seal_machine_sharing_frame_v1_with_nonce(
            scope,
            1,
            &[0x42u8; 32],
            &ctx.owner.device_id,
            p384.private_scalar().as_slice(),
            &outer,
            &[0x51u8; CONTENT_NONCE_BYTES],
        )
        .expect("seal content-v1")
    } else {
        outer.encode_cbor().expect("raw cbor")
    };
    let digest = hex::encode(Sha256::digest(&frame));
    let orig = MachineSharingV4 {
        version: MACHINE_SHARING_V4_VERSION,
        scope: scope.clone(),
        revision: 1,
        digest: digest.clone(),
        previous_digest: None,
        request_id: hex::encode([0x1Au8; 16]),
        frame_hex: hex::encode(&frame),
    };
    ctx.trust
        .set_machine_sharing_head(
            scope,
            MachineSharingReadHeadReply::Active {
                scope: scope.clone(),
                revision: 1,
                digest,
                inline_version: Some(Box::new(orig)),
            },
        )
        .expect("publish active head");
    ctx.gateway.invalidate_machine_sharing_cache();
}

#[tokio::test]
async fn machine_sharing_v4_rejects_raw_cbor_and_accepts_content_v1_envelope() {
    let ctx = setup_gateway();
    let scope = MachineSharingScope {
        workspace_id: ctx.ws.clone(),
        genesis_hash: hex::encode(ctx.genesis),
        machine_id: ctx.machine.clone(),
        owner_membership_id: ctx.owner_mem.clone(),
        generation: ctx.generation.clone(),
    };
    publish_active_v4(&ctx, &scope, true, false);

    // Plaintext CBOR without outer content-v1 encryption must fail closed.
    let err = ctx
        .gateway
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: ctx.ws.clone(),
            machine_id: ctx.machine.clone(),
            request_id: "req-raw-cbor".to_string(),
            method: "machine/ping".to_string(),
            params: json!({}),
            requester_device_id_hex: hex::encode(ctx.member.device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("raw CBOR frame_hex must be rejected");
    assert_eq!(err.kind, PortErrorKind::Unauthorized);

    // content-v1 sealed frame succeeds and authorizes Team sharing on machine/ping.
    publish_active_v4(&ctx, &scope, true, true);
    let auth = ctx
        .gateway
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: ctx.ws.clone(),
            machine_id: ctx.machine.clone(),
            request_id: "req-content-v1".to_string(),
            method: "machine/ping".to_string(),
            params: json!({}),
            requester_device_id_hex: hex::encode(ctx.member.device_id),
            e2ee_intent: None,
        })
        .await
        .expect("content-v1 MachineSharingV4 succeeds");
    assert_eq!(auth.sharing_reason, MachineExecutionAllowReason::Team);

    let member_write = RemoteE2eeRpcEnvelope {
        workspace_id: ctx.ws.clone(),
        machine_id: ctx.machine.clone(),
        request_id: "req-team-write".to_string(),
        method: "code-collab/save-text".to_string(),
        params: json!({"sessionId": "shared"}),
        requester_device_id_hex: hex::encode(ctx.member.device_id),
        e2ee_intent: None,
    };
    let denied = ctx
        .gateway
        .authorize_request_with_replay_async(&member_write, RpcAdmission::JournaledFeature)
        .await
        .expect_err("team sharing cannot authorize a machine-wide write");
    assert_eq!(denied.kind, PortErrorKind::Forbidden);
    let unknown_session = RemoteE2eeRpcEnvelope {
        method: "session/preview-status".to_string(),
        ..member_write
    };
    let denied = ctx
        .gateway
        .authorize_request_with_replay_async(&unknown_session, RpcAdmission::JournaledFeature)
        .await
        .expect_err("a missing session cannot inherit a team-wide grant");
    assert_eq!(denied.kind, PortErrorKind::Forbidden);
}

#[tokio::test]
async fn sorbet_and_agent_config_require_owner_auth_and_reject_team_sharing() {
    let ctx = setup_gateway();
    let profile = ProtocolProfile::lody_v1();
    let scope = MachineSharingScope {
        workspace_id: ctx.ws.clone(),
        genesis_hash: hex::encode(ctx.genesis),
        machine_id: ctx.machine.clone(),
        owner_membership_id: ctx.owner_mem.clone(),
        generation: ctx.generation.clone(),
    };
    publish_active_v4(&ctx, &scope, true, true);

    let sign_for = |keys: &TestKeys, req_id: &str, method: &str, params: &Value| {
        let content_digest = canonical_intent_digest(&json!({
            "v": 1,
            "method": method,
            "params": params,
        }))
        .expect("digest");
        ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis: ctx.genesis,
            workspace_id: ctx.ws.0.clone(),
            target_machine_id: ctx.machine.0.clone(),
            scope: ctx.machine.0.clone(),
            message_id: req_id.to_string(),
            content_digest,
            ledger_position: 1,
            ledger_head: ctx.ledger_head,
        }
        .sign_record_with_device_seed(&keys.seed, keys.device_id, &profile)
        .expect("sign intent")
        .encode_base64url()
        .expect("encode")
    };

    let sorbet_methods = [
        (
            "sorbet/credentials-list",
            json!({ "configId": "cfg-sorbet-gw" }),
        ),
        (
            "sorbet/credentials-logout",
            json!({ "configId": "cfg-sorbet-gw", "providerId": "anthropic" }),
        ),
        (
            "sorbet/providers-list",
            json!({ "configId": "cfg-sorbet-gw" }),
        ),
        (
            "sorbet/providers-create",
            json!({ "configId": "cfg-sorbet-gw", "provider": { "name": "P", "protocol": "openai-responses", "baseUrl": "http://127.0.0.1", "models": [] } }),
        ),
        (
            "sorbet/providers-update",
            json!({ "configId": "cfg-sorbet-gw", "providerId": "p1", "provider": { "name": "P2", "protocol": "openai-responses", "baseUrl": "http://127.0.0.1" } }),
        ),
        (
            "sorbet/providers-delete",
            json!({ "configId": "cfg-sorbet-gw", "providerId": "p1" }),
        ),
        (
            "sorbet/providers-refresh",
            json!({ "configId": "cfg-sorbet-gw" }),
        ),
        ("sorbet/models-list", json!({ "configId": "cfg-sorbet-gw" })),
        ("sorbet/host-settings-get", json!({})),
        ("sorbet/host-settings-update", json!({ "patch": {} })),
        ("sorbet/plugins-scan", json!({})),
        ("sorbet/plugins-config-get", json!({})),
        ("sorbet/plugins-config-update", json!({ "patch": {} })),
        ("sorbet/plugins-entry-configure", json!({ "entryId": "p" })),
        (
            "machine/agent-config",
            json!({ "action": "prepare", "exchangeId": "ex-1" }),
        ),
    ];

    for (idx, (method, params)) in sorbet_methods.iter().enumerate() {
        let rid = format!("req-team-deny-{idx}");
        let intent = sign_for(&ctx.member, &rid, method, params);
        let err = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: rid,
                method: (*method).to_string(),
                params: params.clone(),
                requester_device_id_hex: hex::encode(ctx.member.device_id),
                e2ee_intent: Some(intent),
            })
            .await
            .expect_err("non-owner team member must be rejected for sorbet/agent-config");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "method={method}");

        let owner_rid = format!("req-owner-allow-{idx}");
        if method.starts_with("sorbet/") {
            let missing = ctx
                .gateway
                .authorize_request_with_replay_async(
                    &RemoteE2eeRpcEnvelope {
                        workspace_id: ctx.ws.clone(),
                        machine_id: ctx.machine.clone(),
                        request_id: owner_rid.clone(),
                        method: (*method).to_string(),
                        params: params.clone(),
                        requester_device_id_hex: hex::encode(ctx.owner.device_id),
                        e2ee_intent: None,
                    },
                    RpcAdmission::JournaledFeature,
                )
                .await
                .expect_err("feature framing cannot bypass Sorbet intent verification");
            assert_eq!(missing.kind, PortErrorKind::Unauthorized, "method={method}");
        }
        let owner_intent = sign_for(&ctx.owner, &owner_rid, method, params);
        let ok = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: owner_rid,
                method: (*method).to_string(),
                params: params.clone(),
                requester_device_id_hex: hex::encode(ctx.owner.device_id),
                e2ee_intent: Some(owner_intent),
            })
            .await
            .expect("owner succeeds");
        assert_eq!(ok.sharing_reason, MachineExecutionAllowReason::Owner);
        assert!(ok.caller_is_owner);
    }
}

#[tokio::test]
async fn a2_machine_write_methods_require_owner_auth_and_reject_team_sharing() {
    let ctx = setup_gateway();
    let profile = ProtocolProfile::lody_v1();
    let scope = MachineSharingScope {
        workspace_id: ctx.ws.clone(),
        genesis_hash: hex::encode(ctx.genesis),
        machine_id: ctx.machine.clone(),
        owner_membership_id: ctx.owner_mem.clone(),
        generation: ctx.generation.clone(),
    };
    publish_active_v4(&ctx, &scope, true, true);

    let sign_for = |keys: &TestKeys, req_id: &str, method: &str, params: &Value| {
        let content_digest = canonical_intent_digest(&json!({
            "v": 1,
            "method": method,
            "params": params,
        }))
        .expect("digest");
        ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis: ctx.genesis,
            workspace_id: ctx.ws.0.clone(),
            target_machine_id: ctx.machine.0.clone(),
            scope: ctx.machine.0.clone(),
            message_id: req_id.to_string(),
            content_digest,
            ledger_position: 1,
            ledger_head: ctx.ledger_head,
        }
        .sign_record_with_device_seed(&keys.seed, keys.device_id, &profile)
        .expect("sign intent")
        .encode_base64url()
        .expect("encode")
    };

    let owner_only = [
        (
            "local-project/control",
            json!({ "request": { "type": "local-project/list-roots" } }),
        ),
        (
            "machine/acp-binary-install",
            json!({ "agentType": "claude" }),
        ),
        (
            "machine/agent-config",
            json!({ "action": "prepare", "exchangeId": "ex-a2-1" }),
        ),
    ];

    for (idx, (method, params)) in owner_only.iter().enumerate() {
        let rid = format!("req-a2-team-deny-{idx}");
        let intent = sign_for(&ctx.member, &rid, method, params);
        let err = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: rid.clone(),
                method: (*method).to_string(),
                params: params.clone(),
                requester_device_id_hex: hex::encode(ctx.member.device_id),
                e2ee_intent: Some(intent),
            })
            .await
            .expect_err("non-owner team member must be rejected for machine-write methods");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "method={method}");

        let owner_rid = format!("req-a2-owner-allow-{idx}");
        let owner_intent = sign_for(&ctx.owner, &owner_rid, method, params);
        let ok = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: owner_rid,
                method: (*method).to_string(),
                params: params.clone(),
                requester_device_id_hex: hex::encode(ctx.owner.device_id),
                e2ee_intent: Some(owner_intent),
            })
            .await
            .expect("owner succeeds on machine-write method");
        assert_eq!(ok.sharing_reason, MachineExecutionAllowReason::Owner);
        assert!(ok.caller_is_owner);
    }

    // Team-shared member CAN call machine-read (`machine/acp-binary-status`),
    // is rejected on unshared project/session targets (`ProjectNotShared` / unknown session),
    // and the owner is allowed on those project reads.
    let status_auth = ctx
        .gateway
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: ctx.ws.clone(),
            machine_id: ctx.machine.clone(),
            request_id: "req-a2-team-read-status".to_string(),
            method: "machine/acp-binary-status".to_string(),
            params: json!({ "agentType": "claude" }),
            requester_device_id_hex: hex::encode(ctx.member.device_id),
            e2ee_intent: None,
        })
        .await
        .expect("shared team member allowed on machine/acp-binary-status");
    assert_eq!(
        status_auth.sharing_reason,
        MachineExecutionAllowReason::Team
    );
    assert!(!status_auth.caller_is_owner);

    for (idx, (method, params)) in [
        (
            "local-project/git-state",
            json!({ "localProjectId": "proj-unshared", "requestedByUserId": "u-member" }),
        ),
        (
            "local-project/list-branches",
            json!({ "localProjectId": "proj-unshared", "requestedByUserId": "u-member" }),
        ),
    ]
    .iter()
    .enumerate()
    {
        let denied = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: format!("req-a2-team-unshared-proj-{idx}"),
                method: (*method).to_string(),
                params: params.clone(),
                requester_device_id_hex: hex::encode(ctx.member.device_id),
                e2ee_intent: None,
            })
            .await
            .expect_err("team member cannot read unshared project");
        assert_eq!(denied.kind, PortErrorKind::Forbidden, "method={method}");

        let owner_ok = ctx
            .gateway
            .authorize_request_async(&RemoteE2eeRpcEnvelope {
                workspace_id: ctx.ws.clone(),
                machine_id: ctx.machine.clone(),
                request_id: format!("req-a2-owner-proj-{idx}"),
                method: (*method).to_string(),
                params: params.clone(),
                requester_device_id_hex: hex::encode(ctx.owner.device_id),
                e2ee_intent: None,
            })
            .await
            .expect("owner allowed on project read");
        assert_eq!(owner_ok.sharing_reason, MachineExecutionAllowReason::Owner);
        assert!(owner_ok.caller_is_owner);
    }

    let goal_params = json!({
        "sessionId": "unknown-session",
        "action": "clear",
        "userId": "u-member"
    });
    let goal_rid = "req-a2-team-goal-unshared";
    let goal_digest = canonical_intent_digest(&json!({
        "v": 1,
        "method": "session/goal",
        "params": &goal_params,
    }))
    .expect("digest");
    let goal_intent = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis: ctx.genesis,
        workspace_id: ctx.ws.0.clone(),
        target_machine_id: ctx.machine.0.clone(),
        scope: "unknown-session".to_string(),
        message_id: goal_rid.to_string(),
        content_digest: goal_digest,
        ledger_position: 1,
        ledger_head: ctx.ledger_head,
    }
    .sign_record_with_device_seed(&ctx.member.seed, ctx.member.device_id, &profile)
    .expect("sign intent")
    .encode_base64url()
    .expect("encode");
    let denied_goal = ctx
        .gateway
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: ctx.ws.clone(),
            machine_id: ctx.machine.clone(),
            request_id: goal_rid.to_string(),
            method: "session/goal".to_string(),
            params: goal_params,
            requester_device_id_hex: hex::encode(ctx.member.device_id),
            e2ee_intent: Some(goal_intent),
        })
        .await
        .expect_err("team member cannot control unshared session goal");
    assert_eq!(denied_goal.kind, PortErrorKind::Forbidden);
}

#[tokio::test]
async fn x04_signed_write_request_replay_is_rejected_and_cache_is_bounded() {
    let ctx = setup_gateway();
    let profile = ProtocolProfile::lody_v1();
    let scope = MachineSharingScope {
        workspace_id: ctx.ws.clone(),
        genesis_hash: hex::encode(ctx.genesis),
        machine_id: ctx.machine.clone(),
        owner_membership_id: ctx.owner_mem.clone(),
        generation: ctx.generation.clone(),
    };
    publish_active_v4(&ctx, &scope, false, true);

    let method = "sorbet/host-settings-update";
    let params = json!({ "patch": { "foo": "bar" } });
    let content_digest = canonical_intent_digest(&json!({
        "v": 1,
        "method": method,
        "params": params,
    }))
    .expect("digest");
    let intent = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis: ctx.genesis,
        workspace_id: ctx.ws.0.clone(),
        target_machine_id: ctx.machine.0.clone(),
        scope: ctx.machine.0.clone(),
        message_id: "req-replay-1".to_string(),
        content_digest,
        ledger_position: 1,
        ledger_head: ctx.ledger_head,
    }
    .sign_record_with_device_seed(&ctx.owner.seed, ctx.owner.device_id, &profile)
    .expect("sign intent")
    .encode_base64url()
    .expect("encode");

    let env = RemoteE2eeRpcEnvelope {
        workspace_id: ctx.ws.clone(),
        machine_id: ctx.machine.clone(),
        request_id: "req-replay-1".to_string(),
        method: method.to_string(),
        params,
        requester_device_id_hex: hex::encode(ctx.owner.device_id),
        e2ee_intent: Some(intent),
    };

    assert!(ctx.gateway.authorize_request_async(&env).await.is_ok());
    let replay_err = ctx
        .gateway
        .authorize_request_async(&env)
        .await
        .expect_err("replayed signed write request must fail closed");
    assert_eq!(replay_err.kind, PortErrorKind::Conflict);

    // Verify replay cache stays bounded at REPLAY_CACHE_CAPACITY (4096) and evicts FIFO.
    let mut cache = SignedRequestReplayCache::default();
    for i in 0..(REPLAY_CACHE_CAPACITY + 5) {
        cache
            .record_or_reject(&ctx.ws, ctx.owner.device_id, &format!("req-{i}"))
            .expect("unique request accepted");
    }
    assert_eq!(cache.seen.len(), REPLAY_CACHE_CAPACITY);
    assert_eq!(cache.order.len(), REPLAY_CACHE_CAPACITY);
    // Most recent entries remain deduplicated.
    let dup = cache
        .record_or_reject(
            &ctx.ws,
            ctx.owner.device_id,
            &format!("req-{}", REPLAY_CACHE_CAPACITY + 4),
        )
        .expect_err("recent entry must still reject replay");
    assert_eq!(dup.kind, PortErrorKind::Conflict);
}

#[tokio::test]
async fn session_dispatch_turn_requires_zero_deadline_on_journaled_direct_and_rejects_feature_and_direct()
 {
    let ctx = setup_gateway();
    let profile = ProtocolProfile::lody_v1();
    let scope = MachineSharingScope {
        workspace_id: ctx.ws.clone(),
        genesis_hash: hex::encode(ctx.genesis),
        machine_id: ctx.machine.clone(),
        owner_membership_id: ctx.owner_mem.clone(),
        generation: ctx.generation.clone(),
    };
    publish_active_v4(&ctx, &scope, false, true);
    let journal = RealtimeJournal::new(Arc::new(InMemoryRealtimeJournalStore::new()));
    let input_config = json!({
        "cliType": "builtin",
        "agentType": "claude",
        "prompt": "Run task",
        "inputBlocks": [{ "type": "text", "text": "Run task" }],
    });
    let turn_id = "turn-dispatch-g3-1";
    let sid = "sess-dispatch-g3-1";
    let canon_str = crate::turn_execution_content::turn_execution_content(&input_config).unwrap();
    let canon_val: Value = serde_json::from_str(&canon_str).unwrap();
    let content_digest = canonical_intent_digest(&canon_val).unwrap();
    let intent = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis: ctx.genesis,
        workspace_id: ctx.ws.0.clone(),
        target_machine_id: ctx.machine.0.clone(),
        scope: sid.to_string(),
        message_id: turn_id.to_string(),
        content_digest,
        ledger_position: 1,
        ledger_head: ctx.ledger_head,
    }
    .sign_record_with_device_seed(&ctx.owner.seed, ctx.owner.device_id, &profile)
    .unwrap()
    .encode_base64url()
    .unwrap();

    let make_env = |req_id: &str, e2ee_intent: Option<String>| RemoteE2eeRpcEnvelope {
        workspace_id: ctx.ws.clone(),
        machine_id: ctx.machine.clone(),
        request_id: req_id.to_string(),
        method: "session/dispatch-turn".to_string(),
        params: json!({
            "sessionId": sid,
            "userTurnId": turn_id,
            "userId": "user-1",
            "timestamp": "2026-12-17T00:00:00.000Z",
            "inputConfig": input_config,
        }),
        requester_device_id_hex: hex::encode(ctx.owner.device_id),
        e2ee_intent,
    };
    let make_jreq = |req_id: &str, expires_at_ms: u64| RealtimeJournalRequest {
        key: RealtimeRequestKey {
            genesis: ctx.genesis,
            workspace_id: ctx.ws.clone(),
            target_machine_id: ctx.machine.0.clone(),
            request_id: req_id.to_string(),
        },
        requester_device_id: ctx.owner.device_id,
        expires_at_ms,
        encrypted_frame: vec![1, 2, 3],
    };

    // Direct (non-journaled) stays Forbidden.
    let direct_err = ctx
        .gateway
        .authorize_request_async(&make_env("req-dt-direct", Some(intent.clone())))
        .await
        .expect_err("direct non-journaled must forbid session/dispatch-turn");
    assert_eq!(direct_err.kind, PortErrorKind::Forbidden);

    // JournaledFeature stays Forbidden.
    let feat_err = ctx
        .gateway
        .authorize_and_execute_idempotent_async(
            JournaledRpc::Feature(make_env("req-dt-feat", Some(intent.clone()))),
            &journal,
            make_jreq("req-dt-feat", 1_760_060_000_000),
            1_760_000_000_000,
            None,
            |_, _| async { Ok(vec![9]) },
        )
        .await
        .expect_err("feature lane must forbid session/dispatch-turn");
    assert_eq!(feat_err.kind, PortErrorKind::Forbidden);

    // JournaledDirect with non-zero expiresAt is rejected with Conflict (e2ee_rpc_expiry).
    let exp_err = ctx
        .gateway
        .authorize_and_execute_idempotent_async(
            JournaledRpc::Direct(make_env("req-dt-exp", Some(intent.clone()))),
            &journal,
            make_jreq("req-dt-exp", 1_760_060_000_000),
            1_760_000_000_000,
            None,
            |_, _| async { Ok(vec![9]) },
        )
        .await
        .expect_err("non-zero deadline must be rejected");
    assert_eq!(exp_err.kind, PortErrorKind::Conflict);
    assert_eq!(exp_err.message, "e2ee_rpc_expiry");

    // JournaledDirect with expiresAt == 0 succeeds.
    let ok = ctx
        .gateway
        .authorize_and_execute_idempotent_async(
            JournaledRpc::Direct(make_env("req-dt-ok", Some(intent))),
            &journal,
            make_jreq("req-dt-ok", 0),
            1_760_000_000_000,
            None,
            |_, _| async { Ok(vec![0xAA, 0xBB]) },
        )
        .await
        .expect("zero deadline dispatch must succeed");
    assert_eq!(ok, vec![0xAA, 0xBB]);
}
