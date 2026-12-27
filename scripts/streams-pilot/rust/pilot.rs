//! Transport-only policy for opt-in Lody builds.
//! No per-account data, headers, payloads or URLs are retained.
use rand::Rng as _;
use std::net::{IpAddr, UdpSocket};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use url::Url;

const HOSTS: [&str; 3] = [
    "api.streams-api-x.loro.dev",
    "tokyo-streams.lody.ai",
    "streams-api.loro.dev",
];
const TTL: Duration = Duration::from_secs(15 * 60);
const TTL_JITTER_PCT: u32 = 20;
const STALE_WINDOW: Duration = Duration::from_secs(5 * 60);
const FAIL_BLOCK: Duration = Duration::from_secs(60);
const WS_BACKOFF_STEPS: [Duration; 3] = [
    Duration::from_secs(60),
    Duration::from_secs(120),
    Duration::from_secs(300),
];
const WS_BACKOFF_JITTER_PCT: u32 = 20;
const RECOVERY_MIN: Duration = Duration::from_secs(2 * 60);
const RECOVERY_MAX: Duration = Duration::from_secs(5 * 60);
const MAX_RETRY_AFTER: Duration = Duration::from_secs(5 * 60);
const BAD: u32 = 60_000;
const SKIPPED: u32 = u32::MAX;
const PROBE: Duration = Duration::from_millis(3500);
const DIRECT: usize = 0;
const TOKYO: usize = 1;
const HK: usize = 2;

fn jittered(base: Duration, pct: u32) -> Duration {
    let base_ms = base.as_millis() as u64;
    let delta = base_ms.saturating_mul(pct as u64) / 100;
    let low = base_ms.saturating_sub(delta);
    let high = base_ms.saturating_add(delta);
    if low >= high {
        return base;
    }
    Duration::from_millis(rand::rng().random_range(low..=high))
}

fn recovery_delay() -> Duration {
    Duration::from_millis(
        rand::rng().random_range(RECOVERY_MIN.as_millis() as u64..=RECOVERY_MAX.as_millis() as u64),
    )
}

fn parse_retry_after(headers: &http::HeaderMap) -> Option<Duration> {
    parse_retry_after_at(headers, SystemTime::now())
}

