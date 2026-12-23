use super::baguette::{
    BaguetteH264Parser, ExteriorAsset, H264Packet, read_live_exterior, terminate_child_group,
};
use super::controls::{SimulatorControls, parse_device_control};
use futures_util::{SinkExt, StreamExt};
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::handshake::server::{
    ErrorResponse as WsErrorResponse, Request as WsRequest, Response as WsResponse,
};
use tokio_util::sync::CancellationToken;

pub const SIMULATOR_FRAME_MAGIC: u32 = 0x4c4f_4459;
pub const SIMULATOR_AVC_MAGIC: u32 = 0x4c41_5643;
const TWO_MB: usize = 2 * 1024 * 1024;
const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:";

pub struct InFlight {
    max_n: usize,
    max_b: usize,
    seq: u32,
    acked: u32,
    bytes: usize,
    map: BTreeMap<u32, (usize, u64)>,
}

impl InFlight {
    fn new(max_n: usize, max_b: usize) -> Self {
        Self {
            max_n,
            max_b,
            seq: 0,
            acked: 0,
            bytes: 0,
            map: BTreeMap::new(),
        }
    }

    fn ok(&self, now_ms: u64, sz: usize) -> bool {
        let ok_b = self.bytes == 0 || self.bytes + sz <= self.max_b;
        self.map.len() < self.max_n
            && ok_b
            && self.oldest_age_ms(now_ms) <= 1000
            && self.seq < u32::MAX
    }

    fn alloc_header(
        &mut self,
        magic: u32,
        now_ms: u64,
        total_sz: usize,
        tracked: usize,
    ) -> Vec<u8> {
        self.seq = self.seq.wrapping_add(1);
        self.map.insert(self.seq, (tracked, now_ms));
        self.bytes += tracked;
        let mut out = Vec::with_capacity(total_sz);
        out.extend_from_slice(&magic.to_be_bytes());
        out.extend_from_slice(&self.seq.to_be_bytes());
        out
    }

    pub fn acknowledge(&mut self, seq: u32) -> bool {
        if seq <= self.acked {
            return true;
        }
        if !self.map.contains_key(&seq) {
            return false;
        }
        self.acked = seq;
        let to_remove: Vec<u32> = self
            .map
            .keys()
            .copied()
            .take_while(|&id| id <= seq)
            .collect();
        for id in to_remove {
            if let Some((b, _)) = self.map.remove(&id) {
                self.bytes = self.bytes.saturating_sub(b);
            }
        }
        true
    }

    pub fn oldest_age_ms(&self, now_ms: u64) -> u64 {
        self.map
            .values()
            .next()
            .map_or(0, |(_, ts)| now_ms.saturating_sub(*ts))
    }
}

pub struct SimulatorFrameFlow {
    in_flight: InFlight,
    pub target_fps: u64,
    pending: Option<Vec<u8>>,
    last_ms: Option<u64>,
}

impl SimulatorFrameFlow {
    pub fn new(remote: bool) -> Self {
        Self {
            in_flight: InFlight::new(
                if remote { 4 } else { 8 },
                if remote { 256 * 1024 } else { TWO_MB },
            ),
            target_fps: if remote { 30 } else { 60 },
            pending: None,
            last_ms: None,
        }
    }

    pub fn offer(&mut self, frame: Vec<u8>) {
        self.pending = Some(frame);
    }

    pub fn take(&mut self, now_ms: u64) -> Option<Vec<u8>> {
        if let Some(last) = self.last_ms
            && now_ms.saturating_sub(last) < 1000 / self.target_fps
        {
            return None;
        }
        let len = self.pending.as_ref()?.len();
        if !self.in_flight.ok(now_ms, len) {
            return None;
        }
        let frame = self.pending.take()?;
        let mut pkt = self.in_flight.alloc_header(
            SIMULATOR_FRAME_MAGIC,
            now_ms,
            8 + frame.len(),
            frame.len(),
        );
        pkt.extend_from_slice(&frame);
        self.last_ms = Some(now_ms);
        Some(pkt)
    }

    pub fn acknowledge(&mut self, seq: u32) -> bool {
        self.in_flight.acknowledge(seq)
    }

    pub fn oldest_age_ms(&self, now_ms: u64) -> u64 {
        self.in_flight.oldest_age_ms(now_ms)
    }
}

pub struct DeviceH264Flow {
    in_flight: InFlight,
    pub target_bitrate: u32,
    desc: Option<Vec<u8>>,
    waiting: bool,
    q: VecDeque<(Vec<u8>, bool, u64)>,
    q_bytes: usize,
    last_rec_ms: Option<u64>,
}

impl DeviceH264Flow {
    pub fn new(remote: bool) -> Self {
        Self {
            in_flight: InFlight::new(64, if remote { 256 * 1024 } else { TWO_MB }),
            target_bitrate: if remote { 600_000 } else { 4_000_000 },
            desc: None,
            waiting: true,
            q: VecDeque::new(),
            q_bytes: 0,
            last_rec_ms: None,
        }
    }

    fn reset(&mut self, waiting: bool) {
        self.q.clear();
        self.q_bytes = 0;
        self.waiting = waiting;
    }

    /// Returns `true` if a `force_idr` request should be sent upstream.
    pub fn recover(&mut self, now_ms: u64) -> bool {
        self.reset(true);
        if self.in_flight.map.len() >= 64
            || self.in_flight.bytes >= self.in_flight.max_b
            || self.in_flight.oldest_age_ms(now_ms) > 1000
        {
            return false;
        }
        if let Some(last) = self.last_rec_ms
            && now_ms.saturating_sub(last) < 1000
        {
            return false;
        }
        self.last_rec_ms = Some(now_ms);
        true
    }

    pub fn offer(&mut self, pkt: H264Packet, now_ms: u64) -> Result<bool, &'static str> {
        match pkt {
            H264Packet::Configuration(data) => {
                if data.is_empty() || data.len() > 4096 {
                    return Err("AVC configuration");
                }
                self.desc = Some(data);
                self.reset(true);
                Ok(false)
            }
            H264Packet::Discontinuity => Ok(self.recover(now_ms)),
            H264Packet::Frame { key, data } => {
                if self.desc.is_none() || data.len() > TWO_MB {
                    return Err("AVC packet");
                }
                if key {
                    self.reset(false);
                }
                let full = self.q.len() >= 64 || self.q_bytes + data.len() > TWO_MB;
                let stale = self
                    .q
                    .front()
                    .is_some_and(|(_, _, ts)| now_ms.saturating_sub(*ts) > 1000);
                if self.waiting || full || stale {
                    return Ok(self.recover(now_ms));
                }
                self.q_bytes += data.len();
                self.q.push_back((data, key, now_ms));
                Ok(false)
            }
        }
    }

    pub fn take(&mut self, now_ms: u64) -> (Option<Vec<u8>>, bool) {
        if self.waiting {
            return (None, self.recover(now_ms));
        }
        if let Some((_, _, ts)) = self.q.front()
            && now_ms.saturating_sub(*ts) > 1000
        {
            return (None, self.recover(now_ms));
        }
        let Some((p, key, _)) = self.q.front() else {
            return (None, false);
        };
        let desc_len = if *key {
            match self.desc.as_ref() {
                Some(d) => d.len(),
                None => return (None, false),
            }
        } else {
            0
        };
        let sz = 11 + desc_len + p.len();
        if !self.in_flight.ok(now_ms, sz) {
            return (None, false);
        }
        let Some((p, key, _)) = self.q.pop_front() else {
            return (None, false);
        };
        self.q_bytes = self.q_bytes.saturating_sub(p.len());
        let mut out = self
            .in_flight
            .alloc_header(SIMULATOR_AVC_MAGIC, now_ms, sz, sz);
        out.push(if key { 2 } else { 3 });
        out.extend_from_slice(&(desc_len as u16).to_be_bytes());
        if key && let Some(d) = self.desc.as_ref() {
            out.extend_from_slice(d);
        }
        out.extend_from_slice(&p);
        (Some(out), false)
    }

    pub fn acknowledge(&mut self, seq: u32) -> bool {
        self.in_flight.acknowledge(seq)
    }

    pub fn oldest_age_ms(&self, now_ms: u64) -> u64 {
        self.in_flight.oldest_age_ms(now_ms)
    }
}

