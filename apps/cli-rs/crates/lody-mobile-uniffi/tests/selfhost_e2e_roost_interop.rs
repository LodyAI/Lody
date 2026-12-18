//! Tier-2 zero-mock self-host E2E matrix for native mobile Roost Streams
//! (`PR-N4`), driving the real `mobile-selfhost-server.mts --split-origins`,
//! real `sqlite-riverrun` (`lody` & `lody-ec`), real `fake-e2ee-cloud`, real
//! Rust `lody` daemon + `lody-scripted-acp`, real `open_mobile_lody_client_with_ca`,
//! and real TS Native Roost (`@lody/e2ee-core` + `@loro-dev/loro-repo-engine` +
//! `RepoRoostNativeClient`).
//!
//! Scenarios covered (M1-M8):
//! - M1: Capability gating & dual-protocol creation (`sessionHistory >= 5` / `e2eeRoostStreams >= 1`,
//!   fallback to `"loro"`, pre-cap `roost_input_unsupported` with 0 writes).
//! - M2: Plaintext (Rust Mobile <-> Rust Daemon) + Encrypted (Rust Mobile A <-> Paired B)
//!   bidirectional Roost direct writes (`sendTurn`, `guide`/`steer`, `manageMessageQueue(send)`,
//!   atomic `respondPermission` with `kind=4` `e2eeIntent`, `decideProposal` `state:` patch).
//! - M3: Cross-implementation interop (Rust Mobile <-> TS Native Roost): bidirectional
//!   encrypted Roost read/write + real cryptographic `e2eeIntent` (`kind=1` & `kind=4`)
//!   verification in BOTH TypeScript (`@lody/e2ee-core`) and Rust (`lody-core` + `loro-e2ee`).
//! - M4: Multi-page backward pagination (>50 visible primaries interleaved with `state:*`,
//!   `permission_response`, and `supersession`) & `loadOlderSession` until `historyHasMore == false`.
//! - M5: Zero-plaintext triple Canary audit (wire `/__audit/violations`, full server disk scan,
//!   and `riverrun.sqlite` bucket isolation asserting 0 `lody` streams for encrypted workspace).
//! - M6: Live epoch rotation (`0 -> 1`) via device revocation without false `Forbidden`;
//!   auto key catchup decrypts Epoch 1 Roost turns and resumes writing.
//! - M7: Real E2EE Guest read-only (`workspace_read_only`, 0 writes, decrypts history) and
//!   real cryptographically signed `upgrade_required` terminal state (`e2ee_upgrade_required`,
//!   never downgraded to read-only).
//! - M8: Offline cold restart (0 network reads local SQLite Roost cache) + `retryPendingInput` /
//!   `forgetPendingInput` (`#202`) + desktop revocation wiping mobile SQLite Roost rooms via
//!   `drop_namespace` + `roost_writer_seed.bin` lifecycle across revocation vs logout.
#![allow(clippy::disallowed_methods)]

mod roost_interop_support;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
use loro_e2ee::loro_e2ee_core::{DeviceId, GroupId, protocol::ledger::Role};
use roost_interop_support::{
    Env, Events, READY_ENV, SelfhostServer, append_and_seal_roost_turn,
    assert_all_roost_writes_blocked, attach, call, command, compute_rust_perm_digest,
    compute_rust_turn_digest, err_contains, find_file_under, hold_prompt,
    inspect_riverrun_sqlite_streams, namespace_sqlite_path, pair_personal_device,
    permission_request_id, roost_read_all_contents, scan_directory_for_canaries, session_raw,
    sign_owner_set_role_record, sign_owner_upgrade_record, sync_workspace_ok, try_call,
    wait_entered,
};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;

const JOURNEY: &str = "roost_interop_journey";

const CANARY_ROOST_PROMPT: &str = "CANARY_ROOST_PROMPT_9f3c7e1a4b2d8061";
const CANARY_ROOST_STEER: &str = "CANARY_ROOST_STEER_4a8b1c9d2e7f5032";
const CANARY_ROOST_TS_USER: &str = "CANARY_ROOST_TS_USER_7d2e6f1a9c4b8043";
const CANARY_ROOST_TS_REPLY: &str = "CANARY_ROOST_TS_REPLY_3b9e5a2c7f1d6054";
const CANARY_ROOST_EPOCH1: &str = "CANARY_ROOST_EPOCH1_6c1a8d4e2f9b3065";

fn msg_envelope(business_id: &str, content: Value) -> Value {
    json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": business_id,
            "segmentId": "primary",
        },
        "content": content,
        "attachments": [],
    })
}

#[allow(clippy::too_many_arguments)]
fn role_proposal_system_entry(
    entry_id: &str,
    item_id: &str,
    role_id: &str,
    name: &str,
    user_id: &str,
    machine_id: &str,
    agent_cfg: &str,
    ts: &str,
) -> Value {
    json!({
        "id": entry_id,
        "role": "system",
        "timestamp": ts,
        "items": [{
            "type": "system_notice",
            "itemId": item_id,
            "name": "agent_role_proposal",
            "meta": {
                "roleId": role_id,
                "requesterUserId": user_id,
                "command": {
                    "action": "create",
                    "name": name,
                    "description": "Encrypted Roost interop role",
                    "promptPrefix": "Review encrypted Roost turns",
                    "machineId": machine_id,
                    "agentConfigId": agent_cfg,
                }
            }
        }]
    })
}

