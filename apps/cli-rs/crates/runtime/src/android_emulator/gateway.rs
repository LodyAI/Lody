use super::scrcpy::{AndroidCaptureBackend, H264Packet, parse_android_control};
use futures_util::{SinkExt, StreamExt};
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::handshake::server::{
    ErrorResponse as WsErrorResponse, Request as WsRequest, Response as WsResponse,
};
use tokio_util::sync::CancellationToken;

pub const SIMULATOR_AVC_MAGIC: u32 = 0x4c41_5643;
const TWO_MB: usize = 2 * 1024 * 1024;
const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:";

pub struct DeviceH264Flow {
    max_n: usize,
    max_b: usize,
    seq: u32,
    acked: u32,
    bytes: usize,
    map: BTreeMap<u32, (usize, u64)>,
    desc: Option<Vec<u8>>,
    waiting: bool,
    q: VecDeque<(Vec<u8>, bool, u64)>,
    q_bytes: usize,
    last_rec_ms: Option<u64>,
}

impl DeviceH264Flow {
    pub fn new(remote: bool) -> Self {
        Self {
            max_n: 64,
            max_b: if remote { 256 * 1024 } else { TWO_MB },
            seq: 0,
            acked: 0,
            bytes: 0,
            map: BTreeMap::new(),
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

    pub fn oldest_age_ms(&self, now_ms: u64) -> u64 {
        self.map
            .values()
            .next()
            .map_or(0, |(_, ts)| now_ms.saturating_sub(*ts))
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

    pub fn recover(&mut self, now_ms: u64) -> bool {
        self.reset(true);
        if self.map.len() >= self.max_n
            || self.bytes >= self.max_b
            || self.oldest_age_ms(now_ms) > 1000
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
        let ok_b = self.bytes == 0 || self.bytes + sz <= self.max_b;
        if !(self.map.len() < self.max_n
            && ok_b
            && self.oldest_age_ms(now_ms) <= 1000
            && self.seq < u32::MAX)
        {
            return (None, false);
        }
        let Some((p, key, _)) = self.q.pop_front() else {
            return (None, false);
        };
        self.q_bytes = self.q_bytes.saturating_sub(p.len());
        self.seq = self.seq.wrapping_add(1);
        self.map.insert(self.seq, (sz, now_ms));
        self.bytes += sz;
        let mut out = Vec::with_capacity(sz);
        out.extend_from_slice(&SIMULATOR_AVC_MAGIC.to_be_bytes());
        out.extend_from_slice(&self.seq.to_be_bytes());
        out.push(if key { 2 } else { 3 });
        out.extend_from_slice(&(desc_len as u16).to_be_bytes());
        if key && let Some(d) = self.desc.as_ref() {
            out.extend_from_slice(d);
        }
        out.extend_from_slice(&p);
        (Some(out), false)
    }
}

pub fn android_viewer_html(operation_id: &str, prefer_webrtc: bool) -> String {
    let op_json = serde_json::to_string(operation_id).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,canvas{{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}}html,body{{margin:0;width:100%;height:100%;overflow:hidden;background:#111}}body{{display:flex;align-items:center;justify-content:center}}canvas{{max-width:100%;max-height:100%;object-fit:contain;touch-action:none;display:block}}</style></head><body><canvas draggable="false"></canvas><script>
'use strict';
const operationId={op_json},preferWebRtc={prefer_webrtc},supportsMjpeg=false,nativeRotation=true;
let rtcDisabled=false,rtcFallbackReason;
function createSimulatorSocket(url){{if(preferWebRtc)rtcFallbackReason='configuration';return new WebSocket(url);}}
let rotation=0,rotateWithDevice=true,lastTransport='connecting',parentOrigin,parentPort,visible=false,ws,generation=0,point,wheelEnd,heartbeat,firstFrame,lastReport,painted=false,commandAbort,capturing=false,moveRequest,queuedMove,watchdogTimer,resizeTimer,retryTimer,transportRetries=0,lastMessageAt=0,h264Disabled=false,usingH264=false,videoDecoder,videoEpoch=0,videoQueue=[],videoBytes=0,videoReading=false,videoPending,videoDraw,videoPaintTimer,videoWaiting=true,videoRecovery=0,videoLastSequence=0,videoOutputs=new Map(),videoProgressTimer,videoHealthyFrames=0,videoHealthyLast=0;
const displayRotation=()=>0,canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d'),pointers=new Map(),replyToParent=(v,t=[])=>parentPort?parentPort.postMessage(v,t):parentOrigin&&parent.postMessage(v,parentOrigin,t),touchMessage=p=>({{...point,type:(point.x1===undefined?'touch1-':'touch2-')+p}}),lift=()=>{{endTouch();pointers.clear()}},fallbackVideo=()=>{{if(!usingH264)return;h264Disabled=true;close();report('error')}},vpSize=()=>({{width:Math.max(1,Math.min(8192,Math.round(innerWidth))),height:Math.max(1,Math.min(8192,Math.round(innerHeight))),dpr:Math.max(.5,Math.min(2,devicePixelRatio||1))}}),streamConfig=()=>send({{type:'stream-config',...vpSize()}});
function layout(){{if(!painted)return;const s=Math.min(innerWidth/canvas.width,innerHeight/canvas.height);Object.assign(canvas.style,{{width:canvas.width*s+'px',height:canvas.height*s+'px',maxWidth:'none',maxHeight:'none',flexShrink:'0',transform:'rotate(0deg)'}})}}
function report(state){{const diagnostics={{transport:ws?.transport||(ws?'websocket':state==='connecting'?'connecting':lastTransport),codec:'h264',fallbackReason:rtcFallbackReason}},key=state+':'+canvas.width+':'+canvas.height+':0:'+JSON.stringify(diagnostics);if(parentOrigin&&key!==lastReport){{lastReport=key;replyToParent({{type:'lody:ios-simulator:state',operationId,state,width:canvas.width,height:canvas.height,rotation:0,diagnostics}})}}}}
function send(v){{if(ws?.readyState!==1)return;if(ws.bufferedAmount>65536){{const old=ws;lastTransport=old.transport||'websocket';ws=undefined;old.close();close();report('error');return}}ws.send(JSON.stringify(v))}}
function flushMove(){{cancelAnimationFrame(moveRequest);moveRequest=undefined;if(queuedMove){{send(queuedMove);queuedMove=undefined}}}} function queueMove(){{queuedMove=touchMessage('move');if(moveRequest===undefined)moveRequest=requestAnimationFrame(flushMove)}} function endTouch(){{clearTimeout(wheelEnd);flushMove();if(point){{const up=touchMessage('up');point=undefined;send(up)}}}}
function disposeVideo(){{clearTimeout(videoProgressTimer);videoProgressTimer=undefined;videoHealthyFrames=videoHealthyLast=0;videoEpoch++;videoQueue=[];videoBytes=0;videoReading=false;videoWaiting=true;videoOutputs.clear();cancelAnimationFrame(videoDraw);clearTimeout(videoPaintTimer);videoDraw=videoPaintTimer=undefined;videoPending?.close();videoPending=undefined;if(videoDecoder){{try{{videoDecoder.close()}}catch{{}}videoDecoder=undefined}}}}
function close(){{if(ws)lastTransport=ws.transport||'websocket';lift();generation++;painted=false;commandAbort?.abort();clearInterval(heartbeat);clearTimeout(firstFrame);if(ws){{const old=ws;ws=undefined;old.close()}}clearTimeout(retryTimer);retryTimer=undefined;disposeVideo();clearInterval(watchdogTimer);clearTimeout(resizeTimer);report('disconnected')}}
function retryVideo(){{close();if(!visible||document.hidden||transportRetries>=2)return;const d=++transportRetries===1?500:1500;report('connecting');retryTimer=setTimeout(()=>{{retryTimer=undefined;connect()}},d)}} function watchVideoProgress(reset=false){{if(reset){{clearTimeout(videoProgressTimer);videoProgressTimer=undefined}}if(videoProgressTimer!==undefined||(!videoWaiting&&!videoOutputs.size&&!videoQueue.length))return;const epoch=videoEpoch;videoProgressTimer=setTimeout(()=>{{videoProgressTimer=undefined;if(epoch===videoEpoch)recoverVideo()}},3000)}}
function recoverVideo(){{if(!usingH264)return;const last=videoLastSequence;disposeVideo();if(last)send({{type:'frame-ack',sequence:last}});if(++videoRecovery>3)return fallbackVideo();send({{type:'keyframe-request'}});watchVideoProgress()}} function decodedVideoProgress(){{const now=performance.now();if(!videoHealthyFrames||now-videoHealthyLast>1000)videoHealthyFrames=0;videoHealthyLast=now;if(++videoHealthyFrames>=30)videoRecovery=0;watchVideoProgress(true)}}
function drawCanvas(img,w,h){{const resized=canvas.width!==w||canvas.height!==h;if(resized){{canvas.width=w;canvas.height=h}}ctx.drawImage(img,0,0);const first=!painted;painted=true;if(resized||first)layout();clearTimeout(firstFrame);report('ready')}} function paintVideo(){{cancelAnimationFrame(videoDraw);clearTimeout(videoPaintTimer);videoDraw=videoPaintTimer=undefined;const img=videoPending;videoPending=undefined;if(!img)return;try{{if(!visible||document.hidden||!usingH264)return;const w=img.displayWidth,h=img.displayHeight;if(!w||!h||w>16384||h>16384)return fallbackVideo();drawCanvas(img,w,h)}}finally{{img.close()}}}}
async function readVideo(){{if(videoReading)return;videoReading=true;const epoch=videoEpoch;try{{while(videoQueue.length&&epoch===videoEpoch){{if(videoDecoder&&(videoDecoder.decodeQueueSize>=16||videoOutputs.size>=32)){{watchVideoProgress();return}}const pkt=videoQueue.shift();videoBytes-=pkt.data.byteLength;if(pkt.key){{if(videoDecoder){{videoDecoder.close();videoDecoder=undefined}}videoOutputs.clear();const desc=new Uint8Array(pkt.data,11,pkt.descriptionLength),cfg={{codec:'avc1.'+[desc[1],desc[2],desc[3]].map(n=>n.toString(16).padStart(2,'0')).join(''),description:desc,optimizeForLatency:true}};let t;const sup=await Promise.race([VideoDecoder.isConfigSupported(cfg),new Promise((_,rej)=>{{t=setTimeout(()=>rej(Error('codec')),3000)}})]).finally(()=>clearTimeout(t));if(epoch!==videoEpoch)return;if(!sup.supported)return fallbackVideo();const dec=new VideoDecoder({{output:f=>{{if(epoch!==videoEpoch||videoDecoder!==dec){{f.close();return}}const seq=videoOutputs.get(f.timestamp);videoOutputs.delete(f.timestamp);if(seq===undefined){{f.close();return recoverVideo()}}videoPending?.close();videoPending=f;send({{type:'frame-ack',sequence:seq}});decodedVideoProgress();if(videoDraw===undefined){{videoDraw=requestAnimationFrame(paintVideo);videoPaintTimer=setTimeout(paintVideo,100)}}void readVideo()}},error:()=>{{if(epoch===videoEpoch&&videoDecoder===dec)recoverVideo()}}}});dec.ondequeue=()=>{{if(epoch===videoEpoch&&videoDecoder===dec)void readVideo()}};videoDecoder=dec;dec.configure(cfg);videoWaiting=false}}if(videoWaiting||!videoDecoder){{send({{type:'frame-ack',sequence:pkt.sequence}});continue}}const ts=pkt.sequence*16667;videoOutputs.set(ts,pkt.sequence);watchVideoProgress();videoDecoder.decode(new EncodedVideoChunk({{type:pkt.key?'key':'delta',timestamp:ts,data:new Uint8Array(pkt.data,11+pkt.descriptionLength)}}))}}}}catch{{if(epoch===videoEpoch)fallbackVideo()}}finally{{if(epoch===videoEpoch)videoReading=false}}}}
function receiveVideo(data){{if(!usingH264||data.byteLength<12||data.byteLength>2*1024*1024+4107)return fallbackVideo();const h=new DataView(data),seq=h.getUint32(4),tag=h.getUint8(8),dl=h.getUint16(9),key=tag===2;if(!seq||seq<=videoLastSequence||![2,3].includes(tag)||dl>4096||(key?dl<7:dl!==0)||11+dl>=data.byteLength)return fallbackVideo();videoLastSequence=seq;if(videoWaiting&&!key&&!videoReading)return send({{type:'frame-ack',sequence:seq}});if(videoQueue.length>=32||videoBytes+data.byteLength>2*1024*1024)return recoverVideo();videoQueue.push({{data,sequence:seq,key,descriptionLength:dl}});videoBytes+=data.byteLength;void readVideo()}}
function connect(){{if(!visible||document.hidden||ws||retryTimer!==undefined)return;report('connecting');const url=new URL('stream',location.href);url.protocol=location.protocol==='https:'?'wss:':'ws:';const tok=new URL(location.href).searchParams.get('__lody_preview_token');if(tok)url.searchParams.set('__lody_preview_token',tok);usingH264=!h264Disabled&&typeof VideoDecoder!=='undefined'&&typeof EncodedVideoChunk!=='undefined';if(!usingH264)return report('error');url.searchParams.set('codec','h264');const vp=vpSize();url.searchParams.set('w',vp.width);url.searchParams.set('h',vp.height);url.searchParams.set('dpr',vp.dpr);videoLastSequence=videoRecovery=0;const socket=createSimulatorSocket(url);ws=socket;socket.binaryType='arraybuffer';socket.onopen=()=>{{if(ws!==socket)return;streamConfig();send({{type:'heartbeat'}});heartbeat=setInterval(()=>{{if(visible&&!document.hidden)send({{type:'heartbeat'}})}},15000);lastMessageAt=performance.now();watchdogTimer=setInterval(()=>{{if(usingH264&&ws===socket&&performance.now()-lastMessageAt>=8000)retryVideo()}},2000)}};firstFrame=setTimeout(()=>{{if(ws===socket)retryVideo()}},20000);socket.onmessage=e=>{{if(ws!==socket)return;lastMessageAt=performance.now();if(!(e.data instanceof ArrayBuffer)||e.data.byteLength<12)return;const h=new DataView(e.data);if(h.getUint32(0)===0x4c415643)return receiveVideo(e.data);fallbackVideo()}};socket.onclose=e=>{{if(ws===socket){{if(e?.code===4002)fallbackVideo();else retryVideo()}}}};socket.onerror=()=>{{if(ws===socket)retryVideo()}}}}
addEventListener('message',e=>{{if(e.source!==parent||e.data?.operationId!==operationId||parentPort)return;const d=e.data;if(!parentOrigin){{if(d.type!=='lody:ios-simulator:init'||typeof d.visible!=='boolean')return;if(e.origin==='null'){{if(e.ports?.length!==1)return;parentPort=e.ports[0];parentPort.onmessage=ev=>receiveParent(ev.data)}}parentOrigin=e.origin}}if(e.origin===parentOrigin)return receiveParent(d)}});
async function receiveParent(d){{if(!d||d.operationId!==operationId)return;if(d.type==='lody:ios-simulator:init'||d.type==='lody:ios-simulator:visibility'){{if(typeof d.visible!=='boolean')return;visible=d.visible;if(visible)connect();else close();return}}if((d.type!=='lody:ios-simulator:control'&&d.type!=='lody:ios-simulator:capture')||typeof d.requestId!=='string'||!d.requestId.length||d.requestId.length>200)return;const reply=(v,t=[])=>replyToParent({{type:d.type+'-result',operationId,requestId:d.requestId,...v}},t),ready=()=>visible&&!document.hidden&&ws?.readyState===1&&painted;if(!ready())return reply(d.type==='lody:ios-simulator:control'?{{success:false,error:'unavailable'}}:{{error:'unavailable'}});if(d.type==='lody:ios-simulator:capture'){{if(capturing)return reply({{error:'failed'}});capturing=true;const g=generation;try{{const out=document.createElement('canvas');out.width=canvas.width;out.height=canvas.height;out.getContext('2d').drawImage(canvas,0,0);const blob=await new Promise(r=>out.toBlob(r,'image/png'));if(!blob)throw Error('capture');if(blob.size>16*1024*1024)return reply({{error:'too-large'}});const data=await blob.arrayBuffer();if(g!==generation||!ready())return reply({{error:'unavailable'}});reply({{mimeType:'image/png',data}},[data])}}catch{{reply({{error:'failed'}})}}finally{{capturing=false}}return}}if(commandAbort)return reply({{success:false,error:'busy'}});lift();const abort=new AbortController();commandAbort=abort;const t=setTimeout(()=>abort.abort(),12000);try{{const url=new URL('control',location.href);url.search=new URL(location.href).search;const body={{operationId,requestId:d.requestId,control:d.control}},res=await fetch(url,{{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify(body),signal:abort.signal,redirect:'error'}}),r=await res.json();reply(res.ok&&r.success===true?{{success:true}}:{{success:false,error:['unavailable','unsupported','failed','busy'].includes(r.error)?r.error:'failed'}})}}catch{{reply({{success:false,error:ready()?'failed':'unavailable'}})}}finally{{clearTimeout(t);if(commandAbort===abort)commandAbort=undefined}}}}
addEventListener('visibilitychange',()=>document.hidden?close():connect());addEventListener('pagehide',close);addEventListener('blur',lift);addEventListener('resize',()=>{{layout();clearTimeout(resizeTimer);resizeTimer=setTimeout(streamConfig,250)}});
function position(e){{const r=canvas.getBoundingClientRect(),u=Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),v=Math.max(0,Math.min(1,(e.clientY-r.top)/r.height));return{{x:u*canvas.width,y:v*canvas.height,width:canvas.width,height:canvas.height}}}} function updateTouch(){{const v=[...pointers.values()];if(v.length===2)point={{x1:v[0].x,y1:v[0].y,x2:v[1].x,y2:v[1].y,width:v[0].width,height:v[0].height}};else if(point)point={{...point,...v[0]}}}}
canvas.onpointerdown=e=>{{if(commandAbort||e.button!==0||pointers.size===2||pointers.has(e.pointerId)||(pointers.size&&!point)||!canvas.width||ws?.readyState!==1)return;endTouch();pointers.set(e.pointerId,position(e));if(pointers.size===1)point=position(e);else updateTouch();canvas.setPointerCapture(e.pointerId);send(touchMessage('down'));e.preventDefault()}}; canvas.onpointermove=e=>{{if(!pointers.has(e.pointerId)||!point)return;pointers.set(e.pointerId,position(e));updateTouch();queueMove()}}; canvas.onpointerup=e=>{{if(!pointers.has(e.pointerId))return;if(point){{pointers.set(e.pointerId,position(e));updateTouch();endTouch()}}pointers.delete(e.pointerId)}}; canvas.onpointercancel=canvas.onlostpointercapture=e=>{{if(pointers.has(e.pointerId)){{endTouch();pointers.delete(e.pointerId)}}}};
canvas.addEventListener('wheel',e=>{{e.preventDefault();if(commandAbort||e.ctrlKey||pointers.size!==0||ws?.readyState!==1||!canvas.width||!canvas.height)return;const r=canvas.getBoundingClientRect();if(!r.width||!r.height||!Number.isFinite(e.deltaX)||!Number.isFinite(e.deltaY))return;const u=e.deltaMode===1?16:1,s=position(e),en=position({{clientX:e.clientX-e.deltaX*(e.deltaMode===2?r.width:u),clientY:e.clientY-e.deltaY*(e.deltaMode===2?r.height:u)}}),dx=Math.max(-canvas.width/4,Math.min(canvas.width/4,en.x-s.x)),dy=Math.max(-canvas.height/4,Math.min(canvas.height/4,en.y-s.y));if(!dx&&!dy)return;const minX=canvas.width*.05,maxX=canvas.width*.95,minY=canvas.height*.05,maxY=canvas.height*.95;if(point&&(point.x+dx<minX||point.x+dx>maxX||point.y+dy<minY||point.y+dy>maxY))lift();if(!point){{point=position(e);point.x=Math.max(canvas.width*.3,Math.min(canvas.width*.7,point.x));point.y=Math.max(canvas.height*.3,Math.min(canvas.height*.7,point.y));send({{...point,type:'touch1-down'}})}}point={{...point,x:Math.max(minX,Math.min(maxX,point.x+dx)),y:Math.max(minY,Math.min(maxY,point.y+dy))}};queueMove();clearTimeout(wheelEnd);wheelEnd=setTimeout(lift,120)}},{{passive:false}});
</script></body></html>"#
    )
}

#[derive(Debug, Clone)]
enum ClientMsg {
    Heartbeat,
    KeyframeRequest,
    StreamConfig,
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
            num_in(obj.get("width")?, 1.0, 8192.0, true)?;
            num_in(obj.get("height")?, 1.0, 8192.0, true)?;
            num_in(obj.get("dpr")?, 0.5, 2.0, false)?;
            Some(ClientMsg::StreamConfig)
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
    path: String,
    remote_path: String,
    local_origin: String,
    remote_origin: Mutex<Option<String>>,
    backend: Arc<dyn AndroidCaptureBackend>,
    control_busy: AtomicBool,
    active_viewers: AtomicUsize,
    last_viewer_closed_ms: AtomicU64,
    next_ptr_id: AtomicU64,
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

pub struct AndroidEmulatorGateway {
    pub port: u16,
    pub path: String,
    pub remote_path: String,
    state: Arc<GatewayState>,
    server_done: CancellationToken,
}

impl AndroidEmulatorGateway {
    pub async fn start(
        operation_id: String,
        backend: Arc<dyn AndroidCaptureBackend>,
        active_fn: Arc<dyn Fn() -> bool + Send + Sync>,
        renew_fn: Arc<dyn Fn() + Send + Sync>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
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
        let now_ms = clock.now_monotonic_ms().as_u64();
        let state = Arc::new(GatewayState {
            operation_id,
            path: path.clone(),
            remote_path: remote_path.clone(),
            local_origin,
            remote_origin: Mutex::new(None),
            backend,
            control_busy: AtomicBool::new(false),
            active_viewers: AtomicUsize::new(0),
            last_viewer_closed_ms: AtomicU64::new(now_ms),
            next_ptr_id: AtomicU64::new(1),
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

    pub fn no_viewer_elapsed_ms(&self, now_ms: u64) -> Option<u64> {
        if self.state.active_viewers.load(Ordering::Acquire) > 0 {
            return None;
        }
        let since = self.state.last_viewer_closed_ms.load(Ordering::Acquire);
        Some(now_ms.saturating_sub(since))
    }

    pub async fn close(&self) {
        self.state.cancel.cancel();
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
            match k.trim().to_ascii_lowercase().as_str() {
                "host" => host = Some(v.trim().to_string()),
                "origin" => origin = Some(v.trim().to_string()),
                "content-type" => content_type = Some(v.trim().to_string()),
                "content-length" => content_len = v.trim().parse().unwrap_or(0),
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
            let html = android_viewer_html(&state.operation_id, is_remote);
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
        ("POST", "control") => {
            if !state.post_origin_ok(origin.as_deref()) {
                write_http_response(&mut stream, 403, "Forbidden", None, &[]).await;
                return;
            }
            if content_type.as_deref() != Some("application/json") || content_len > 128 * 1024 {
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
                .and_then(|c| parse_android_control(c).ok());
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
            let exec_res = state.backend.execute_control(ctrl).await;
            state.control_busy.store(false, Ordering::Release);
            let resp_val = match exec_res {
                Ok(()) if (state.active_fn)() && !state.cancel.is_cancelled() => {
                    (state.renew_fn)();
                    json!({ "success": true, "rotation": 0 })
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

async fn send_touch_to_backend(
    backend: &dyn AndroidCaptureBackend,
    ptr_base: u64,
    tm: &Value,
    force_up: bool,
) -> PortResult<()> {
    let t = tm.get("type").and_then(Value::as_str).unwrap_or("");
    let action: u8 = if force_up || t.ends_with("-up") {
        1
    } else if t.ends_with("-down") {
        0
    } else {
        2
    };
    let width = tm.get("width").and_then(Value::as_f64).unwrap_or(1.0) as u16;
    let height = tm.get("height").and_then(Value::as_f64).unwrap_or(1.0) as u16;
    if t.starts_with("touch2-") {
        let pts = [
            (
                tm.get("x1").and_then(Value::as_f64).unwrap_or(0.0).round() as i32,
                tm.get("y1").and_then(Value::as_f64).unwrap_or(0.0).round() as i32,
            ),
            (
                tm.get("x2").and_then(Value::as_f64).unwrap_or(0.0).round() as i32,
                tm.get("y2").and_then(Value::as_f64).unwrap_or(0.0).round() as i32,
            ),
        ];
        for (i, (x, y)) in pts.into_iter().enumerate() {
            backend
                .inject_touch(action, ptr_base + i as u64, x, y, width, height)
                .await?;
        }
    } else {
        let x = tm.get("x").and_then(Value::as_f64).unwrap_or(0.0).round() as i32;
        let y = tm.get("y").and_then(Value::as_f64).unwrap_or(0.0).round() as i32;
        backend
            .inject_touch(action, ptr_base, x, y, width, height)
            .await?;
    }
    Ok(())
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
    let (remote, h264) = if let Ok(u) = url::Url::parse(&format!("http://localhost{uri}")) {
        (
            u.path() == format!("{}stream", state.remote_path),
            u.query_pairs().any(|(k, v)| k == "codec" && v == "h264"),
        )
    } else {
        (false, false)
    };
    let (mut client_tx, mut client_rx) = ws.split();
    if !h264 {
        drop(
            client_tx
                .send(WsMessage::Close(Some(
                    tokio_tungstenite::tungstenite::protocol::CloseFrame {
                        code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Library(4002),
                        reason: "codec".into(),
                    },
                )))
                .await,
        );
        return;
    }

    state.active_viewers.fetch_add(1, Ordering::AcqRel);
    let ptr_base = state.next_ptr_id.fetch_add(1, Ordering::Relaxed) * 2;
    let (initial_cfg, mut video_rx) = state.backend.subscribe_video();
    let mut flow = DeviceH264Flow::new(remote);
    if let Some(cfg) = initial_cfg
        && flow
            .offer(
                H264Packet::Configuration(cfg),
                state.clock.now_monotonic_ms().as_u64(),
            )
            .is_ok()
    {
        drop(state.backend.reset_video().await);
    }

    let mut active_touch: Option<Value> = None;
    let mut ticker = tokio::time::interval(Duration::from_millis(16));

    loop {
        tokio::select! {
            _ = state.cancel.cancelled() => break,
            _ = ticker.tick() => {
                let now_ms = state.clock.now_monotonic_ms().as_u64();
                if !(state.active_fn)() || flow.oldest_age_ms(now_ms) > 10_000 {
                    break;
                }
                let (pkt, need_idr) = flow.take(now_ms);
                if need_idr {
                    drop(state.backend.reset_video().await);
                }
                if let Some(bin) = pkt
                    && client_tx.send(WsMessage::Binary(bin.into())).await.is_err()
                {
                    break;
                }
            }
            v_pkt = video_rx.recv() => {
                let now_ms = state.clock.now_monotonic_ms().as_u64();
                match v_pkt {
                    Ok(pkt) => {
                        match flow.offer(pkt, now_ms) {
                            Ok(true) => drop(state.backend.reset_video().await),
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
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if flow.recover(now_ms) {
                            drop(state.backend.reset_video().await);
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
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
                    ClientMsg::StreamConfig => {}
                    ClientMsg::FrameAck { sequence } => {
                        if !flow.acknowledge(sequence) {
                            break;
                        }
                    }
                    ClientMsg::KeyframeRequest => {
                        if flow.recover(state.clock.now_monotonic_ms().as_u64()) {
                            drop(state.backend.reset_video().await);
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
                        }
                        active_touch = if is_up { None } else { Some(tm.clone()) };
                        (state.renew_fn)();
                        if send_touch_to_backend(state.backend.as_ref(), ptr_base, &tm, false)
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
        }
    }

    if let Some(held) = active_touch {
        drop(send_touch_to_backend(state.backend.as_ref(), ptr_base, &held, true).await);
    }
    drop(client_tx.close().await);
    let prev = state.active_viewers.fetch_sub(1, Ordering::AcqRel);
    if prev == 1 {
        state
            .last_viewer_closed_ms
            .store(state.clock.now_monotonic_ms().as_u64(), Ordering::Release);
    }
}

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
            stop_child_group(&mut child);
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
            stop_child_group(&mut c);
        }
    }
}

impl Drop for QuickTunnelProcess {
    fn drop(&mut self) {
        self.stop_sync();
    }
}

fn stop_child_group(child: &mut Child) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(unix)]
    {
        let pid = child.id() as i32;
        if let Some(pgid) = rustix::process::Pid::from_raw(pid)
            && rustix::process::kill_process_group(pgid, rustix::process::Signal::TERM).is_err()
        {
        }
    }
    for _ in 0..40 {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    drop(child.kill());
    drop(child.wait());
}