pub fn jpeg_dimensions(d: &[u8]) -> Option<(u32, u32)> {
    if d.len() < 4 || d[0] != 0xff || d[1] != 0xd8 {
        return None;
    }
    let mut o = 2usize;
    while o + 4 <= d.len() {
        if d[o] != 0xff {
            return None;
        }
        let m = d[o + 1];
        if m == 0xff {
            o += 1;
            continue;
        }
        if m == 0xda || m == 0xd9 {
            return None;
        }
        let len = u16::from_be_bytes([d[o + 2], d[o + 3]]) as usize;
        if len < 2 || o + 2 + len > d.len() {
            return None;
        }
        if (0xc0..=0xc2).contains(&m) && len >= 8 {
            let h = u16::from_be_bytes([d[o + 5], d[o + 6]]) as u32;
            let w = u16::from_be_bytes([d[o + 7], d[o + 8]]) as u32;
            if w > 0 && h > 0 && w <= 16384 && h <= 16384 {
                return Some((w, h));
            }
            return None;
        }
        o += 2 + len;
    }
    None
}

fn simulator_scale(native: (u32, u32), vp: (u32, u32, f64), remote: bool) -> u32 {
    if !remote {
        return 1;
    }
    let hi = native.0.max(native.1) as f64 / (vp.0.max(vp.1) as f64 * vp.2);
    let lo = native.0.min(native.1) as f64 / (vp.0.min(vp.1) as f64 * vp.2);
    (hi.min(lo).round() as i64).clamp(1, 4) as u32
}

