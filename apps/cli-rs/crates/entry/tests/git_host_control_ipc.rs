#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![cfg(unix)]

use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, PortResult, VerifiedPrincipal,
    WorkspaceId,
};
use lody_entry::{DaemonRunMetadata, LocalDaemonOptions, serve_local_daemon};
use lody_ports::MachineId;
use serde_json::{Value, json};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio_util::sync::CancellationToken;

const MACHINE_ID: &str = "git-host-test-machine";

struct GitHostStubService;

impl ApplicationService for GitHostStubService {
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

    fn control_machine_git_host(
        &self,
        _: &VerifiedPrincipal,
        _: &WorkspaceId,
        params: Value,
    ) -> PortResult<Value> {
        assert_eq!(params["action"], "list");
        Ok(json!({
            "type": "machine/git-host-control",
            "ok": true,
            "hosts": [{
                "id": "gitlab.com",
                "kind": "gitlab",
                "displayName": "GitLab",
                "baseUrl": "https://gitlab.com",
                "authMode": "auto",
                "source": "builtin",
                "hasToken": false,
                "status": "unconfigured"
            }]
        }))
    }
}

async fn post_machine_rpc(sock: &Path, token: &str, body: &Value) -> (u16, Value) {
    let payload = serde_json::to_vec(body).expect("serialize request");
    let mut stream = UnixStream::connect(sock)
        .await
        .expect("connect unix socket");
    let req = format!(
        "POST /machine-rpc HTTP/1.1\r\nHost: localhost\r\nx-lody-local-token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream.write_all(req.as_bytes()).await.expect("write head");
    stream.write_all(&payload).await.expect("write body");
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.expect("read response");
    let text = String::from_utf8(raw).expect("utf8 response");
    let (head, body_text) = text.split_once("\r\n\r\n").expect("http split");
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("parse status");
    let parsed: Value = serde_json::from_str(body_text).expect("parse response json");
    (status, parsed)
}

#[tokio::test]
async fn machine_git_host_control_list_over_local_ipc() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = dir.path().join("data");
    let home = dir.path().join("home");
    std::fs::create_dir(&data).expect("create data");
    std::fs::create_dir(&home).expect("create home");
    let shutdown = CancellationToken::new();
    let _shutdown_on_drop = shutdown.clone().drop_guard();
    let mut serve_task = tokio::spawn({
        let data = data.clone();
        let home = home.clone();
        let shutdown = shutdown.clone();
        async move {
            serve_local_daemon(
                &data,
                &home,
                "lody-oss",
                "0.1.0",
                false,
                Arc::new(GitHostStubService),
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

    let meta = tokio::select! {
        result = &mut serve_task => panic!("daemon exited early: {result:?}"),
        metadata = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(m) = DaemonRunMetadata::read(&data) {
                    break m;
                }
                tokio::task::yield_now().await;
            }
        }) => metadata.expect("daemon published run file"),
    };

    let (status, resp) = post_machine_rpc(
        Path::new(&meta.control_socket_path),
        meta.token.as_deref().expect("daemon token"),
        &json!({
            "machineId": MACHINE_ID,
            "workspaceId": WorkspaceId("ws-1".to_owned()).0,
            "method": "machine/git-host-control",
            "params": { "action": "list" }
        }),
    )
    .await;

    shutdown.cancel();
    drop(serve_task.await);

    assert_eq!(status, 200, "unexpected status {status}: {resp}");
    assert_eq!(resp["ok"], true, "unexpected response: {resp}");
    assert_eq!(resp["result"]["type"], "machine/git-host-control");
    assert_eq!(resp["result"]["ok"], true);
}
