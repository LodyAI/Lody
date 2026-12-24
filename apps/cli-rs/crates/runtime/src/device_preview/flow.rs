use std::collections::{BTreeMap, VecDeque};

pub const SIMULATOR_FRAME_MAGIC: u32 = 0x4c4f_4459;
pub const SIMULATOR_AVC_MAGIC: u32 = 0x4c41_5643;
pub const TWO_MB: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone)]
pub enum H264Packet {
    Configuration(Vec<u8>),
    Frame { key: bool, data: Vec<u8> },
    Discontinuity,
}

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

    /// Returns `true` if a keyframe/IDR recovery request should be sent upstream.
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

pub fn simulator_scale(native: (u32, u32), vp: (u32, u32, f64), remote: bool) -> u32 {
    if !remote {
        return 1;
    }
    let hi = native.0.max(native.1) as f64 / (vp.0.max(vp.1) as f64 * vp.2);
    let lo = native.0.min(native.1) as f64 / (vp.0.min(vp.1) as f64 * vp.2);
    (hi.min(lo).round() as i64).clamp(1, 4) as u32
}