pub fn simulator_viewer_html(
    operation_id: &str,
    initial_rotation: u16,
    prefer_webrtc: bool,
    supports_mjpeg: bool,
    native_rotation: bool,
) -> String {
    let op_json = serde_json::to_string(operation_id).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,canvas{{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}}html,body{{margin:0;width:100%;height:100%;overflow:hidden;background:#111}}body{{display:flex;align-items:center;justify-content:center}}canvas{{max-width:100%;max-height:100%;object-fit:contain;touch-action:none;display:block}}</style></head><body><canvas draggable="false"></canvas><script>
'use strict';
const operationId={op_json},preferWebRtc={prefer_webrtc},supportsMjpeg={supports_mjpeg},nativeRotation={native_rotation};
let rtcDisabled=false,rtcFallbackReason;
function createSimulatorSocket(url){{if(preferWebRtc)rtcFallbackReason='configuration';return new WebSocket(url);}}
let rotation={initial_rotation},rotateWithDevice=true,lastTransport='connecting',parentOrigin,parentPort,visible=false,ws,pending,decoding=false,generation=0,point,wheelEnd,heartbeat,firstFrame,lastReport,painted=false,commandAbort,capturing=false,drawRequest,moveRequest,queuedMove,watchdogTimer,resizeTimer,retryTimer,transportRetries=0,lastMessageAt=0,exteriorRequested=false,h264Disabled=false,usingH264=false,videoDecoder,videoEpoch=0,videoQueue=[],videoBytes=0,videoReading=false,videoPending,videoDraw,videoPaintTimer,videoWaiting=true,videoRecovery=0,videoLastSequence=0,videoOutputs=new Map(),videoProgressTimer,videoHealthyFrames=0,videoHealthyLast=0;
const displayRotation=()=>!nativeRotation&&rotateWithDevice?rotation:0,canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d'),pointers=new Map(),replyToParent=(v,t=[])=>parentPort?parentPort.postMessage(v,t):parentOrigin&&parent.postMessage(v,parentOrigin,t),touchMessage=p=>({{...point,type:(point.x1===undefined?'touch1-':'touch2-')+p}}),lift=()=>{{endTouch();pointers.clear()}},fallbackVideo=()=>{{if(!usingH264)return;h264Disabled=true;close();if(supportsMjpeg)connect();else report('error')}},vpSize=()=>({{width:Math.max(1,Math.min(8192,Math.round(innerWidth))),height:Math.max(1,Math.min(8192,Math.round(innerHeight))),dpr:Math.max(.5,Math.min(2,devicePixelRatio||1))}}),streamConfig=()=>send({{type:'stream-config',...vpSize()}}),scheduleDraw=()=>{{if(!decoding&&drawRequest===undefined)drawRequest=requestAnimationFrame(()=>{{drawRequest=undefined;void draw()}})}};
function layout(){{if(!painted)return;const a=displayRotation(),swap=a%180!==0,s=Math.min((swap?innerHeight:innerWidth)/canvas.width,(swap?innerWidth:innerHeight)/canvas.height);Object.assign(canvas.style,{{width:canvas.width*s+'px',height:canvas.height*s+'px',maxWidth:'none',maxHeight:'none',flexShrink:'0',transform:'rotate('+a+'deg)'}})}}
function report(state){{const rot=displayRotation(),swap=rot%180!==0,width=swap?canvas.height:canvas.width,height=swap?canvas.width:canvas.height,diagnostics={{transport:ws?.transport||(ws?'websocket':state==='connecting'?'connecting':lastTransport),codec:usingH264?'h264':'mjpeg',fallbackReason:rtcFallbackReason}},key=state+':'+width+':'+height+':'+rot+':'+JSON.stringify(diagnostics);if(parentOrigin&&key!==lastReport){{lastReport=key;replyToParent({{type:'lody:ios-simulator:state',operationId,state,width,height,rotation:rot,diagnostics}})}}}}
function send(v){{if(ws?.readyState!==1)return;if(ws.bufferedAmount>65536){{const old=ws;lastTransport=old.transport||'websocket';ws=undefined;old.close();close();report('error');return}}ws.send(JSON.stringify(v))}}
function flushMove(){{cancelAnimationFrame(moveRequest);moveRequest=undefined;if(queuedMove){{send(queuedMove);queuedMove=undefined}}}} function queueMove(){{queuedMove=touchMessage('move');if(moveRequest===undefined)moveRequest=requestAnimationFrame(flushMove)}} function endTouch(){{clearTimeout(wheelEnd);flushMove();if(point){{const up=touchMessage('up');point=undefined;send(up)}}}}
function disposeVideo(){{clearTimeout(videoProgressTimer);videoProgressTimer=undefined;videoHealthyFrames=videoHealthyLast=0;videoEpoch++;videoQueue=[];videoBytes=0;videoReading=false;videoWaiting=true;videoOutputs.clear();cancelAnimationFrame(videoDraw);clearTimeout(videoPaintTimer);videoDraw=videoPaintTimer=undefined;videoPending?.close();videoPending=undefined;if(videoDecoder){{try{{videoDecoder.close()}}catch{{}}videoDecoder=undefined}}}}
function close(){{if(ws)lastTransport=ws.transport||'websocket';lift();generation++;painted=false;commandAbort?.abort();clearInterval(heartbeat);clearTimeout(firstFrame);pending=undefined;if(ws){{const old=ws;ws=undefined;old.close()}}clearTimeout(retryTimer);retryTimer=undefined;disposeVideo();clearInterval(watchdogTimer);clearTimeout(resizeTimer);cancelAnimationFrame(drawRequest);drawRequest=undefined;report('disconnected')}}
function retryVideo(){{close();if(!visible||document.hidden||transportRetries>=2)return;const d=++transportRetries===1?500:1500;report('connecting');retryTimer=setTimeout(()=>{{retryTimer=undefined;connect()}},d)}} function watchVideoProgress(reset=false){{if(reset){{clearTimeout(videoProgressTimer);videoProgressTimer=undefined}}if(videoProgressTimer!==undefined||(!videoWaiting&&!videoOutputs.size&&!videoQueue.length))return;const epoch=videoEpoch;videoProgressTimer=setTimeout(()=>{{videoProgressTimer=undefined;if(epoch===videoEpoch)recoverVideo()}},3000)}}
function recoverVideo(){{if(!usingH264)return;const last=videoLastSequence;disposeVideo();if(last)send({{type:'frame-ack',sequence:last}});if(++videoRecovery>3)return fallbackVideo();send({{type:'keyframe-request'}});watchVideoProgress()}} function decodedVideoProgress(){{const now=performance.now();if(!videoHealthyFrames||now-videoHealthyLast>1000)videoHealthyFrames=0;videoHealthyLast=now;if(++videoHealthyFrames>=30)videoRecovery=0;watchVideoProgress(true)}}
function drawCanvas(img,w,h){{const resized=canvas.width!==w||canvas.height!==h;if(resized){{canvas.width=w;canvas.height=h}}ctx.drawImage(img,0,0);const first=!painted;painted=true;if(resized||first)layout();clearTimeout(firstFrame);report('ready')}} function paintVideo(){{cancelAnimationFrame(videoDraw);clearTimeout(videoPaintTimer);videoDraw=videoPaintTimer=undefined;const img=videoPending;videoPending=undefined;if(!img)return;try{{if(!visible||document.hidden||!usingH264)return;const w=img.displayWidth,h=img.displayHeight;if(!w||!h||w>16384||h>16384)return fallbackVideo();drawCanvas(img,w,h)}}finally{{img.close()}}}}
async function readVideo(){{if(videoReading)return;videoReading=true;const epoch=videoEpoch;try{{while(videoQueue.length&&epoch===videoEpoch){{if(videoDecoder&&(videoDecoder.decodeQueueSize>=16||videoOutputs.size>=32)){{watchVideoProgress();return}}const pkt=videoQueue.shift();videoBytes-=pkt.data.byteLength;if(pkt.key){{if(videoDecoder){{videoDecoder.close();videoDecoder=undefined}}videoOutputs.clear();const desc=new Uint8Array(pkt.data,11,pkt.descriptionLength),cfg={{codec:'avc1.'+[desc[1],desc[2],desc[3]].map(n=>n.toString(16).padStart(2,'0')).join(''),description:desc,optimizeForLatency:true}};let t;const sup=await Promise.race([VideoDecoder.isConfigSupported(cfg),new Promise((_,rej)=>{{t=setTimeout(()=>rej(Error('codec')),3000)}})]).finally(()=>clearTimeout(t));if(epoch!==videoEpoch)return;if(!sup.supported)return fallbackVideo();const dec=new VideoDecoder({{output:f=>{{if(epoch!==videoEpoch||videoDecoder!==dec){{f.close();return}}const seq=videoOutputs.get(f.timestamp);videoOutputs.delete(f.timestamp);if(seq===undefined){{f.close();return recoverVideo()}}videoPending?.close();videoPending=f;send({{type:'frame-ack',sequence:seq}});decodedVideoProgress();if(videoDraw===undefined){{videoDraw=requestAnimationFrame(paintVideo);videoPaintTimer=setTimeout(paintVideo,100)}}void readVideo()}},error:()=>{{if(epoch===videoEpoch&&videoDecoder===dec)recoverVideo()}}}});dec.ondequeue=()=>{{if(epoch===videoEpoch&&videoDecoder===dec)void readVideo()}};videoDecoder=dec;dec.configure(cfg);videoWaiting=false}}if(videoWaiting||!videoDecoder){{send({{type:'frame-ack',sequence:pkt.sequence}});continue}}const ts=pkt.sequence*16667;videoOutputs.set(ts,pkt.sequence);watchVideoProgress();videoDecoder.decode(new EncodedVideoChunk({{type:pkt.key?'key':'delta',timestamp:ts,data:new Uint8Array(pkt.data,11+pkt.descriptionLength)}}))}}}}catch{{if(epoch===videoEpoch)fallbackVideo()}}finally{{if(epoch===videoEpoch)videoReading=false}}}}
function receiveVideo(data){{if(!usingH264||data.byteLength<12||data.byteLength>2*1024*1024+4107)return fallbackVideo();const h=new DataView(data),seq=h.getUint32(4),tag=h.getUint8(8),dl=h.getUint16(9),key=tag===2;if(!seq||seq<=videoLastSequence||![2,3].includes(tag)||dl>4096||(key?dl<7:dl!==0)||11+dl>=data.byteLength)return fallbackVideo();videoLastSequence=seq;if(videoWaiting&&!key&&!videoReading)return send({{type:'frame-ack',sequence:seq}});if(videoQueue.length>=32||videoBytes+data.byteLength>2*1024*1024)return recoverVideo();videoQueue.push({{data,sequence:seq,key,descriptionLength:dl}});videoBytes+=data.byteLength;void readVideo()}}
async function draw(){{if(decoding||!pending)return;decoding=true;const frame=pending;pending=undefined;const g=generation;try{{const img=await createImageBitmap(new Blob([frame.jpeg],{{type:'image/jpeg'}}));try{{if(g!==generation||!visible)return;drawCanvas(img,img.width,img.height);send({{type:'frame-ack',sequence:frame.sequence}})}}finally{{img.close()}}}}catch{{if(g===generation){{close();report('error')}}}}finally{{decoding=false;if(pending)scheduleDraw()}}}}
function connect(){{if(!visible||document.hidden||ws||retryTimer!==undefined)return;report('connecting');const url=new URL('stream',location.href);url.protocol=location.protocol==='https:'?'wss:':'ws:';const tok=new URL(location.href).searchParams.get('__lody_preview_token');if(tok)url.searchParams.set('__lody_preview_token',tok);usingH264=!h264Disabled&&typeof VideoDecoder!=='undefined'&&typeof EncodedVideoChunk!=='undefined';if(!usingH264&&!supportsMjpeg)return report('error');if(usingH264)url.searchParams.set('codec','h264');const vp=vpSize();url.searchParams.set('w',vp.width);url.searchParams.set('h',vp.height);url.searchParams.set('dpr',vp.dpr);videoLastSequence=videoRecovery=0;const socket=createSimulatorSocket(url);ws=socket;socket.binaryType='arraybuffer';socket.onopen=()=>{{if(ws!==socket)return;streamConfig();send({{type:'heartbeat'}});heartbeat=setInterval(()=>{{if(visible&&!document.hidden)send({{type:'heartbeat'}})}},15000);lastMessageAt=performance.now();watchdogTimer=setInterval(()=>{{if(usingH264&&ws===socket&&performance.now()-lastMessageAt>=8000)retryVideo()}},2000)}};firstFrame=setTimeout(()=>{{if(ws===socket){{if(usingH264)retryVideo();else{{close();report('error')}}}}}},20000);socket.onmessage=e=>{{if(ws!==socket)return;lastMessageAt=performance.now();if(!(e.data instanceof ArrayBuffer))return;if(e.data.byteLength<9||e.data.byteLength>16*1024*1024+8){{close();report('error');return}}const h=new DataView(e.data);if(h.getUint32(0)===0x4c415643)return receiveVideo(e.data);if(usingH264)return fallbackVideo();if(h.getUint32(0)!==0x4c4f4459||h.getUint32(4)===0){{close();report('error');return}}pending={{sequence:h.getUint32(4),jpeg:new Uint8Array(e.data,8)}};scheduleDraw()}};socket.onclose=e=>{{if(ws===socket){{if(usingH264){{if(e?.code===4002)fallbackVideo();else retryVideo()}}else{{close();report('disconnected')}}}}}};socket.onerror=()=>{{if(ws===socket){{if(usingH264)retryVideo();else{{close();report('error')}}}}}}}}
async function sendExterior(){{if(exteriorRequested||!parentOrigin)return;exteriorRequested=true;try{{const read=async(n,lim)=>{{const u=new URL(n,location.href);u.search=new URL(location.href).search;const r=await fetch(u,{{redirect:'error',signal:AbortSignal.timeout(12000)}});if(!r.ok)throw Error('exterior');const b=await r.arrayBuffer();if(b.byteLength>lim)throw Error('exterior');return b}};const [gBuf,png]=await Promise.all([read('exterior.json',65536),read('bezel.png',4*1024*1024)]),geometry=JSON.parse(new TextDecoder().decode(gBuf));replyToParent({{type:'lody:ios-simulator:exterior',operationId,geometry,png}},[png])}}catch{{}}}}
addEventListener('message',e=>{{if(e.source!==parent||e.data?.operationId!==operationId||parentPort)return;const d=e.data;if(!parentOrigin){{if(d.type!=='lody:ios-simulator:init'||typeof d.visible!=='boolean')return;if(e.origin==='null'){{if(e.ports?.length!==1)return;parentPort=e.ports[0];parentPort.onmessage=ev=>receiveParent(ev.data)}}parentOrigin=e.origin}}if(e.origin===parentOrigin)return receiveParent(d)}});
async function receiveParent(d){{if(!d||d.operationId!==operationId)return;if(d.type==='lody:ios-simulator:init'||d.type==='lody:ios-simulator:visibility'){{if(typeof d.visible!=='boolean')return;if(d.type==='lody:ios-simulator:init'&&typeof d.rotateWithDevice==='boolean'){{lift();rotateWithDevice=d.rotateWithDevice;layout();lastReport=undefined;if(painted)report('ready')}}visible=d.visible;if(visible){{connect();void sendExterior()}}else close();return}}if((d.type!=='lody:ios-simulator:control'&&d.type!=='lody:ios-simulator:capture')||typeof d.requestId!=='string'||!d.requestId.length||d.requestId.length>200)return;const reply=(v,t=[])=>replyToParent({{type:d.type+'-result',operationId,requestId:d.requestId,...v}},t),ready=()=>visible&&!document.hidden&&ws?.readyState===1&&painted;if(!ready())return reply(d.type==='lody:ios-simulator:control'?{{success:false,error:'unavailable'}}:{{error:'unavailable'}});if(d.type==='lody:ios-simulator:capture'){{if(capturing)return reply({{error:'failed'}});capturing=true;const g=generation;try{{const out=document.createElement('canvas'),a=displayRotation(),swap=a%180!==0;out.width=swap?canvas.height:canvas.width;out.height=swap?canvas.width:canvas.height;const c=out.getContext('2d');c.translate(out.width/2,out.height/2);c.rotate(a*Math.PI/180);c.drawImage(canvas,-canvas.width/2,-canvas.height/2);const blob=await new Promise(r=>out.toBlob(r,'image/png'));if(!blob)throw Error('capture');if(blob.size>16*1024*1024)return reply({{error:'too-large'}});const data=await blob.arrayBuffer();if(g!==generation||!ready())return reply({{error:'unavailable'}});reply({{mimeType:'image/png',data}},[data])}}catch{{reply({{error:'failed'}})}}finally{{capturing=false}}return}}if(commandAbort)return reply({{success:false,error:'busy'}});lift();const abort=new AbortController();commandAbort=abort;const t=setTimeout(()=>abort.abort(),12000);try{{const url=new URL('control',location.href);url.search=new URL(location.href).search;const body={{operationId,requestId:d.requestId,control:d.control}},res=await fetch(url,{{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify(body),signal:abort.signal,redirect:'error'}}),r=await res.json();if(res.ok&&r.success===true&&[0,90,180,270].includes(r.rotation)){{rotation=r.rotation;layout();report('ready')}}reply(res.ok&&r.success===true?{{success:true}}:{{success:false,error:['unavailable','unsupported','failed','busy'].includes(r.error)?r.error:'failed'}})}}catch{{reply({{success:false,error:ready()?'failed':'unavailable'}})}}finally{{clearTimeout(t);if(commandAbort===abort)commandAbort=undefined}}}}
addEventListener('visibilitychange',()=>document.hidden?close():connect());addEventListener('pagehide',close);addEventListener('blur',lift);addEventListener('resize',()=>{{layout();clearTimeout(resizeTimer);resizeTimer=setTimeout(streamConfig,250)}});
function position(e){{const r=canvas.getBoundingClientRect(),u=Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),v=Math.max(0,Math.min(1,(e.clientY-r.top)/r.height)),rot=displayRotation(),p=rot===90?{{x:v,y:1-u}}:rot===180?{{x:1-u,y:1-v}}:rot===270?{{x:1-v,y:u}}:{{x:u,y:v}};return{{x:p.x*canvas.width,y:p.y*canvas.height,width:canvas.width,height:canvas.height}}}} function updateTouch(){{const v=[...pointers.values()];if(v.length===2)point={{x1:v[0].x,y1:v[0].y,x2:v[1].x,y2:v[1].y,width:v[0].width,height:v[0].height}};else if(point)point={{...point,...v[0]}}}}
canvas.onpointerdown=e=>{{if(commandAbort||e.button!==0||pointers.size===2||pointers.has(e.pointerId)||(pointers.size&&!point)||!canvas.width||ws?.readyState!==1)return;endTouch();pointers.set(e.pointerId,position(e));if(pointers.size===1){{point=position(e);if(point.y>=point.height*.93)point.edge='bottom'}}else updateTouch();canvas.setPointerCapture(e.pointerId);send(touchMessage('down'));e.preventDefault()}}; canvas.onpointermove=e=>{{if(!pointers.has(e.pointerId)||!point)return;pointers.set(e.pointerId,position(e));updateTouch();queueMove()}}; canvas.onpointerup=e=>{{if(!pointers.has(e.pointerId))return;if(point){{pointers.set(e.pointerId,position(e));updateTouch();endTouch()}}pointers.delete(e.pointerId)}}; canvas.onpointercancel=canvas.onlostpointercapture=e=>{{if(pointers.has(e.pointerId)){{endTouch();pointers.delete(e.pointerId)}}}};
canvas.addEventListener('wheel',e=>{{e.preventDefault();if(commandAbort||e.ctrlKey||pointers.size!==0||ws?.readyState!==1||!canvas.width||!canvas.height)return;const r=canvas.getBoundingClientRect();if(!r.width||!r.height||!Number.isFinite(e.deltaX)||!Number.isFinite(e.deltaY))return;const u=e.deltaMode===1?16:1,s=position(e),en=position({{clientX:e.clientX-e.deltaX*(e.deltaMode===2?r.width:u),clientY:e.clientY-e.deltaY*(e.deltaMode===2?r.height:u)}}),dx=Math.max(-canvas.width/4,Math.min(canvas.width/4,en.x-s.x)),dy=Math.max(-canvas.height/4,Math.min(canvas.height/4,en.y-s.y));if(!dx&&!dy)return;const minX=canvas.width*.05,maxX=canvas.width*.95,minY=canvas.height*.05,maxY=canvas.height*.95;if(point&&(point.x+dx<minX||point.x+dx>maxX||point.y+dy<minY||point.y+dy>maxY))lift();if(!point){{point=position(e);point.x=Math.max(canvas.width*.3,Math.min(canvas.width*.7,point.x));point.y=Math.max(canvas.height*.3,Math.min(canvas.height*.7,point.y));send({{...point,type:'touch1-down'}})}}point={{...point,x:Math.max(minX,Math.min(maxX,point.x+dx)),y:Math.max(minY,Math.min(maxY,point.y+dy))}};queueMove();clearTimeout(wheelEnd);wheelEnd=setTimeout(lift,120)}},{{passive:false}});
</script></body></html>"#
    )
}

