use lody_ports::{
    BackendNetworkPolicy, ClockPort, PortError, PortErrorKind, PortResult, ServerClockCalibration,
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const TIME_SYNC_TIMEOUT: Duration = Duration::from_secs(5);
const STEADY_RESYNC_INTERVAL: Duration = Duration::from_secs(30 * 60);
const INITIAL_RETRY_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerTimeResponse {
    server_time: u64,
}

/// Builds the `/api/time` URL from a base server URL.
pub fn server_time_url(base_url: &str) -> String {
    crate::convex_client::build_convex_rpc_url(base_url, "time")
}

/// A clock sample must come from the configured Worker, never a redirect target.
pub(crate) fn clock_http_client(network: &BackendNetworkPolicy) -> PortResult<reqwest::Client> {
    crate::convex_client::build_async_http_client_with_redirect(
        network,
        Some(TIME_SYNC_TIMEOUT),
        false,
    )
}

// Only the ordinary and paired probes support legacy self-hosted responses.
// A present but invalid canonical field must not fall through to another timestamp.
fn probe_timestamp(body: &Value) -> Option<u64> {
    body.get("serverTime")
        .or_else(|| body.get("serverTimeMs"))
        .or_else(|| body.get("now"))
        .or_else(|| body.get("timestamp"))
        .and_then(Value::as_u64)
        .filter(|ms| *ms > 0)
}

pub(crate) async fn probe_server_time_ms(http: &reqwest::Client, base_url: &str) -> Option<u64> {
    // Bound the entire probe without extending a shorter machine client timeout.
    tokio::time::timeout(TIME_SYNC_TIMEOUT, async {
        let resp = http.get(server_time_url(base_url)).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        probe_timestamp(&resp.json().await.ok()?)
    })
    .await
    .ok()
    .flatten()
}

/// Fetches the server timestamp from `GET {base_url}/api/time`.
pub async fn fetch_server_time_ms(http: &reqwest::Client, base_url: &str) -> PortResult<u64> {
    let url = server_time_url(base_url);
    let resp = http
        .get(&url)
        .timeout(TIME_SYNC_TIMEOUT)
        .send()
        .await
        .map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("server time fetch failed: {err}"),
            )
        })?;
    if !resp.status().is_success() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("server time sync failed: HTTP {}", resp.status()),
        ));
    }
    let parsed: ServerTimeResponse = resp.json().await.map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("invalid /api/time response: {err}"),
        )
    })?;
    Ok(parsed.server_time)
}

/// Runs one round-trip clock calibration sample against `GET {base_url}/api/time` and
/// updates `calibration`. Failed or discontinuous samples preserve the previous offset.
pub async fn sync_server_clock_once(
    http: &reqwest::Client,
    base_url: &str,
    clock: &dyn ClockPort,
    calibration: &ServerClockCalibration,
) -> PortResult<i64> {
    let local_before = clock.now_raw_epoch_ms();
    let mono_before = clock.now_monotonic_ms();
    let server_time = fetch_server_time_ms(http, base_url).await?;
    let local_after = clock.now_raw_epoch_ms();
    let elapsed_ms = clock.now_monotonic_ms().elapsed_since(mono_before);
    calibration
        .apply_sample(local_before, local_after, elapsed_ms, server_time)
        .map_err(|msg| PortError::new(PortErrorKind::Unavailable, msg))
}

