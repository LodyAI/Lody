//! Wires `session/automation-control` onto embedded `CloudSyncBridge` instances
//! and clears the hook when the desktop daemon subsystem stops.

use lody_app::ApplicationService;
use lody_backend::{CloudSyncBridge, RemoteAutomationControlHook, WorkspaceOnlineHook};
use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

pub(crate) struct EmbeddedRemoteAutomationWiring {
    hook: RemoteAutomationControlHook,
    on_workspace_online: Option<WorkspaceOnlineHook>,
    attached: Mutex<Vec<Weak<CloudSyncBridge>>>,
    cleared: AtomicBool,
}

impl EmbeddedRemoteAutomationWiring {
    pub(crate) fn new(service: Weak<dyn ApplicationService>) -> Self {
        Self {
            hook: lody_entry::build_remote_automation_control_hook(service),
            on_workspace_online: None,
            attached: Mutex::new(Vec::new()),
            cleared: AtomicBool::new(false),
        }
    }

    pub(crate) fn with_workspace_online_hook(mut self, hook: WorkspaceOnlineHook) -> Self {
        self.on_workspace_online = Some(hook);
        self
    }

    pub(crate) fn attach_bridge(&self, bridge: &Arc<CloudSyncBridge>) {
        if self.cleared.load(Ordering::Acquire) {
            bridge.set_remote_automation_hook(None);
            bridge.set_workspace_online_hook(None);
            return;
        }
        bridge.set_remote_automation_hook(Some(Arc::clone(&self.hook)));
        if let Some(ref online_hook) = self.on_workspace_online {
            bridge.set_workspace_online_hook(Some(Arc::clone(online_hook)));
        }
        let mut attached = self.attached.lock();
        if self.cleared.load(Ordering::Acquire) {
            bridge.set_remote_automation_hook(None);
            bridge.set_workspace_online_hook(None);
            return;
        }
        attached.retain(|weak| weak.strong_count() > 0);
        attached.push(Arc::downgrade(bridge));
    }

