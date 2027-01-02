#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![cfg(unix)]

use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, PortError, PortErrorKind, PortResult,
    VerifiedPrincipal,
};
use lody_entry::{
    DaemonRunMetadata, DispatchPlan, LocalDaemonOptions, OneShotAction, execute_offline_oneshot,
    parse_cli_args, serve_local_daemon,
};
use lody_ports::MachineId;
use serde_json::{Value, json};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio_util::sync::CancellationToken;

const MACHINE_ID: &str = "pairing-test-machine";
const PAIR_PATH: &str = "/e2ee/pairing";
const RESET_PATH: &str = "/e2ee/reset-identity";
const SYNTHETIC_SECRET: &str = "synthetic-secret-must-stay-private";
const SESSION: &str = "01010101010101010101010101010101";
const RESET_ID: &str = "6f0a86e8-d595-416f-8c45-2e0d258adc16";

struct PairingService;

impl ApplicationService for PairingService {
    fn execute(&self, _: &VerifiedPrincipal, _: AppCommand) -> PortResult<AppResponse> {
        Ok(AppResponse::TerminalAck)
    }

    fn query(&self, _: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
        Ok(match query {
            AppQuery::MachineIdentity => AppResponse::MachineIdentity {
                machine_id: MachineId(MACHINE_ID.to_owned()),
            },
            AppQuery::ListAttachedWorkspaces => AppResponse::AttachedWorkspacesListed {
                workspaces: Vec::new(),
            },
            _ => AppResponse::TerminalAck,
        })
    }

    fn local_e2ee_pairing(&self, body: Value) -> PortResult<Value> {
        match body["workspaceId"].as_str() {
            Some("unrecognized-error") => {
                return Err(PortError::new(PortErrorKind::Internal, SYNTHETIC_SECRET));
            }
            Some("known-error") => {
                return Err(
                    PortError::new(PortErrorKind::Conflict, "e2ee_binding_conflict")
                        .with_source(std::io::Error::other(SYNTHETIC_SECRET)),
                );
            }
            Some("not-authenticated") => {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "e2ee_not_authenticated",
                ));
            }
            Some("invalid-response") => {
                return Ok(json!({
                    "ok": true, "type": "activate", "secret": SYNTHETIC_SECRET
                }));
            }
            _ => {}
        }
        if body["type"] == "activate" {
            assert_eq!(body["machineDeviceId"], "02".repeat(32));
            return Ok(json!({ "ok": true, "type": "activate" }));
        }
        if body["workspaceId"] == "superseded" {
            return Ok(json!({
                "ok": true, "type": "prepare-superseded",
                "machineId": body["machineId"], "pairingSessionId": body["pairingSessionId"]
            }));
        }
        assert_eq!(body["membershipId"], "03".repeat(16));
        Ok(prepare_response())
    }

    fn local_e2ee_reset_identity(&self, body: Value) -> PortResult<Value> {
        assert_eq!(body["accountId"], "account");
        if body["workspaceId"] == "unrecognized-error" {
            return Err(PortError::new(PortErrorKind::Internal, SYNTHETIC_SECRET));
        }
        Ok(json!({ "ok": true, "resetId": body["resetId"], "archive": null }))
    }

    fn pair_remote_machine_offer(&self, token: &str, json_output: bool) -> PortResult<Value> {
        if token == "fails" {
            return Err(PortError::new(PortErrorKind::Internal, SYNTHETIC_SECRET));
        }
        assert!(token == SYNTHETIC_SECRET);
        Ok(json!({ "ok": true, "reference": "account/workspace", "jsonRequested": json_output }))
    }
}

fn prepare_response() -> Value {
    json!({
        "ok": true, "version": 2, "type": "prepare",
        "machineId": MACHINE_ID, "pairingSessionId": SESSION,
        "deviceId": "02".repeat(32), "possessionEvidenceHex": "04".repeat(16_384),
        "credentialHash": "05".repeat(32), "bindingSignature": "06".repeat(96),
        "protection": "os-keystore"
    })
}

