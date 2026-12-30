use super::*;
use crate::host_lifecycle::tests::{Peer, server};
use lody_app_protocol::error_codes;
use std::sync::Arc;

#[tokio::test]
async fn trusted_agent_controls_protect_busy_turns_and_keep_the_client_running() {
    let tmp = tempfile::tempdir().unwrap();
    let server = server(&tmp).await;
    let mut host = Peer::host(&server, "manager").await;
    let descriptor = server.data_dir.join("run/daemon.json");
    let before = host.call("agent/status", json!({})).await;
    assert_eq!(before["result"]["enabled"], false);
    assert_eq!(before["result"]["activeAgentTurns"], 0);
    for method in ["agentSubsystem/enable", "agentSubsystem/disable"] {
        assert_eq!(
            host.rpc(method, json!({})).await["error"]["code"],
            error_codes::FORBIDDEN
        );
    }
    let mut wrong = host.params("agent/start", json!({"seq":1}));
    wrong["serverInstanceId"] = json!("old-instance");
    assert_eq!(
        host.rpc("agent/start", wrong).await["error"]["code"],
        error_codes::CONFLICT
    );
    assert_eq!(
        host.call("agent/start", json!({"seq":1,"workspaceId":"other"}))
            .await["error"]["code"],
        error_codes::INVALID_PARAMS
    );
    assert!(!descriptor.exists());
    assert_eq!(
        host.rpc("daemon/start", json!({})).await["result"]["running"],
        true
    );
    let first = host.call("agent/start", json!({"seq":1})).await;
    assert_eq!(first["result"]["enabled"], true);
    assert_eq!(first["result"]["seq"], 1);
    assert_eq!(
        first["result"]["serverInstanceId"],
        host.init["serverInstanceId"]
    );
    assert!(descriptor.is_file());
    let runtime = Arc::downgrade(&server.agent_subsystem.active_runtime().unwrap());
    let again = host.call("agent/start", json!({"seq":2})).await;
    assert_eq!(again["result"]["enabled"], true);
    assert!(runtime.ptr_eq(&Arc::downgrade(
        &server.agent_subsystem.active_runtime().unwrap()
    )));
    // Even with no turns, the daemon's IPC and scheduler are independent users.
    let pause = host
        .call("runtime/suspend", json!({"seq":1,"budgetMs":5000}))
        .await;
    assert_eq!(pause["error"]["code"], error_codes::CONFLICT);
    server.agent_subsystem.set_test_active_agent_turns(1);
    let busy = host.call("agent/status", json!({})).await;
    assert_eq!(busy["result"]["activeAgentTurns"], 1);
    for (method, seq) in [("agent/stop", 3), ("agent/restart", 4)] {
        let denied = host
            .call(method, json!({"seq":seq,"drainTimeoutMs":1}))
            .await;
        assert_eq!(denied["error"]["code"], error_codes::CONFLICT);
        assert!(runtime.ptr_eq(&Arc::downgrade(
            &server.agent_subsystem.active_runtime().unwrap()
        )));
    }
    let force = host
        .call("agent/stop", json!({"seq":5,"protectActiveTurns":false}))
        .await;
    assert_eq!(force["error"]["code"], error_codes::INVALID_PARAMS);
    server.agent_subsystem.set_test_active_agent_turns(0);
    let restarted = host.call("agent/restart", json!({"seq":5})).await;
    assert_eq!(restarted["result"]["state"], "running");
    assert_eq!(
        restarted["result"]["machineId"],
        first["result"]["machineId"]
    );
    assert!(!runtime.ptr_eq(&Arc::downgrade(
        &server.agent_subsystem.active_runtime().unwrap()
    )));
    let stopped = host.call("agent/stop", json!({"seq":6})).await;
    assert_eq!(stopped["result"]["state"], "stopped");
    assert!(!descriptor.exists());
    let replay = host.call("agent/start", json!({"seq":5})).await;
    assert_eq!(replay["error"]["code"], error_codes::CONFLICT);
    assert_eq!(
        host.rpc("daemon/status", json!({})).await["result"]["running"],
        true
    );
    drop(host);
    server.agent_subsystem.shutdown().await;
    server.shutdown_storage().await;
}

#[tokio::test]
async fn new_stop_fences_a_queued_start_and_old_epochs_cannot_reclaim_the_daemon() {
    let tmp = tempfile::tempdir().unwrap();
    let server = server(&tmp).await;
    let mut host = Peer::host(&server, "old").await;
    let epoch = host.init["connectionEpoch"].as_u64().unwrap();
    assert_eq!(
        host.rpc("daemon/start", json!({})).await["result"]["running"],
        true
    );
    let lifecycle = server.host_lifecycle.as_ref().unwrap();
    let hold = server.shutdown.lock_shutdown_transition().await;
    let start = host.params("agent/start", json!({"seq":1}));
    let stop = host.params("agent/stop", json!({"seq":2}));
    // Poll both through admission before releasing the shared transition lock.
    let (old, new, ()) = tokio::join!(
        biased;
        lifecycle.handle(&server, epoch, METHOD_AGENT_START, start),
        lifecycle.handle(&server, epoch, METHOD_AGENT_STOP, stop),
        async { drop(hold) }
    );
    assert_eq!(old.unwrap_err().kind, PortErrorKind::Conflict);
    assert_eq!(new.unwrap()["enabled"], false);
    assert!(!server.data_dir.join("run/daemon.json").exists());

    let queued = host.params("agent/restart", json!({"seq":3}));
    let hold = server.shutdown.lock_shutdown_transition().await;
    let (stale, mut new_host) = tokio::join!(
        biased;
        lifecycle.handle(&server, epoch, METHOD_AGENT_RESTART, queued),
        async {
            let next = Peer::host(&server, "replacement").await;
            drop(hold);
            next
        }
    );
    assert!(stale.is_err());
    assert!(!server.agent_subsystem.is_enabled());
    assert_eq!(
        new_host.call("agent/stop", json!({"seq":1})).await["result"]["enabled"],
        false
    );
    drop(new_host);
    drop(host);
    server.agent_subsystem.shutdown().await;
    server.shutdown_storage().await;
}