#[derive(Debug, Clone)]
enum ClientMsg {
    Heartbeat,
    KeyframeRequest,
    StreamConfig { width: u32, height: u32, dpr: f64 },
    FrameAck { sequence: u32 },
    Touch(Value),
}

fn num_in(v: &Value, lo: f64, hi: f64, int_only: bool) -> Option<f64> {
    let n = v.as_f64()?;
    if !n.is_finite() || n < lo || n > hi {
        return None;
    }
    if int_only && n.fract() != 0.0 {
        return None;
    }
    Some(n)
}

fn parse_client_msg(raw: &str) -> Option<ClientMsg> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let obj = val.as_object()?;
    let t = obj.get("type")?.as_str()?;
    match t {
        "heartbeat" if obj.len() == 1 => Some(ClientMsg::Heartbeat),
        "keyframe-request" if obj.len() == 1 => Some(ClientMsg::KeyframeRequest),
        "stream-config" => {
            if obj.len() != 4 {
                return None;
            }
            let width = num_in(obj.get("width")?, 1.0, 8192.0, true)? as u32;
            let height = num_in(obj.get("height")?, 1.0, 8192.0, true)? as u32;
            let dpr = num_in(obj.get("dpr")?, 0.5, 2.0, false)?;
            Some(ClientMsg::StreamConfig { width, height, dpr })
        }
        "frame-ack" => {
            if obj.len() != 2 {
                return None;
            }
            let seq = num_in(obj.get("sequence")?, 1.0, u32::MAX as f64, true)? as u32;
            Some(ClientMsg::FrameAck { sequence: seq })
        }
        "touch1-down" | "touch1-move" | "touch1-up" => {
            if !obj
                .keys()
                .all(|k| matches!(k.as_str(), "type" | "x" | "y" | "width" | "height" | "edge"))
            {
                return None;
            }
            let w = num_in(obj.get("width")?, 1.0, 16384.0, true)?;
            let h = num_in(obj.get("height")?, 1.0, 16384.0, true)?;
            num_in(obj.get("x")?, 0.0, w, false)?;
            num_in(obj.get("y")?, 0.0, h, false)?;
            if let Some(edge) = obj.get("edge")
                && edge.as_str() != Some("bottom")
            {
                return None;
            }
            Some(ClientMsg::Touch(val))
        }
        "touch2-down" | "touch2-move" | "touch2-up" => {
            if !obj.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "type" | "x1" | "y1" | "x2" | "y2" | "width" | "height"
                )
            }) {
                return None;
            }
            let w = num_in(obj.get("width")?, 1.0, 16384.0, true)?;
            let h = num_in(obj.get("height")?, 1.0, 16384.0, true)?;
            num_in(obj.get("x1")?, 0.0, w, false)?;
            num_in(obj.get("y1")?, 0.0, h, false)?;
            num_in(obj.get("x2")?, 0.0, w, false)?;
            num_in(obj.get("y2")?, 0.0, h, false)?;
            Some(ClientMsg::Touch(val))
        }
        _ => None,
    }
}

