use super::baguette::{BaguetteH264Parser, read_live_exterior};
use super::controls::{SimulatorControls, parse_device_control};
use crate::app_service::mcp_simulator_runtime::device_preview::flow::jpeg_dimensions;
use crate::app_service::mcp_simulator_runtime::device_preview::gateway::{
    DeviceMediaEvent, DevicePreviewBackend, DeviceStreamChannel,
};
use futures_util::{SinkExt, StreamExt};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

struct BaguetteStreamChannel {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    h264: bool,
    parser: BaguetteH264Parser,
}

#[async_trait::async_trait]
impl DeviceStreamChannel for BaguetteStreamChannel {
    async fn next_event(&mut self) -> DeviceMediaEvent {
        loop {
            let Some(Ok(msg)) = self.ws.next().await else {
                return DeviceMediaEvent::Closed;
            };
            if msg.is_close() {
                return DeviceMediaEvent::Closed;
            }
            match msg {
                WsMessage::Text(text) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&text)
                        && v.get("type").and_then(Value::as_str) == Some("size")
                        && let (Some(w), Some(h)) = (
                            v.get("width").and_then(Value::as_u64),
                            v.get("height").and_then(Value::as_u64),
                        )
                        && (1..=8192).contains(&w)
                        && (1..=8192).contains(&h)
                    {
                        return DeviceMediaEvent::Size {
                            width: w as u32,
                            height: h as u32,
                        };
                    }
                }
                WsMessage::Binary(bin) => {
                    if self.h264 {
                        if bin.first() == Some(&4)
                            && let Some((w, h)) = jpeg_dimensions(&bin[1..])
                        {
                            return DeviceMediaEvent::Size {
                                width: w,
                                height: h,
                            };
                        }
                        return match self.parser.parse(&bin) {
                            Ok(pkts) => DeviceMediaEvent::H264(pkts),
                            Err(_) => DeviceMediaEvent::CodecError,
                        };
                    }
                    return DeviceMediaEvent::Jpeg(bin.to_vec());
                }
                _ => {}
            }
        }
    }

    async fn configure_h264(&mut self, bitrate: u32, fps: u32) -> PortResult<()> {
        drop(
            self.ws
                .send(WsMessage::Text(
                    json!({ "type": "set_bitrate", "bps": bitrate })
                        .to_string()
                        .into(),
                ))
                .await,
        );
        drop(
            self.ws
                .send(WsMessage::Text(
                    json!({ "type": "set_fps", "fps": fps }).to_string().into(),
                ))
                .await,
        );
        Ok(())
    }

    async fn set_scale(&mut self, scale: u32) -> PortResult<()> {
        drop(
            self.ws
                .send(WsMessage::Text(
                    json!({ "type": "set_scale", "scale": scale })
                        .to_string()
                        .into(),
                ))
                .await,
        );
        Ok(())
    }

    async fn request_keyframe(&mut self) -> PortResult<()> {
        drop(
            self.ws
                .send(WsMessage::Text(
                    json!({ "type": "force_idr" }).to_string().into(),
                ))
                .await,
        );
        Ok(())
    }

    async fn send_touch(&mut self, msg: &Value, force_up: bool) -> PortResult<()> {
        let mut out = msg.clone();
        if force_up {
            let up_type = if out
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|s| s.starts_with("touch2-"))
            {
                "touch2-up"
            } else {
                "touch1-up"
            };
            out["type"] = json!(up_type);
        }
        self.ws
            .send(WsMessage::Text(out.to_string().into()))
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "Baguette touch send failed"))
    }

    async fn close(&mut self) {
        drop(self.ws.close(None).await);
    }
}

pub struct BaguetteGatewayBackend {
    udid: String,
    port: u16,
    controls: Arc<SimulatorControls>,
}

impl BaguetteGatewayBackend {
    pub fn new(udid: String, port: u16, software_keyboard: bool) -> Self {
        let controls = Arc::new(SimulatorControls::new(
            udid.clone(),
            port,
            software_keyboard,
        ));
        Self {
            udid,
            port,
            controls,
        }
    }
}

#[async_trait::async_trait]
impl DevicePreviewBackend for BaguetteGatewayBackend {
    fn supports_mjpeg(&self) -> bool {
        true
    }

    fn native_rotation(&self) -> bool {
        false
    }

    fn rotation(&self) -> u16 {
        self.controls.rotation()
    }

    async fn initialize(&self) -> PortResult<()> {
        self.controls.initialize().await
    }

    async fn execute_control(&self, raw_control: &Value) -> PortResult<()> {
        let ctrl = parse_device_control(raw_control)
            .map_err(|m| PortError::new(PortErrorKind::InvalidInput, m))?;
        self.controls.execute(ctrl).await
    }

    async fn read_exterior(&self) -> PortResult<Option<(Value, Vec<u8>)>> {
        match read_live_exterior(self.port, &self.udid).await {
            Ok(asset) => {
                let geom = serde_json::to_value(&asset.geometry)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                Ok(Some((geom, asset.png)))
            }
            Err(_) => Ok(None),
        }
    }

    async fn open_stream(&self, h264: bool) -> PortResult<Box<dyn DeviceStreamChannel>> {
        let up_url = format!(
            "ws://127.0.0.1:{}/simulators/{}/stream?format={}&version=1",
            self.port,
            self.udid,
            if h264 { "avcc" } else { "mjpeg" }
        );
        let (ws, _) = tokio_tungstenite::connect_async(&up_url)
            .await
            .map_err(|_| {
                PortError::new(PortErrorKind::Unavailable, "Baguette WS connect failed")
            })?;
        Ok(Box::new(BaguetteStreamChannel {
            ws,
            h264,
            parser: BaguetteH264Parser::default(),
        }))
    }

    async fn close(&self) {
        let controls = Arc::clone(&self.controls);
        drop(tokio::task::spawn_blocking(move || controls.close()).await);
    }
}