fn parse_retry_after_at(headers: &http::HeaderMap, now: SystemTime) -> Option<Duration> {
    let raw = headers
        .get(http::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(secs) = raw.parse::<u64>() {
        return (secs > 0).then(|| Duration::from_secs(secs).min(MAX_RETRY_AFTER));
    }
    let target = parse_http_date(raw)?;
    let delay = target.duration_since(now).ok()?;
    (!delay.is_zero()).then(|| delay.min(MAX_RETRY_AFTER))
}

// Parse RFC 9110 IMF-fixdate: e.g. "Wed, 21 Oct 2015 07:28:00 GMT".
fn parse_http_date(raw: &str) -> Option<SystemTime> {
    let parts: Vec<&str> = raw.split_ascii_whitespace().collect();
    if parts.len() != 6 || parts[5] != "GMT" {
        return None;
    }
    let day: u32 = parts[1].parse().ok()?;
    let month: u32 = match parts[2] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year: i64 = parts[3].parse().ok()?;
    if year < 1970 {
        return None;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if !(1..=max_day).contains(&day) {
        return None;
    }
    let mut hms = parts[4].split(':');
    let hour: u64 = hms.next()?.parse().ok()?;
    let min: u64 = hms.next()?.parse().ok()?;
    let sec: u64 = hms.next()?.parse().ok()?;
    if hms.next().is_some() || hour >= 24 || min >= 60 || sec > 60 {
        return None;
    }
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    if days < 0 {
        return None;
    }
    let secs = (days as u64)
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + min * 60 + sec.min(59))?;
    UNIX_EPOCH.checked_add(Duration::from_secs(secs))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProbeOutcome {
    Ok(u32),
    Failed,
    RateLimited(Duration),
    Suppressed,
}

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
    path_gen: u64,
    epoch: u64,
    probe_id: u64,
    next: Instant,
    selected: usize,
    history: std::collections::VecDeque<[u32; 3]>,
    blocked: [Option<Instant>; 3],
    retry_after: [Option<Instant>; 3],
    ws_fail_streak: [u8; 3],
    slow: [u8; 3],
    hk_win: bool,
    in_fallback: bool,
}
impl Policy {
    fn new(now: Instant) -> Self {
        Self {
            path: None,
            path_check: now,
            path_gen: 0,
            epoch: 0,
            probe_id: 0,
            next: now,
            selected: DIRECT,
            history: Default::default(),
            blocked: [None; 3],
            retry_after: [None; 3],
            ws_fail_streak: [0; 3],
            slow: [0; 3],
            hk_win: false,
            in_fallback: false,
        }
    }
    fn is_probe_suppressed(&self, route: usize, now: Instant) -> bool {
        self.retry_after[route].is_some_and(|t| now < t)
    }
    fn is_route_degraded(&self, route: usize, now: Instant) -> bool {
        self.blocked[route].is_some_and(|t| now < t)
            || self.retry_after[route].is_some_and(|t| now < t)
    }
    fn any_route_degraded(&self, now: Instant) -> bool {
        (0..3).any(|i| self.is_route_degraded(i, now))
    }
    fn earliest_unblock(&self, now: Instant) -> Option<Instant> {
        (0..3)
            .filter_map(|i| match (self.blocked[i], self.retry_after[i]) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (Some(a), None) | (None, Some(a)) => Some(a),
                (None, None) => None,
            })
            .filter(|&t| t > now)
            .min()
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
        if self.path != path {
            let epoch = self.epoch + 1;
            let probe_id = self.probe_id + 1;
            let path_gen = self.path_gen + 1;
            *self = Self::new(now);
            self.probe_id = probe_id;
            self.epoch = epoch;
            self.path_gen = path_gen;
            self.path = path;
            ROUTE_WAKE.notify_waiters();
        } else if now.saturating_duration_since(self.path_check) > STALE_WINDOW {
            // Wake from sleep or long idle on the same egress IP: drop stale
            // samples and allow one background refresh, but keep `selected` so
            // healthy connections do not bounce to DIRECT and back.
            self.history.clear();
            self.slow = [0; 3];
            self.hk_win = false;
            self.probe_id += 1;
            self.next = now;
        }
        self.path_check = now + Duration::from_secs(5);
    }
    fn should_probe(&self, now: Instant, active_route: Option<(usize, bool)>) -> bool {
        if now < self.next {
            return false;
        }
        if (0..3).all(|i| self.is_probe_suppressed(i, now)) {
            return false;
        }
        if self.history.is_empty() || self.in_fallback {
            return true;
        }
        match active_route {
            Some((route, conn_healthy)) => !conn_healthy || self.is_route_degraded(route, now),
            None => true,
        }
    }
    fn should_migrate(&self, route: usize, now: Instant) -> bool {
        self.is_route_degraded(route, now) && self.selected != route
    }
    fn retry_after_delay(&self, now: Instant) -> Option<Duration> {
        let until = self.retry_after[self.selected]?;
        (until > now).then(|| until.saturating_duration_since(now).min(MAX_RETRY_AFTER))
    }
    fn schedule_routine_probe(&mut self, now: Instant) -> u64 {
        self.next = now + jittered(TTL, TTL_JITTER_PCT);
        self.probe_id += 1;
        self.probe_id
    }
    fn apply_retry_after_window(&mut self, route: usize, delay: Duration, now: Instant) {
        if delay.is_zero() {
            return;
        }
        let until = now + delay.min(MAX_RETRY_AFTER);
        self.retry_after[route] =
            Some(self.retry_after[route].map_or(until, |prev| prev.max(until)));
    }
    // A failed request invalidates its transport generation, not a simultaneous
    // probe on this network. A handoff or newer probe supersedes that probe.
    #[cfg(test)]
    fn finish_probe(&mut self, id: u64, now: Instant, raw: [u32; 3]) {
        let outcomes = raw.map(|ms| {
            if ms == BAD {
                ProbeOutcome::Failed
            } else {
                ProbeOutcome::Ok(ms)
            }
        });
        self.finish_probe_outcomes(id, now, outcomes);
    }
    fn finish_probe_outcomes(&mut self, id: u64, now: Instant, outcomes: [ProbeOutcome; 3]) {
        if self.probe_id != id {
            return;
        }
        let mut raw = [BAD; 3];
        for i in 0..3 {
            match outcomes[i] {
                ProbeOutcome::Ok(ms) => raw[i] = ms,
                ProbeOutcome::RateLimited(delay) => {
                    self.apply_retry_after_window(i, delay, now);
                    raw[i] = BAD;
                }
                ProbeOutcome::Failed => raw[i] = BAD,
                ProbeOutcome::Suppressed => raw[i] = SKIPPED,
            }
        }
        self.choose(now, raw);
        if self.retry_after_delay(now).is_none() {
            ROUTE_WAKE.notify_waiters();
        }
        if !self.any_route_degraded(now) {
            self.in_fallback = false;
        } else if self.in_fallback {
            if let Some(earliest) = self.earliest_unblock(now) {
                let target = earliest.max(now + recovery_delay());
                self.next = self.next.min(target);
            }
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
            if raw[i] == BAD || raw[i] == SKIPPED || self.is_route_degraded(i, now) {
                continue;
            }
            let mut samples: Vec<_> = self
                .history
                .iter()
                .map(|v| v[i])
                .filter(|&ms| ms != SKIPPED)
                .collect();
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
            if hk == BAD {
                DIRECT
            } else {
                HK
            }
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
    fn ws_backoff_for_streak(streak: u8) -> Duration {
        let idx = (streak.saturating_sub(1) as usize).min(WS_BACKOFF_STEPS.len() - 1);
        jittered(WS_BACKOFF_STEPS[idx], WS_BACKOFF_JITTER_PCT)
    }
    fn observe_ws_fail(&mut self, epoch: u64, route: usize, now: Instant) {
        if self.epoch != epoch {
            return;
        }
        self.ws_fail_streak[route] = self.ws_fail_streak[route].saturating_add(1);
        let backoff = Self::ws_backoff_for_streak(self.ws_fail_streak[route]);
        self.observe_failure_with_block(route, backoff, now);
    }
    fn observe_retry_after(&mut self, epoch: u64, route: usize, delay: Duration, now: Instant) {
        if self.epoch != epoch || delay.is_zero() {
            return;
        }
        let delay = delay.min(MAX_RETRY_AFTER);
        self.apply_retry_after_window(route, delay, now);
        self.slow[route] = 0;
        if self.selected == route {
            self.switch_after_failure(now, delay);
        }
    }
    fn observe(&mut self, epoch: u64, route: usize, ack: Option<Duration>, now: Instant) {
        self.observe_inner(epoch, route, ack, false, now);
    }
    fn observe_ws_ack(&mut self, epoch: u64, route: usize, elapsed: Duration, now: Instant) {
        self.observe_inner(epoch, route, Some(elapsed), true, now);
    }
    fn observe_inner(
        &mut self,
        epoch: u64,
        route: usize,
        ack: Option<Duration>,
        is_ws: bool,
        now: Instant,
    ) {
        if self.epoch != epoch {
            return;
        }
        if let Some(latency) = ack {
            self.slow[route] = if latency >= Duration::from_millis(1500) {
                self.slow[route] + 1
            } else {
                if is_ws {
                    self.ws_fail_streak[route] = 0;
                }
                0
            };
            if self.slow[route] < 2 {
                return;
            }
        }
        self.observe_failure_with_block(route, FAIL_BLOCK, now);
    }
    fn observe_failure_with_block(&mut self, route: usize, block: Duration, now: Instant) {
        self.slow[route] = 0;
        let until = now + block;
        self.blocked[route] = Some(self.blocked[route].map_or(until, |prev| prev.max(until)));
        if self.selected == route {
            self.switch_after_failure(now, block);
        }
    }
    fn switch_after_failure(&mut self, now: Instant, block: Duration) {
        let next_selected = self.history.back().and_then(|last| {
            [DIRECT, TOKYO, HK]
                .into_iter()
                .filter(|&i| {
                    last[i] != BAD && last[i] != SKIPPED && !self.is_route_degraded(i, now)
                })
                .min_by_key(|&i| (i != DIRECT, last[i]))
        });
        let has_healthy_alternate = next_selected.is_some();
        self.selected = next_selected.unwrap_or(DIRECT);
        self.epoch += 1;
        self.hk_win = false;
        if has_healthy_alternate {
            self.in_fallback = true;
            let target = now + recovery_delay().max(block);
            self.next = if self.next > now {
                self.next.min(target)
            } else {
                target
            };
        } else {
            // Leave the full probe deadline before a retry can supersede it.
            let target = now + PROBE + Duration::from_secs(1);
            self.next = if self.next > now {
                self.next.min(target)
            } else {
                target
            };
        }
    }
}
static STATE: LazyLock<Mutex<Policy>> = LazyLock::new(|| Mutex::new(Policy::new(Instant::now())));
static ROUTE_WAKE: LazyLock<tokio::sync::Notify> = LazyLock::new(tokio::sync::Notify::new);
fn policy() -> std::sync::MutexGuard<'static, Policy> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg_attr(not(feature = "ws"), allow(dead_code))]
pub(crate) fn wait_backoff(url: &str, base: Duration) -> impl std::future::Future<Output = ()> {
    let piloted = Url::parse(url).ok().is_some_and(|u| eligible(&u));
    async move {
        if !piloted {
            if !base.is_zero() {
                tokio::time::sleep(base).await;
            }
            return;
        }
        wait_backoff_with(&STATE, &ROUTE_WAKE, base, true).await;
    }
}

#[cfg_attr(not(feature = "ws"), allow(dead_code))]
async fn wait_backoff_with(
    state: &Mutex<Policy>,
    wake: &tokio::sync::Notify,
    base: Duration,
    run_tick: bool,
) {
    if !base.is_zero() {
        tokio::time::sleep(base).await;
    }
    loop {
        // Register before reading policy so no wake notification can be lost.
        let notified = wake.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if run_tick {
            tick();
        }
        let remaining = {
            let p = state.lock().unwrap_or_else(|e| e.into_inner());
            p.retry_after_delay(Instant::now())
        };
        let Some(rem) = remaining else {
            break;
        };
        tokio::select! {
            _ = tokio::time::sleep(rem.min(Duration::from_secs(5))) => {}
            _ = notified => {}
        }
    }
}

// Stateless HTTPS /readyz probe only; never opens anonymous WebSockets.
async fn probe(host: &str) -> ProbeOutcome {
    let started = Instant::now();
    let test = async {
        let client = match crate::tls::http_client_builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
        {
            Ok(client) => client,
            Err(_) => return ProbeOutcome::Failed,
        };
        let mut response = match client
            .get(format!("https://{host}/readyz"))
            .header("cache-control", "no-store")
            .send()
            .await
        {
            Ok(response) => response,
            Err(_) => return ProbeOutcome::Failed,
        };
        let status = response.status().as_u16();
        if matches!(status, 429 | 503) {
            if let Some(delay) = parse_retry_after(response.headers()) {
                return ProbeOutcome::RateLimited(delay);
            }
            return ProbeOutcome::Failed;
        }
        if status != 200 {
            return ProbeOutcome::Failed;
        }
        let mut body = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(bytes)) => {
                    if body.len() + bytes.len() > 32 {
                        return ProbeOutcome::Failed;
                    }
                    body.extend_from_slice(&bytes);
                }
                Ok(None) => break,
                Err(_) => return ProbeOutcome::Failed,
            }
        }
        if body.trim_ascii() == b"ready" {
            ProbeOutcome::Ok(started.elapsed().as_millis().min(3500) as u32)
        } else {
            ProbeOutcome::Failed
        }
    };
    tokio::time::timeout(PROBE, test)
        .await
        .unwrap_or(ProbeOutcome::Failed)
}