struct GatewayState {
    operation_id: String,
    udid: String,
    baguette_port: u16,
    path: String,
    remote_path: String,
    local_origin: String,
    remote_origin: Mutex<Option<String>>,
    controls: Arc<SimulatorControls>,
    control_busy: AtomicBool,
    exterior_cache: tokio::sync::Mutex<Option<Option<ExteriorAsset>>>,
    active_fn: Arc<dyn Fn() -> bool + Send + Sync>,
    renew_fn: Arc<dyn Fn() + Send + Sync>,
    clock: Arc<dyn ClockPort>,
    cancel: CancellationToken,
}

impl GatewayState {
    fn ok_origin(&self, host: Option<&str>, req_origin: Option<&str>) -> bool {
        let local_host = self.local_origin.strip_prefix("http://").unwrap_or("");
        if host == Some(local_host) && req_origin.is_none_or(|o| o == self.local_origin) {
            return true;
        }
        if let Some(rem) = self.remote_origin.lock().as_ref() {
            let rem_host = rem
                .strip_prefix("https://")
                .or_else(|| rem.strip_prefix("http://"))
                .unwrap_or("");
            if host == Some(rem_host) && req_origin.is_none_or(|o| o == rem.as_str()) {
                return true;
            }
        }
        false
    }

    fn post_origin_ok(&self, req_origin: Option<&str>) -> bool {
        let Some(o) = req_origin else {
            return false;
        };
        if o == self.local_origin {
            return true;
        }
        self.remote_origin.lock().as_deref() == Some(o)
    }
}

pub struct IosSimulatorGateway {
    pub port: u16,
    pub path: String,
    pub remote_path: String,
    state: Arc<GatewayState>,
    server_done: CancellationToken,
}

