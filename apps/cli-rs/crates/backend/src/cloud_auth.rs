use crate::cloud_config::{CloudEnvConfig, CloudSessionConfig, read_cloud_credentials};
use crate::control_backend::discover_server_profile_blocking;
use crate::convex_client::{
    ConvexEnvelope, build_blocking_http_client, build_convex_rpc_url,
    classify_convex_envelope_error, classify_non_success_convex_response,
};
use crate::e2ee_machine_controller::store::atomic_write_private_file;
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use lody_core::profile::{load_server_profile, save_server_profile};
use lody_core::{ServerProfile, normalize_server_origin};
use lody_ports::{
    BackendNetworkPolicy, CANONICAL_LODY_CLOUD_ORIGIN, ClockPort, ErrorCode, PortError,
    PortErrorKind, PortResult,
};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub const MACHINE_PAIRING_TOKEN_PREFIX: &str = "lody_pair_";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudAuthEndpoints {
    pub site_url: String,
    pub convex_url: String,
    pub network: BackendNetworkPolicy,
    pub effective_data_dir: PathBuf,
    pub has_isolated_backend_profile: bool,
    pub server_profile: Option<ServerProfile>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedUser {
    pub id: String,
    pub email: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidateCliTokenOutcome {
    Valid {
        user_id: String,
        user: ValidatedUser,
    },
    Invalid {
        reason: String,
    },
    Unreachable {
        error_code: ErrorCode,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StandaloneAuthOutcome {
    pub auth_method: &'static str,
    pub user_id: String,
    pub email: Option<String>,
    pub name: Option<String>,
    pub machine_id: String,
    pub machine_name: String,
    pub effective_data_dir: PathBuf,
    pub server_profile: Option<ServerProfile>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DaemonStartAuthPreflight {
    Proceed {
        has_credentials: bool,
        user_id: Option<String>,
    },
    DegradedUnreachable {
        error_code: ErrorCode,
        message: String,
    },
    Rejected {
        reason: &'static str,
        error_code: ErrorCode,
        message: String,
    },
}

#[derive(Debug, Deserialize)]
struct PairingExchangeResponse {
    #[serde(rename = "apiKey")]
    api_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateTokenUserRaw {
    id: Option<String>,
    email: Option<String>,
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateTokenValueRaw {
    valid: Option<bool>,
    reason: Option<String>,
    error: Option<String>,
    user_id: Option<String>,
    user: Option<ValidateTokenUserRaw>,
}

pub fn is_machine_pairing_credential(credential: &str) -> bool {
    credential.trim().starts_with(MACHINE_PAIRING_TOKEN_PREFIX)
}

pub(crate) fn derive_convex_site_url(convex_url: &str) -> String {
    let trimmed = convex_url.trim().trim_end_matches('/');
    if let Ok(mut parsed) = reqwest::Url::parse(trimmed) {
        if let Some(host) = parsed.host_str().map(str::to_owned)
            && let Some(stem) = host.strip_suffix(".convex.cloud")
            && parsed
                .set_host(Some(&format!("{stem}.convex.site")))
                .is_ok()
        {
            parsed.set_path("");
            parsed.set_query(None);
            parsed.set_fragment(None);
            return parsed.to_string().trim_end_matches('/').to_string();
        }
        return trimmed.to_string();
    }
    trimmed.to_string()
}

fn non_empty_trimmed(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn sanitize_secret(raw: &str, secret: &str) -> String {
    if secret.is_empty() {
        raw.to_string()
    } else {
        raw.replace(secret, "[redacted]")
    }
}

fn format_utc_rfc3339_ms(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1_000) as i64;
    let millis = epoch_ms % 1_000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant civil-from-days algorithm (UTC).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub(crate) fn parse_rfc3339_epoch_ms(raw: &str) -> Option<u64> {
    let s = raw.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 20 || bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let sep = *bytes.get(10)?;
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    if bytes.get(13) != Some(&b':') || bytes.get(16) != Some(&b':') {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: u32 = s.get(11..13)?.parse().ok()?;
    let minute: u32 = s.get(14..16)?.parse().ok()?;
    let second: u32 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let mut rest = s.get(19..)?;
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if digits_len == 0 {
            return None;
        }
        let frac = &after_dot[..digits_len];
        let mut scale = 100i64;
        for b in frac.bytes().take(3) {
            millis += i64::from(b - b'0') * scale;
            scale /= 10;
        }
        rest = &after_dot[digits_len..];
    }
    let offset_secs: i64 = if rest == "Z" || rest == "z" {
        0
    } else if rest.len() == 6
        && (rest.starts_with('+') || rest.starts_with('-'))
        && rest.as_bytes()[3] == b':'
    {
        let sign = if rest.starts_with('+') { 1i64 } else { -1i64 };
        let oh: i64 = rest.get(1..3)?.parse().ok()?;
        let om: i64 = rest.get(4..6)?.parse().ok()?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3_600 + om * 60)
    } else {
        return None;
    };
    // Howard Hinnant days-from-civil algorithm (UTC).
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let total_secs = days
        .checked_mul(86_400)?
        .checked_add(i64::from(hour) * 3_600 + i64::from(minute) * 60 + i64::from(second))?
        .checked_sub(offset_secs)?;
    let epoch_ms = total_secs.checked_mul(1_000)?.checked_add(millis)?;
    u64::try_from(epoch_ms).ok()
}

/// Resolves standalone login / pairing / auth-preflight endpoints while preserving server-profile
/// scoping and proxy/CA settings.
pub fn resolve_cloud_auth_endpoints(
    host_data_dir: &Path,
    env: &CloudEnvConfig,
    explicit_server: Option<&str>,
    discovery_network: BackendNetworkPolicy,
    persisted_network: BackendNetworkPolicy,
) -> PortResult<CloudAuthEndpoints> {
    if let Some(raw_server) = non_empty_trimmed(explicit_server) {
        let mut profile = discover_server_profile_blocking(&raw_server, discovery_network.clone())?;
        profile.network = persisted_network;
        save_server_profile(host_data_dir, &profile)?;
        let effective_data_dir = profile.scoped_data_dir(host_data_dir);
        let has_isolated_backend_profile = !profile.server_id.is_official_cloud();
        let convex_url = normalize_server_origin(&profile.discovery.control_api_url)
            .unwrap_or_else(|_| profile.discovery.control_api_url.clone());
        let site_url = profile
            .discovery
            .site_origin
            .clone()
            .unwrap_or_else(|| profile.discovery.auth_issuer_url.clone());
        let mut network = discovery_network;
        if network.connect_timeout_ms.is_none() {
            network.connect_timeout_ms = Some(10_000);
        }
        return Ok(CloudAuthEndpoints {
            site_url: site_url.trim_end_matches('/').to_string(),
            convex_url: profile
                .discovery
                .control_api_url
                .trim_end_matches('/')
                .to_string(),
            network: if convex_url.is_empty() {
                profile.network.clone()
            } else {
                network
            },
            effective_data_dir,
            has_isolated_backend_profile,
            server_profile: Some(profile),
        });
    }

    if let Some(mut profile) = load_server_profile(host_data_dir)? {
        if profile.server_id.is_official_cloud() && !env.is_cloud_platform {
            return Err(PortError::capability_unavailable(
                "cloud authentication requires cloud composition (`LODY_PLATFORM=cloud`) or explicit `--server <url>`",
            ));
        }
        CloudSessionConfig::check_profile_env_conflicts(&profile, env)?;
        let effective_data_dir = profile.scoped_data_dir(host_data_dir);
        let has_isolated_backend_profile = !profile.server_id.is_official_cloud();
        let mut network = profile.network.clone();
        if network.https_proxy.as_deref().is_none_or(str::is_empty) {
            network.https_proxy = env.https_proxy.clone();
        }
        for entry in &env.no_proxy {
            if !network.no_proxy.contains(entry) {
                network.no_proxy.push(entry.clone());
            }
        }
        if network.custom_ca_bundle_path.is_none() {
            network.custom_ca_bundle_path = persisted_network.custom_ca_bundle_path;
        }
        if network.connect_timeout_ms.is_none() {
            network.connect_timeout_ms = Some(10_000);
        }
        profile.network = network.clone();
        let site_url = profile
            .discovery
            .site_origin
            .clone()
            .unwrap_or_else(|| profile.discovery.auth_issuer_url.clone());
        return Ok(CloudAuthEndpoints {
            site_url: site_url.trim_end_matches('/').to_string(),
            convex_url: profile
                .discovery
                .control_api_url
                .trim_end_matches('/')
                .to_string(),
            network,
            effective_data_dir,
            has_isolated_backend_profile,
            server_profile: Some(profile),
        });
    }

    if !env.is_cloud_platform {
        return Err(PortError::capability_unavailable(
            "cloud authentication requires cloud composition (`LODY_PLATFORM=cloud`) or explicit `--server <url>`",
        ));
    }
    let auth_url = non_empty_trimmed(env.auth_url.as_deref());
    let auth_site_url = non_empty_trimmed(env.auth_site_url.as_deref());
    let server_url = non_empty_trimmed(env.server_url.as_deref());
    let fallback = CANONICAL_LODY_CLOUD_ORIGIN.to_string();
    let convex_url = auth_url
        .clone()
        .or_else(|| auth_site_url.clone())
        .or_else(|| server_url.clone())
        .unwrap_or_else(|| fallback.clone());
    let site_url = auth_site_url.unwrap_or_else(|| derive_convex_site_url(&convex_url));
    let mut network = discovery_network;
    if network.https_proxy.as_deref().is_none_or(str::is_empty) {
        network.https_proxy = env.https_proxy.clone();
    }
    if network.connect_timeout_ms.is_none() {
        network.connect_timeout_ms = Some(10_000);
    }
    Ok(CloudAuthEndpoints {
        site_url: site_url.trim_end_matches('/').to_string(),
        convex_url: convex_url.trim_end_matches('/').to_string(),
        network,
        effective_data_dir: host_data_dir.to_path_buf(),
        has_isolated_backend_profile: false,
        server_profile: None,
    })
}

pub fn validate_cli_token_blocking(
    endpoints: &CloudAuthEndpoints,
    token: &str,
) -> ValidateCliTokenOutcome {
    validate_cli_token_blocking_with_timeout(endpoints, token, None)
}

pub fn validate_cli_token_blocking_with_timeout(
    endpoints: &CloudAuthEndpoints,
    token: &str,
    request_timeout: Option<std::time::Duration>,
) -> ValidateCliTokenOutcome {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return ValidateCliTokenOutcome::Invalid {
            reason: "empty token".to_string(),
        };
    }
    let client = match build_blocking_http_client(&endpoints.network) {
        Ok(c) => c,
        Err(err) => {
            return ValidateCliTokenOutcome::Unreachable {
                error_code: err.code,
                reason: sanitize_secret(&err.message, trimmed),
            };
        }
    };
    // Match TS `validateExistingToken` (`apps/cli/src/lib/auth.ts`): query `{siteUrl}/api/query`
    // with `{ path, args }` (no `"format": "json"`). On self-hosted profiles where `site_url`
    // equals `controlApiUrl`, decode either top-level `{ valid, user, userId }` or a Convex
    // `{ status, value }` envelope seamlessly.
    let url = build_convex_rpc_url(&endpoints.site_url, "query");
    let mut req = client.post(&url).json(&json!({
        "path": "deviceAuth:validateCliToken",
        "args": { "token": trimmed },
    }));
    if let Some(timeout) = request_timeout {
        req = req.timeout(timeout);
    }
    let resp = match req.send() {
        Ok(r) => r,
        Err(err) => {
            let classified = classify_transport_error("validate CLI token request failed", err);
            return ValidateCliTokenOutcome::Unreachable {
                error_code: classified.code,
                reason: sanitize_secret(&classified.message, trimmed),
            };
        }
    };

    if !resp.status().is_success() {
        let status = resp.status();
        let retry_after = parse_retry_after_ms(resp.headers());
        let body = sanitize_secret(&resp.text().unwrap_or_default(), trimmed);
        let classified = classify_non_success_convex_response(
            "deviceAuth:validateCliToken",
            status,
            &body,
            retry_after,
        );
        if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
            || classified.kind == PortErrorKind::Unauthorized
            || classified.kind == PortErrorKind::Forbidden
        {
            return ValidateCliTokenOutcome::Invalid {
                reason: classified.message,
            };
        }
        return ValidateCliTokenOutcome::Unreachable {
            error_code: classified.code,
            reason: classified.message,
        };
    }

    let raw_json: Value = match resp.json() {
        Ok(v) => v,
        Err(err) => {
            return ValidateCliTokenOutcome::Unreachable {
                error_code: ErrorCode::UpstreamUnavailable,
                reason: format!("invalid token validation response: {err}"),
            };
        }
    };
    let val = if raw_json.get("valid").is_some() {
        raw_json
    } else if raw_json.get("status").and_then(Value::as_str).is_some() {
        let env: ConvexEnvelope = match serde_json::from_value(raw_json) {
            Ok(v) => v,
            Err(err) => {
                return ValidateCliTokenOutcome::Unreachable {
                    error_code: ErrorCode::UpstreamUnavailable,
                    reason: format!("invalid token validation envelope: {err}"),
                };
            }
        };
        if env.status != "success" {
            let classified = classify_convex_envelope_error(
                "deviceAuth:validateCliToken",
                None,
                None,
                &env,
                ErrorCode::UpstreamUnavailable,
            );
            let msg = sanitize_secret(&classified.message, trimmed);
            if classified.kind == PortErrorKind::Unauthorized
                || classified.kind == PortErrorKind::Forbidden
            {
                return ValidateCliTokenOutcome::Invalid { reason: msg };
            }
            return ValidateCliTokenOutcome::Unreachable {
                error_code: classified.code,
                reason: msg,
            };
        }
        let Some(val) = env.value else {
            return ValidateCliTokenOutcome::Invalid {
                reason: "missing token validation payload".to_string(),
            };
        };
        val
    } else {
        return ValidateCliTokenOutcome::Unreachable {
            error_code: ErrorCode::UpstreamUnavailable,
            reason: "malformed validateCliToken payload: missing valid/status field".to_string(),
        };
    };

    let parsed: ValidateTokenValueRaw = match serde_json::from_value(val) {
        Ok(v) => v,
        Err(err) => {
            return ValidateCliTokenOutcome::Unreachable {
                error_code: ErrorCode::UpstreamUnavailable,
                reason: format!("malformed validateCliToken payload: {err}"),
            };
        }
    };

    if parsed.valid != Some(true) {
        let reason = non_empty_trimmed(parsed.reason.as_deref())
            .or_else(|| non_empty_trimmed(parsed.error.as_deref()))
            .unwrap_or_else(|| "token rejected by backend".to_string());
        return ValidateCliTokenOutcome::Invalid {
            reason: sanitize_secret(&reason, trimmed),
        };
    }

    let user_raw = parsed.user;
    let resolved_user_id = non_empty_trimmed(parsed.user_id.as_deref())
        .or_else(|| non_empty_trimmed(user_raw.as_ref().and_then(|u| u.id.as_deref())));
    let Some(user_id) = resolved_user_id else {
        return ValidateCliTokenOutcome::Unreachable {
            error_code: ErrorCode::UpstreamUnavailable,
            reason: "validateCliToken returned valid=true without userId".to_string(),
        };
    };
    let user_obj_id = non_empty_trimmed(user_raw.as_ref().and_then(|u| u.id.as_deref()))
        .unwrap_or_else(|| user_id.clone());
    ValidateCliTokenOutcome::Valid {
        user: ValidatedUser {
            id: user_obj_id,
            email: non_empty_trimmed(user_raw.as_ref().and_then(|u| u.email.as_deref())),
            name: non_empty_trimmed(user_raw.as_ref().and_then(|u| u.name.as_deref())),
        },
        user_id,
    }
}

pub fn exchange_machine_pairing_token_blocking(
    endpoints: &CloudAuthEndpoints,
    pairing_token: &str,
    machine_id: &str,
    machine_name: &str,
) -> PortResult<String> {
    let trimmed = pairing_token.trim();
    if trimmed.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing machine pairing token",
        ));
    }
    let client = build_blocking_http_client(&endpoints.network)?;
    let url = format!("{}/api/cli/machine-pairing/exchange", endpoints.site_url);
    let resp = client
        .post(&url)
        .json(&json!({
            "token": trimmed,
            "machineId": machine_id,
            "machineName": machine_name,
        }))
        .send()
        .map_err(|err| {
            let mut classified =
                classify_transport_error("machine pairing exchange request failed", err);
            classified.message = sanitize_secret(&classified.message, trimmed);
            classified
        })?;

    if !resp.status().is_success() {
        let status = resp.status();
        let retry_after = parse_retry_after_ms(resp.headers());
        let body = sanitize_secret(&resp.text().unwrap_or_default(), trimmed);
        if matches!(
            status,
            StatusCode::BAD_REQUEST
                | StatusCode::UNAUTHORIZED
                | StatusCode::FORBIDDEN
                | StatusCode::NOT_FOUND
                | StatusCode::GONE
        ) {
            let detail = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| {
                    v.get("error")
                        .or_else(|| v.get("message"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                })
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("machine pairing exchange rejected (HTTP {status})"));
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                sanitize_secret(&detail, trimmed),
            ));
        }
        return Err(classify_http_status_error(
            "machine pairing exchange",
            status,
            &body,
            retry_after,
        ));
    }

    let body = resp.text().unwrap_or_default();
    let parsed: PairingExchangeResponse = serde_json::from_str(&body).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("invalid machine pairing response from server: {err}"),
        )
    })?;
    let api_key = parsed.api_key.trim().to_string();
    if api_key.is_empty() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "machine pairing exchange returned empty apiKey",
        ));
    }
    Ok(api_key)
}

