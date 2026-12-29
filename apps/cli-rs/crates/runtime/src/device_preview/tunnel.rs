use crate::web_preview::{LaunchContext, Supervisor};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::json;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// Live remote Quick Tunnel handle managed by the shared `web_preview` Node worker.
#[async_trait::async_trait]
pub trait DeviceTunnelHandle: Send + Sync {
    fn viewer_url(&self) -> &str;
    fn renew(&self);
    async fn close(&self);
}

#[async_trait::async_trait]
pub trait DeviceTunnelOpener: Send + Sync {
    async fn open_tunnel(
        &self,
        session_id: &str,
        port: u16,
        path: &str,
        runtime_base_url: &str,
        on_closed: Box<dyn FnOnce() + Send>,
    ) -> PortResult<Arc<dyn DeviceTunnelHandle>>;
}

pub struct WebPreviewTunnelOpener {
    supervisor: Arc<Supervisor>,
    ctx: LaunchContext,
}

impl WebPreviewTunnelOpener {
    pub(crate) fn new(supervisor: Arc<Supervisor>, ctx: LaunchContext) -> Self {
        Self { supervisor, ctx }
    }
}

struct WorkerTunnelHandle {
    tunnel_id: String,
    viewer_url: String,
    supervisor: Arc<Supervisor>,
    ctx: LaunchContext,
    closed: AtomicBool,
}

#[async_trait::async_trait]
impl DeviceTunnelHandle for WorkerTunnelHandle {
    fn viewer_url(&self) -> &str {
        &self.viewer_url
    }

    fn renew(&self) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let sup = Arc::clone(&self.supervisor);
        let ctx = self.ctx.clone();
        let tid = self.tunnel_id.clone();
        tokio::task::spawn_blocking(move || {
            drop(sup.call_device_tunnel(
                &ctx,
                "device-preview/tunnel-activity",
                json!({
                    "method": "device-preview/tunnel-activity",
                    "params": { "tunnelId": tid },
                }),
            ));
        });
    }

    async fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.supervisor
            .unregister_device_tunnel_closed(&self.tunnel_id);
        let sup = Arc::clone(&self.supervisor);
        let ctx = self.ctx.clone();
        let tid = self.tunnel_id.clone();
        drop(
            tokio::task::spawn_blocking(move || {
                drop(sup.call_device_tunnel(
                    &ctx,
                    "device-preview/tunnel-close",
                    json!({
                        "method": "device-preview/tunnel-close",
                        "params": { "tunnelId": tid },
                    }),
                ));
            })
            .await,
        );
    }
}

#[async_trait::async_trait]
impl DeviceTunnelOpener for WebPreviewTunnelOpener {
    async fn open_tunnel(
        &self,
        session_id: &str,
        port: u16,
        path: &str,
        runtime_base_url: &str,
        on_closed: Box<dyn FnOnce() + Send>,
    ) -> PortResult<Arc<dyn DeviceTunnelHandle>> {
        let tunnel_id = uuid::Uuid::new_v4().to_string();
        self.supervisor
            .register_device_tunnel_closed(tunnel_id.clone(), on_closed);
        let sup = Arc::clone(&self.supervisor);
        let ctx = self.ctx.clone();
        let tid = tunnel_id.clone();
        let sid = session_id.to_string();
        let p_path = path.to_string();
        let rt_url = runtime_base_url.to_string();
        let res = tokio::task::spawn_blocking(move || {
            sup.call_device_tunnel(
                &ctx,
                "device-preview/tunnel-open",
                json!({
                    "method": "device-preview/tunnel-open",
                    "runtimeBaseUrl": rt_url,
                    "params": {
                        "tunnelId": tid,
                        "sessionId": sid,
                        "port": port,
                        "path": p_path,
                    }
                }),
            )
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("tunnel join failed: {e}")))?;

        match res {
            Ok(val) => {
                let Some(viewer_url) = val.get("viewerUrl").and_then(|v| v.as_str()) else {
                    self.supervisor.unregister_device_tunnel_closed(&tunnel_id);
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Quick Tunnel did not return a viewerUrl.",
                    ));
                };
                Ok(Arc::new(WorkerTunnelHandle {
                    tunnel_id,
                    viewer_url: viewer_url.to_string(),
                    supervisor: Arc::clone(&self.supervisor),
                    ctx: self.ctx.clone(),
                    closed: AtomicBool::new(false),
                }))
            }
            Err(err) => {
                self.supervisor.unregister_device_tunnel_closed(&tunnel_id);
                Err(err)
            }
        }
    }
}
