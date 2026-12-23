use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult, ServerClockCalibration};
use serde::Deserialize;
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
    format!("{}/api/time", base_url.trim_end_matches('/'))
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
mod tests {
    use super::*;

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
    fn server_time_url_strips_trailing_slash() {
        assert_eq!(
            server_time_url("https://app.lody.ai/"),
            "https://app.lody.ai/api/time"
        );
        assert_eq!(
            server_time_url("https://app.lody.ai"),
            "https://app.lody.ai/api/time"
        );
    }
}
