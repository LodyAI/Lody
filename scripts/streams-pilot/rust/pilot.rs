//! Transport-only policy for opt-in Lody builds.
//! No per-account data, headers, payloads or URLs are retained.
use std::net::{IpAddr, UdpSocket};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use url::Url;

const HOSTS: [&str; 3] = [
    "api.streams-api-x.loro.dev",
    "tokyo-streams.lody.ai",
    "streams-api.loro.dev",
];
const TTL: Duration = Duration::from_secs(60);
const BAD: u32 = 60_000;
const PROBE: Duration = Duration::from_millis(3500);
const DIRECT: usize = 0;
const TOKYO: usize = 1;
const HK: usize = 2;

fn eligible(u: &Url) -> bool {
    if u.port().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
    {
        return false;
    }
    let Some(host) = u.host_str() else {
        return false;
    };
    if host != HOSTS[DIRECT] {
        let Some(shard) = host.strip_suffix(".streams-api-x.loro.dev") else {
            return false;
        };
        let presence = shard.strip_prefix("presence-").is_some_and(|s| {
            s.len() == 2
                && s.bytes().all(|v| v.is_ascii_digit())
                && (1..=32).contains(&s.parse::<u8>().unwrap_or_default())
        });
        if !presence
            && !matches!(
                shard,
                "api-a"
                    | "api-b"
                    | "control-a"
                    | "control-b"
                    | "control-c"
                    | "write-a"
                    | "write-b"
                    | "write-c"
                    | "write-d"
                    | "presence"
            )
        {
            return false;
        }
    }
    (u.scheme() == "https"
        && (u.path().starts_with("/ds/lody/") || u.path().starts_with("/ds/lody-ec/")))
        // The SDK first probes over HTTPS before it attempts the WSS upgrade.
        || (matches!(u.scheme(), "https" | "wss") && u.path() == "/ds/ws" && u.query().is_none())
}

struct Policy {
    path: Option<IpAddr>,
    path_check: Instant,
    epoch: u64,
    probe_id: u64,
    next: Instant,
    selected: usize,
    history: std::collections::VecDeque<[u32; 3]>,
    blocked: [Option<Instant>; 3],
    slow: [u8; 3],
    hk_win: bool,
}
impl Policy {
    fn new(now: Instant) -> Self {
        Self {
            path: None,
            path_check: now,
            epoch: 0,
            probe_id: 0,
            next: now,
            selected: DIRECT,
            history: Default::default(),
            blocked: [None; 3],
            slow: [0; 3],
            hk_win: false,
        }
    }
    fn check_path(&mut self, now: Instant) {
        if now < self.path_check {
            return;
        }
        // Ask the OS for the source address selected by its default route. No packet is sent.
        let path = UdpSocket::bind("0.0.0.0:0")
            .and_then(|s| {
                s.connect("192.0.2.1:9")?;
                s.local_addr().map(|a| a.ip())
            })
            .ok();
        self.update_path(path, now);
    }
    fn update_path(&mut self, path: Option<IpAddr>, now: Instant) {
        if self.path != path || now.saturating_duration_since(self.next) > TTL * 5 {
            let epoch = self.epoch + 1;
            let probe_id = self.probe_id + 1;
            *self = Self::new(now);
            self.probe_id = probe_id;
            self.epoch = epoch;
            self.path = path;
        }
        self.path_check = now + Duration::from_secs(5);
    }
    // A failed request invalidates its transport generation, not a simultaneous
    // probe on this network. A handoff or newer probe supersedes that probe.
    fn finish_probe(&mut self, id: u64, now: Instant, raw: [u32; 3]) {
        if self.probe_id == id {
            self.choose(now, raw);
        }
    }
    fn choose(&mut self, now: Instant, raw: [u32; 3]) {
        let cold = self.history.is_empty();
        if self.history.len() == 5 {
            self.history.pop_front();
        }
        self.history.push_back(raw);
        let mut scores = [BAD; 3];
        for i in 0..3 {
            if raw[i] == BAD || self.blocked[i].is_some_and(|t| now < t) {
                continue;
            }
            let mut samples: Vec<_> = self.history.iter().map(|v| v[i]).collect();
            samples.sort_unstable();
            let fails = samples.iter().filter(|&&ms| ms == BAD).count();
            let count = samples.len() - fails;
            let median = samples[count / 2];
            scores[i] = median + (samples[count - 1] - median) / 2 + 500 * fails as u32;
        }
        let [direct, tokyo, hk] = scores;
        let faster = |a: u32, b: u32| a + 50 < b * 4 / 5;
        let best = direct.min(tokyo);
        let win = faster(hk, best);
        self.selected = if best == BAD {
            if hk == BAD { DIRECT } else { HK }
        } else if (self.selected == HK && !faster(best, hk)) || (win && self.hk_win) {
            HK
        } else if (cold && tokyo < direct)
            || (self.selected == TOKYO && !faster(direct, tokyo))
            || faster(tokyo, direct)
        {
            TOKYO
        } else {
            DIRECT
        };
        self.hk_win = win;
    }
    fn observe(&mut self, epoch: u64, route: usize, ack: Option<Duration>, now: Instant) {
        if self.epoch != epoch || self.selected != route {
            return;
        }
        if let Some(latency) = ack {
            self.slow[route] = if latency >= Duration::from_millis(1500) {
                self.slow[route] + 1
            } else {
                0
            };
            if self.slow[route] < 2 {
                return;
            }
        }
        self.slow[route] = 0;
        self.blocked[route] = Some(now + TTL);
        self.selected = self
            .history
            .back()
            .and_then(|last| {
                [DIRECT, TOKYO, HK]
                    .into_iter()
                    .filter(|&i| last[i] != BAD && self.blocked[i].is_none_or(|t| now >= t))
                    .min_by_key(|&i| (i != DIRECT, last[i]))
            })
            .unwrap_or(DIRECT);
        self.epoch += 1;
        // Leave the full probe deadline before a retry can supersede it.
        self.next = self.next.min(now + PROBE + Duration::from_secs(1));
        self.hk_win = false;
    }
}
static STATE: LazyLock<Mutex<Policy>> = LazyLock::new(|| Mutex::new(Policy::new(Instant::now())));
fn policy() -> std::sync::MutexGuard<'static, Policy> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