impl IosSimulatorGateway {
    pub async fn start(
        operation_id: String,
        udid: String,
        baguette_port: u16,
        software_keyboard: bool,
        active_fn: Arc<dyn Fn() -> bool + Send + Sync>,
        renew_fn: Arc<dyn Fn() + Send + Sync>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        let controls = Arc::new(SimulatorControls::new(
            udid.clone(),
            baguette_port,
            software_keyboard,
        ));
        controls.initialize().await?;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("gateway bind: {e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .port();
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let path = format!("/simulator/{token}/");
        let remote_path = format!("{path}remote/");
        let local_origin = format!("http://127.0.0.1:{port}");
        let cancel = CancellationToken::new();
        let state = Arc::new(GatewayState {
            operation_id,
            udid,
            baguette_port,
            path: path.clone(),
            remote_path: remote_path.clone(),
            local_origin,
            remote_origin: Mutex::new(None),
            controls,
            control_busy: AtomicBool::new(false),
            exterior_cache: tokio::sync::Mutex::new(None),
            active_fn,
            renew_fn,
            clock,
            cancel: cancel.clone(),
        });
        let server_done = CancellationToken::new();
        let st_loop = Arc::clone(&state);
        let done_loop = server_done.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    res = listener.accept() => {
                        let Ok((stream, _)) = res else { break; };
                        let st = Arc::clone(&st_loop);
                        tokio::spawn(async move {
                            handle_connection(stream, st).await;
                        });
                    }
                }
            }
            done_loop.cancel();
        });

        Ok(Self {
            port,
            path,
            remote_path,
            state,
            server_done,
        })
    }

    pub fn set_remote_origin(&self, origin: Option<String>) {
        *self.state.remote_origin.lock() = origin;
    }

    pub async fn close(&self) {
        self.state.cancel.cancel();
        self.state.controls.close();
        drop(tokio::time::timeout(Duration::from_secs(2), self.server_done.cancelled()).await);
    }
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: Option<&str>,
    body: &[u8],
) {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n",
        body.len()
    );
    if let Some(ct) = content_type {
        head.push_str(&format!("Content-Type: {ct}\r\n"));
        if ct.starts_with("text/") {
            head.push_str("Referrer-Policy: no-referrer\r\n");
            head.push_str(&format!("Content-Security-Policy: {CSP}\r\n"));
        } else {
            head.push_str("X-Content-Type-Options: nosniff\r\n");
        }
    }
    head.push_str("\r\n");
    drop(stream.write_all(head.as_bytes()).await);
    if !body.is_empty() {
        drop(stream.write_all(body).await);
    }
    drop(stream.shutdown().await);
}

async fn handle_connection(mut stream: TcpStream, state: Arc<GatewayState>) {
    let mut peek_buf = vec![0u8; 8192];
    let n = match tokio::time::timeout(Duration::from_secs(10), stream.peek(&mut peek_buf)).await {
        Ok(Ok(n)) if n > 0 => n,
        _ => return,
    };
    let head_str = String::from_utf8_lossy(&peek_buf[..n]);
    let is_upgrade = head_str.lines().any(|l| {
        l.to_ascii_lowercase().starts_with("upgrade:")
            && l.to_ascii_lowercase().contains("websocket")
    });

    if is_upgrade {
        handle_ws_upgrade(stream, state).await;
        return;
    }

    // Read full HTTP request headers + optional body (bounded to 128 KiB).
    let mut raw = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        match tokio::time::timeout(Duration::from_secs(10), stream.read(&mut tmp)).await {
            Ok(Ok(0)) | Err(_) | Ok(Err(_)) => return,
            Ok(Ok(read_n)) => {
                raw.extend_from_slice(&tmp[..read_n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = pos + 4;
                    break;
                }
                if raw.len() > 16384 {
                    write_http_response(&mut stream, 431, "Too Large", None, &[]).await;
                    return;
                }
            }
        }
    }
    let header_text = String::from_utf8_lossy(&raw[..header_end]);
    let mut lines = header_text.lines();
    let Some(req_line) = lines.next() else {
        return;
    };
    let mut parts = req_line.split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
        return;
    };
    let mut host = None;
    let mut origin = None;
    let mut content_type = None;
    let mut content_len = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let k = k.trim().to_ascii_lowercase();
            let v = v.trim();
            match k.as_str() {
                "host" => host = Some(v.to_string()),
                "origin" => origin = Some(v.to_string()),
                "content-type" => content_type = Some(v.to_string()),
                "content-length" => content_len = v.parse().unwrap_or(0),
                _ => {}
            }
        }
    }

    if !(state.active_fn)() || state.cancel.is_cancelled() {
        write_http_response(&mut stream, 410, "Gone", None, &[]).await;
        return;
    }
    if !state.ok_origin(host.as_deref(), origin.as_deref()) {
        write_http_response(&mut stream, 403, "Forbidden", None, &[]).await;
        return;
    }

    let req_path = target.split('?').next().unwrap_or("/");
    let (is_remote, rel) = if let Some(r) = req_path.strip_prefix(&state.remote_path) {
        (true, r)
    } else if let Some(r) = req_path.strip_prefix(&state.path) {
        (false, r)
    } else {
        write_http_response(&mut stream, 404, "Not Found", None, &[]).await;
        return;
    };

    match (method, rel) {
        ("GET", "") => {
            let html = simulator_viewer_html(
                &state.operation_id,
                state.controls.rotation(),
                is_remote,
                true,
                false,
            );
            write_http_response(
                &mut stream,
                200,
                "OK",
                Some("text/html; charset=utf-8"),
                html.as_bytes(),
            )
            .await;
        }
        ("GET", "rtc-config") => {
            write_http_response(&mut stream, 503, "Service Unavailable", None, &[]).await;
        }
        ("GET", "exterior.json") | ("GET", "bezel.png") => {
            let mut cache = state.exterior_cache.lock().await;
            if cache.is_none() {
                let res = read_live_exterior(state.baguette_port, &state.udid).await;
                *cache = Some(res.ok());
            }
            let asset = cache.as_ref().and_then(|o| o.clone());
            drop(cache);
            let Some(asset) = asset else {
                write_http_response(&mut stream, 404, "Not Found", None, &[]).await;
                return;
            };
            if !(state.active_fn)() || state.cancel.is_cancelled() {
                write_http_response(&mut stream, 410, "Gone", None, &[]).await;
                return;
            }
            if rel == "bezel.png" {
                write_http_response(&mut stream, 200, "OK", Some("image/png"), &asset.png).await;
            } else {
                let body = serde_json::to_vec(&asset.geometry).unwrap_or_default();
                write_http_response(&mut stream, 200, "OK", Some("application/json"), &body).await;
            }
        }
        ("POST", "control") => {
            if !state.post_origin_ok(origin.as_deref()) {
                write_http_response(&mut stream, 403, "Forbidden", None, &[]).await;
                return;
            }
            if content_type.as_deref() != Some("application/json") {
                let body = serde_json::to_vec(&json!({ "success": false, "error": "failed" }))
                    .unwrap_or_default();
                write_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    Some("application/json"),
                    &body,
                )
                .await;
                return;
            }
            if content_len > 128 * 1024 {
                let body = serde_json::to_vec(&json!({ "success": false, "error": "failed" }))
                    .unwrap_or_default();
                write_http_response(
                    &mut stream,
                    413,
                    "Payload Too Large",
                    Some("application/json"),
                    &body,
                )
                .await;
                return;
            }
            let mut body = raw[header_end..].to_vec();
            while body.len() < content_len {
                let Ok(Ok(n)) =
                    tokio::time::timeout(Duration::from_secs(10), stream.read(&mut tmp)).await
                else {
                    return;
                };
                if n == 0 {
                    break;
                }
                body.extend_from_slice(&tmp[..n]);
                if body.len() > 128 * 1024 {
                    write_http_response(&mut stream, 413, "Payload Too Large", None, &[]).await;
                    return;
                }
            }
            body.truncate(content_len);
            let Ok(parsed) = serde_json::from_slice::<Value>(&body) else {
                let out = serde_json::to_vec(&json!({ "success": false, "error": "failed" }))
                    .unwrap_or_default();
                write_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    Some("application/json"),
                    &out,
                )
                .await;
                return;
            };
            let op_match = parsed.get("operationId").and_then(Value::as_str)
                == Some(state.operation_id.as_str());
            let req_id_ok = parsed
                .get("requestId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty() && s.len() <= 200);
            let ctrl = parsed
                .get("control")
                .and_then(|c| parse_device_control(c).ok());
            let Some(ctrl) = (if op_match && req_id_ok { ctrl } else { None }) else {
                let out = serde_json::to_vec(&json!({ "success": false, "error": "failed" }))
                    .unwrap_or_default();
                write_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    Some("application/json"),
                    &out,
                )
                .await;
                return;
            };
            if state.control_busy.swap(true, Ordering::AcqRel) {
                let out = serde_json::to_vec(&json!({ "success": false, "error": "busy" }))
                    .unwrap_or_default();
                write_http_response(&mut stream, 200, "OK", Some("application/json"), &out).await;
                return;
            }
            let exec_res = state.controls.execute(ctrl).await;
            state.control_busy.store(false, Ordering::Release);
            let resp_val = match exec_res {
                Ok(()) if (state.active_fn)() && !state.cancel.is_cancelled() => {
                    (state.renew_fn)();
                    json!({ "success": true, "rotation": state.controls.rotation() })
                }
                Ok(()) => json!({ "success": false, "error": "unavailable" }),
                Err(_) => json!({
                    "success": false,
                    "error": if (state.active_fn)() && !state.cancel.is_cancelled() { "failed" } else { "unavailable" }
                }),
            };
            let out = serde_json::to_vec(&resp_val).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", Some("application/json"), &out).await;
        }
        _ => {
            write_http_response(&mut stream, 404, "Not Found", None, &[]).await;
        }
    }
}