fn pairing_request(action: &str, workspace: &str) -> Value {
    let mut body = json!({
        "type": action, "version": 2,
        "machineId": MACHINE_ID, "accountId": "account", "workspaceId": workspace,
        "genesisHash": "01".repeat(32), "approverDeviceId": "07".repeat(32),
        "approverSigningPublicKey": "08".repeat(97), "checkpointPosition": 0,
        "checkpointHash": "01".repeat(32), "pairingSessionId": SESSION
    });
    if action == "prepare" {
        body["membershipId"] = json!("03".repeat(16));
    } else {
        body["machineDeviceId"] = json!("02".repeat(32));
    }
    body
}

async fn post(
    socket: &Path,
    path: &str,
    token: Option<&str>,
    marker: bool,
    body: &str,
    declared_length: usize,
) -> (u16, Value) {
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut stream = UnixStream::connect(socket).await.unwrap();
        let marker = if marker { "x-lody-local-control: 1\r\n" } else { "" };
        let token = token.map_or_else(String::new, |value| format!("x-lody-local-token: {value}\r\n"));
        let header = format!(
            "POST {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {declared_length}\r\n{marker}{token}\r\n"
        );
        stream.write_all(header.as_bytes()).await.unwrap();
        stream.write_all(body.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        let (head, json) = response.split_once("\r\n\r\n").unwrap();
        let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
        assert!(!json.contains(SYNTHETIC_SECRET));
        (status, serde_json::from_str(json).unwrap())
    }).await.expect("local HTTP response")
}