async fn probe(host: &str) -> u32 {
    let started = Instant::now();
    let test = async {
        let http = async {
            let client = crate::tls::http_client_builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .ok()?;
            let mut response = client
                .get(format!("https://{host}/readyz"))
                .header("cache-control", "no-cache")
                .send()
                .await
                .ok()?;
            if response.status() != 200 {
                return None;
            }
            let mut body = Vec::new();
            while let Some(bytes) = response.chunk().await.ok()? {
                if body.len() + bytes.len() > 32 {
                    return None;
                }
                body.extend_from_slice(&bytes);
            }
            (body.trim_ascii() == b"ready").then_some(())
        };
        let ws = async {
            use tokio_tungstenite::tungstenite::client::IntoClientRequest;
            let address = format!("wss://{host}/ds/ws");
            let mut req = address.as_str().into_client_request().ok()?;
            req.headers_mut().insert(
                "Sec-WebSocket-Protocol",
                "loro-ds-v1.1, loro-ds-v1".parse().ok()?,
            );
            let stream = crate::ws::proxy::connect_transport(&address).await.ok()?;
            let connector = tokio_tungstenite::Connector::Rustls(crate::tls::websocket_config());
            let (mut socket, res) =
                tokio_tungstenite::client_async_tls_with_config(req, stream, None, Some(connector))
                    .await
                    .ok()?;
            let proto = res.headers().get("sec-websocket-protocol")?.to_str().ok()?;
            let _ = socket.close(None).await;
            matches!(proto, "loro-ds-v1" | "loro-ds-v1.1").then_some(())
        };
        let (http, ws) = tokio::join!(http, ws);
        http.and(ws)
    };
    if let Ok(Some(())) = tokio::time::timeout(PROBE, test).await {
        started.elapsed().as_millis().min(3500) as u32
    } else {
        BAD
    }
}