#[allow(clippy::result_large_err)]
async fn handle_ws_upgrade(stream: TcpStream, state: Arc<GatewayState>) {
    let mut uri_opt: Option<String> = None;
    let st_check = Arc::clone(&state);
    let ws = match tokio_tungstenite::accept_hdr_async(
        stream,
        |req: &WsRequest, resp: WsResponse| -> Result<WsResponse, WsErrorResponse> {
            let host = req.headers().get("host").and_then(|v| v.to_str().ok());
            let origin = req.headers().get("origin").and_then(|v| v.to_str().ok());
            let uri = req.uri().to_string();
            let req_path = uri.split('?').next().unwrap_or("/");
            let is_stream = req_path == format!("{}stream", st_check.path)
                || req_path == format!("{}stream", st_check.remote_path);
            if !(st_check.active_fn)()
                || st_check.cancel.is_cancelled()
                || !st_check.ok_origin(host, origin)
                || !is_stream
            {
                let mut err = WsErrorResponse::new(None);
                *err.status_mut() = http::StatusCode::FORBIDDEN;
                return Err(err);
            }
            uri_opt = Some(uri);
            Ok(resp)
        },
    )
    .await
    {
        Ok(ws) => ws,
        Err(_) => return,
    };

    let uri = uri_opt.unwrap_or_default();
    let (remote, h264, mut vp) = if let Ok(u) = url::Url::parse(&format!("http://localhost{uri}")) {
        let remote = u.path() == format!("{}stream", state.remote_path);
        let h264 = u.query_pairs().any(|(k, v)| k == "codec" && v == "h264");
        let mut w = None;
        let mut h = None;
        let mut dpr = None;
        for (k, v) in u.query_pairs() {
            match k.as_ref() {
                "w" => w = v.parse::<u32>().ok().filter(|&n| (1..=8192).contains(&n)),
                "h" => h = v.parse::<u32>().ok().filter(|&n| (1..=8192).contains(&n)),
                "dpr" => {
                    dpr = v
                        .parse::<f64>()
                        .ok()
                        .filter(|&n| n.is_finite() && (0.5..=2.0).contains(&n));
                }
                _ => {}
            }
        }
        (remote, h264, w.zip(h).zip(dpr).map(|((w, h), d)| (w, h, d)))
    } else {
        (false, false, None)
    };

    let up_url = format!(
        "ws://127.0.0.1:{}/simulators/{}/stream?format={}&version=1",
        state.baguette_port,
        state.udid,
        if h264 { "avcc" } else { "mjpeg" }
    );
    let Ok((mut up_ws, _)) = tokio_tungstenite::connect_async(&up_url).await else {
        return;
    };
    let (mut client_tx, mut client_rx) = ws.split();
    let mut v_flow = h264.then(|| DeviceH264Flow::new(remote));
    let mut j_flow = (!h264).then(|| SimulatorFrameFlow::new(remote));
    let mut h264_parser = BaguetteH264Parser::default();
    let mut native: Option<(u32, u32)> = None;
    let mut scale: u32 = 1;
    let mut last_scale_ms: Option<u64> = None;
    let mut active_touch: Option<Value> = None;

    if let Some(vf) = v_flow.as_ref() {
        drop(
            up_ws
                .send(WsMessage::Text(
                    json!({ "type": "set_bitrate", "bps": vf.target_bitrate })
                        .to_string()
                        .into(),
                ))
                .await,
        );
        drop(
            up_ws
                .send(WsMessage::Text(
                    json!({ "type": "set_fps", "fps": 30 }).to_string().into(),
                ))
                .await,
        );
    }

    let tick_ms = if let Some(jf) = j_flow.as_ref() {
        (1000 / jf.target_fps).max(16)
    } else {
        16
    };
    let mut ticker = tokio::time::interval(Duration::from_millis(tick_ms));

    loop {
        tokio::select! {
            _ = state.cancel.cancelled() => break,
            _ = ticker.tick() => {
                let now_ms = state.clock.now_monotonic_ms().as_u64();
                let oldest = v_flow.as_ref().map_or_else(
                    || j_flow.as_ref().map_or(0, |f| f.oldest_age_ms(now_ms)),
                    |f| f.oldest_age_ms(now_ms),
                );
                if !(state.active_fn)() || oldest > 10_000 {
                    break;
                }
                if let (Some(n), Some(v)) = (native, vp)
                    && last_scale_ms.is_none_or(|t| now_ms.saturating_sub(t) >= 1000)
                {
                    let vs = simulator_scale(n, v, remote);
                    let next = if v_flow.is_some() { vs.min(2) } else { vs };
                    if next != scale {
                        scale = next;
                        last_scale_ms = Some(now_ms);
                        drop(up_ws.send(WsMessage::Text(json!({ "type": "set_scale", "scale": scale }).to_string().into())).await);
                    }
                }
                if vp.is_some() {
                    if let Some(vf) = v_flow.as_mut() {
                        let (pkt, need_idr) = vf.take(now_ms);
                        if need_idr {
                            drop(up_ws.send(WsMessage::Text(json!({ "type": "force_idr" }).to_string().into())).await);
                        }
                        if let Some(bin) = pkt
                            && client_tx.send(WsMessage::Binary(bin.into())).await.is_err()
                        {
                            break;
                        }
                    } else if let Some(jf) = j_flow.as_mut()
                        && let Some(bin) = jf.take(now_ms)
                        && client_tx.send(WsMessage::Binary(bin.into())).await.is_err()
                    {
                        break;
                    }
                }
            }
            c_msg = client_rx.next() => {
                let Some(Ok(msg)) = c_msg else { break; };
                if msg.is_close() { break; }
                if msg.is_ping() || msg.is_pong() { continue; }
                let WsMessage::Text(text) = msg else { break; };
                let Some(parsed) = parse_client_msg(&text) else { break; };
                match parsed {
                    ClientMsg::Heartbeat => (state.renew_fn)(),
                    ClientMsg::StreamConfig { width, height, dpr } => {
                        vp = Some((width, height, dpr));
                    }
                    ClientMsg::FrameAck { sequence } => {
                        let ok = v_flow.as_mut().map_or_else(
                            || j_flow.as_mut().is_some_and(|f| f.acknowledge(sequence)),
                            |f| f.acknowledge(sequence),
                        );
                        if !ok { break; }
                    }
                    ClientMsg::KeyframeRequest => {
                        if let Some(vf) = v_flow.as_mut()
                            && vf.recover(state.clock.now_monotonic_ms().as_u64())
                        {
                            drop(up_ws.send(WsMessage::Text(json!({ "type": "force_idr" }).to_string().into())).await);
                        }
                    }
                    ClientMsg::Touch(tm) => {
                        let t = tm.get("type").and_then(Value::as_str).unwrap_or("");
                        let is_down = t.ends_with("-down");
                        let is_up = t.ends_with("-up");
                        if (is_down && active_touch.is_some()) || (!is_down && active_touch.is_none()) {
                            continue;
                        }
                        if let Some(prev) = active_touch.as_ref() {
                            let prev_t = prev.get("type").and_then(Value::as_str).unwrap_or("");
                            if prev_t.get(..6) != t.get(..6) {
                                break;
                            }
                            if tm.get("x").is_some() && prev.get("edge") != tm.get("edge") {
                                break;
                            }
                        }
                        if is_down && tm.get("edge").is_some() {
                            let y = tm.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                            let h = tm.get("height").and_then(Value::as_f64).unwrap_or(1.0);
                            if y < h * 0.93 {
                                break;
                            }
                        }
                        active_touch = if is_up { None } else { Some(tm.clone()) };
                        (state.renew_fn)();
                        if up_ws.send(WsMessage::Text(tm.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
            u_msg = up_ws.next() => {
                let Some(Ok(msg)) = u_msg else { break; };
                if msg.is_close() { break; }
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
                            native = Some((w as u32, h as u32));
                        }
                    }
                    WsMessage::Binary(bin) => {
                        let now_ms = state.clock.now_monotonic_ms().as_u64();
                        if let Some(vf) = v_flow.as_mut() {
                            if bin.first() == Some(&4) && native.is_none() {
                                native = jpeg_dimensions(&bin[1..]);
                            }
                            match h264_parser.parse(&bin) {
                                Ok(pkts) => {
                                    for p in pkts {
                                        match vf.offer(p, now_ms) {
                                            Ok(true) => {
                                                drop(up_ws.send(WsMessage::Text(json!({ "type": "force_idr" }).to_string().into())).await);
                                            }
                                            Ok(false) => {}
                                            Err(_) => {
                                                drop(client_tx.send(WsMessage::Close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
                                                    code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Library(4002),
                                                    reason: "codec".into(),
                                                }))).await);
                                                break;
                                            }
                                        }
                                    }
                                }
                                Err(_) => {
                                    drop(client_tx.send(WsMessage::Close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
                                        code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Library(4002),
                                        reason: "codec".into(),
                                    }))).await);
                                    break;
                                }
                            }
                        } else if let Some(jf) = j_flow.as_mut() {
                            if native.is_none() {
                                native = jpeg_dimensions(&bin);
                            }
                            jf.offer(bin.to_vec());
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    // Always release any held touch before closing upstream.
    if let Some(mut held) = active_touch {
        let up_type = if held
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|s| s.starts_with("touch2-"))
        {
            "touch2-up"
        } else {
            "touch1-up"
        };
        held["type"] = json!(up_type);
        drop(up_ws.send(WsMessage::Text(held.to_string().into())).await);
    }
    drop(up_ws.close(None).await);
    drop(client_tx.close().await);
}

/// Optional Quick Tunnel process backed by the pinned `cloudflared` runtime cache.
pub struct QuickTunnelProcess {
    pub origin: String,
    child: Option<Child>,
}

impl QuickTunnelProcess {
    pub async fn start(data_dir: &Path, local_origin: &str) -> PortResult<Self> {
        let plat = if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
            "darwin-arm64"
        } else if cfg!(target_os = "macos") && cfg!(target_arch = "x86_64") {
            "darwin-x64"
        } else if cfg!(target_os = "linux") && cfg!(target_arch = "aarch64") {
            "linux-arm64"
        } else {
            "linux-x64"
        };
        let bin = data_dir
            .join("runtimes")
            .join("cloudflared")
            .join("2026.10.4")
            .join(plat)
            .join("cloudflared");
        if !bin.is_file() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Quick Tunnel runtime (cloudflared) is not cached on this host.",
            ));
        }
        let local_origin_owned = local_origin.to_string();
        tokio::task::spawn_blocking(move || {
            let mut cmd = Command::new(&bin);
            cmd.args(["tunnel", "--no-autoupdate", "--url", &local_origin_owned])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                cmd.process_group(0);
            }
            let mut child = cmd.spawn().map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("Failed to start cloudflared: {e}"),
                )
            })?;
            let stderr = child.stderr.take().ok_or_else(|| {
                PortError::new(PortErrorKind::Unavailable, "cloudflared stderr unavailable")
            })?;
            let reader = BufReader::new(stderr);
            for line in reader.lines().take(500) {
                let Ok(l) = line else { break };
                if let Some(pos) = l.find("https://") {
                    let rest = &l[pos..];
                    let end = rest
                        .find(|c: char| c.is_whitespace() || c == '"' || c == '|')
                        .unwrap_or(rest.len());
                    let cand = &rest[..end];
                    if cand.ends_with(".trycloudflare.com") {
                        return Ok(Self {
                            origin: cand.to_string(),
                            child: Some(child),
                        });
                    }
                }
            }
            terminate_child_group(&mut child, Duration::from_secs(2));
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloudflared did not publish a Quick Tunnel origin.",
            ))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    pub fn stop_sync(&mut self) {
        if let Some(mut c) = self.child.take() {
            terminate_child_group(&mut c, Duration::from_secs(2));
        }
    }
}

impl Drop for QuickTunnelProcess {
    fn drop(&mut self) {
        self.stop_sync();
    }
}