#[tokio::test]
async fn electron_pairing_contract_over_the_daemons_control_socket() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    std::fs::create_dir(&data).unwrap();
    std::fs::create_dir(&home).unwrap();
    let shutdown = CancellationToken::new();
    let _shutdown_on_drop = shutdown.clone().drop_guard();
    let mut serve_task = tokio::spawn({
        let data = data.clone();
        let shutdown = shutdown.clone();
        async move {
            serve_local_daemon(
                &data,
                &home,
                "lody-oss",
                "0.1.0",
                false,
                Arc::new(PairingService),
                None,
                None,
                LocalDaemonOptions {
                    external_shutdown: Some(shutdown),
                    ..Default::default()
                },
            )
            .await
        }
    });
    let metadata = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(metadata) = DaemonRunMetadata::read(&data) {
                break metadata;
            }
            tokio::task::yield_now().await;
        }
    });
    let meta = tokio::select! {
        result = &mut serve_task => panic!("daemon exited before publishing its run file: {result:?}"),
        metadata = metadata => metadata.expect("daemon published its run file"),
    };
    let control = Path::new(&meta.control_socket_path);
    let token = Some(meta.token.as_deref().expect("daemon token"));
    let prepare = pairing_request("prepare", "workspace");
    let reset = json!({
        "machineId": MACHINE_ID, "accountId": "account", "workspaceId": "workspace", "resetId": RESET_ID
    });

    for (path, body) in [(PAIR_PATH, &prepare), (RESET_PATH, &reset)] {
        let body = body.to_string();
        for bad_token in [None, Some(SYNTHETIC_SECRET)] {
            assert_eq!(
                post(control, path, bad_token, true, &body, body.len()).await,
                (
                    401,
                    json!({ "ok": false, "error": "local_ipc_unauthorized" })
                )
            );
        }
        assert_eq!(
            post(control, path, token, false, &body, body.len()).await,
            (403, json!({ "ok": false, "error": "forbidden" }))
        );
        let malformed = format!("{{\"{SYNTHETIC_SECRET}");
        assert_eq!(
            post(control, path, token, true, &malformed, malformed.len()).await,
            (400, json!({ "ok": false, "error": "e2ee_invalid_input" }))
        );
    }

    assert_eq!(
        post(control, PAIR_PATH, token, true, "", 32 * 1024 * 1024 + 1).await,
        (413, json!({ "ok": false, "error": "payload_too_large" }))
    );

    let mut wrong_machine = prepare.clone();
    wrong_machine["machineId"] = json!("another-machine");
    let mut broken_pin = prepare.clone();
    broken_pin["checkpointHash"] = json!("00".repeat(32));
    let mut reset_error = reset.clone();
    reset_error["workspaceId"] = json!("unrecognized-error");
    let cases = [
        (PAIR_PATH, prepare, 200, prepare_response()),
        (
            PAIR_PATH,
            pairing_request("activate", "workspace"),
            200,
            json!({ "ok": true, "type": "activate" }),
        ),
        (
            PAIR_PATH,
            pairing_request("prepare", "superseded"),
            200,
            json!({
                "ok": true, "type": "prepare-superseded", "pairingSessionId": SESSION, "machineId": MACHINE_ID
            }),
        ),
        (
            RESET_PATH,
            reset,
            200,
            json!({ "ok": true, "resetId": RESET_ID, "archive": null }),
        ),
        (
            PAIR_PATH,
            wrong_machine,
            403,
            json!({ "ok": false, "error": "e2ee_machine_mismatch" }),
        ),
        (
            PAIR_PATH,
            broken_pin,
            400,
            json!({ "ok": false, "error": "e2ee_invalid_input" }),
        ),
        (
            PAIR_PATH,
            pairing_request("prepare", "known-error"),
            503,
            json!({ "ok": false, "error": "e2ee_binding_conflict" }),
        ),
        (
            PAIR_PATH,
            pairing_request("activate", "not-authenticated"),
            503,
            json!({ "ok": false, "error": "e2ee_account_unavailable" }),
        ),
        (
            PAIR_PATH,
            pairing_request("prepare", "unrecognized-error"),
            503,
            json!({ "ok": false, "error": "e2ee_pairing_unavailable" }),
        ),
        (
            PAIR_PATH,
            pairing_request("activate", "invalid-response"),
            500,
            json!({ "ok": false, "error": "e2ee_invalid_response" }),
        ),
        (
            RESET_PATH,
            reset_error,
            503,
            json!({ "ok": false, "error": "e2ee_reset_unavailable" }),
        ),
    ];
    for (path, body, status, response) in cases {
        let body = body.to_string();
        assert_eq!(
            post(control, path, token, true, &body, body.len()).await,
            (status, response)
        );
    }
    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(5), serve_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

fn parse(args: &[&str]) -> PortResult<DispatchPlan> {
    parse_cli_args(
        &args
            .iter()
            .map(|arg| (*arg).to_string())
            .collect::<Vec<_>>(),
    )
}

#[test]
fn e2ee_pair_confirmation_preserves_all_groups_and_escapes_machine_controls() {
    let summary = "bd2d520c d651d76b 90c30c3e 98930a2d 64109b44 e7ba7c87 d751b076 057eafce";
    let machine = "machine\n\x1b[2J";
    let workspace = "workspace\n\x1b[2J";
    let render = |json| {
        let mut output = Vec::new();
        lody_entry::PairArgs::write_confirmation(
            &mut output,
            json,
            workspace,
            machine,
            "os-keystore",
            summary,
        )
        .unwrap();
        String::from_utf8(output).unwrap()
    };
    let human = render(false);
    assert!(human.contains("[ NOT CONNECTED ]  Waiting for approval in Lody"));
    assert!(human.contains("Verification Code"));
    assert!(human.contains("workspace\\n\\x1b[2J"));
    assert!(human.contains("os-keystore"));
    assert!(!human.contains('\x1b'));
    assert!(human.contains("bd2d520c   d651d76b   90c30c3e   98930a2d"));
    assert!(human.contains("64109b44   e7ba7c87   d751b076   057eafce"));
    let progress = render(true);
    assert_eq!(progress.lines().count(), 1);
    assert_eq!(
        serde_json::from_str::<Value>(&progress).unwrap(),
        json!({
            "status": "waitingForApproval", "machineId": machine, "workspaceId": workspace,
            "protection": "os-keystore", "confirmationSummary": summary,
        })
    );
}