pub fn write_credentials_v3(
    effective_data_dir: &Path,
    server_profile: Option<&ServerProfile>,
    token: &str,
    user: &ValidatedUser,
    machine_id: &str,
    machine_name: &str,
    clock: &dyn ClockPort,
) -> PortResult<PathBuf> {
    let created_at = format_utc_rfc3339_ms(clock.now_epoch_ms().as_u64());
    let mut payload = json!({
        "version": 3,
        "token": token,
        "user": {
            "id": user.id,
            "email": user.email,
            "name": user.name,
        },
        "machine": {
            "machineName": machine_name,
            "machineId": machine_id,
        },
        "createdAt": created_at,
    });
    if let Some(profile) = server_profile
        && !profile.server_id.is_official_cloud()
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert(
            "server".to_string(),
            json!({
                "serverId": profile.server_id.0,
                "origin": profile.server_origin,
            }),
        );
    }
    let encoded = serde_json::to_vec_pretty(&payload).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("encode credentials: {e}"),
            e,
        )
    })?;
    let creds_path = effective_data_dir.join("credentials.json");
    atomic_write_private_file(&creds_path, &encoded)?;
    Ok(creds_path)
}

pub fn login_with_credential_blocking(
    endpoints: &CloudAuthEndpoints,
    credential: &str,
    machine_id: &str,
    machine_name: &str,
    clock: &dyn ClockPort,
) -> PortResult<StandaloneAuthOutcome> {
    let trimmed = credential.trim();
    if trimmed.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing credential for --auth",
        ));
    }
    let auth_method = if is_machine_pairing_credential(trimmed) {
        "machine_pairing"
    } else {
        "api_key"
    };
    let api_key = if is_machine_pairing_credential(trimmed) {
        exchange_machine_pairing_token_blocking(endpoints, trimmed, machine_id, machine_name)?
    } else {
        trimmed.to_string()
    };

    match validate_cli_token_blocking(endpoints, &api_key) {
        ValidateCliTokenOutcome::Valid { user_id, user } => {
            write_credentials_v3(
                &endpoints.effective_data_dir,
                endpoints.server_profile.as_ref(),
                &api_key,
                &user,
                machine_id,
                machine_name,
                clock,
            )?;
            Ok(StandaloneAuthOutcome {
                auth_method,
                user_id,
                email: user.email,
                name: user.name,
                machine_id: machine_id.to_string(),
                machine_name: machine_name.to_string(),
                effective_data_dir: endpoints.effective_data_dir.clone(),
                server_profile: endpoints.server_profile.clone(),
            })
        }
        ValidateCliTokenOutcome::Invalid { reason } => Err(PortError::new(
            PortErrorKind::Unauthorized,
            format!("CLI credential rejected: {reason}"),
        )),
        ValidateCliTokenOutcome::Unreachable { error_code, reason } => Err(PortError::with_code(
            error_code,
            format!("cannot reach Lody backend to verify credential: {reason}"),
        )),
    }
}