#[test]
fn selfhost_e2e_roost_interop() {
    let server = SelfhostServer::start();
    let ready_path = server.dir.path().join("ready.json");
    let ready: Value =
        serde_json::from_slice(&std::fs::read(&ready_path).expect("ready")).expect("ready json");
    let status = Command::new(std::env::current_exe().expect("test exe"))
        .args([
            JOURNEY,
            "--exact",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(READY_ENV, &ready_path)
        .env(
            "SSL_CERT_FILE",
            ready["caCertPath"].as_str().expect("caCertPath"),
        )
        .status()
        .expect("run journey");
    assert!(status.success(), "roost interop journey failed: {status}");
}

#[test]
#[ignore = "driven by selfhost_e2e_roost_interop, which owns the server and CA trust"]
fn roost_interop_journey() {
    let ready_path = std::env::var_os(READY_ENV).expect("run via selfhost_e2e_roost_interop");
    let ready: Value =
        serde_json::from_slice(&std::fs::read(ready_path).expect("ready")).expect("ready json");
    let ca_path = PathBuf::from(ready["caCertPath"].as_str().expect("caCertPath"));
    let ca_pem = std::fs::read(&ca_path).expect("ca pem");
    let http = reqwest::Client::builder()
        .add_root_certificate(reqwest::Certificate::from_pem(&ca_pem).expect("ca cert"))
        .build()
        .expect("http client");
    let rt = tokio::runtime::Runtime::new().expect("tokio");
    let mut env = Env {
        ready,
        instance_id: String::new(),
        ca_path,
        http,
        rt,
        data: tempfile::tempdir().expect("data dir"),
    };
    let site = env.url("siteUrl");
    let (_, wk) = env.send(
        env.http
            .get(format!("{site}/.well-known/lody-configuration")),
    );
    env.instance_id = wk["instanceId"].as_str().expect("instanceId").to_string();

    // Register all encrypted canaries BEFORE any encrypted traffic occurs (M5).
    let canaries = [
        ("ROOST_PROMPT", CANARY_ROOST_PROMPT),
        ("ROOST_STEER", CANARY_ROOST_STEER),
        ("ROOST_TS_USER", CANARY_ROOST_TS_USER),
        ("ROOST_TS_REPLY", CANARY_ROOST_TS_REPLY),
        ("ROOST_EPOCH1", CANARY_ROOST_EPOCH1),
    ];
    for (label, value) in canaries {
        env.register_canary(label, value);
    }

    let email_a = env.ready["testAccount"]["email"]
        .as_str()
        .expect("email")
        .to_string();
    let pass_a = env.ready["testAccount"]["password"]
        .as_str()
        .expect("password")
        .to_string();
    let (user_a_id, token_a) = env.sign_in(&email_a, &pass_a);
    let jwt_a = env.convex_jwt(&token_a);

    let ws_plain = env.url("workspaceId");
    let daemon_machine = env.url("machineId");
    let agent_cfg = env.url("agentConfigId");

    // Open Owner Client A (device-a) and verify plaintext workspace + create encrypted workspace.
    let events_a = Arc::new(Events::default());
    let client_a = env.open("device-a", &token_a, &user_a_id, &events_a, false);
    client_a
        .verify_plaintext_workspace(ws_plain.clone())
        .expect("pin plaintext workspace");
    client_a.set_active(true).expect("active client A");
    attach(&client_a, &events_a, &ws_plain, 1);
    events_a.wait_for("plaintext daemon machine online", || {
        events_a.find_since(0, |e| {
            e.contains("onlineMachineIds") && e.contains(&daemon_machine)
        })
    });

    let created_ews = call(
        &client_a,
        "e2eeCreateWorkspace",
        json!({ "name": "Roost Native Interop Vault" }),
    );
    let ews = created_ews["workspaceId"]
        .as_str()
        .expect("ews workspaceId")
        .to_string();
    let ews_genesis_hex = created_ews["genesisHash"]
        .as_str()
        .expect("ews genesisHash")
        .to_string();
    let ews_genesis: GroupId = hex::decode(&ews_genesis_hex)
        .expect("genesis hex")
        .try_into()
        .expect("32B genesis");
    let device_a_id = created_ews["deviceId"]
        .as_str()
        .expect("device A id")
        .to_string();

    // Pair Rust Mobile Device B (device-b) onto `ews`.
    let events_b = Arc::new(Events::default());
    let client_b = env.open("device-b", &token_a, &user_a_id, &events_b, false);
    let device_b_id = pair_personal_device(&client_a, &client_b, &ews, "iPhone Device B");
    client_b.set_active(true).expect("active client B");

    // Onboard real TS Native Roost Peer (Admin) onto `ews` and register two machines in `{ews}:meta`:
    // - `machine_legacy` (sessionHistory: 5, NO e2eeRoostStreams)
    // - `machine_e2ee_roost` (sessionHistory: 5, e2eeRoostStreams: 1)
    let (ts_user_id, ts_token) =
        env.sign_up("TS Desktop Peer", "ts-desktop@lody.local", "pass-ts-123");
    let ts_jwt = env.convex_jwt(&ts_token);
    let ts_state_dir = env.data.path().join("ts-peer-state");
    let ts_invite = call(
        &client_a,
        "e2eeInviteCreate",
        json!({ "workspaceId": ews, "email": "ts-desktop@lody.local", "role": "admin" }),
    );
    let ts_invite_tok = ts_invite["invitationId"]
        .as_str()
        .expect("ts invitationId")
        .to_string();
    let ts_join = env.run_ts_peer(
        "prepare-join",
        &json!({
            "stateDir": ts_state_dir.to_string_lossy(),
            "convexUrl": env.url("convexUrl"),
            "jwt": ts_jwt,
            "userId": ts_user_id,
            "inviteToken": ts_invite_tok,
            "workspaceId": ews,
        }),
    );
    let ts_req_id = ts_join["requestId"].as_str().expect("ts requestId");
    let ts_safety = ts_join["safetyNumber"].as_str().expect("ts safetyNumber");
    let ts_device_id_hex = ts_join["deviceIdHex"]
        .as_str()
        .expect("ts deviceIdHex")
        .to_string();
    let ts_decided = call(
        &client_a,
        "e2eeInviteDecide",
        json!({
            "workspaceId": ews,
            "requestId": ts_req_id,
            "approve": true,
            "confirmedSafetyNumber": ts_safety
        }),
    );
    assert_eq!(ts_decided["ok"], true, "{ts_decided}");

    let machine_legacy = "m-legacy-v5-no-e2ee-roost";
    let machine_e2ee_roost = "m-e2ee-roost-v1";
    let ts_setup = env.run_ts_peer(
        "setup-machines",
        &json!({
            "stateDir": ts_state_dir.to_string_lossy(),
            "convexUrl": env.url("convexUrl"),
            "jwt": ts_jwt,
            "machines": [
                {
                    "machineId": machine_legacy,
                    "name": "Legacy Machine (v5 only)",
                    "protocolCapabilities": { "sessionHistory": 5 }
                },
                {
                    "machineId": machine_e2ee_roost,
                    "name": "E2EE Roost Machine (v5 + e2eeRoostStreams)",
                    "protocolCapabilities": { "sessionHistory": 5, "e2eeRoostStreams": 1 }
                }
            ]
        }),
    );
    assert_eq!(ts_setup["ok"], true, "{ts_setup}");

    // Refresh ledger + attach Client A and Client B to `ews` and wait for both machines to sync.
    let a_cat_from = events_a.len();
    let b_cat_from = events_b.len();
    drop(call(
        &client_a,
        "e2eeRefresh",
        json!({ "workspaceId": ews }),
    ));
    drop(call(
        &client_b,
        "e2eeRefresh",
        json!({ "workspaceId": ews }),
    ));
    attach(&client_a, &events_a, &ews, 2);
    attach(&client_b, &events_b, &ews, 1);
    events_a.wait_for("ews machines synced to client A", || {
        sync_workspace_ok(&client_a, &ews);
        events_a.find_since(a_cat_from, |e| {
            e.contains("catalogDelta")
                && e.contains(machine_legacy)
                && e.contains(machine_e2ee_roost)
        })
    });
    events_b.wait_for("ews machines synced to client B", || {
        sync_workspace_ok(&client_b, &ews);
        events_b.find_since(b_cat_from, |e| {
            e.contains("catalogDelta")
                && e.contains(machine_legacy)
                && e.contains(machine_e2ee_roost)
        })
    });
    let seed_a_b64 = STANDARD.encode([0x41u8; 32]);

    // =========================================================================
    // M1: Capability gating & dual-protocol creation
    // =========================================================================
    println!("[M1] Capability gating & dual-protocol creation...");
    // 1a. Plaintext workspace (Rust daemon advertises sessionHistory: 5, no e2eeRoostStreams) -> "roost"
    let sid_plain_m1 = "11111111-2222-4333-8444-555555550001";
    attach(&client_a, &events_a, &ws_plain, 3);
    let created_plain = call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_m1, "machineId": daemon_machine,
            "agentConfigId": agent_cfg, "title": "M1 Plain Roost", "preferRoost": true
        }),
    );
    assert_eq!(created_plain["state"], "created", "{created_plain}");
    assert_eq!(
        session_raw(&client_a, &ws_plain, sid_plain_m1)["meta"]["historyBackend"],
        "roost"
    );

    // 1b. Encrypted workspace + legacy machine (no e2eeRoostStreams) -> silently falls back to "loro"
    attach(&client_a, &events_a, &ews, 4);
    let sid_enc_fallback = "11111111-2222-4333-8444-555555550002";
    let created_fb = call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ews, "sessionId": sid_enc_fallback, "machineId": machine_legacy,
            "agentConfigId": agent_cfg, "title": "M1 Fallback Loro", "preferRoost": true
        }),
    );
    assert_eq!(created_fb["state"], "created", "{created_fb}");
    assert_eq!(
        session_raw(&client_a, &ews, sid_enc_fallback)["meta"]["historyBackend"],
        "loro",
        "encrypted machine without e2eeRoostStreams must fall back to loro"
    );

    // 1c. Encrypted workspace + e2eeRoostStreams machine with initial prompt -> "roost" + direct Roost turn + e2eeIntent
    let sid_enc_m1 = "11111111-2222-4333-8444-555555550003";
    let init_turn_id = "22222222-3333-4444-8555-666666660001";
    let created_e2ee_roost = call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ews, "sessionId": sid_enc_m1, "machineId": machine_e2ee_roost,
            "agentConfigId": agent_cfg, "title": "M1 E2EE Roost", "preferRoost": true,
            "prompt": format!("M1 initial {CANARY_ROOST_PROMPT}"),
            "turnId": init_turn_id, "userId": user_a_id
        }),
    );
    assert_eq!(
        created_e2ee_roost["state"], "created",
        "{created_e2ee_roost}"
    );
    let raw_m1 = session_raw(&client_a, &ews, sid_enc_m1);
    assert_eq!(raw_m1["meta"]["historyBackend"], "roost");
    assert!(
        raw_m1["doc"]["mq"].as_array().is_none_or(Vec::is_empty),
        "initial Roost prompt must not pollute Loro mq: {raw_m1}"
    );
    assert!(
        raw_m1["doc"]["history"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "initial Roost prompt must not pollute Loro history: {raw_m1}"
    );
    let m1_turns = roost_read_all_contents(&client_a, &ews, sid_enc_m1);
    let m1_init_entry = m1_turns
        .iter()
        .find(|(_, env)| {
            env["lodyHistory"]["businessId"] == init_turn_id
                && env["lodyHistory"]["segmentId"] == "primary"
        })
        .expect("initial Roost turn written to {ews}:sh:{sid_enc_m1}");
    let m1_intent = ExecutionIntentV2::decode_base64url(
        m1_init_entry.1["content"]["e2eeIntent"]
            .as_str()
            .expect("initial turn e2eeIntent"),
    )
    .expect("decode initial e2eeIntent");
    assert_eq!(m1_intent.kind, IntentKind::MemberMessage);
    assert_eq!(hex::encode(m1_intent.signer_device_id), device_a_id);

    // 1d. createTab inherits parent machine and gates historyBackend by that machine's capability
    let tab_legacy_sid = "11111111-2222-4333-8444-555555550008";
    let tab_legacy = call(
        &client_a,
        "createTab",
        json!({
            "workspaceId": ews, "sessionId": tab_legacy_sid,
            "parentSessionId": sid_enc_fallback, "title": "Tab Legacy", "preferRoost": true
        }),
    );
    assert_eq!(tab_legacy["state"], "created", "{tab_legacy}");
    assert_eq!(
        session_raw(&client_a, &ews, tab_legacy_sid)["meta"]["historyBackend"],
        "loro"
    );
    let tab_roost_sid = "11111111-2222-4333-8444-555555550009";
    let tab_roost = call(
        &client_a,
        "createTab",
        json!({
            "workspaceId": ews, "sessionId": tab_roost_sid,
            "parentSessionId": sid_enc_m1, "title": "Tab Roost", "preferRoost": true
        }),
    );
    assert_eq!(tab_roost["state"], "created", "{tab_roost}");
    assert_eq!(
        session_raw(&client_a, &ews, tab_roost_sid)["meta"]["historyBackend"],
        "roost"
    );

    // 1e. Pre-cap encrypted Roost session owned by `machine_legacy` rejects all writes with `roost_input_unsupported` (0 writes)
    let sid_precap = "11111111-2222-4333-8444-555555550004";
    drop(command(
        &client_a,
        json!({
            "domain": "session", "action": "create", "workspace_id": ews, "session_id": sid_precap,
            "payload": {
                "machineId": machine_legacy, "agentConfigId": agent_cfg,
                "cliType": "custom", "agentType": "scripted-acp",
                "title": "Pre-Cap Encrypted Roost", "historyBackend": "roost"
            }
        }),
    ));
    let precap_user_id = "22222222-3333-4444-8555-666666660002";
    let precap_asst_id = "22222222-3333-4444-8555-666666660003";
    let precap_prop_id = "22222222-3333-4444-8555-666666660004";
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews,
        sid_precap,
        &seed_a_b64,
        "precap-u1",
        msg_envelope(
            precap_user_id,
            json!({
                "id": precap_user_id, "role": "user", "userId": user_a_id,
                "author": { "kind": "human", "userId": user_a_id },
                "status": "handled", "read": true, "finished": true,
                "timestamp": "2026-12-18T14:00:00.000Z",
                "items": [{ "type": "text", "text": "Pre-cap history entry" }],
                "inputConfig": { "agentConfigId": agent_cfg, "cliType": "custom", "agentType": "scripted-acp", "prompt": "Pre-cap history entry" }
            }),
        ),
    ));
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews,
        sid_precap,
        &seed_a_b64,
        "precap-a1",
        msg_envelope(
            precap_asst_id,
            json!({
                "id": precap_asst_id, "role": "assistant", "finished": true,
                "timestamp": "2026-12-18T14:00:01.000Z",
                "items": [
                    { "type": "text", "text": "Pre-cap assistant reply" },
                    {
                        "type": "tool_call", "toolCallId": "tc-precap", "title": "Pre-cap tool",
                        "kind": "execute", "status": "pending",
                        "permissionRequest": {
                            "requestId": "perm-precap-1",
                            "options": [{ "optionId": "allow-once", "name": "Allow once", "kind": "allow_once" }]
                        }
                    }
                ]
            }),
        ),
    ));
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews,
        sid_precap,
        &seed_a_b64,
        "precap-p1",
        msg_envelope(
            precap_prop_id,
            role_proposal_system_entry(
                precap_prop_id,
                "prop-precap-1",
                "r-precap",
                "Pre-cap role",
                &user_a_id,
                machine_legacy,
                &agent_cfg,
                "2026-12-18T14:00:02.000Z",
            ),
        ),
    ));
    let precap_ev_from = events_a.runtime_len();
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_precap }),
    ));
    let precap_proj = events_a.wait_for("pre-cap Roost read-only projection", || {
        events_a.find_session_projection_since(precap_ev_from, sid_precap, |p| {
            p["entries"].as_array().is_some_and(|arr| arr.len() >= 3)
        })
    });
    assert_eq!(precap_proj["entries"].as_array().expect("entries").len(), 3);
    let md_precap = call(
        &client_a,
        "conversationMarkdown",
        json!({
            "workspaceId": ews,
            "sessionId": sid_precap,
            "incompleteNotice": "(incomplete)"
        }),
    );
    assert!(
        md_precap["markdown"]
            .as_str()
            .is_some_and(|m| m.contains("Pre-cap history entry")),
        "read-only markdown must work on pre-cap Roost: {md_precap}"
    );
    assert_all_roost_writes_blocked(
        &client_a,
        &ews,
        sid_precap,
        machine_legacy,
        &user_a_id,
        precap_prop_id,
        "perm-precap-1",
        "prop-precap-1",
        precap_user_id,
        "roost_input_unsupported",
    );
    println!("[PASS] M1");

    // =========================================================================
    // M2: Plaintext (Rust Mobile <-> Rust Daemon) + Encrypted (Mobile A <-> Mobile B)
    // =========================================================================
    println!("[M2] Plaintext + Encrypted bidirectional Roost writes...");
    let holds = tempfile::tempdir().expect("hold barriers");

    // 2A. Plaintext Roost with real Rust `lody` daemon + `lody-scripted-acp`:
    attach(&client_a, &events_a, &ws_plain, 5);
    let sid_plain_m2 = "11111111-2222-4333-8444-555555550010";
    drop(call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_m2, "machineId": daemon_machine,
            "agentConfigId": agent_cfg, "title": "M2 Plain Roost", "preferRoost": true
        }),
    ));
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ws_plain, "sessionId": sid_plain_m2 }),
    ));
    let plain_turn_1 = "22222222-3333-4444-8555-666666660010";
    let sent_plain = call(
        &client_a,
        "sendTurn",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_m2, "machineId": daemon_machine,
            "id": plain_turn_1, "text": "Plain Roost direct send M2"
        }),
    );
    assert!(
        matches!(sent_plain["state"].as_str(), Some("accepted" | "uploaded")),
        "plain direct sendTurn failed: {sent_plain}"
    );
    events_a.wait_for("daemon completes plain Roost direct turn", || {
        let turns = roost_read_all_contents(&client_a, &ws_plain, sid_plain_m2);
        turns
            .iter()
            .any(|(_, env)| {
                env["content"]["role"] == "assistant"
                    && env["content"]["finished"] == true
                    && env.to_string().contains("Plain Roost direct send M2")
            })
            .then_some(())
    });
    let plain_doc_after = session_raw(&client_a, &ws_plain, sid_plain_m2);
    assert!(
        plain_doc_after["doc"]["history"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "Roost direct sendTurn must never pollute Loro history: {plain_doc_after}"
    );
    assert!(
        plain_doc_after["doc"]["mq"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "Roost direct sendTurn must never pollute Loro mq: {plain_doc_after}"
    );
    assert_eq!(
        plain_doc_after["doc"]["humanInputReceipts"][plain_turn_1]["userId"],
        user_a_id
    );

    // 2A-ii. Plaintext Roost guide=true & controlTurn(steer) during active hold turn
    let sid_plain_steer = "11111111-2222-4333-8444-555555550011";
    let hold_steer = holds.path().join("roost-m2-steer");
    drop(call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_steer, "machineId": daemon_machine,
            "agentConfigId": agent_cfg, "title": "M2 Plain Steer", "preferRoost": true,
            "prompt": hold_prompt(&hold_steer, "M2 hold turn")
        }),
    ));
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ws_plain, "sessionId": sid_plain_steer }),
    ));
    assert!(
        wait_entered(&events_a, &hold_steer),
        "M2 hold never entered"
    );
    events_a.wait_for("plain hold assistant turn visible", || {
        let turns = roost_read_all_contents(&client_a, &ws_plain, sid_plain_steer);
        turns
            .iter()
            .any(|(_, env)| env["content"]["role"] == "assistant")
            .then_some(())
    });
    let guide_turn_id = "22222222-3333-4444-8555-666666660011";
    let guided = call(
        &client_a,
        "sendTurn",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_steer, "machineId": daemon_machine,
            "id": guide_turn_id, "text": "Plain Roost guide M2", "guide": true
        }),
    );
    assert_eq!(guided["state"], "uploaded", "guide sendTurn: {guided}");
    assert_eq!(
        guided["awaitingGuide"], true,
        "guide awaitingGuide: {guided}"
    );
    let steer_turns = roost_read_all_contents(&client_a, &ws_plain, sid_plain_steer);
    let guide_entry = steer_turns
        .iter()
        .find(|(_, env)| {
            env["lodyHistory"]["businessId"] == guide_turn_id
                && env["lodyHistory"]["segmentId"] == "primary"
        })
        .expect("guide Roost turn missing");
    assert_eq!(guide_entry.1["content"]["status"], "pending_apply");
    assert!(
        guide_entry.1["content"]["inputConfig"]
            .get("_lodyDeliveryKind")
            .is_none(),
        "client must strip _lodyDeliveryKind from primary Roost steer inputConfig: {guide_entry:?}"
    );
    let steer_doc = session_raw(&client_a, &ws_plain, sid_plain_steer);
    assert_eq!(
        steer_doc["doc"]["lodySteerLinks"][guide_turn_id]["mode"], "native",
        "guide must persist lodySteerLinks receipt: {steer_doc}"
    );
    assert!(
        steer_doc["doc"]["history"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "guide must never pollute Loro history"
    );

    // Queue a follow-up during the same hold, then steer it with controlTurn(steer)
    let q_steer_id = "22222222-3333-4444-8555-666666660012";
    let q_res = call(
        &client_a,
        "sendTurn",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_steer, "machineId": daemon_machine,
            "id": q_steer_id, "text": "Queued then steered M2"
        }),
    );
    assert_eq!(q_res["state"], "queued", "expected queued: {q_res}");
    let ctrl_steer = call(
        &client_a,
        "controlTurn",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_steer, "machineId": daemon_machine,
            "action": "steer", "messageId": q_steer_id
        }),
    );
    assert_eq!(
        ctrl_steer["state"], "applied",
        "controlTurn(steer): {ctrl_steer}"
    );
    let after_ctrl_raw = session_raw(&client_a, &ws_plain, sid_plain_steer);
    assert!(
        after_ctrl_raw["doc"]["history"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "controlTurn(steer) must never pollute Loro history"
    );
    assert!(
        !after_ctrl_raw["doc"]["mq"]
            .as_array()
            .is_some_and(|arr| arr.iter().any(|i| i["userTurnId"] == q_steer_id)),
        "controlTurn(steer) must remove item from mq"
    );
    std::fs::write(hold_steer.join("release"), b"go").expect("release M2 steer hold");

    // 2A-iii. Plaintext Roost manageMessageQueue(send) promotion on a dedicated hold+lock session
    //         (0 race with live daemon auto-drain: `lock` sets `isEditing = true` while held).
    let sid_plain_promote = "11111111-2222-4333-8444-555555550013";
    let hold_promote = holds.path().join("roost-m2-promote");
    let prom_ev_from = events_a.runtime_len();
    drop(call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_promote, "machineId": daemon_machine,
            "agentConfigId": agent_cfg, "title": "M2 Plain Promote", "preferRoost": true,
            "prompt": hold_prompt(&hold_promote, "M2 promote barrier")
        }),
    ));
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ws_plain, "sessionId": sid_plain_promote }),
    ));
    assert!(
        wait_entered(&events_a, &hold_promote),
        "M2 promote barrier hold never entered"
    );
    let mq_promote_id = "22222222-3333-4444-8555-666666660013";
    let queued_for_promote = call(
        &client_a,
        "sendTurn",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_promote, "machineId": daemon_machine,
            "id": mq_promote_id, "text": "Promoted via manageMessageQueue(send)", "queue": true
        }),
    );
    assert_eq!(
        queued_for_promote["state"], "queued",
        "{queued_for_promote}"
    );
    let locked_mq = call(
        &client_a,
        "manageMessageQueue",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_promote, "action": "lock",
            "itemId": mq_promote_id
        }),
    );
    assert_eq!(locked_mq["state"], "ok", "mq lock: {locked_mq}");
    sync_workspace_ok(&client_a, &ws_plain);

    std::fs::write(hold_promote.join("release"), b"go").expect("release M2 promote barrier");
    events_a.wait_for("M2 promote barrier hold finishes", || {
        events_a.find_session_projection_since(prom_ev_from, sid_plain_promote, |p| {
            p["entries"].as_array().is_some_and(|arr| {
                arr.iter()
                    .any(|e| e["role"] == "assistant" && e["finished"] == true)
            })
        })
    });

    let prom_send_from = events_a.runtime_len();
    let promoted = call(
        &client_a,
        "manageMessageQueue",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_promote, "machineId": daemon_machine,
            "action": "send", "itemId": mq_promote_id, "userId": user_a_id
        }),
    );
    assert_eq!(promoted["state"], "ok", "mq send promote: {promoted}");
    events_a.wait_for("promoted mq item executes in plain Roost", || {
        events_a.find_session_projection_since(prom_send_from, sid_plain_promote, |p| {
            p["entries"].as_array().is_some_and(|arr| {
                arr.iter().any(|e| {
                    e["role"] == "assistant"
                        && e["finished"] == true
                        && e.to_string()
                            .contains("Promoted via manageMessageQueue(send)")
                })
            })
        })
    });

    // 2A-iv. Plaintext Roost atomic respondPermission + idempotency
    let sid_plain_perm = "11111111-2222-4333-8444-555555550012";
    let perm_from = events_a.len();
    drop(call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_perm, "machineId": daemon_machine,
            "agentConfigId": agent_cfg, "title": "M2 Plain Perm", "preferRoost": true,
            "prompt": "Roost perm [SCRIPTED:PERMISSION:Roost M2 tool]"
        }),
    ));
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ws_plain, "sessionId": sid_plain_perm }),
    ));
    let plain_req_id = events_a.wait_for("plain Roost permission request", || {
        permission_request_id(&events_a, perm_from, sid_plain_perm)
    });
    let ans1 = call(
        &client_a,
        "respondPermission",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_perm,
            "requestId": plain_req_id, "optionId": "allow-once"
        }),
    );
    assert_eq!(ans1["state"], "accepted", "{ans1}");
    let ans2 = call(
        &client_a,
        "respondPermission",
        json!({
            "workspaceId": ws_plain, "sessionId": sid_plain_perm,
            "requestId": plain_req_id, "optionId": "allow-once"
        }),
    );
    assert_eq!(ans2["state"], "accepted", "{ans2}");
    events_a.wait_for("plain Roost permission reaches agent", || {
        let turns = roost_read_all_contents(&client_a, &ws_plain, sid_plain_perm);
        turns
            .iter()
            .any(|(_, env)| env.to_string().contains("Permission outcome: allow-once"))
            .then_some(())
    });
    let plain_perm_responses = roost_read_all_contents(&client_a, &ws_plain, sid_plain_perm)
        .into_iter()
        .filter(|(_, env)| {
            env["lodyHistory"]["kind"] == "permission_response"
                && env["lodyHistory"]["businessId"] == plain_req_id
        })
        .count();
    assert_eq!(
        plain_perm_responses, 1,
        "repeat respondPermission must produce exactly 1 sealed permission_response turn"
    );

    // 2B. Encrypted Roost (`sid_interop` on `ews`, Rust Mobile A <-> Paired Mobile B over `lody-ec`):
    attach(&client_a, &events_a, &ews, 6);
    let sid_interop = "11111111-2222-4333-8444-555555550020";
    drop(call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ews, "sessionId": sid_interop, "machineId": machine_e2ee_roost,
            "agentConfigId": agent_cfg, "title": "M2+M3 Encrypted Interop", "preferRoost": true
        }),
    ));
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_interop }),
    ));
    let rust_user_turn_id = "22222222-3333-4444-8555-666666660020";
    let sent_enc = call(
        &client_a,
        "sendTurn",
        json!({
            "workspaceId": ews, "sessionId": sid_interop, "machineId": machine_e2ee_roost,
            "id": rust_user_turn_id, "text": format!("Rust mobile encrypted {CANARY_ROOST_PROMPT}")
        }),
    );
    assert!(
        matches!(sent_enc["state"].as_str(), Some("accepted" | "uploaded")),
        "encrypted sendTurn failed: {sent_enc}"
    );
    // Seed an active encrypted assistant turn (pending permissionRequest) + a `role: "system"` proposal turn
    let rust_asst_turn_id = "22222222-3333-4444-8555-666666660021";
    let rust_prop_entry_id = "22222222-3333-4444-8555-666666660024";
    let rust_perm_req_id = "perm-enc-rust-m2-1";
    let rust_prop_item_id = "prop-enc-rust-m2-1";
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews,
        sid_interop,
        &seed_a_b64,
        "interop-asst-1",
        msg_envelope(
            rust_asst_turn_id,
            json!({
                "id": rust_asst_turn_id, "role": "assistant", "status": "streaming", "finished": false,
                "timestamp": "2026-12-18T14:05:00.000Z",
                "items": [
                    { "type": "text", "text": "Encrypted assistant working" },
                    {
                        "type": "tool_call", "toolCallId": "tc-enc-rust-1",
                        "title": "Run encrypted check", "kind": "execute", "status": "pending",
                        "permissionRequest": {
                            "requestId": rust_perm_req_id,
                            "options": [
                                { "optionId": "allow-once", "name": "Allow once", "kind": "allow_once" },
                                { "optionId": "reject-once", "name": "Reject once", "kind": "reject_once" }
                            ]
                        }
                    }
                ]
            }),
        ),
    ));
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews,
        sid_interop,
        &seed_a_b64,
        "interop-prop-1",
        msg_envelope(
            rust_prop_entry_id,
            role_proposal_system_entry(
                rust_prop_entry_id,
                rust_prop_item_id,
                "role-enc-m2",
                "Encrypted Reviewer",
                &user_a_id,
                machine_e2ee_roost,
                &agent_cfg,
                "2026-12-18T14:05:01.000Z",
            ),
        ),
    ));
    let ev_steer_from = events_a.runtime_len();
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_interop }),
    ));
    events_a.wait_for("encrypted assistant visible for steer", || {
        events_a.find_session_projection_since(ev_steer_from, sid_interop, |p| {
            p["entries"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|e| e["id"] == rust_asst_turn_id))
        })
    });
    let enc_steer_turn_id = "22222222-3333-4444-8555-666666660022";
    let enc_guided = call(
        &client_a,
        "sendTurn",
        json!({
            "workspaceId": ews, "sessionId": sid_interop, "machineId": machine_e2ee_roost,
            "id": enc_steer_turn_id, "text": format!("Encrypted steer {CANARY_ROOST_STEER}"),
            "guide": true
        }),
    );
    assert_eq!(enc_guided["state"], "uploaded", "{enc_guided}");
    assert_eq!(enc_guided["awaitingGuide"], true, "{enc_guided}");

    // Queue an encrypted follow-up & promote it via manageMessageQueue(send)
    let enc_mq_id = "22222222-3333-4444-8555-666666660023";
    let enc_queued = call(
        &client_a,
        "sendTurn",
        json!({
            "workspaceId": ews, "sessionId": sid_interop, "machineId": machine_e2ee_roost,
            "id": enc_mq_id, "text": "Encrypted queued promotion", "queue": true
        }),
    );
    assert_eq!(enc_queued["state"], "queued", "{enc_queued}");
    let enc_promoted = call(
        &client_a,
        "manageMessageQueue",
        json!({
            "workspaceId": ews, "sessionId": sid_interop, "machineId": machine_e2ee_roost,
            "action": "send", "itemId": enc_mq_id, "userId": user_a_id
        }),
    );
    assert_eq!(enc_promoted["state"], "ok", "{enc_promoted}");
    let interop_raw = session_raw(&client_a, &ews, sid_interop);
    assert!(
        interop_raw["doc"]["history"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "encrypted Roost writes must never pollute Loro history"
    );
    assert!(
        interop_raw["doc"]["mq"]
            .as_array()
            .is_none_or(Vec::is_empty),
        "promoted item must be removed from encrypted mq"
    );

    // Atomic encrypted respondPermission (kind=4 e2eeIntent) + idempotency
    let enc_perm_1 = call(
        &client_a,
        "respondPermission",
        json!({
            "workspaceId": ews, "sessionId": sid_interop,
            "requestId": rust_perm_req_id, "optionId": "allow-once"
        }),
    );
    assert_eq!(enc_perm_1["state"], "accepted", "{enc_perm_1}");
    let enc_perm_2 = call(
        &client_a,
        "respondPermission",
        json!({
            "workspaceId": ews, "sessionId": sid_interop,
            "requestId": rust_perm_req_id, "optionId": "allow-once"
        }),
    );
    assert_eq!(enc_perm_2["state"], "accepted", "{enc_perm_2}");
    let enc_perm_count = roost_read_all_contents(&client_a, &ews, sid_interop)
        .into_iter()
        .filter(|(_, env)| {
            env["lodyHistory"]["kind"] == "permission_response"
                && env["lodyHistory"]["businessId"] == rust_perm_req_id
        })
        .count();
    assert_eq!(
        enc_perm_count, 1,
        "encrypted respondPermission idempotency must keep exactly 1 sealed response"
    );

    // Encrypted decideProposal -> saves role AND writes valid encrypted `lody-message-state` v1 `state:` patch
    let enc_prop_res = call(
        &client_a,
        "decideProposal",
        json!({
            "workspaceId": ews, "sessionId": sid_interop,
            "entryId": rust_prop_entry_id, "itemId": rust_prop_item_id, "decision": "accept"
        }),
    );
    assert_eq!(enc_prop_res["outcome"], "saved", "{enc_prop_res}");
    sync_workspace_ok(&client_a, &ews);

    // Verify paired Rust Mobile Client B pulls & decrypts ALL encrypted turns + proposal outcome
    let b_ev_from = events_b.runtime_len();
    drop(call(
        &client_b,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_interop }),
    ));
    let b_proj = events_b.wait_for("Client B decrypts M2 encrypted Roost session", || {
        sync_workspace_ok(&client_b, &ews);
        events_b.find_session_projection_since(b_ev_from, sid_interop, |p| {
            let text = p.to_string();
            text.contains(CANARY_ROOST_PROMPT)
                && text.contains(CANARY_ROOST_STEER)
                && text.contains("Encrypted queued promotion")
                && text.contains("\"outcome\":\"saved\"")
        })
    });
    assert!(
        b_proj["entries"]
            .as_array()
            .is_some_and(|arr| arr.len() >= 5),
        "Client B missing projected M2 entries: {b_proj}"
    );
    println!("[PASS] M2");

    // =========================================================================
    // M3: Cross-implementation interop (Rust Mobile <-> TS Native Roost)
    // =========================================================================
    println!("[M3] Cross-implementation interop (Rust Mobile <-> TS Native Roost)...");
    let ts_user_turn_id = "22222222-3333-4444-8555-666666660030";
    let ts_asst_turn_id = "22222222-3333-4444-8555-666666660031";
    let ts_prop_entry_id = "22222222-3333-4444-8555-666666660032";
    let ts_perm_req_id = "perm-enc-ts-m3-1";
    let ts_prop_item_id = "prop-enc-ts-m3-1";
    let ts_interop = env.run_ts_peer(
        "verify-and-respond",
        &json!({
            "stateDir": ts_state_dir.to_string_lossy(),
            "convexUrl": env.url("convexUrl"),
            "jwt": ts_jwt,
            "sessionId": sid_interop,
            "targetMachineId": machine_e2ee_roost,
            "userId": ts_user_id,
            "rustUserTurnId": rust_user_turn_id,
            "rustUserText": CANARY_ROOST_PROMPT,
            "rustPermRequestId": rust_perm_req_id,
            "rustPermOptionId": "allow-once",
            "rustSignerDeviceIdHex": device_a_id,
            "tsUserTurnId": ts_user_turn_id,
            "tsUserCanary": CANARY_ROOST_TS_USER,
            "tsAssistantTurnId": ts_asst_turn_id,
            "tsReplyCanary": CANARY_ROOST_TS_REPLY,
            "tsPermRequestId": ts_perm_req_id,
            "tsProposalEntryId": ts_prop_entry_id,
            "tsProposalItemId": ts_prop_item_id,
            "tsProposalTitle": "TS Interop Role Proposal",
            "tsProposalRequesterUserId": user_a_id,
        }),
    );
    assert_eq!(ts_interop["ok"], true, "{ts_interop}");
    assert_eq!(ts_interop["rustKind1Verified"], true, "{ts_interop}");
    assert_eq!(ts_interop["rustKind4Verified"], true, "{ts_interop}");

    // Now Rust Mobile Client A pulls TS-authored encrypted Roost turns and cryptographically
    // verifies BOTH TS-signed e2eeIntent records (kind=1 and kind=4) in Rust!
    let a_m3_from = events_a.runtime_len();
    sync_workspace_ok(&client_a, &ews);
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_interop }),
    ));
    events_a.wait_for(
        "Client A decrypts TS-authored encrypted Roost turns",
        || {
            events_a.find_session_projection_since(a_m3_from, sid_interop, |p| {
                let s = p.to_string();
                s.contains(CANARY_ROOST_TS_USER) && s.contains(CANARY_ROOST_TS_REPLY)
            })
        },
    );
    let m3_raw_turns = roost_read_all_contents(&client_a, &ews, sid_interop);
    let (ledger_view, _, _) = env.ledger(&ews, &jwt_a);
    let ts_dev_id: DeviceId = hex::decode(&ts_device_id_hex)
        .expect("ts dev hex")
        .try_into()
        .expect("32B ts dev id");
    let ledger_state = ledger_view.inspect_state();
    let ts_signing_pub = ledger_state
        .devices
        .get(&ts_dev_id)
        .expect("TS device in Rust verified ledger")
        .key_bundle
        .signing_public_key();

    // Verify TS kind=1 MemberMessage e2eeIntent in Rust
    let ts_user_env = &m3_raw_turns
        .iter()
        .find(|(_, env)| {
            env["lodyHistory"]["businessId"] == ts_user_turn_id
                && env["lodyHistory"]["segmentId"] == "primary"
        })
        .expect("TS user turn decrypted in Rust")
        .1;
    let ts_k1_rec = ExecutionIntentV2::decode_base64url(
        ts_user_env["content"]["e2eeIntent"]
            .as_str()
            .expect("TS kind=1 e2eeIntent"),
    )
    .expect("decode TS kind=1");
    assert_eq!(ts_k1_rec.kind, IntentKind::MemberMessage);
    assert_eq!(ts_k1_rec.signer_device_id, ts_dev_id);
    let ts_k1_digest = compute_rust_turn_digest(&ts_user_env["content"]["inputConfig"]);
    let ts_k1_subject = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis: ews_genesis,
        workspace_id: ews.clone(),
        target_machine_id: machine_e2ee_roost.to_string(),
        scope: sid_interop.to_string(),
        message_id: ts_user_turn_id.to_string(),
        content_digest: ts_k1_digest,
        ledger_position: ts_k1_rec.ledger_position,
        ledger_head: ts_k1_rec.ledger_head,
    };
    ts_k1_rec
        .verify(ts_signing_pub, &ts_k1_subject)
        .expect("Rust verify TS-signed kind=1 e2eeIntent");

    // Verify TS kind=4 PermissionResponse e2eeIntent in Rust
    let ts_asst_env = &m3_raw_turns
        .iter()
        .find(|(_, env)| {
            env["lodyHistory"]["businessId"] == ts_asst_turn_id
                && env["lodyHistory"]["segmentId"] == "primary"
        })
        .expect("TS assistant turn decrypted in Rust")
        .1;
    let ts_perm_env = &m3_raw_turns
        .iter()
        .find(|(_, env)| {
            env["lodyHistory"]["kind"] == "permission_response"
                && env["lodyHistory"]["businessId"] == ts_perm_req_id
        })
        .expect("TS permission_response decrypted in Rust")
        .1;
    let ts_k4_rec = ExecutionIntentV2::decode_base64url(
        ts_perm_env["content"]["outcome"]["e2eeIntent"]
            .as_str()
            .expect("TS kind=4 e2eeIntent"),
    )
    .expect("decode TS kind=4");
    assert_eq!(ts_k4_rec.kind, IntentKind::PermissionResponse);
    assert_eq!(ts_k4_rec.signer_device_id, ts_dev_id);
    let ts_tool_call = ts_asst_env["content"]["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|it| it["type"] == "tool_call")
        .expect("TS tool_call");
    let ts_k4_digest = compute_rust_perm_digest(
        &json!({ "outcome": "selected", "optionId": "allow-once" }),
        ts_tool_call,
    );
    let ts_k4_subject = ExecutionIntentSubject {
        kind: IntentKind::PermissionResponse,
        genesis: ews_genesis,
        workspace_id: ews.clone(),
        target_machine_id: machine_e2ee_roost.to_string(),
        scope: sid_interop.to_string(),
        message_id: ts_perm_req_id.to_string(),
        content_digest: ts_k4_digest,
        ledger_position: ts_k4_rec.ledger_position,
        ledger_head: ts_k4_rec.ledger_head,
    };
    ts_k4_rec
        .verify(ts_signing_pub, &ts_k4_subject)
        .expect("Rust verify TS-signed kind=4 e2eeIntent");

    // Also verify Rust can decideProposal on the TS-authored encrypted Roost `role: "system"` proposal!
    let ts_prop_decided = call(
        &client_a,
        "decideProposal",
        json!({
            "workspaceId": ews, "sessionId": sid_interop,
            "entryId": ts_prop_entry_id, "itemId": ts_prop_item_id, "decision": "dismiss"
        }),
    );
    assert_eq!(ts_prop_decided["outcome"], "dismissed", "{ts_prop_decided}");
    sync_workspace_ok(&client_a, &ews);
    println!("[PASS] M3");

    // =========================================================================
    // M4: Multi-page backward pagination (>50 visible primaries + aux/supersession)
    // =========================================================================
    println!("[M4] Multi-page backward pagination & loadOlderSession...");
    let sid_page = "11111111-2222-4333-8444-555555550040";
    drop(call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ews, "sessionId": sid_page, "machineId": machine_e2ee_roost,
            "agentConfigId": agent_cfg, "title": "M4 Pagination", "preferRoost": true
        }),
    ));
    sync_workspace_ok(&client_a, &ews);

    // Seed 60 primaries + 5 real parent-linked supersessions (indices 5,15,25,35,45 -> 55 visible)
    // + 15 real `lody-message-state` v1 `state:*` patches + 10 `permission_response` aux turns
    // via real TS Native Roost (`RepoRoostNativeClient`) and push to `lody-ec`.
    let superseded_indices = [5usize, 15, 25, 35, 45];
    let superseded_ids: HashSet<String> = superseded_indices
        .iter()
        .map(|i| format!("m4-turn-{i:03}"))
        .collect();
    let seeded_page = env.run_ts_peer(
        "seed-pagination",
        &json!({
            "stateDir": ts_state_dir.to_string_lossy(),
            "convexUrl": env.url("convexUrl"),
            "jwt": ts_jwt,
            "sessionId": sid_page,
            "totalPrimaries": 60,
            "supersededIndices": superseded_indices,
        }),
    );
    assert_eq!(seeded_page["ok"], true, "{seeded_page}");
    let expected_visible_ids: Vec<String> = seeded_page["expectedVisibleIds"]
        .as_array()
        .expect("expectedVisibleIds")
        .iter()
        .map(|v| v.as_str().expect("id str").to_string())
        .collect();
    assert_eq!(expected_visible_ids.len(), 55);

    // Open cold from paired Client B -> first page MUST yield exactly 40 visible logical entries + historyHasMore=true.
    let b_page_from = events_b.runtime_len();
    drop(call(
        &client_b,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_page }),
    ));
    let mut latest_proj = events_b.wait_for("Client B M4 first page (40 entries)", || {
        events_b.find_session_projection_since(b_page_from, sid_page, |p| {
            p["entries"].as_array().is_some_and(|arr| arr.len() == 40)
        })
    });
    assert_eq!(
        latest_proj["entries"].as_array().expect("entries").len(),
        40,
        "first page must return exactly 40 visible logical entries"
    );
    assert_eq!(
        latest_proj["historyHasMore"], true,
        "first page with 55 visible primaries must have historyHasMore=true: {latest_proj}"
    );
    for round in 0..8 {
        if latest_proj["historyHasMore"] != true {
            break;
        }
        let prev_len = latest_proj["entries"].as_array().expect("entries").len();
        let ev_mark = events_b.runtime_len();
        drop(call(
            &client_b,
            "loadOlderSession",
            json!({ "workspaceId": ews, "sessionId": sid_page }),
        ));
        latest_proj = events_b.wait_for(&format!("loadOlderSession page {}", round + 2), || {
            events_b.find_session_projection_since(ev_mark, sid_page, |p| {
                p["historyLoading"] != true
                    && (p["entries"]
                        .as_array()
                        .is_some_and(|arr| arr.len() > prev_len)
                        || p["historyHasMore"] == false)
            })
        });
    }
    assert_eq!(
        latest_proj["historyHasMore"], false,
        "pagination must finish with historyHasMore=false"
    );
    let final_ids: Vec<String> = latest_proj["entries"]
        .as_array()
        .expect("final entries")
        .iter()
        .map(|e| e["id"].as_str().expect("entry id").to_string())
        .collect();
    let unique_ids: HashSet<&String> = final_ids.iter().collect();
    assert_eq!(
        unique_ids.len(),
        final_ids.len(),
        "loadOlderSession produced duplicate entries: {final_ids:?}"
    );
    assert!(
        final_ids.iter().all(|id| !superseded_ids.contains(id)),
        "superseded primaries leaked into paginated history"
    );
    assert_eq!(
        final_ids, expected_visible_ids,
        "paginated visible entry order/completeness mismatch"
    );
    // Confirm `state:*` patch actually mutated reconstructed assistant text!
    assert!(
        latest_proj
            .to_string()
            .contains("Patched pagination body #001"),
        "lody-message-state patch must apply during paginated reconstruction"
    );
    println!("[PASS] M4");

    // =========================================================================
    // M5: Zero-plaintext triple Canary audit (wire + server disk + riverrun.sqlite buckets)
    // =========================================================================
    println!("[M5] Zero-plaintext triple Canary audit...");
    let wire_violations = env.audit_violations();
    assert!(
        wire_violations.is_empty(),
        "wire canary violations detected: {wire_violations:#?}"
    );
    let diag = env.diagnostic_state();
    let daemon_data_dir = PathBuf::from(
        diag["daemon"]["dataDir"]
            .as_str()
            .expect("daemon.dataDir in /__state"),
    );
    let sandbox_root = daemon_data_dir.parent().expect("sandbox root");
    let disk_hits = scan_directory_for_canaries(sandbox_root, &canaries);
    assert!(
        disk_hits.is_empty(),
        "plaintext canary leaked onto server disk under {}: {disk_hits:#?}",
        sandbox_root.display()
    );
    let riverrun_db = sandbox_root.join("riverrun.sqlite");
    assert!(
        riverrun_db.exists(),
        "missing riverrun.sqlite at {}",
        riverrun_db.display()
    );
    let streams = inspect_riverrun_sqlite_streams(&riverrun_db);
    let leaked_plain: Vec<&String> = streams
        .iter()
        .filter(|s| s.starts_with("lody/") && s.contains(&ews))
        .collect();
    assert!(
        leaked_plain.is_empty(),
        "encrypted workspace {ews} leaked into plaintext lody bucket: {leaked_plain:#?}"
    );
    let encrypted_roost_streams: Vec<&String> = streams
        .iter()
        .filter(|s| s.starts_with("lody-ec/") && s.contains(&format!("{ews}:sh:")))
        .collect();
    assert!(
        encrypted_roost_streams
            .iter()
            .any(|s| s.contains(sid_interop))
            && encrypted_roost_streams.iter().any(|s| s.contains(sid_page)),
        "expected encrypted Roost streams in lody-ec bucket, found: {encrypted_roost_streams:#?} (all={streams:#?})"
    );
    println!("[PASS] M5");

    // =========================================================================
    // M6: Live Epoch rotation (0 -> 1) & `blocked_rooms` transient self-heal
    // =========================================================================
    println!("[M6] Live Epoch rotation (0 -> 1) & transient self-heal...");
    let events_c = Arc::new(Events::default());
    let client_c = env.open("device-c", &token_a, &user_a_id, &events_c, false);
    let device_c_id = pair_personal_device(&client_a, &client_c, &ews, "Device C To Revoke");
    client_c.stop().expect("stop device C");

    let sid_rot = "11111111-2222-4333-8444-555555550060";
    drop(call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ews, "sessionId": sid_rot, "machineId": machine_e2ee_roost,
            "agentConfigId": agent_cfg, "title": "M6 Rotation", "preferRoost": true
        }),
    ));
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews,
        sid_rot,
        &seed_a_b64,
        "m6-ep0-u1",
        msg_envelope(
            "22222222-3333-4444-8555-666666660060",
            json!({
                "id": "22222222-3333-4444-8555-666666660060", "role": "user",
                "userId": user_a_id, "status": "handled", "read": true, "finished": true,
                "timestamp": "2026-12-18T14:20:00.000Z",
                "items": [{ "type": "text", "text": "Epoch 0 baseline turn" }]
            }),
        ),
    ));
    sync_workspace_ok(&client_a, &ews);
    let b_rot_from = events_b.runtime_len();
    drop(call(
        &client_b,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_rot }),
    ));
    events_b.wait_for("Client B sees Epoch 0 baseline turn", || {
        events_b.find_session_projection_since(b_rot_from, sid_rot, |p| {
            p.to_string().contains("Epoch 0 baseline turn")
        })
    });

    // Revoke Device C from Client A -> advances real ledger epoch 0 -> 1
    let before_epoch = env.ledger(&ews, &jwt_a).0.inspect_state().epoch;
    let rev_c = call(
        &client_a,
        "e2eeManageAction",
        json!({ "workspaceId": ews, "action": "revoke_device", "targetId": device_c_id }),
    );
    assert_eq!(rev_c["ok"], true, "{rev_c}");
    let after_epoch = env.ledger(&ews, &jwt_a).0.inspect_state().epoch;
    assert_eq!(
        after_epoch,
        before_epoch + 1,
        "revoking Device C must advance epoch"
    );

    // Client A writes Epoch 1 turn directly into `{ews}:sh:{sid_rot}` + finishes the round so B can reply directly
    let ep1_turn_a = "22222222-3333-4444-8555-666666660061";
    let sent_ep1_a = call(
        &client_a,
        "sendTurn",
        json!({
            "workspaceId": ews, "sessionId": sid_rot, "machineId": machine_e2ee_roost,
            "id": ep1_turn_a, "text": format!("Epoch 1 from A {CANARY_ROOST_EPOCH1}")
        }),
    );
    assert!(
        matches!(sent_ep1_a["state"].as_str(), Some("accepted" | "uploaded")),
        "Epoch 1 sendTurn A: {sent_ep1_a}"
    );
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews,
        sid_rot,
        &seed_a_b64,
        "m6-ep1-a1",
        msg_envelope(
            "22222222-3333-4444-8555-666666660063",
            json!({
                "id": "22222222-3333-4444-8555-666666660063", "role": "assistant",
                "userTurnId": ep1_turn_a, "finished": true,
                "timestamp": "2026-12-18T14:21:00.000Z",
                "items": [{ "type": "text", "text": "Epoch 1 assistant ack" }]
            }),
        ),
    ));
    sync_workspace_ok(&client_a, &ews);

    // Client B (still at Epoch 0 when Epoch 1 frame arrives) self-heals without terminal refused/Forbidden!
    let b_ep1_from = events_b.runtime_len();
    drop(call(
        &client_b,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_rot }),
    ));
    let b_ep1_proj = events_b.wait_for("Client B self-heals and decrypts Epoch 1 turn", || {
        events_b.find_session_projection_since(b_ep1_from, sid_rot, |p| {
            p.to_string().contains(CANARY_ROOST_EPOCH1)
                && p.to_string().contains("Epoch 1 assistant ack")
        })
    });
    assert_ne!(
        b_ep1_proj["historySync"]["phase"].as_str(),
        Some("refused"),
        "Epoch rotation must NOT trip terminal refused: {b_ep1_proj}"
    );

    // Client B creates an idle Epoch 1 Roost session and writes its own Epoch 1 turn directly to
    // Roost (also exercising Device B's `roost_writer_seed.bin` creation), and Client A decrypts it!
    let sid_rot_b = "11111111-2222-4333-8444-555555550061";
    drop(call(
        &client_b,
        "createSession",
        json!({
            "workspaceId": ews, "sessionId": sid_rot_b, "machineId": machine_e2ee_roost,
            "agentConfigId": agent_cfg, "title": "M6 Epoch 1 From B", "preferRoost": true
        }),
    ));
    let ep1_turn_b = "22222222-3333-4444-8555-666666660062";
    let sent_ep1_b = call(
        &client_b,
        "sendTurn",
        json!({
            "workspaceId": ews, "sessionId": sid_rot_b, "machineId": machine_e2ee_roost,
            "id": ep1_turn_b, "text": "Epoch 1 reply from Device B"
        }),
    );
    assert!(
        matches!(sent_ep1_b["state"].as_str(), Some("accepted" | "uploaded")),
        "Epoch 1 sendTurn B: {sent_ep1_b}"
    );
    sync_workspace_ok(&client_b, &ews);
    let a_ep1_from = events_a.runtime_len();
    sync_workspace_ok(&client_a, &ews);
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_rot_b }),
    ));
    events_a.wait_for("Client A decrypts Device B Epoch 1 turn", || {
        events_a.find_session_projection_since(a_ep1_from, sid_rot_b, |p| {
            p.to_string().contains("Epoch 1 reply from Device B")
        })
    });
    assert!(env.audit_violations().is_empty());
    assert!(scan_directory_for_canaries(sandbox_root, &canaries).is_empty());
    println!("[PASS] M6");

    // =========================================================================
    // M7: Real E2EE Guest read-only & cryptographically signed `upgrade_required`
    // =========================================================================
    println!("[M7] Real E2EE Guest read-only & signed upgrade_required...");
    // 7A. Real Guest user admitted onto `ews`, then demoted on the real ledger via signed
    //     `Operation::SetRole { role: Role::Guest }` (`may_seal == false`) + host `set_workspace_read_only(true)`.
    let (guest_id, guest_tok) = env.sign_up("Guest Reader", "guest@lody.local", "pass-guest-123");
    let events_g = Arc::new(Events::default());
    let client_g = env.open("user-guest", &guest_tok, &guest_id, &events_g, false);
    let inv_guest = call(
        &client_a,
        "e2eeInviteCreate",
        json!({ "workspaceId": ews, "role": "member" }),
    );
    let inv_guest_url = inv_guest["inviteUrl"].as_str().expect("guest inviteUrl");
    let join_guest = call(
        &client_g,
        "e2eeInviteJoin",
        json!({ "memberOffer": inv_guest_url }),
    );
    let guest_req_id = join_guest["requestId"].as_str().expect("guest reqId");
    let dec_guest = call(
        &client_a,
        "e2eeInviteDecide",
        json!({ "workspaceId": ews, "requestId": guest_req_id, "approve": true }),
    );
    assert_eq!(dec_guest["ok"], true, "{dec_guest}");
    let g_initial = call(&client_g, "e2eeRefresh", json!({ "workspaceId": ews }));
    assert_eq!(g_initial["state"], "unlocked", "{g_initial}");
    let guest_dev_id: DeviceId =
        hex::decode(g_initial["deviceId"].as_str().expect("guest deviceId"))
            .expect("guest dev hex")
            .try_into()
            .expect("32B guest dev");
    let (g_ledger, g_head, _) = env.ledger(&ews, &jwt_a);
    let guest_membership_id = g_ledger
        .inspect_state()
        .devices
        .get(&guest_dev_id)
        .expect("guest device on ledger")
        .membership_id;
    let set_guest_rec = sign_owner_set_role_record(
        &env,
        &env.data.path().join("device-a"),
        &ews,
        ews_genesis,
        g_head,
        guest_membership_id,
        Role::Guest,
    );
    let (set_role_st, set_role_body) = env.convex_rpc(
        "mutation",
        "e2eeWorkspaces:appendRecord",
        json!({
            "workspaceId": ews,
            "requestId": "req-set-guest-role-m7",
            "recordHex": hex::encode(&set_guest_rec),
        }),
        Some(&jwt_a),
    );
    assert_eq!(
        set_role_st, 200,
        "append SetRole(Guest) failed: {set_role_body}"
    );
    assert_eq!(
        env.ledger(&ews, &jwt_a)
            .0
            .inspect_state()
            .members
            .get(&guest_membership_id)
            .map(|m| m.role),
        Some(Role::Guest),
        "guest membership must be Role::Guest on verified ledger"
    );
    client_g
        .set_workspace_read_only(true)
        .expect("set guest workspace read-only");
    let g_refreshed = call(&client_g, "e2eeRefresh", json!({ "workspaceId": ews }));
    assert_eq!(
        g_refreshed["reason"], "sealing_held",
        "real ledger Role::Guest must transition to SealingHeld (may_seal == false) while remaining readable: {g_refreshed}"
    );
    assert_eq!(g_refreshed["epoch"], 1, "{g_refreshed}");
    client_g.set_active(true).expect("active guest");
    attach(&client_g, &events_g, &ews, 1);

    // Guest decrypts Roost history + markdown + editSession(read) cleanly
    let g_ev_from = events_g.runtime_len();
    drop(call(
        &client_g,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_interop }),
    ));
    events_g.wait_for("Guest decrypts encrypted Roost history", || {
        events_g.find_session_projection_since(g_ev_from, sid_interop, |p| {
            let s = p.to_string();
            s.contains(CANARY_ROOST_PROMPT) && s.contains(CANARY_ROOST_TS_REPLY)
        })
    });
    let g_md = call(
        &client_g,
        "conversationMarkdown",
        json!({
            "workspaceId": ews,
            "sessionId": sid_interop,
            "incompleteNotice": "(incomplete)"
        }),
    );
    assert!(
        g_md["markdown"]
            .as_str()
            .is_some_and(|m| m.contains(CANARY_ROOST_PROMPT)),
        "Guest conversationMarkdown must work: {g_md}"
    );
    // Seed a clean idle `builtin/codex` Roost session so Guest can verify cold `editSession(read)`
    // while `editSession(send)` is blocked with `workspace_read_only`.
    let sid_edit_roost = "11111111-2222-4333-8444-555555550072";
    let edit_u1 = "22222222-3333-4444-8555-666666660072";
    drop(call(
        &client_a,
        "createSession",
        json!({
            "workspaceId": ews, "sessionId": sid_edit_roost, "machineId": machine_e2ee_roost,
            "agentConfigId": "cfg-codex", "title": "M7 Editable Roost", "preferRoost": true
        }),
    ));
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews,
        sid_edit_roost,
        &seed_a_b64,
        "m7-edit-u1",
        msg_envelope(
            edit_u1,
            json!({
                "id": edit_u1, "role": "user", "status": "handled", "userId": user_a_id,
                "timestamp": "2026-12-18T14:30:00.000Z", "finished": true,
                "items": [{ "type": "text", "text": "Editable encrypted Roost prompt" }],
                "inputConfig": { "prompt": "Editable encrypted Roost prompt", "cliType": "builtin", "agentType": "codex" }
            }),
        ),
    ));
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews,
        sid_edit_roost,
        &seed_a_b64,
        "m7-edit-a1",
        msg_envelope(
            "22222222-3333-4444-8555-666666660073",
            json!({
                "id": "22222222-3333-4444-8555-666666660073", "role": "assistant",
                "userTurnId": edit_u1, "finished": true,
                "timestamp": "2026-12-18T14:30:05.000Z",
                "items": [{ "type": "text", "text": "Done editing check" }]
            }),
        ),
    ));
    sync_workspace_ok(&client_a, &ews);
    sync_workspace_ok(&client_g, &ews);
    let g_edit_read = call(
        &client_g,
        "editSession",
        json!({
            "workspaceId": ews, "sessionId": sid_edit_roost, "action": "read",
            "expectedUserTurnId": edit_u1, "userId": guest_id
        }),
    );
    assert_eq!(
        g_edit_read["state"], "ready",
        "Guest editSession(read): {g_edit_read}"
    );
    assert_eq!(g_edit_read["text"], "Editable encrypted Roost prompt");

    // Guest createSession, createTab, and ALL Roost write RPCs return `workspace_read_only` with 0 writes
    let g_create_err = try_call(
        &client_g,
        "createSession",
        json!({
            "workspaceId": ews, "sessionId": "11111111-2222-4333-8444-555555550070",
            "machineId": machine_e2ee_roost, "agentConfigId": agent_cfg,
            "title": "Guest Blocked", "preferRoost": true
        }),
    )
    .expect_err("Guest createSession must fail with workspace_read_only");
    assert!(
        err_contains(&g_create_err, "workspace_read_only"),
        "Guest createSession err: {g_create_err:?}"
    );
    let g_tab_err = try_call(
        &client_g,
        "createTab",
        json!({
            "workspaceId": ews, "sessionId": "11111111-2222-4333-8444-555555550073",
            "parentSessionId": sid_interop, "title": "Guest Tab Blocked", "preferRoost": true
        }),
    )
    .expect_err("Guest createTab must fail with workspace_read_only");
    assert!(
        err_contains(&g_tab_err, "workspace_read_only"),
        "Guest createTab err: {g_tab_err:?}"
    );
    assert_all_roost_writes_blocked(
        &client_g,
        &ews,
        sid_interop,
        machine_e2ee_roost,
        &guest_id,
        rust_prop_entry_id,
        rust_perm_req_id,
        rust_prop_item_id,
        ts_user_turn_id,
        "workspace_read_only",
    );
    client_g.stop().expect("stop guest");

    // 7B. Real cryptographically signed `upgrade_required` terminal state on dedicated `ews_upg`
    let created_upg = call(
        &client_a,
        "e2eeCreateWorkspace",
        json!({ "name": "Roost Upgrade Halt Vault" }),
    );
    let ews_upg = created_upg["workspaceId"]
        .as_str()
        .expect("ews_upg")
        .to_string();
    let upg_genesis: GroupId = hex::decode(
        created_upg["genesisHash"]
            .as_str()
            .expect("ews_upg genesis"),
    )
    .expect("hex")
    .try_into()
    .expect("32B");
    attach(&client_a, &events_a, &ews_upg, 7);
    let sid_upg = "11111111-2222-4333-8444-555555550071";
    drop(command(
        &client_a,
        json!({
            "domain": "session", "action": "create", "workspace_id": ews_upg, "session_id": sid_upg,
            "payload": {
                "machineId": machine_e2ee_roost, "agentConfigId": agent_cfg,
                "cliType": "custom", "agentType": "scripted-acp",
                "title": "Upgrade Halt Session", "historyBackend": "roost"
            }
        }),
    ));
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews_upg,
        sid_upg,
        &seed_a_b64,
        "upg-u1",
        msg_envelope(
            "upg-u1",
            json!({
                "id": "upg-u1", "role": "user", "status": "handled", "finished": true,
                "timestamp": "2026-12-18T14:10:00.000Z",
                "items": [{ "type": "text", "text": "Before upgrade halt" }]
            }),
        ),
    ));
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews_upg,
        sid_upg,
        &seed_a_b64,
        "upg-a1",
        msg_envelope(
            "upg-a1",
            json!({
                "id": "upg-a1", "role": "assistant", "finished": true,
                "timestamp": "2026-12-18T14:10:01.000Z",
                "items": [
                    { "type": "text", "text": "Assistant before halt" },
                    { "type": "tool_call", "toolCallId": "tc-upg", "title": "t", "kind": "execute", "status": "pending", "permissionRequest": { "requestId": "perm-upg-1", "options": [{ "optionId": "allow-once", "name": "Allow", "kind": "allow_once" }] } }
                ]
            }),
        ),
    ));
    drop(append_and_seal_roost_turn(
        &client_a,
        &ews_upg,
        sid_upg,
        &seed_a_b64,
        "upg-p1",
        msg_envelope(
            "upg-p1",
            role_proposal_system_entry(
                "upg-p1",
                "prop-upg-1",
                "r-upg",
                "Upgrade role",
                &user_a_id,
                machine_e2ee_roost,
                &agent_cfg,
                "2026-12-18T14:10:02.000Z",
            ),
        ),
    ));
    sync_workspace_ok(&client_a, &ews_upg);
    // Open `sid_upg` BEFORE the upgrade halt so we verify live transition to `offline` +
    // `e2ee_upgrade_required` (AND verify subsequent `openSession` fails closed!).
    let upg_open_from = events_a.runtime_len();
    drop(call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ews_upg, "sessionId": sid_upg }),
    ));
    events_a.wait_for("sid_upg live before upgrade halt", || {
        events_a.find_session_projection_since(upg_open_from, sid_upg, |p| {
            p["entries"].as_array().is_some_and(|arr| arr.len() >= 3)
        })
    });

    let (_, upg_head, _) = env.ledger(&ews_upg, &jwt_a);
    let signed_upgrade_rec = sign_owner_upgrade_record(
        &env,
        &env.data.path().join("device-a"),
        &ews_upg,
        upg_genesis,
        upg_head,
        99,
    );
    let (upg_st, upg_body) = env.send(
        env.http
            .post(format!("{}/__control/upgrade-record", env.url("convexUrl")))
            .json(&json!({
                "workspaceId": ews_upg,
                "recordHex": hex::encode(&signed_upgrade_rec)
            })),
    );
    assert_eq!(
        upg_st, 200,
        "POST /__control/upgrade-record failed: {upg_body}"
    );

    let upg_ev_from = events_a.runtime_len();
    let upg_err = try_call(&client_a, "e2eeRefresh", json!({ "workspaceId": ews_upg }))
        .expect_err("e2eeRefresh must fail closed on signed upgrade_required record");
    assert!(
        err_contains(&upg_err, "upgrade_required"),
        "expected upgrade_required error: {upg_err:?}"
    );
    let upg_status = call(&client_a, "e2eeStatus", json!({ "workspaceId": ews_upg }));
    assert_eq!(
        upg_status["state"], "upgrade_required",
        "expected e2eeStatus state=upgrade_required: {upg_status}"
    );
    let upg_proj = events_a.wait_for("upgrade_required session projection", || {
        events_a.find_session_projection_since(upg_ev_from, sid_upg, |p| p["status"] == "offline")
    });
    assert_eq!(upg_proj["status"], "offline", "{upg_proj}");
    assert_eq!(
        upg_proj["reason"], "e2ee_upgrade_required",
        "upgrade_required must never downgrade to read-only: {upg_proj}"
    );
    assert_eq!(
        upg_proj["historySync"]["phase"], "refused",
        "upgrade_required historySync must be refused: {upg_proj}"
    );
    assert_eq!(
        upg_proj["historySync"]["writeBlocked"], true,
        "upgrade_required historySync must block writes: {upg_proj}"
    );
    let reopen_upg_err = try_call(
        &client_a,
        "openSession",
        json!({ "workspaceId": ews_upg, "sessionId": sid_upg }),
    )
    .expect_err("re-opening session after upgrade_required must fail closed");
    assert!(
        err_contains(&reopen_upg_err, "upgrade_required"),
        "expected upgrade_required on reopen: {reopen_upg_err:?}"
    );
    // Verify `createSession`, `createTab`, and ALL Roost write RPCs return `e2ee_upgrade_required`
    // both in ReadWrite mode AND under `set_workspace_read_only(true)` (proving `upgrade_required`
    // strictly dominates `workspace_read_only` and never downgrades to read-only).
    for read_only_role in [false, true] {
        client_a
            .set_workspace_read_only(read_only_role)
            .expect("toggle read-only role for upgrade_required precedence");
        let upg_create_err = try_call(
            &client_a,
            "createSession",
            json!({
                "workspaceId": ews_upg,
                "sessionId": "11111111-2222-4333-8444-555555550074",
                "machineId": machine_e2ee_roost, "agentConfigId": agent_cfg,
                "title": "Blocked Under Upgrade", "preferRoost": true
            }),
        )
        .expect_err("createSession under upgrade_required must fail");
        assert!(
            err_contains(&upg_create_err, "e2ee_upgrade_required"),
            "createSession (read_only={read_only_role}) expected e2ee_upgrade_required: {upg_create_err:?}"
        );
        let upg_tab_err = try_call(
            &client_a,
            "createTab",
            json!({
                "workspaceId": ews_upg,
                "sessionId": "11111111-2222-4333-8444-555555550075",
                "parentSessionId": sid_upg, "title": "Blocked Tab Under Upgrade",
                "preferRoost": true
            }),
        )
        .expect_err("createTab under upgrade_required must fail");
        assert!(
            err_contains(&upg_tab_err, "e2ee_upgrade_required"),
            "createTab (read_only={read_only_role}) expected e2ee_upgrade_required: {upg_tab_err:?}"
        );
        assert_all_roost_writes_blocked(
            &client_a,
            &ews_upg,
            sid_upg,
            machine_e2ee_roost,
            &user_a_id,
            "upg-p1",
            "perm-upg-1",
            "prop-upg-1",
            "upg-u1",
            "e2ee_upgrade_required",
        );
    }
    client_a
        .set_workspace_read_only(false)
        .expect("restore client A read-write");
    // `forgetPendingInput` must STILL succeed locally under `upgrade_required` (#202)
    let upg_forgot = call(
        &client_a,
        "forgetPendingInput",
        json!({ "workspaceId": ews_upg, "sessionId": sid_upg, "inputId": "unsaved-upg-draft" }),
    );
    assert_eq!(upg_forgot, json!({}));
    attach(&client_a, &events_a, &ews, 8);
    println!("[PASS] M7");

    // =========================================================================
    // M8: Offline cold restart + retryPendingInput/forgetPendingInput (#202)
    //     + device revocation `drop_namespace` wipe + `roost_writer_seed.bin` lifecycle
    // =========================================================================
    println!("[M8] Offline cold restart, #202 recovery, revocation wipe & seed lifecycle...");
    // 8A. True offline cold restart on Device B (blackholed URLs -> 0 network possible!)
    let device_b_dir = env.data.path().join("device-b");
    let ns_b_file = namespace_sqlite_path(&device_b_dir, &ews);
    client_b.stop().expect("stop Client B for offline restart");
    drop(client_b);
    assert!(
        ns_b_file.exists(),
        "expected persisted encrypted namespace SQLite at {}",
        ns_b_file.display()
    );

    let events_b_off = Arc::new(Events::default());
    let client_b_off = env.open("device-b", &token_a, &user_a_id, &events_b_off, true);
    drop(command(
        &client_b_off,
        json!({ "domain": "e2ee", "action": "unlock", "workspace_id": ews, "payload": {} }),
    ));
    let off_status = call(&client_b_off, "e2eeStatus", json!({ "workspaceId": ews }));
    assert_eq!(
        off_status["state"], "unlocked",
        "offline unlock: {off_status}"
    );
    let off_turns = roost_read_all_contents(&client_b_off, &ews, sid_interop);
    let off_blob = serde_json::to_string(&off_turns).expect("serialize offline turns");
    assert!(
        off_blob.contains(CANARY_ROOST_PROMPT) && off_blob.contains(CANARY_ROOST_TS_REPLY),
        "offline cold restart must decrypt local SQLite Roost cache with 0 network"
    );
    let off_rot_turns = roost_read_all_contents(&client_b_off, &ews, sid_rot);
    assert!(
        serde_json::to_string(&off_rot_turns)
            .expect("rot json")
            .contains(CANARY_ROOST_EPOCH1),
        "offline cold restart must also decrypt Epoch 1 Roost turns locally"
    );
    client_b_off.stop().expect("stop offline Client B");
    drop(client_b_off);

    // 8B. Reopen Device B online -> test retryPendingInput / forgetPendingInput (#202)
    let events_b2 = Arc::new(Events::default());
    let client_b2 = env.open("device-b", &token_a, &user_a_id, &events_b2, false);
    drop(command(
        &client_b2,
        json!({ "domain": "e2ee", "action": "unlock", "workspace_id": ews, "payload": {} }),
    ));
    client_b2.set_active(true).expect("active client B2");
    attach(&client_b2, &events_b2, &ews, 1);

    let retry_settled = call(
        &client_b2,
        "retryPendingInput",
        json!({ "workspaceId": ews, "sessionId": sid_interop, "inputId": rust_user_turn_id }),
    );
    assert_eq!(
        retry_settled["state"], "settled",
        "confirmed+replied Roost turn must reconcile as settled: {retry_settled}"
    );
    let retry_unsaved = call(
        &client_b2,
        "retryPendingInput",
        json!({ "workspaceId": ews, "sessionId": sid_interop, "inputId": "unsaved-roost-202" }),
    );
    assert_eq!(
        retry_unsaved["state"], "not_saved",
        "absent Roost turn must reconcile as not_saved: {retry_unsaved}"
    );
    let forgot_unsaved = call(
        &client_b2,
        "forgetPendingInput",
        json!({ "workspaceId": ews, "sessionId": sid_interop, "inputId": "unsaved-roost-202" }),
    );
    assert_eq!(
        forgot_unsaved,
        json!({}),
        "forgetPendingInput must release unsaved Roost outbox entry (#202)"
    );

    let seed_b_path =
        find_file_under(&device_b_dir, "roost_writer_seed.bin").unwrap_or_else(|| {
            panic!(
                "expected persisted roost_writer_seed.bin under {}",
                device_b_dir.display()
            )
        });

    // 8C. Open `sid_interop` LIVE on Device B (`client_b2`) BEFORE revocation so active `roost_subs`
    //     and decrypted RAM projection entries are running; then Owner revokes Device B and we
    //     assert live transition to `offline` + `e2ee_device_revoked` + `refused` + `entries == []`
    //     (RAM cache purged & `roost_subs` stopped), fail-closed post-revoke `openSession` & writes,
    //     `drop_namespace` wiping local SQLite, device seed preserved on single-workspace revocation,
    //     and seed deleted on logout!
    let b2_live_from = events_b2.runtime_len();
    drop(call(
        &client_b2,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_interop }),
    ));
    events_b2.wait_for(
        "Client B2 live projection populated before revocation",
        || {
            events_b2.find_session_projection_since(b2_live_from, sid_interop, |p| {
                let s = p.to_string();
                s.contains(CANARY_ROOST_PROMPT) && s.contains(CANARY_ROOST_TS_REPLY)
            })
        },
    );

    // Refresh Client A's ledger after M7A's direct `SetRole(Guest)` append before revoking Device B.
    let b2_rev_ev_from = events_b2.runtime_len();
    drop(call(
        &client_a,
        "e2eeRefresh",
        json!({ "workspaceId": ews }),
    ));
    let rev_b = call(
        &client_a,
        "e2eeManageAction",
        json!({ "workspaceId": ews, "action": "revoke_device", "targetId": device_b_id }),
    );
    assert_eq!(rev_b["ok"], true, "{rev_b}");

    let _b_revoked_status = events_b2.wait_for("Device B transitions to revoked/wiped", || {
        drop(try_call(
            &client_b2,
            "e2eeRefresh",
            json!({ "workspaceId": ews }),
        ));
        let st = call(&client_b2, "e2eeStatus", json!({ "workspaceId": ews }));
        let state = st["state"].as_str().unwrap_or("");
        matches!(state, "revoked" | "pending_wipe" | "wiped" | "removed").then_some(st)
    });
    let b2_rev_proj = events_b2.wait_for(
        "Device B live session transitions to offline/e2ee_device_revoked with purged entries",
        || {
            events_b2.find_session_projection_since(b2_rev_ev_from, sid_interop, |p| {
                p["status"] == "offline"
                    && p["reason"] == "e2ee_device_revoked"
                    && p["historySync"]["phase"] == "refused"
                    && p["entries"].as_array().is_some_and(Vec::is_empty)
            })
        },
    );
    assert_eq!(
        b2_rev_proj["historySync"]["writeBlocked"], true,
        "revoked projection must block writes: {b2_rev_proj}"
    );
    let reopen_rev_err = try_call(
        &client_b2,
        "openSession",
        json!({ "workspaceId": ews, "sessionId": sid_interop }),
    )
    .expect_err("re-opening session on revoked Device B must fail closed");
    assert!(
        err_contains(&reopen_rev_err, "revoked") || err_contains(&reopen_rev_err, "pending_wipe"),
        "expected revoked/pending_wipe on post-revoke openSession: {reopen_rev_err:?}"
    );
    let rev_send = call(
        &client_b2,
        "sendTurn",
        json!({
            "workspaceId": ews, "sessionId": sid_interop, "machineId": machine_e2ee_roost,
            "id": "revoked-write-1", "text": "must fail closed after revocation"
        }),
    );
    assert_eq!(rev_send["state"], "not_sent", "{rev_send}");
    assert_eq!(rev_send["reason"], "e2ee_device_revoked", "{rev_send}");
    assert!(
        seed_b_path.exists(),
        "single-workspace revocation must preserve device-level roost_writer_seed.bin"
    );

    events_b2.wait_for("drop_namespace wipes ews SQLite on Device B", || {
        (!ns_b_file.exists()).then_some(())
    });

    drop(command(
        &client_b2,
        json!({
            "domain": "e2ee",
            "action": "lock",
            "workspace_id": "",
            "payload": { "reason": "logout" }
        }),
    ));
    assert!(
        !seed_b_path.exists(),
        "logout lock must delete roost_writer_seed.bin at {}",
        seed_b_path.display()
    );

    client_b2.stop().expect("stop Client B2");
    client_a.stop().expect("stop Client A");
    println!("[PASS] M8");
    println!("[PASS] ALL M1-M8 zero-mock selfhost Roost interop scenarios passed!");
}