/// `--start` rides on the same one-shot pairing plan. The library path never starts a daemon
/// itself (the one-shot runtime still holds the storage lease), so it refuses the flag instead of
/// pairing and silently skipping the start.
#[test]
fn pair_start_parses_to_the_pairing_plan_and_is_not_honored_by_the_library_path() {
    let plain = parse(&["pair", "--offer", SYNTHETIC_SECRET, "--json"]).unwrap();
    let started = parse(&["pair", "--offer", SYNTHETIC_SECRET, "--start", "--json"]).unwrap();
    assert_ne!(plain, started);
    assert_eq!(
        started,
        parse(&[
            "machine",
            "pair",
            "--e2ee-offer",
            SYNTHETIC_SECRET,
            "--json",
            "--start"
        ])
        .unwrap()
    );
    assert!(!format!("{started:?}").contains(SYNTHETIC_SECRET));
    let DispatchPlan::OneShot(OneShotAction::Pair(args)) = started else {
        panic!("expected the pairing one-shot")
    };
    assert!(args.start_requested());
    let DispatchPlan::OneShot(OneShotAction::Pair(args)) = plain else {
        panic!("expected the pairing one-shot")
    };
    assert!(!args.start_requested());
    assert!(parse(&["pair", "--offer", SYNTHETIC_SECRET, "--start=yes"]).is_err());

    let DispatchPlan::OneShot(action) =
        parse(&["pair", "--offer", SYNTHETIC_SECRET, "--start"]).unwrap()
    else {
        panic!("expected a one-shot command")
    };
    let err = execute_offline_oneshot(&PairingService, action).unwrap_err();
    assert!(err.message().contains("--start"));
    assert!(!err.message().contains(SYNTHETIC_SECRET));
}

#[test]
fn machine_pair_uses_the_oneshot_service_without_exposing_the_offer() {
    let plan = parse(&["machine", "pair", "--offer", SYNTHETIC_SECRET, "--json"]).unwrap();
    assert_eq!(
        plan,
        parse(&["pair", "--offer", SYNTHETIC_SECRET, "--json"]).unwrap()
    );
    assert_eq!(
        plan,
        parse(&[
            "machine",
            "pair",
            "--e2ee-offer",
            SYNTHETIC_SECRET,
            "--json"
        ])
        .unwrap()
    );
    assert!(!format!("{plan:?}").contains(SYNTHETIC_SECRET));
    let DispatchPlan::OneShot(action) = plan else {
        panic!("expected a one-shot command")
    };
    let output = execute_offline_oneshot(&PairingService, action).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&output).unwrap(),
        json!({
            "ok": true, "reference": "account/workspace", "jsonRequested": true
        })
    );

    assert!(parse(&["machine", "pair", "--offer", "-"]).is_ok());
    let err = parse(&[
        "machine",
        "pair",
        "--offer",
        SYNTHETIC_SECRET,
        SYNTHETIC_SECRET,
    ])
    .unwrap_err();
    assert!(!format!("{err:?}").contains(SYNTHETIC_SECRET));
    let DispatchPlan::OneShot(action) = parse(&["pair", "--offer", "fails"]).unwrap() else {
        panic!("expected a one-shot command")
    };
    let err = execute_offline_oneshot(&PairingService, action).unwrap_err();
    assert!(err.message().contains("e2ee_pairing_unavailable"));
    assert!(!err.message().contains(SYNTHETIC_SECRET));
    assert!(err.source.is_none());

    let DispatchPlan::OneShot(action) = parse(&["pair", "--offer", "fails", "--json"]).unwrap()
    else {
        panic!("expected a one-shot command")
    };
    let err = execute_offline_oneshot(&PairingService, action).unwrap_err();
    assert_eq!(err.message(), "e2ee_pairing_unavailable");
    assert!(err.source.is_none());
}