    pub(crate) fn clear(&self) {
        self.cleared.store(true, Ordering::Release);
        let bridges = std::mem::take(&mut *self.attached.lock());
        for weak in bridges {
            if let Some(bridge) = weak.upgrade() {
                bridge.set_remote_automation_hook(None);
                bridge.set_workspace_online_hook(None);
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn attached_bridges(&self) -> Vec<Arc<CloudSyncBridge>> {
        self.attached
            .lock()
            .iter()
            .filter_map(Weak::upgrade)
            .collect()
    }
}

pub(crate) fn clear_if_some(wiring: &Option<Arc<EmbeddedRemoteAutomationWiring>>) {
    if let Some(wiring) = wiring {
        wiring.clear();
    }
}

pub(crate) fn configure_embedded_bridge(
    bridge: &Arc<CloudSyncBridge>,
    wiring: Option<&EmbeddedRemoteAutomationWiring>,
    engine_rooms: Option<&Arc<dyn lody_backend::EngineRoomSync>>,
) {
    bridge.set_remote_lifecycle("electron", None);
    if let Some(engine_rooms) = engine_rooms {
        bridge.set_engine_rooms(Arc::clone(engine_rooms));
    }
    if let Some(wiring) = wiring {
        wiring.attach_bridge(bridge);
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use super::*;
    #[cfg(unix)]
    use crate::assembly::{DaemonSubsystemConfig, resolve_embedded_remote_sync};
    #[cfg(unix)]
    use lody_client::ClientHostBridge;
    #[cfg(unix)]
    use lody_core::ServerId;
    #[cfg(unix)]
    use lody_ports::{ClockPort, IdGeneratorPort, PortResult, SequentialIdGenerator};

    #[cfg(unix)]
    #[tokio::test]
    async fn embedded_remote_sync_wires_and_clears_automation_hook() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let server_cancel = tokio_util::sync::CancellationToken::new();
        let server_cancel_clone = server_cancel.clone();
        let server_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = server_cancel_clone.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut stream, _)) = accepted else { break };
                        tokio::spawn(async move {
                            let mut buf = vec![0u8; 8192];
                            let n = stream.read(&mut buf).await.unwrap_or(0);
                            let req = String::from_utf8_lossy(&buf[..n]);
                            let body = if req.contains("validateCliToken") {
                                r#"{"status":"success","value":{"valid":true,"userId":"u-auto-test","user":{"id":"u-auto-test","email":"auto@test.local","name":"Auto Test"}}}"#
                            } else {
                                r#"{"status":"success","value":{"valid":true,"ok":true,"workspaces":[]}}"#
                            };
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            drop(stream.write_all(resp.as_bytes()).await);
                        });
                    }
                }
            }
        });

        struct StaticHostBridge;
        #[async_trait::async_trait]
        impl ClientHostBridge for StaticHostBridge {
            async fn current_auth_token(
                &self,
                _server_id: &ServerId,
            ) -> PortResult<Option<String>> {
                Ok(None)
            }

            async fn current_daemon_cli_credential(
                &self,
                _server_id: &ServerId,
                _target_origin: &str,
                _force_refresh: bool,
            ) -> PortResult<Option<(String, Option<String>)>> {
                Ok(Some((
                    "lody_cli_desktop_auto_test".to_string(),
                    Some("u-auto-test".to_string()),
                )))
            }
        }

        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(
            data_dir.join("credentials.json"),
            serde_json::json!({
                "version": 3,
                "token": "lody_cli_disk_auto_test",
                "user": { "id": "u-auto-test", "email": "auto@test.local" },
                "machine": { "machineId": "m-auto-test", "machineName": "auto-test" }
            })
            .to_string(),
        )
        .unwrap();

        let host_env = lody_env::HostEnv::from_lookup(|key| match key {
            "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
            "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
            "LODY_PLATFORM" => Some("cloud".to_string()),
            "LODY_AUTH_URL" => Some(base_url.clone()),
            "LODY_AUTH_SITE_URL" => Some(base_url.clone()),
            "LODY_SERVER_URL" => Some(base_url.clone()),
            _ => None,
        })
        .expect("host env");

        let clock: Arc<dyn ClockPort> = Arc::new(lody_runtime::SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));

        // Path 1: standalone on-disk credentials inside embedded app-server (`from_env_with_ca`).
        let wiring_disk =
            EmbeddedRemoteAutomationWiring::new(Weak::<lody_runtime::DaemonRuntime>::new());
        let mut disk_cfg =
            DaemonSubsystemConfig::new(data_dir.clone(), Arc::clone(&clock), Arc::clone(&ids));
        disk_cfg.host_env = Some(host_env.clone());
        disk_cfg.desktop_host_managed = false;
        let (_disk_bridge, _) =
            resolve_embedded_remote_sync(&disk_cfg, "m-auto-test", None, Some(&wiring_disk))
                .await
                .expect("disk embedded bridge must resolve");
        let attached_disk = wiring_disk.attached_bridges();
        assert_eq!(
            attached_disk.len(),
            1,
            "from_env_with_ca bridge must attach remote automation hook"
        );
        assert!(attached_disk[0].has_remote_automation_hook());
        wiring_disk.clear();
        assert!(
            !attached_disk[0].has_remote_automation_hook(),
            "clear() must remove hook from attached bridge"
        );
        wiring_disk.attach_bridge(&attached_disk[0]);
        assert!(
            !attached_disk[0].has_remote_automation_hook(),
            "attach after clear() must not re-enable hook"
        );

        // Path 2: DesktopHost in-memory credential path (`from_in_memory_session_with_reloader`).
        let wiring_host =
            EmbeddedRemoteAutomationWiring::new(Weak::<lody_runtime::DaemonRuntime>::new());
        let mut host_cfg = DaemonSubsystemConfig::new(data_dir, clock, ids);
        host_cfg.host_env = Some(host_env);
        host_cfg.desktop_host_managed = true;
        host_cfg.host_bridge = Some(Arc::new(StaticHostBridge));
        let (_host_bridge, _) =
            resolve_embedded_remote_sync(&host_cfg, "m-auto-test", None, Some(&wiring_host))
                .await
                .expect("desktop-host embedded bridge must resolve");
        let attached_host = wiring_host.attached_bridges();
        assert_eq!(
            attached_host.len(),
            1,
            "DesktopHost bridge must attach remote automation hook"
        );
        assert!(attached_host[0].has_remote_automation_hook());
        wiring_host.clear();
        assert!(!attached_host[0].has_remote_automation_hook());

        server_cancel.cancel();
        drop(server_task);
    }
}