async fn probe_if(enabled: bool, host: &str) -> ProbeOutcome {
    if enabled {
        probe(host).await
    } else {
        ProbeOutcome::Suppressed
    }
}

fn tick() {
    tick_for(None, Instant::now());
}

fn tick_for(active_route: Option<(usize, bool)>, now: Instant) {
    let mut p = policy();
    p.check_path(now);
    if !p.should_probe(now, active_route) {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let enabled = [
        !p.is_probe_suppressed(DIRECT, now),
        !p.is_probe_suppressed(TOKYO, now),
        !p.is_probe_suppressed(HK, now),
    ];
    let id = p.schedule_routine_probe(now);
    drop(p);
    handle.spawn(async move {
        let (a, b, c) = tokio::join!(
            probe_if(enabled[0], HOSTS[0]),
            probe_if(enabled[1], HOSTS[1]),
            probe_if(enabled[2], HOSTS[2]),
        );
        let mut p = policy();
        p.finish_probe_outcomes(id, Instant::now(), [a, b, c]);
    });
}

#[derive(Clone, Copy, Default)]
pub struct Route {
    sample: Option<(u64, u64, usize)>,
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
            sample: Some((p.path_gen, p.epoch, i)),
            append: post && url.path().split('/').count() == 4,
        }
    }
    pub fn response(self, status: http::StatusCode, headers: &http::HeaderMap, elapsed: Duration) {
        if matches!(status.as_u16(), 429 | 503) {
            if let Some(delay) = parse_retry_after(headers) {
                if let Some((_, epoch, i)) = self.sample {
                    policy().observe_retry_after(epoch, i, delay, Instant::now());
                }
                return;
            }
        }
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
        if let Some((_, epoch, i)) = self.sample {
            policy().observe(epoch, i, None, Instant::now());
        }
    }
    pub fn ack(self, elapsed: Duration) {
        if let Some((_, epoch, i)) = self.sample {
            policy().observe(epoch, i, Some(elapsed), Instant::now());
        }
    }
    #[cfg_attr(not(feature = "ws"), allow(dead_code))]
    pub(crate) fn ws_ack(self, elapsed: Duration) {
        if let Some((_, epoch, i)) = self.sample {
            policy().observe_ws_ack(epoch, i, elapsed, Instant::now());
        }
    }
    #[cfg_attr(not(feature = "ws"), allow(dead_code))]
    pub(crate) fn is_proxied(self) -> bool {
        self.sample.is_some_and(|(_, _, i)| i != DIRECT)
    }
    #[cfg_attr(not(feature = "ws"), allow(dead_code))]
    pub(crate) fn ws_fail(self) {
        if let Some((_, epoch, i)) = self.sample {
            policy().observe_ws_fail(epoch, i, Instant::now());
        }
    }
    #[cfg_attr(not(feature = "ws"), allow(dead_code))]
    pub(crate) fn ws_response(self, status: http::StatusCode, headers: &http::HeaderMap) {
        if let Some((_, epoch, i)) = self.sample {
            let now = Instant::now();
            if matches!(status.as_u16(), 429 | 503) {
                if let Some(delay) = parse_retry_after(headers) {
                    policy().observe_retry_after(epoch, i, delay, now);
                    return;
                }
            }
            policy().observe_ws_fail(epoch, i, now);
        }
    }
    #[cfg_attr(not(feature = "ws"), allow(dead_code))]
    pub(crate) fn ws_probe_response(
        self,
        status: http::StatusCode,
        headers: &http::HeaderMap,
        supported: bool,
    ) -> bool {
        let Some((_, epoch, i)) = self.sample else {
            return false;
        };
        let mut p = policy();
        Self::ws_probe_response_in(&mut p, epoch, i, status, headers, supported, Instant::now())
    }
    #[cfg_attr(not(feature = "ws"), allow(dead_code))]
    fn ws_probe_response_in(
        p: &mut Policy,
        epoch: u64,
        route: usize,
        status: http::StatusCode,
        headers: &http::HeaderMap,
        supported: bool,
        now: Instant,
    ) -> bool {
        if supported || status == 401 {
            return false;
        }
        if route != DIRECT {
            if matches!(status.as_u16(), 429 | 503) {
                if let Some(delay) = parse_retry_after(headers) {
                    p.observe_retry_after(epoch, route, delay, now);
                    return true;
                }
            }
            p.observe_ws_fail(epoch, route, now);
            return true;
        }
        if matches!(status.as_u16(), 429 | 503) {
            if let Some(delay) = parse_retry_after(headers) {
                p.observe_retry_after(epoch, route, delay, now);
                return false;
            }
        }
        if status.is_server_error() || status == 408 {
            p.observe(epoch, route, None, now);
        }
        false
    }
    #[cfg_attr(not(feature = "ws"), allow(dead_code))]
    pub(crate) fn socket(url: &str) -> (String, Self) {
        let Ok(mut target) = Url::parse(url) else {
            return (url.to_string(), Self::default());
        };
        let route = Self::start(&mut target, false);
        if route.sample.is_some_and(|(_, _, i)| i != DIRECT) {
            (target.into(), route)
        } else {
            (url.to_string(), route)
        }
    }
    // Reuse the SDK's teardown/re-JOIN path. Sticky-Until-Degraded: only
    // migrate when this connection's own route has been observed as degraded
    // and another route is selected, and only after pending writes settle.
    #[cfg_attr(not(feature = "ws"), allow(dead_code))]
    pub(crate) fn poll(&mut self, idle: bool, healthy: bool) -> bool {
        let Some((_, _, i)) = self.sample else {
            return false;
        };
        let now = Instant::now();
        tick_for(Some((i, healthy)), now);
        let mut current = policy();
        self.poll_in(&mut current, idle, healthy, now)
    }
    #[cfg_attr(not(feature = "ws"), allow(dead_code))]
    fn poll_in(&mut self, current: &mut Policy, idle: bool, healthy: bool, now: Instant) -> bool {
        let Some((sample_path_gen, sample_epoch, i)) = self.sample else {
            return false;
        };
        if healthy
            && sample_path_gen == current.path_gen
            && current.epoch == sample_epoch
            && !current.is_route_degraded(i, now)
        {
            current.ws_fail_streak[i] = 0;
        }
        if idle && current.should_migrate(i, now) {
            return true;
        }
        if idle && sample_path_gen == current.path_gen && !current.is_route_degraded(i, now) {
            self.sample = Some((current.path_gen, current.epoch, i));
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

    #[test]
    fn sticky_healthy_connection_is_not_kicked_when_selected_changes() {
        let now = Instant::now();
        let mut p = Policy::new(now);
        p.choose(now, [480, 300, 20]);
        assert_eq!(p.selected, TOKYO);

        let mut route = Route {
            sample: Some((p.path_gen, p.epoch, TOKYO)),
            append: false,
        };
        // Routine probe later favors HK (2nd win); TOKYO itself has not degraded.
        p.choose(now + TTL, [460, 320, 30]);
        assert_eq!(p.selected, HK);

        assert!(!route.poll_in(&mut p, true, true, now + TTL));
        assert!(!route.poll_in(&mut p, false, true, now + TTL));
    }

    #[test]
    fn degraded_route_migrates_only_when_idle_and_alternate_selected() {
        let now = Instant::now();
        let mut p = Policy::new(now);
        p.choose(now, [200, 60, 300]);
        assert_eq!(p.selected, TOKYO);

        let mut route = Route {
            sample: Some((p.path_gen, p.epoch, TOKYO)),
            append: false,
        };
        // First slow ACK does not degrade yet.
        p.observe(p.epoch, TOKYO, Some(Duration::from_millis(1600)), now);
        assert!(!route.poll_in(&mut p, true, true, now));

        // Second consecutive slow ACK degrades TOKYO and selects DIRECT.
        p.observe(p.epoch, TOKYO, Some(Duration::from_millis(1700)), now);
        assert_eq!(p.selected, DIRECT);
        // Busy connection waits until idle.
        assert!(!route.poll_in(&mut p, false, true, now));
        // Idle connection migrates gracefully.
        assert!(route.poll_in(&mut p, true, true, now));

        // Direct failure case on a sticky connection whose selected already moved elsewhere.
        let t2 = now + Duration::from_secs(120);
        let mut p2 = Policy::new(t2);
        p2.choose(t2, [480, 300, 20]);
        assert_eq!(p2.selected, TOKYO);
        let mut sticky = Route {
            sample: Some((p2.path_gen, p2.epoch, TOKYO)),
            append: false,
        };
        p2.choose(t2 + TTL, [460, 320, 30]);
        assert_eq!(p2.selected, HK);
        assert!(!sticky.poll_in(&mut p2, true, true, t2 + TTL));
        // Now TOKYO itself fails; sticky connection must migrate when idle.
        p2.observe(p2.epoch, TOKYO, None, t2 + TTL);
        assert!(!sticky.poll_in(&mut p2, false, true, t2 + TTL));
        assert!(sticky.poll_in(&mut p2, true, true, t2 + TTL));
    }

    #[test]
    fn sleep_wake_on_same_ip_clears_history_without_resetting_selected() {
        let now = Instant::now();
        let ip: IpAddr = "192.0.2.10".parse().unwrap();
        let mut p = Policy::new(now);
        p.update_path(Some(ip), now);
        p.choose(now, [480, 60, 320]);
        assert_eq!(p.selected, TOKYO);
        assert!(!p.history.is_empty());

        // Simulate sleep longer than STALE_WINDOW while waking on the same egress IP.
        let wake = now + STALE_WINDOW + Duration::from_secs(60);
        let prev_probe = p.probe_id;
        p.update_path(Some(ip), wake);
        assert_eq!(p.selected, TOKYO);
        assert!(p.history.is_empty());
        assert_ne!(p.probe_id, prev_probe);
        assert!(p.should_probe(wake, Some((TOKYO, true))));

        // Healthy awake polling every 5s over an hour must NOT trigger stale wake.
        p.choose(wake, [480, 60, 320]);
        p.next = wake + TTL;
        let mut t = wake;
        for _ in 0..720 {
            t += Duration::from_secs(5);
            p.update_path(Some(ip), t);
        }
        assert_eq!(p.selected, TOKYO);
        assert!(!p.history.is_empty());
        assert!(!p.should_probe(t, Some((TOKYO, true))));
    }

    #[test]
    fn retry_after_suppresses_both_probing_and_selection() {
        let now = Instant::now();
        let mut p = Policy::new(now);
        p.choose(now, [300, 50, 250]);
        assert_eq!(p.selected, TOKYO);

        // Parse numeric and HTTP-date Retry-After headers.
        let mut headers = http::HeaderMap::new();
        headers.insert(http::header::RETRY_AFTER, "180".parse().unwrap());
        assert_eq!(parse_retry_after(&headers), Some(Duration::from_secs(180)));

        let base_sys = UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let mut date_headers = http::HeaderMap::new();
        // 1_800_000_000 = 2027-01-15 08:00:00 GMT; +120s = 08:02:00 GMT
        date_headers.insert(
            http::header::RETRY_AFTER,
            "Fri, 15 Jan 2027 08:02:00 GMT".parse().unwrap(),
        );
        assert_eq!(
            parse_retry_after_at(&date_headers, base_sys),
            Some(Duration::from_secs(120))
        );

        // Business 429/503 Retry-After switches away from TOKYO and suppresses probing it.
        p.observe_retry_after(p.epoch, TOKYO, Duration::from_secs(180), now);
        assert_ne!(p.selected, TOKYO);
        assert!(p.is_probe_suppressed(TOKYO, now + Duration::from_secs(60)));
        assert!(!p.is_probe_suppressed(DIRECT, now + Duration::from_secs(60)));

        // Even if choose() sees fast TOKYO during Retry-After window, TOKYO is not picked.
        p.choose(now + Duration::from_secs(60), [300, 20, 250]);
        assert_ne!(p.selected, TOKYO);

        // Probe outcome RateLimited also suppresses probing and selection.
        let probe_id = p.schedule_routine_probe(now + Duration::from_secs(60));
        p.finish_probe_outcomes(
            probe_id,
            now + Duration::from_secs(61),
            [
                ProbeOutcome::Ok(300),
                ProbeOutcome::Suppressed,
                ProbeOutcome::RateLimited(Duration::from_secs(240)),
            ],
        );
        assert_eq!(p.selected, DIRECT);
        assert!(p.is_probe_suppressed(HK, now + Duration::from_secs(120)));

        // After Retry-After expires, TOKYO can be probed and chosen again.
        let after = now + Duration::from_secs(181);
        assert!(!p.is_probe_suppressed(TOKYO, after));
        p.choose(after, [300, 40, BAD]);
        assert_eq!(p.selected, TOKYO);
    }

    #[test]
    fn ws_failure_applies_exponential_backoff_and_clears_on_path_change() {
        let now = Instant::now();
        let ip1: IpAddr = "192.0.2.1".parse().unwrap();
        let ip2: IpAddr = "192.0.2.2".parse().unwrap();
        let mut p = Policy::new(now);
        p.update_path(Some(ip1), now);
        p.choose(now, [250, 50, 300]);
        assert_eq!(p.selected, TOKYO);

        // 1st WS failure: ~60s ±20% -> [48s, 72s]
        p.observe_ws_fail(p.epoch, TOKYO, now);
        assert_eq!(p.selected, DIRECT);
        let b1 = p.blocked[TOKYO].unwrap().duration_since(now);
        assert!((Duration::from_secs(48)..=Duration::from_secs(72)).contains(&b1));

        // After 1st block expires, HTTP /readyz succeeds and selects TOKYO again,
        // then 2nd WS failure hits: ~120s ±20% -> [96s, 144s]
        let t2 = now + Duration::from_secs(80);
        p.choose(t2, [250, 50, 300]);
        assert_eq!(p.selected, TOKYO);
        p.observe_ws_fail(p.epoch, TOKYO, t2);
        let b2 = p.blocked[TOKYO].unwrap().duration_since(t2);
        assert!((Duration::from_secs(96)..=Duration::from_secs(144)).contains(&b2));

        // 3rd WS failure: ~300s ±20% -> [240s, 360s]
        let t3 = t2 + Duration::from_secs(150);
        p.choose(t3, [250, 50, 300]);
        assert_eq!(p.selected, TOKYO);
        p.observe_ws_fail(p.epoch, TOKYO, t3);
        let b3 = p.blocked[TOKYO].unwrap().duration_since(t3);
        assert!((Duration::from_secs(240)..=Duration::from_secs(360)).contains(&b3));

        // Network change clears streak and blocks.
        let t4 = t3 + Duration::from_secs(10);
        p.update_path(Some(ip2), t4);
        assert_eq!(p.ws_fail_streak, [0; 3]);
        assert_eq!(p.blocked, [None; 3]);
    }

    #[test]
    fn http_ack_preserves_ws_fail_streak_while_ws_ack_and_healthy_poll_clear_it() {
        let now = Instant::now();
        let mut p = Policy::new(now);
        p.choose(now, [250, 50, 300]);
        assert_eq!(p.selected, TOKYO);

        // 1st WS failure increments ws_fail_streak[TOKYO] to 1.
        p.observe_ws_fail(p.epoch, TOKYO, now);
        assert_eq!(p.ws_fail_streak[TOKYO], 1);

        // After backoff expires and /readyz selects TOKYO again, a fast HTTP ack
        // must NOT reset ws_fail_streak[TOKYO].
        let t2 = now + Duration::from_secs(80);
        p.choose(t2, [250, 50, 300]);
        assert_eq!(p.selected, TOKYO);
        p.observe(p.epoch, TOKYO, Some(Duration::from_millis(40)), t2);
        assert_eq!(p.ws_fail_streak[TOKYO], 1);

        // Next WS failure therefore escalates to streak 2 (~120s ±20%).
        p.observe_ws_fail(p.epoch, TOKYO, t2);
        assert_eq!(p.ws_fail_streak[TOKYO], 2);
        let b2 = p.blocked[TOKYO].unwrap().duration_since(t2);
        assert!((Duration::from_secs(96)..=Duration::from_secs(144)).contains(&b2));

        // Once a real WS append ACK succeeds quickly on TOKYO, streak resets to 0.
        let t3 = t2 + Duration::from_secs(150);
        p.choose(t3, [250, 50, 300]);
        assert_eq!(p.selected, TOKYO);
        p.observe_ws_ack(p.epoch, TOKYO, Duration::from_millis(40), t3);
        assert_eq!(p.ws_fail_streak[TOKYO], 0);

        // Healthy WS poll_in also clears ws_fail_streak on the route.
        p.observe_ws_fail(p.epoch, TOKYO, t3);
        assert_eq!(p.ws_fail_streak[TOKYO], 1);
        let t4 = t3 + Duration::from_secs(80);
        p.choose(t4, [250, 50, 300]);
        let mut route = Route {
            sample: Some((p.path_gen, p.epoch, TOKYO)),
            append: false,
        };
        assert!(!route.poll_in(&mut p, true, true, t4));
        assert_eq!(p.ws_fail_streak[TOKYO], 0);
    }

    #[test]
    fn ttl_is_15m_with_jitter_and_healthy_connection_skips_routine_probe() {
        assert_eq!(TTL, Duration::from_secs(900));
        let now = Instant::now();
        let mut p = Policy::new(now);

        // Cold start must probe.
        assert!(p.should_probe(now, Some((DIRECT, true))));

        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..32 {
            let d = jittered(TTL, TTL_JITTER_PCT);
            assert!((Duration::from_secs(720)..=Duration::from_secs(1080)).contains(&d));
            seen.insert(d.as_millis());
        }
        assert!(
            seen.len() > 1,
            "routine TTL jitter must vary across schedules"
        );

        let id = p.schedule_routine_probe(now);
        assert!(p.next >= now + Duration::from_secs(720));
        assert!(p.next <= now + Duration::from_secs(1080));
        p.finish_probe(id, now, [400, 60, 300]);
        assert_eq!(p.selected, TOKYO);

        // Past routine TTL, a healthy active connection skips periodic re-probing.
        let later = now + Duration::from_secs(1200);
        assert!(!p.should_probe(later, Some((TOKYO, true))));
        // An unhealthy connection or non-WS new-request path may probe after TTL.
        assert!(p.should_probe(later, Some((TOKYO, false))));
        assert!(p.should_probe(later, None));

        // After fallback, recovery probe is allowed once the 2-5 min recovery window elapses.
        p.observe(p.epoch, TOKYO, None, later);
        assert!(p.in_fallback);
        assert!(p.next >= later + RECOVERY_MIN);
        assert!(p.next <= later + RECOVERY_MAX);
        assert!(!p.should_probe(later + Duration::from_secs(60), Some((DIRECT, true))));
        assert!(p.should_probe(later + RECOVERY_MAX, Some((DIRECT, true))));
    }

    #[test]
    fn proxied_ws_probe_non_426_marks_ws_fail_and_switches_to_direct_while_401_and_direct_do_not() {
        let now = Instant::now();
        let empty = http::HeaderMap::new();

        // Proxied 403 on GET /ds/ws marks TOKYO ws_fail, switches to DIRECT, and requests retry.
        let mut p = Policy::new(now);
        p.choose(now, [200, 50, 300]);
        assert_eq!(p.selected, TOKYO);
        let epoch = p.epoch;
        assert!(Route::ws_probe_response_in(
            &mut p,
            epoch,
            TOKYO,
            http::StatusCode::FORBIDDEN,
            &empty,
            false,
            now,
        ));
        assert_eq!(p.selected, DIRECT);
        assert_eq!(p.ws_fail_streak[TOKYO], 1);
        assert!(p.is_route_degraded(TOKYO, now));

        // Second attempt on DIRECT returning 426+subprotocol (supported=true) succeeds without retry.
        let epoch = p.epoch;
        assert!(!Route::ws_probe_response_in(
            &mut p,
            epoch,
            DIRECT,
            http::StatusCode::UPGRADE_REQUIRED,
            &empty,
            true,
            now,
        ));

        // Proxied Captive Portal 200 also marks ws_fail and retries on DIRECT.
        let mut p2 = Policy::new(now);
        p2.choose(now, [200, 50, 300]);
        let epoch = p2.epoch;
        assert!(Route::ws_probe_response_in(
            &mut p2,
            epoch,
            TOKYO,
            http::StatusCode::OK,
            &empty,
            false,
            now,
        ));
        assert_eq!(p2.selected, DIRECT);
        assert_eq!(p2.ws_fail_streak[TOKYO], 1);

        // 401 auth error never penalizes proxy route or triggers fallback retry.
        let mut p3 = Policy::new(now);
        p3.choose(now, [200, 50, 300]);
        let epoch = p3.epoch;
        assert!(!Route::ws_probe_response_in(
            &mut p3,
            epoch,
            TOKYO,
            http::StatusCode::UNAUTHORIZED,
            &empty,
            false,
            now,
        ));
        assert_eq!(p3.selected, TOKYO);
        assert_eq!(p3.ws_fail_streak[TOKYO], 0);
        assert!(!p3.is_route_degraded(TOKYO, now));

        // Direct 403 does not penalize DIRECT or request retry.
        let mut p4 = Policy::new(now);
        p4.choose(now, [50, 200, 300]);
        assert_eq!(p4.selected, DIRECT);
        let epoch = p4.epoch;
        assert!(!Route::ws_probe_response_in(
            &mut p4,
            epoch,
            DIRECT,
            http::StatusCode::FORBIDDEN,
            &empty,
            false,
            now,
        ));
        assert_eq!(p4.selected, DIRECT);
        assert!(!p4.is_route_degraded(DIRECT, now));
    }

    #[test]
    fn retry_after_delay_applies_only_when_no_healthy_alternate_exists() {
        let now = Instant::now();

        // With a healthy alternate (DIRECT), 429 Retry-After on TOKYO switches immediately: no delay.
        let mut p = Policy::new(now);
        p.choose(now, [200, 50, 300]);
        assert_eq!(p.selected, TOKYO);
        p.observe_retry_after(p.epoch, TOKYO, Duration::from_secs(180), now);
        assert_eq!(p.selected, DIRECT);
        assert_eq!(p.retry_after_delay(now), None);

        // With no healthy alternate (cold start on DIRECT), 429 Retry-After returns remaining delay.
        let mut cold = Policy::new(now);
        assert_eq!(cold.selected, DIRECT);
        cold.observe_retry_after(cold.epoch, DIRECT, Duration::from_secs(180), now);
        assert_eq!(cold.selected, DIRECT);
        assert_eq!(
            cold.retry_after_delay(now + Duration::from_secs(30)),
            Some(Duration::from_secs(150))
        );
        assert_eq!(cold.retry_after_delay(now + Duration::from_secs(181)), None);

        // Retry-After is capped at MAX_RETRY_AFTER (300s).
        let mut capped = Policy::new(now);
        capped.observe_retry_after(capped.epoch, DIRECT, Duration::from_secs(3600), now);
        assert_eq!(
            capped.retry_after_delay(now),
            Some(Duration::from_secs(300))
        );

        // Ordinary ws_fail without Retry-After never returns retry_after_delay.
        let mut plain = Policy::new(now);
        plain.observe_ws_fail(plain.epoch, DIRECT, now);
        assert_eq!(plain.retry_after_delay(now), None);
    }

    #[tokio::test]
    async fn wait_backoff_wakes_immediately_when_probe_selects_healthy_alternate() {
        let now = Instant::now();
        let state = std::sync::Arc::new(Mutex::new(Policy::new(now)));
        let probe_id = {
            let mut p = state.lock().unwrap();
            let epoch = p.epoch;
            p.observe_retry_after(epoch, DIRECT, Duration::from_secs(180), now);
            assert!(p.retry_after_delay(now).is_some());
            p.probe_id
        };

        let bg = std::sync::Arc::clone(&state);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            let mut p = bg.lock().unwrap();
            p.finish_probe_outcomes(
                probe_id,
                Instant::now(),
                [
                    ProbeOutcome::Failed,
                    ProbeOutcome::Ok(50),
                    ProbeOutcome::Ok(300),
                ],
            );
        });

        let started = Instant::now();
        wait_backoff_with(&state, &ROUTE_WAKE, Duration::ZERO, false).await;
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "expected early wakeup on healthy alternate, took {:?}",
            started.elapsed()
        );
        assert_eq!(state.lock().unwrap().selected, TOKYO);

        // Network path switch also clears Retry-After and wakes wait_backoff immediately.
        let now2 = Instant::now();
        {
            let mut p = state.lock().unwrap();
            p.update_path(Some("192.0.2.1".parse().unwrap()), now2);
            let epoch = p.epoch;
            p.observe_retry_after(epoch, DIRECT, Duration::from_secs(180), now2);
            assert!(p.retry_after_delay(now2).is_some());
        }
        let bg2 = std::sync::Arc::clone(&state);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            let mut p = bg2.lock().unwrap();
            p.update_path(Some("192.0.2.2".parse().unwrap()), Instant::now());
        });

        let started2 = Instant::now();
        wait_backoff_with(&state, &ROUTE_WAKE, Duration::ZERO, false).await;
        assert!(
            started2.elapsed() < Duration::from_millis(200),
            "expected early wakeup on path change, took {:?}",
            started2.elapsed()
        );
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