/// Spawns a non-blocking background task that calibrates `calibration` on startup and
/// re-syncs periodically until `cancel` fires.
pub fn spawn_server_clock_sync(
    handle: &tokio::runtime::Handle,
    http: reqwest::Client,
    base_url: String,
    clock: Arc<dyn ClockPort>,
    calibration: Arc<ServerClockCalibration>,
    cancel: CancellationToken,
) {
    handle.spawn(async move {
        loop {
            match sync_server_clock_once(&http, &base_url, clock.as_ref(), &calibration).await {
                Ok(offset_ms) => {
                    lody_telemetry::tracing::debug!(offset_ms, "server clock calibrated");
                }
                Err(err) => {
                    lody_telemetry::tracing::debug!(
                        error = %err,
                        "server clock sync attempt failed; retaining previous calibration"
                    );
                }
            }
            let wait = if calibration.is_synced() {
                STEADY_RESYNC_INTERVAL
            } else {
                INITIAL_RETRY_INTERVAL
            };
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = tokio::time::sleep(wait) => {}
            }
        }
    });
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn midpoint_calibration_adjusts_positive_negative_and_rejects_discontinuity() {
        let cal = ServerClockCalibration::new();
        assert!(!cal.is_synced());
        assert_eq!(cal.offset_ms(), 0);
        assert_eq!(cal.adjust_epoch_ms(10_000), 10_000);

        // Local clock is 5_000ms behind server (RTT = 100ms, midpoint = 10_050).
        let offset = cal
            .apply_sample(10_000, 10_100, 100, 15_050)
            .expect("apply positive offset");
        assert_eq!(offset, 5_000);
        assert!(cal.is_synced());
        assert_eq!(cal.adjust_epoch_ms(20_000), 25_000);

        // Wall-clock discontinuity (> 1000ms delta vs monotonic elapsed) is rejected and
        // preserves the prior calibration!
        assert!(cal.apply_sample(20_000, 25_000, 50, 30_000).is_err());
        assert_eq!(cal.offset_ms(), 5_000);

        // Local clock is 3_000ms ahead of server -> negative offset.
        let neg = cal
            .apply_sample(20_000, 20_040, 40, 17_020)
            .expect("apply negative offset");
        assert_eq!(neg, -3_000);
        assert_eq!(cal.adjust_epoch_ms(20_000), 17_000);
        assert_eq!(cal.adjust_epoch_ms(1_000), 0);
    }

    #[test]
    fn worker_time_preserves_port_and_path_prefix_without_doubling_api() {
        for base in [
            "https://self.example:8443/sub/",
            "https://self.example:8443/sub/api/",
        ] {
            assert_eq!(
                server_time_url(base),
                "https://self.example:8443/sub/api/time"
            );
        }
        assert_eq!(
            server_time_url("https://[::1]:37183/"),
            "https://[::1]:37183/api/time"
        );
    }

    #[test]
    fn clock_probes_prefer_worker_time_and_preserve_legacy_integer_fields() {
        for key in ["serverTime", "serverTimeMs", "now", "timestamp"] {
            assert_eq!(probe_timestamp(&json!({ (key): 123 })), Some(123));
        }
        assert_eq!(
            probe_timestamp(&json!({"now": 123, "timestamp": 123, "serverTimeMs": 123})),
            Some(123)
        );
        assert_eq!(
            probe_timestamp(&json!({"serverTime": 123, "serverTimeMs": 999})),
            Some(123)
        );
        assert_eq!(probe_timestamp(&json!({"time": 123})), None);
        for bad in [json!(null), json!("123"), json!(0), json!(-1), json!(1.5)] {
            assert_eq!(
                probe_timestamp(&json!({"serverTime": bad, "now": 123})),
                None
            );
        }
    }

    #[tokio::test]
    async fn spawn_server_clock_sync_calibrates_from_fake_api_time_endpoint() {
        use axum::{Json, Router, routing::get};
        use lody_ports::VirtualClock;
        use tokio::net::TcpListener;

        let local_now = 1_760_000_000_000_u64;
        let server_now = local_now + 45_000;
        let served = Arc::new(tokio::sync::Notify::new());
        let served_route = Arc::clone(&served);
        let app = Router::new().route(
            "/api/time",
            get(move || {
                let served_route = Arc::clone(&served_route);
                async move {
                    served_route.notify_one();
                    Json(json!({ "serverTime": server_now }))
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local_addr");
        let server = tokio::spawn(async move {
            drop(axum::serve(listener, app).await);
        });

        let cal = Arc::new(ServerClockCalibration::new());
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(local_now));
        let cancel = CancellationToken::new();
        let client = clock_http_client(&BackendNetworkPolicy::default()).unwrap();
        let base_url = format!("http://{addr}");

        let offset = sync_server_clock_once(&client, &base_url, clock.as_ref(), &cal)
            .await
            .expect("sync from fake /api/time");
        served.notified().await;
        assert_eq!(offset, 45_000);
        assert!(cal.is_synced());
        assert_eq!(cal.adjust_epoch_ms(local_now), server_now);

        // Also verify spawn_server_clock_sync runs the initial sync and stops cleanly on cancel.
        let cal2 = Arc::new(ServerClockCalibration::new());
        spawn_server_clock_sync(
            &tokio::runtime::Handle::current(),
            client,
            base_url,
            clock,
            Arc::clone(&cal2),
            cancel.clone(),
        );
        served.notified().await;
        while !cal2.is_synced() {
            tokio::task::yield_now().await;
        }
        assert_eq!(cal2.offset_ms(), 45_000);
        cancel.cancel();
        server.abort();
    }
}