fn tick() {
    let now = Instant::now();
    let mut p = policy();
    p.check_path(now);
    if now < p.next {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    p.next = now + TTL;
    p.probe_id += 1;
    let id = p.probe_id;
    handle.spawn(async move {
        let (a, b, c) = tokio::join!(probe(HOSTS[0]), probe(HOSTS[1]), probe(HOSTS[2]));
        let mut p = policy();
        p.finish_probe(id, Instant::now(), [a, b, c]);
    });
}

#[derive(Clone, Copy, Default)]
pub struct Route {
    sample: Option<(u64, usize)>,
    append: bool,
}
impl Route {
    pub fn start(url: &mut Url, post: bool) -> Self {
        if !eligible(url) {
            return Self::default();
        }
        tick();
        let p = policy();
        let i = p.selected;
        if i != DIRECT && url.set_host(Some(HOSTS[i])).is_err() {
            return Self::default();
        }
        Self {
            sample: Some((p.epoch, i)),
            append: post && url.path().split('/').count() == 4,
        }
    }
    pub fn response(self, status: http::StatusCode, headers: &http::HeaderMap, elapsed: Duration) {
        if status.is_server_error() || status == 408 {
            self.fail();
        } else if self.append
            && matches!(status.as_u16(), 200 | 204)
            && headers
                .get("stream-next-offset")
                .is_some_and(|value| !value.is_empty())
        {
            self.ack(elapsed);
        }
    }
    pub fn fail(self) {
        if let Some((epoch, i)) = self.sample {
            policy().observe(epoch, i, None, Instant::now());
        }
    }
    pub fn ack(self, elapsed: Duration) {
        if let Some((epoch, i)) = self.sample {
            policy().observe(epoch, i, Some(elapsed), Instant::now());
        }
    }
    pub(crate) fn socket(url: &str) -> (String, Self) {
        let Ok(mut target) = Url::parse(url) else {
            return (url.to_string(), Self::default());
        };
        let route = Self::start(&mut target, false);
        if route.sample.is_some_and(|(_, i)| i != DIRECT) {
            (target.into(), route)
        } else {
            (url.to_string(), route)
        }
    }
    // Reuse the SDK's teardown/re-JOIN path. Move only after pending writes
    // settle.
    pub(crate) fn poll(&mut self, idle: bool) -> bool {
        if let Some((_, i)) = self.sample {
            tick();
            let current = policy();
            if idle && !current.history.is_empty() {
                if i != current.selected {
                    return true;
                }
                self.sample = Some((current.epoch, i));
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_scope_only() {
        for text in [
            "https://api.streams-api-x.loro.dev/ds/lody/one",
            "wss://api.streams-api-x.loro.dev/ds/ws",
            "https://api.streams-api-x.loro.dev/ds/ws",
            "https://write-b.streams-api-x.loro.dev/ds/lody-ec/one?offset=3",
        ] {
            assert!(eligible(&Url::parse(text).unwrap()));
        }
        for text in [
            "https://api.streams-api-x.loro.dev.evil.test/ds/lody/m",
            "https://user@api.streams-api-x.loro.dev/ds/lody/m",
            "https://api.streams-api-x.loro.dev/ds/other/m",
            "https://api.streams-api-x.loro.dev:9443/ds/lody/m",
            "http://api.streams-api-x.loro.dev/ds/lody/m",
            "wss://api.streams-api-x.loro.dev/ds/ws?token=no",
            "https://api.streams-api-x.loro.dev/ds/ws?token=no",
            "https://api.streams-api-x.loro.dev/ds/ws/other",
            "https://unknown.streams-api-x.loro.dev/ds/lody/m",
        ] {
            assert!(!eligible(&Url::parse(text).unwrap()));
        }
    }
    #[test]
    fn hk_requires_two_wins_but_is_allowed_as_only_survivor() {
        let now = Instant::now();
        let mut p = Policy::new(now);
        p.choose(now, [480, 300, 20]);
        assert_eq!(p.selected, TOKYO);
        p.choose(now, [460, 320, 30]);
        assert_eq!(p.selected, HK);
        p.choose(now, [BAD, BAD, BAD]);
        assert_eq!(p.selected, DIRECT);
        p.choose(now, [BAD, BAD, 20]);
        assert_eq!(p.selected, HK);
    }
    #[test]
    fn stale_errors_are_ignored_and_repeated_slow_acks_count() {
        let now = Instant::now();
        let mut p = Policy::new(now);
        p.choose(now, [500, 75, 320]);
        p.observe(999, TOKYO, None, now);
        p.observe(0, TOKYO, Some(Duration::from_secs(2)), now);
        assert_eq!(p.selected, TOKYO);
        p.observe(0, TOKYO, Some(Duration::from_secs(2)), now);
        assert_eq!(p.selected, DIRECT);
        p.choose(now, [500, 75, 320]);
        assert_ne!(p.selected, TOKYO);
        p.observe(0, DIRECT, None, now);
        assert_eq!(p.epoch, 1);
    }
    #[test]
    fn real_failure_uses_recent_alternate_only_once() {
        let now = Instant::now();
        let mut p = Policy::new(now);
        p.choose(now, [40, 200, 500]);
        p.observe(0, DIRECT, None, now);
        assert_eq!(p.selected, TOKYO);
        p.observe(0, DIRECT, None, now);
        assert_eq!(p.selected, TOKYO);
        p.observe(1, TOKYO, None, now);
        assert_eq!(p.selected, HK);
    }

    #[test]
    fn rapid_cold_failures_allow_the_pending_probe_to_rescue_the_connection() {
        let now = Instant::now();
        let mut p = Policy::new(now);
        let probe = p.probe_id;
        p.next = now + TTL;
        for _ in 0..3 {
            p.observe(p.epoch, DIRECT, None, now);
        }
        assert!(p.next > now + PROBE);
        p.finish_probe(probe, now, [BAD, 70, 350]);
        assert_eq!(p.selected, TOKYO);
        p.observe(p.epoch, TOKYO, None, now);
        assert_eq!(p.selected, HK);
        p.update_path(Some("192.0.2.2".parse().unwrap()), now);
        p.finish_probe(probe, now, [BAD, 70, 350]);
        assert_eq!(p.selected, DIRECT);
        assert!(p.history.is_empty());
    }
}

#[cfg(test)]
mod handoff {
    use super::*;
    #[test]
    fn changed_path_invalidates_previous_evidence() {
        let now = Instant::now();
        let mut p = Policy::new(now);
        p.update_path(Some("192.0.2.2".parse().unwrap()), now);
        p.choose(now, [450, 60, 500]);
        assert_eq!(p.selected, TOKYO);
        let old = p.epoch;
        p.update_path(Some("192.0.2.3".parse().unwrap()), now + TTL);
        assert_ne!(old, p.epoch);
        assert_eq!(p.selected, DIRECT);
        assert!(p.history.is_empty());
        p.observe(old, DIRECT, None, now + TTL);
        assert!(p.blocked[DIRECT].is_none());
    }
}