pub fn check_daemon_start_auth_preflight(
    endpoints: &CloudAuthEndpoints,
) -> DaemonStartAuthPreflight {
    const PREFLIGHT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
    let Some(creds) = read_cloud_credentials(&endpoints.effective_data_dir) else {
        return DaemonStartAuthPreflight::Proceed {
            has_credentials: false,
            user_id: None,
        };
    };
    let mut preflight_endpoints = endpoints.clone();
    preflight_endpoints.network.connect_timeout_ms = Some(
        preflight_endpoints
            .network
            .connect_timeout_ms
            .unwrap_or(3_000)
            .min(3_000),
    );
    match validate_cli_token_blocking_with_timeout(
        &preflight_endpoints,
        &creds.token,
        Some(PREFLIGHT_TIMEOUT),
    ) {
        ValidateCliTokenOutcome::Valid { user_id, .. } => DaemonStartAuthPreflight::Proceed {
            has_credentials: true,
            user_id: Some(user_id),
        },
        ValidateCliTokenOutcome::Invalid { reason } => DaemonStartAuthPreflight::Rejected {
            reason: "credentials_rejected",
            error_code: ErrorCode::Unauthorized,
            message: format!(
                "Stored cloud credentials were rejected ({reason}). Re-authorize this machine with `lody login --auth-stdin` or `lody daemon start --auth-stdin`."
            ),
        },
        ValidateCliTokenOutcome::Unreachable { error_code, reason } => {
            DaemonStartAuthPreflight::DegradedUnreachable {
                error_code,
                message: format!(
                    "Cannot reach Lody backend to verify authentication ({reason}); continuing cold start in degraded/offline mode while keeping stored credentials intact."
                ),
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogoutOutcome {
    pub removed_credentials: bool,
    pub removed_server_profile: bool,
    pub user_email: Option<String>,
}

impl LogoutOutcome {
    pub fn removed(&self) -> bool {
        self.removed_credentials || self.removed_server_profile
    }
}

/// Clears saved CLI authentication (`credentials.json` and `server-profile.json`) while
/// preserving `machine-id` (re-persisting it from `credentials.json` before deletion, matching
/// TS `AuthClient.logout`), `workspace-catalog.json`, local session state, and any running daemon.
pub fn logout_credentials(
    base_data_dir: &Path,
    effective_data_dir: &Path,
) -> PortResult<LogoutOutcome> {
    let mut candidate_dirs: Vec<PathBuf> = Vec::new();
    for dir in [
        effective_data_dir.to_path_buf(),
        base_data_dir.to_path_buf(),
    ] {
        if !candidate_dirs.contains(&dir) {
            candidate_dirs.push(dir);
        }
    }
    if let Ok(Some(profile)) = load_server_profile(base_data_dir) {
        let scoped = profile.scoped_data_dir(base_data_dir);
        if !candidate_dirs.contains(&scoped) {
            candidate_dirs.push(scoped);
        }
    }

    let mut removed_credentials = false;
    let mut user_email: Option<String> = None;

    for dir in candidate_dirs {
        let creds_path = dir.join("credentials.json");
        if !creds_path.exists() {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(&creds_path)
            && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
        {
            if let Some(machine_id) = parsed
                .pointer("/machine/machineId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                let machine_id_path = dir.join("machine-id");
                atomic_write_private_file(&machine_id_path, machine_id.as_bytes())?;
            }
            if user_email.is_none() {
                user_email = parsed
                    .pointer("/user/email")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|email| !email.is_empty())
                    .map(ToOwned::to_owned);
            }
        }
        std::fs::remove_file(&creds_path).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Unavailable,
                format!("failed to remove credentials file: {e}"),
                e,
            )
        })?;
        removed_credentials = true;
    }

    let removed_server_profile = lody_core::profile::clear_server_profile(base_data_dir)?;
    Ok(LogoutOutcome {
        removed_credentials,
        removed_server_profile,
        user_email,
    })
}

#[cfg(test)]
mod logout_tests {
    use super::*;
    use lody_core::BackendCapabilities;
    use lody_core::profile::{ServerId, WellKnownDiscoveryDoc};
    use lody_ports::AuthMethodDescriptor;

    #[test]
    fn logout_credentials_removes_tokens_and_profile_while_preserving_machine_id_and_catalog() {
        let tmp = tempfile::tempdir().unwrap();
        let base_dir = tmp.path();

        let profile = ServerProfile {
            server_id: ServerId("selfhosted-test".to_string()),
            server_origin: "https://lody.example.test".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-1".to_string(),
                control_api_url: "https://lody.example.test/api".to_string(),
                auth_issuer_url: "https://lody.example.test".to_string(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::BrowserTokenExchange],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        save_server_profile(base_dir, &profile).unwrap();
        let scoped_dir = profile.scoped_data_dir(base_dir);
        std::fs::create_dir_all(&scoped_dir).unwrap();

        let creds = json!({
            "version": 3,
            "token": "cli_secret_token",
            "user": { "id": "u_1", "email": "alice@example.test", "name": "Alice" },
            "machine": { "machineId": "m_keep_123", "machineName": "MacBook" },
        });
        std::fs::write(
            base_dir.join("credentials.json"),
            serde_json::to_vec(&creds).unwrap(),
        )
        .unwrap();
        std::fs::write(
            scoped_dir.join("credentials.json"),
            serde_json::to_vec(&creds).unwrap(),
        )
        .unwrap();
        std::fs::write(
            base_dir.join("workspace-catalog.json"),
            r#"{"version":1,"workspaces":[]}"#,
        )
        .unwrap();

        let outcome = logout_credentials(base_dir, &scoped_dir).unwrap();
        assert!(outcome.removed());
        assert!(outcome.removed_credentials);
        assert!(outcome.removed_server_profile);
        assert_eq!(outcome.user_email.as_deref(), Some("alice@example.test"));
        assert!(!base_dir.join("credentials.json").exists());
        assert!(!scoped_dir.join("credentials.json").exists());
        assert!(load_server_profile(base_dir).unwrap().is_none());
        assert_eq!(
            std::fs::read_to_string(base_dir.join("machine-id")).unwrap(),
            "m_keep_123"
        );
        assert_eq!(
            std::fs::read_to_string(scoped_dir.join("machine-id")).unwrap(),
            "m_keep_123"
        );
        assert!(base_dir.join("workspace-catalog.json").exists());

        // Second logout when already signed out succeeds cleanly with removed == false.
        let second = logout_credentials(base_dir, &scoped_dir).unwrap();
        assert!(!second.removed());
        assert!(!second.removed_credentials);
        assert!(!second.removed_server_profile);
    }
}
