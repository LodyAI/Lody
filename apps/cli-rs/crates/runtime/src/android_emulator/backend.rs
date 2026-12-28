use super::scrcpy::{AndroidCaptureBackend, parse_android_control};
use crate::app_service::mcp_simulator_runtime::device_preview::flow::H264Packet;
use crate::app_service::mcp_simulator_runtime::device_preview::gateway::{
    DeviceMediaEvent, DevicePreviewBackend, DeviceStreamChannel,
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::broadcast;

struct ScrcpyStreamChannel {
    backend: Arc<dyn AndroidCaptureBackend>,
    pending_cfg: Option<Vec<u8>>,
    rx: broadcast::Receiver<H264Packet>,
}

#[async_trait::async_trait]
impl DeviceStreamChannel for ScrcpyStreamChannel {
    async fn next_event(&mut self) -> DeviceMediaEvent {
        if let Some(cfg) = self.pending_cfg.take() {
            return DeviceMediaEvent::H264(vec![H264Packet::Configuration(cfg)]);
        }
        loop {
            match self.rx.recv().await {
                Ok(pkt) => return DeviceMediaEvent::H264(vec![pkt]),
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    drop(self.backend.reset_video().await);
                }
                Err(broadcast::error::RecvError::Closed) => return DeviceMediaEvent::Closed,
            }
        }
    }

    async fn configure_h264(&mut self, _bitrate: u32, _fps: u32) -> PortResult<()> {
        Ok(())
    }

    async fn set_scale(&mut self, _scale: u32) -> PortResult<()> {
        Ok(())
    }

    async fn request_keyframe(&mut self) -> PortResult<()> {
        self.backend.reset_video().await
    }

    async fn send_touch(&mut self, msg: &Value, force_up: bool) -> PortResult<()> {
        let Some(obj) = msg.as_object() else {
            return Ok(());
        };
        let Some(t) = obj.get("type").and_then(Value::as_str) else {
            return Ok(());
        };
        let width = obj
            .get("width")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .round()
            .clamp(1.0, u16::MAX as f64) as u16;
        let height = obj
            .get("height")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .round()
            .clamp(1.0, u16::MAX as f64) as u16;
        if t.starts_with("touch1-") {
            let action: u8 = if force_up || t == "touch1-up" {
                1
            } else if t == "touch1-down" {
                0
            } else {
                2
            };
            let x = obj.get("x").and_then(Value::as_f64).unwrap_or(0.0).round() as i32;
            let y = obj.get("y").and_then(Value::as_f64).unwrap_or(0.0).round() as i32;
            self.backend
                .inject_touch(action, 1, x, y, width, height)
                .await
        } else if t.starts_with("touch2-") {
            let action: u8 = if force_up || t == "touch2-up" {
                1
            } else if t == "touch2-down" {
                0
            } else {
                2
            };
            let x1 = obj.get("x1").and_then(Value::as_f64).unwrap_or(0.0).round() as i32;
            let y1 = obj.get("y1").and_then(Value::as_f64).unwrap_or(0.0).round() as i32;
            let x2 = obj.get("x2").and_then(Value::as_f64).unwrap_or(0.0).round() as i32;
            let y2 = obj.get("y2").and_then(Value::as_f64).unwrap_or(0.0).round() as i32;
            self.backend
                .inject_touch(action, 1, x1, y1, width, height)
                .await?;
            self.backend
                .inject_touch(action, 2, x2, y2, width, height)
                .await
        } else {
            Ok(())
        }
    }

    async fn close(&mut self) {}
}

pub struct ScrcpyGatewayBackend {
    backend: Arc<dyn AndroidCaptureBackend>,
}

impl ScrcpyGatewayBackend {
    pub fn new(backend: Arc<dyn AndroidCaptureBackend>) -> Self {
        Self { backend }
    }
}

#[async_trait::async_trait]
impl DevicePreviewBackend for ScrcpyGatewayBackend {
    fn supports_mjpeg(&self) -> bool {
        false
    }

    fn native_rotation(&self) -> bool {
        true
    }

    fn rotation(&self) -> u16 {
        0
    }

    async fn initialize(&self) -> PortResult<()> {
        Ok(())
    }

    async fn execute_control(&self, raw_control: &Value) -> PortResult<()> {
        let ctrl = parse_android_control(raw_control)
            .map_err(|m| PortError::new(PortErrorKind::InvalidInput, m))?;
        self.backend.execute_control(ctrl).await
    }

    async fn read_exterior(&self) -> PortResult<Option<(Value, Vec<u8>)>> {
        Ok(None)
    }

    async fn open_stream(&self, h264: bool) -> PortResult<Box<dyn DeviceStreamChannel>> {
        if !h264 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Android emulator stream requires codec=h264",
            ));
        }
        let (pending_cfg, rx) = self.backend.subscribe_video();
        drop(self.backend.reset_video().await);
        Ok(Box::new(ScrcpyStreamChannel {
            backend: Arc::clone(&self.backend),
            pending_cfg,
            rx,
        }))
    }

    async fn close(&self) {}
}
