//! Server profile resolution and persistence for `lody pair --offer`.
//!
//! Enforces strict anti-redirect precedence: an already-persisted `server-profile.json`
//! or an explicit server environment override (even when `InstallationPlatform::Local`
//! drops it) is never overridden by an offer and continues to reject foreign offers with
//! `Conflict: e2ee_pairing_conflict_create_new_command`.

#![forbid(unsafe_code)]

use lody_backend::{
    ServerProfile, discover_server_profile_blocking_no_redirect, is_loopback_http_url_str,
    load_server_profile, save_server_profile, validate_discovered_pairing_profile_transport,
    validate_offer_endpoints_against_profile, validate_pairing_origin_transport,
};
use lody_core::e2ee::machine_pairing::RemoteMachineCommandV2;
use lody_env::{HostEnv, InstallationPlatform};
use lody_ports::{BackendNetworkPolicy, PortError, PortErrorKind, PortResult};
use std::path::{Path, PathBuf};

const PAIR_CONFLICT_CODE: &str = "e2ee_pairing_conflict_create_new_command";
const PAIR_INVALID_CODE: &str = "e2ee_pairing_invalid_command";
const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 10_000;

/// Resolved server profile context for a single `lody pair --offer` invocation.
#[derive(Debug, Clone)]
pub struct ResolvedPairProfile {
    pub runtime_profile: ServerProfile,
    pub uses_profile_storage_scope: bool,
    pub profile_to_persist: Option<ServerProfile>,
}

impl ResolvedPairProfile {
    /// Returns the storage root directory corresponding to this resolved profile.
    pub fn effective_data_dir(&self, base_data_dir: &Path) -> PathBuf {
        if self.uses_profile_storage_scope {
            self.runtime_profile.scoped_data_dir(base_data_dir)
        } else {
            base_data_dir.to_path_buf()
        }
    }

    /// Returns `true` when this invocation uses an isolated non-official server profile scope.
    pub fn has_isolated_backend_profile(&self) -> bool {
        self.uses_profile_storage_scope && !self.runtime_profile.server_id.is_official_cloud()
    }
}

fn normalize_non_empty(value: Option<String>) -> Option<String> {
    value.and_then(|raw| {
        let trimmed = raw.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

fn has_existing_base_server_binding(base_data_dir: &Path) -> PortResult<bool> {
    let has_flat_credentials = base_data_dir
        .join("credentials.json")
        .try_exists()
        .map_err(|err| {
            PortError::from_source(
                PortErrorKind::Unavailable,
                "failed to inspect base credentials.json",
                err,
            )
        })?;
    if has_flat_credentials {
        return Ok(true);
    }
    Ok(!lody_entry::list_paired_workspaces(base_data_dir).is_empty())
}

fn merge_no_proxy_lists(primary: &[String], secondary: &[String]) -> Vec<String> {
    let mut merged = Vec::with_capacity(primary.len() + secondary.len());
    for item in primary.iter().chain(secondary.iter()) {
        for part in item.split(',') {
            let trimmed = part.trim();
            if trimmed.is_empty()
                || merged
                    .iter()
                    .any(|existing: &String| existing.eq_ignore_ascii_case(trimmed))
            {
                continue;
            }
            merged.push(trimmed.to_string());
        }
    }
    merged
}

fn build_pair_network_policies(host_env: &HostEnv) -> (BackendNetworkPolicy, BackendNetworkPolicy) {
    let mut discovery_network = crate::e2ee_wiring::build_network_policy(host_env);
    discovery_network.https_proxy = normalize_non_empty(discovery_network.https_proxy);
    discovery_network.connect_timeout_ms = Some(DEFAULT_CONNECT_TIMEOUT_MS);

    let persisted_network = BackendNetworkPolicy {
        custom_ca_bundle_path: discovery_network.custom_ca_bundle_path.clone(),
        https_proxy: None,
        no_proxy: Vec::new(),
        connect_timeout_ms: Some(DEFAULT_CONNECT_TIMEOUT_MS),
    };
    (discovery_network, persisted_network)
}

/// Decodes and verifies the signed offer token and resolves the target server profile.
pub fn resolve_pair_profile_for_offer(
    host_env: &HostEnv,
    offer_token: &str,
) -> PortResult<ResolvedPairProfile> {
    let command = RemoteMachineCommandV2::decode_payload(offer_token)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, PAIR_INVALID_CODE))?;
    resolve_pair_profile_for_endpoints(
        host_env,
        &command.offer.deployment_url,
        &command.offer.ingress_url,
    )
}

/// Resolves the server profile for an offer's `(deployment_url, ingress_url)` pair.
pub fn resolve_pair_profile_for_endpoints(
    host_env: &HostEnv,
    deployment_url: &str,
    ingress_url: &str,
) -> PortResult<ResolvedPairProfile> {
    let (discovery_network, persisted_network) = build_pair_network_policies(host_env);

    // 1. Persisted `server-profile.json` takes absolute precedence and is never overridden.
    if let Some(mut profile) = load_server_profile(&host_env.data_dir)? {
        profile.network.https_proxy = normalize_non_empty(profile.network.https_proxy.take())
            .or_else(|| discovery_network.https_proxy.clone());
        profile.network.no_proxy =
            merge_no_proxy_lists(&profile.network.no_proxy, &discovery_network.no_proxy);
        if profile
            .network
            .custom_ca_bundle_path
            .as_ref()
            .is_none_or(|p| p.as_os_str().is_empty())
        {
            profile.network.custom_ca_bundle_path = discovery_network.custom_ca_bundle_path.clone();
        }
        if profile.network.connect_timeout_ms.is_none() {
            profile.network.connect_timeout_ms = Some(DEFAULT_CONNECT_TIMEOUT_MS);
        }
        if !is_loopback_http_url_str(&profile.discovery.control_api_url) {
            validate_offer_endpoints_against_profile(deployment_url, ingress_url, &profile)?;
        }
        return Ok(ResolvedPairProfile {
            runtime_profile: profile,
            uses_profile_storage_scope: true,
            profile_to_persist: None,
        });
    }

    // 2. Explicit env server override is never overridden, including when local mode drops it.
    if host_env.has_explicit_server_env_override {
        if host_env.platform == InstallationPlatform::Local {
            return Err(PortError::new(PortErrorKind::Conflict, PAIR_CONFLICT_CODE));
        }
        let profile = crate::e2ee_wiring::resolve_profile_from_env_or_canonical(
            host_env,
            &discovery_network,
        )?;
        if !is_loopback_http_url_str(&profile.discovery.control_api_url) {
            validate_offer_endpoints_against_profile(deployment_url, ingress_url, &profile)?;
        }
        return Ok(ResolvedPairProfile {
            runtime_profile: profile,
            uses_profile_storage_scope: false,
            profile_to_persist: None,
        });
    }

    // 3. Env-bare, unseeded pairing: validate transport policy before any network call.
    let normalized_origin = validate_pairing_origin_transport(deployment_url)?;
    let default_profile =
        crate::e2ee_wiring::resolve_profile_from_env_or_canonical(host_env, &discovery_network)?;
    if validate_offer_endpoints_against_profile(&normalized_origin, ingress_url, &default_profile)
        .is_ok()
    {
        return Ok(ResolvedPairProfile {
            runtime_profile: default_profile,
            uses_profile_storage_scope: false,
            profile_to_persist: None,
        });
    }

    // Flat official-cloud bindings (normal cloud login or official pairing) leave no
    // `server-profile.json`; never redirect such a machine to another server.
    if has_existing_base_server_binding(&host_env.data_dir)? {
        return Err(PortError::new(PortErrorKind::Conflict, PAIR_CONFLICT_CODE));
    }

    let mut discovered = discover_server_profile_blocking_no_redirect(
        &normalized_origin,
        discovery_network.clone(),
    )?;
    validate_discovered_pairing_profile_transport(&normalized_origin, &discovered)?;
    validate_offer_endpoints_against_profile(&normalized_origin, ingress_url, &discovered)?;
    let mut to_persist = discovered.clone();
    to_persist.network = persisted_network;
    discovered.network = discovery_network;
    Ok(ResolvedPairProfile {
        runtime_profile: discovered,
        uses_profile_storage_scope: true,
        profile_to_persist: Some(to_persist),
    })
}

/// Persists a freshly discovered server profile only if no conflicting profile appeared meanwhile.
pub fn persist_discovered_pair_profile(
    base_data_dir: &Path,
    profile: &ServerProfile,
) -> PortResult<()> {
    match load_server_profile(base_data_dir)? {
        Some(existing) if existing.server_id != profile.server_id => {
            Err(PortError::new(PortErrorKind::Conflict, PAIR_CONFLICT_CODE))
        }
        Some(_) => Ok(()),
        None => {
            if has_existing_base_server_binding(base_data_dir)? {
                return Err(PortError::new(PortErrorKind::Conflict, PAIR_CONFLICT_CODE));
            }
            save_server_profile(base_data_dir, profile)?;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use lody_core::e2ee::machine_pairing::{REMOTE_MACHINE_OFFER_V2_VERSION, RemoteMachineOfferV2};
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::{P384_PK_LEN, SignatureSeed};
    use loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
    use loro_e2ee_core::protocol::pairing::UnsignedRemoteMachineOfferV2;
    use serde_json::json;
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    const SYNTHETIC_CA_PEM: &str = "\
-----BEGIN CERTIFICATE-----
MIIBlzCCAT2gAwIBAgIUaNpG+mUgja51xZCx8ghWjz0GII0wCgYIKoZIzj0EAwIw
ITEfMB0GA1UEAwwWbG9keS1zeW50aGV0aWMtdGVzdC1jYTAeFw0yNjEyMTQwODMx
NTFaFw0zNjEyMTEwODMxNTFaMCExHzAdBgNVBAMMFmxvZHktc3ludGhldGljLXRl
c3QtY2EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARwuqU0GHmafBIw3j0935Ps
cieE8JrgywZJxenNJAYxajOoytW4QmBxBmA+9SjM1VWbQ4q1HXETvWKZTAF2DOmj
o1MwUTAdBgNVHQ4EFgQUzzm1kM89XMXXNHVfVhaFMgv9nk4wHwYDVR0jBBgwFoAU
zzm1kM89XMXXNHVfVhaFMgv9nk4wDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQD
AgNIADBFAiEA7Gh+otrKAgykpKDG3AS1t8MXNmgUPAuMu4etkWgV4Z0CIAQL1Ej+
7BhCWz3ERdvPv/L8lSVuchCFZzANp/IT5KYl
-----END CERTIFICATE-----
";

    fn sign_test_offer(deployment_url: &str, ingress_url: &str) -> String {
        let owner_secrets = NodeDeviceSecrets {
            transport_seed: [0x11; 32],
            encryption_seed: [0x22; 32],
            signature_seed: [0x33; 32],
        };
        let owner_seed = SignatureSeed::from_bytes(owner_secrets.signature_seed);
        let owner_identity = owner_secrets
            .derive_identity(&ProtocolProfile::LODY_V1)
            .expect("owner identity");
        let owner_signing_pk: [u8; P384_PK_LEN] = owner_identity
            .signing_public_key
            .as_slice()
            .try_into()
            .expect("owner p384 pk");
        let offer = RemoteMachineOfferV2::sign(
            UnsignedRemoteMachineOfferV2 {
                version: REMOTE_MACHINE_OFFER_V2_VERSION,
                account_id: "acct_test".to_string(),
                workspace_id: "ws_test".to_string(),
                genesis_hash: [0x44; 32],
                membership_id: [0x55; 16],
                approver_device_id: owner_identity.device_id,
                approver_signing_public_key: owner_signing_pk,
                checkpoint_position: 0,
                checkpoint_hash: [0x44; 32],
                pairing_session_id: [0x66; 16],
                deployment_url: deployment_url.to_string(),
                ingress_url: ingress_url.to_string(),
                expires_at: 1_760_000_600_000,
                token: [0x77; 32],
            },
            &owner_seed,
            &ProtocolProfile::LODY_V1,
        )
        .expect("sign offer");
        RemoteMachineCommandV2 {
            offer,
            claim_secret: Some([0x88; 32]),
        }
        .encode_payload()
        .expect("encode offer")
    }

    fn spawn_discovery_server(
        expected_hits: usize,
        body_fn: impl Fn(&str) -> String + Send + 'static,
    ) -> (String, Arc<AtomicUsize>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind discovery listener");
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let origin_resp = origin.clone();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = Arc::clone(&hits);
        let handle = std::thread::spawn(move || {
            for _ in 0..expected_hits {
                let (mut stream, _) = listener.accept().expect("accept discovery");
                hits_c.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                drop(stream.read(&mut buf));
                let body = body_fn(&origin_resp);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).expect("write response");
            }
        });
        (origin, hits, handle)
    }

    fn spawn_trap_listener() -> (
        String,
        Arc<AtomicBool>,
        Arc<AtomicBool>,
        std::thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind trap listener");
        listener.set_nonblocking(true).expect("nonblocking trap");
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let hit = Arc::new(AtomicBool::new(false));
        let done = Arc::new(AtomicBool::new(false));
        let hit_c = Arc::clone(&hit);
        let done_c = Arc::clone(&done);
        let handle = std::thread::spawn(move || {
            while !done_c.load(Ordering::SeqCst) {
                if let Ok((mut stream, _)) = listener.accept() {
                    hit_c.store(true, Ordering::SeqCst);
                    drop(
                        stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"),
                    );
                }
                std::thread::yield_now();
            }
        });
        (origin, hit, done, handle)
    }

    fn make_server_a_profile(origin: &str) -> ServerProfile {
        let doc = json!({
            "schemaVersion": 1,
            "instanceId": "inst-server-a",
            "controlApiUrl": origin,
            "authIssuerUrl": origin,
            "siteOrigin": origin,
            "streamsSyncUrl": origin,
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string();
        ServerProfile::from_discovery_json(origin, &doc, BackendNetworkPolicy::default())
            .expect("server a profile")
    }

    #[test]
    fn env_bare_unseeded_selfhost_offer_discovers_wires_and_persists_profile() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let home = tmp.path().join("home");
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&home).expect("create home");
        std::fs::create_dir_all(&data_dir).expect("create data");
        let ca_path = tmp.path().join("ssl-cert.pem");
        std::fs::write(&ca_path, SYNTHETIC_CA_PEM).expect("write ca");

        let (trap_proxy, proxy_hit, proxy_done, proxy_thread) = spawn_trap_listener();
        let (disc_origin, disc_hits, disc_thread) = spawn_discovery_server(3, |origin| {
            json!({
                "schemaVersion": 1,
                "instanceId": "inst-selfhost-discovery",
                "controlApiUrl": origin,
                "authIssuerUrl": origin,
                "siteOrigin": origin,
                "streamsSyncUrl": "https://streams.selfhost.example",
                "blobServiceUrl": origin,
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            })
            .to_string()
        });

        let bare_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            lody_env::keys::HTTPS_PROXY => Some(trap_proxy.clone()),
            lody_env::keys::NO_PROXY => Some("127.0.0.1".to_string()),
            lody_env::keys::SSL_CERT_FILE => Some(ca_path.to_string_lossy().into_owned()),
            lody_env::keys::LODY_E2EE_DEV_CUSTODY => Some("1".to_string()),
            _ => None,
        })
        .expect("bare host env");
        assert!(!bare_env.has_explicit_server_env_override);
        assert_eq!(bare_env.platform, InstallationPlatform::Local);

        let resolved = resolve_pair_profile_for_endpoints(&bare_env, &disc_origin, &disc_origin)
            .expect("env-bare discovery must succeed");
        assert_eq!(disc_hits.load(Ordering::SeqCst), 1);
        assert!(!proxy_hit.load(Ordering::SeqCst));
        assert!(!resolved.runtime_profile.server_id.is_official_cloud());
        assert!(resolved.has_isolated_backend_profile());
        let expected_scoped = resolved.runtime_profile.scoped_data_dir(&data_dir);
        assert_eq!(resolved.effective_data_dir(&data_dir), expected_scoped);
        assert_eq!(
            resolved.runtime_profile.network.custom_ca_bundle_path,
            Some(ca_path.clone())
        );

        let to_persist = resolved
            .profile_to_persist
            .clone()
            .expect("fresh discovery must produce profile_to_persist");
        assert_eq!(to_persist.network.https_proxy, None);
        assert!(to_persist.network.no_proxy.is_empty());
        assert_eq!(
            to_persist.network.custom_ca_bundle_path,
            Some(ca_path.clone())
        );

        // Must not persist before pairing succeeds.
        assert!(
            load_server_profile(&data_dir)
                .expect("load before persist")
                .is_none()
        );

        let clock: Arc<dyn lody_ports::ClockPort> =
            Arc::new(lody_ports::VirtualClock::new(1_760_000_000_000));
        let bundle = crate::e2ee_wiring::WiredE2eeBundle::prepare_with_profile_and_token(
            &bare_env,
            &expected_scoped,
            "machine-discovered",
            resolved.runtime_profile.clone(),
            None,
            clock,
        )
        .expect("wire discovered profile into e2ee bundle");
        drop(bundle);

        // Split-origin ingress matching streamsSyncUrl succeeds; attacker ingress fails closed.
        let split_ok = resolve_pair_profile_for_endpoints(
            &bare_env,
            &disc_origin,
            "https://streams.selfhost.example",
        )
        .expect("split-origin ingress matching streamsSyncUrl must succeed");
        assert_eq!(
            split_ok.runtime_profile.server_id,
            resolved.runtime_profile.server_id
        );
        let bad_ingress =
            resolve_pair_profile_for_endpoints(&bare_env, &disc_origin, "https://attacker.example")
                .expect_err("unverified ingress must fail closed");
        assert_eq!(bad_ingress.kind, PortErrorKind::Conflict);
        assert_eq!(bad_ingress.message, PAIR_CONFLICT_CODE);
        assert_eq!(disc_hits.load(Ordering::SeqCst), 3);

        // Persist and confirm clean restart reloads the same selfhost profile and scoped dir.
        persist_discovered_pair_profile(&data_dir, &to_persist).expect("persist profile");
        let reloaded = load_server_profile(&data_dir)
            .expect("load persisted profile")
            .expect("profile present");
        assert_eq!(reloaded, to_persist);

        let clean_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            _ => None,
        })
        .expect("clean env");
        let after_restart = resolve_pair_profile_for_endpoints(&clean_env, &disc_origin, "")
            .expect("reload after restart");
        assert_eq!(
            after_restart.runtime_profile.server_id,
            to_persist.server_id
        );
        assert_eq!(after_restart.effective_data_dir(&data_dir), expected_scoped);
        assert!(after_restart.profile_to_persist.is_none());

        // Persisting a different server ID when one already exists must fail closed.
        let other = make_server_a_profile("https://other.example");
        let conflict = persist_discovered_pair_profile(&data_dir, &other)
            .expect_err("conflicting concurrent profile persist must fail");
        assert_eq!(conflict.kind, PortErrorKind::Conflict);
        assert_eq!(conflict.message, PAIR_CONFLICT_CODE);

        // Build-default official cloud binary matches official offers without discovery,
        // while still discovering unseeded selfhost offers.
        let fresh_data = tmp.path().join("fresh-data");
        std::fs::create_dir_all(&fresh_data).expect("create fresh data");
        let defaults = [
            (lody_env::keys::LODY_PLATFORM, "cloud"),
            (lody_env::keys::LODY_SERVER_URL, "https://api.lody.ai"),
            (lody_env::keys::LODY_AUTH_URL, "https://api.lody.ai"),
            (lody_env::keys::LODY_AUTH_SITE_URL, "https://lody.ai"),
        ];
        let build_env = HostEnv::from_lookup_with_build_defaults(
            |key| match key {
                lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
                lody_env::keys::LODY_DATA_DIR => Some(fresh_data.to_string_lossy().into_owned()),
                lody_env::keys::USER => Some("tester".to_string()),
                _ => None,
            },
            &defaults,
        )
        .expect("build-default env");
        assert!(!build_env.has_explicit_server_env_override);
        let official_res = resolve_pair_profile_for_endpoints(
            &build_env,
            "https://api.lody.ai",
            "https://lody.ai",
        )
        .expect("official offer matches build defaults");
        assert!(official_res.runtime_profile.server_id.is_official_cloud());
        assert!(official_res.profile_to_persist.is_none());
        assert!(!official_res.uses_profile_storage_scope);

        proxy_done.store(true, Ordering::SeqCst);
        proxy_thread.join().expect("join trap proxy");
        disc_thread.join().expect("join discovery server");
    }

    #[test]
    fn persisted_server_profile_rejects_foreign_offer_without_discovery() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path().join("data");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&data_dir).expect("create data");
        std::fs::create_dir_all(&home).expect("create home");

        let profile_a = make_server_a_profile("https://server-a.example");
        save_server_profile(&data_dir, &profile_a).expect("save server a");

        let host_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            lody_env::keys::LODY_E2EE_DEV_CUSTODY => Some("1".to_string()),
            _ => None,
        })
        .expect("host env");

        let offer_b = sign_test_offer("https://server-b.example", "https://server-b.example");
        let err = resolve_pair_profile_for_offer(&host_env, &offer_b)
            .expect_err("foreign offer must be rejected");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(err.message, PAIR_CONFLICT_CODE);

        // Live loopback trap for Server B must never be contacted.
        let (trap_b, trap_hit, trap_done, trap_thread) = spawn_trap_listener();
        let err_trap = resolve_pair_profile_for_endpoints(&host_env, &trap_b, &trap_b)
            .expect_err("foreign loopback offer must be rejected");
        assert_eq!(err_trap.kind, PortErrorKind::Conflict);
        assert_eq!(err_trap.message, PAIR_CONFLICT_CODE);
        assert!(!trap_hit.load(Ordering::SeqCst));
        trap_done.store(true, Ordering::SeqCst);
        trap_thread.join().expect("join trap b");

        // Persisted profile remains untouched.
        assert_eq!(
            load_server_profile(&data_dir)
                .expect("reload profile")
                .expect("still present")
                .server_origin,
            "https://server-a.example"
        );

        #[cfg(feature = "dev-custody")]
        {
            let scoped = profile_a.scoped_data_dir(&data_dir);
            let clock: Arc<dyn lody_ports::ClockPort> =
                Arc::new(lody_ports::VirtualClock::new(1_760_000_000_000));
            let bundle = crate::e2ee_wiring::WiredE2eeBundle::prepare_paired(
                &host_env,
                &scoped,
                "machine-a",
                clock,
            )
            .expect("prepare paired bundle for server a");
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("rt");
            let ctrl_err = rt
                .block_on(bundle.controller.pair_remote_offer(&offer_b))
                .expect_err("controller must reject foreign offer");
            assert_eq!(ctrl_err.kind, PortErrorKind::Conflict);
            assert_eq!(ctrl_err.message, PAIR_CONFLICT_CODE);
        }
    }

    #[test]
    fn explicit_env_server_override_rejects_foreign_offer_in_cloud_and_local_modes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&home).expect("create home");

        let offer_b = sign_test_offer("https://server-b.example", "https://server-b.example");
        let offer_cloud = sign_test_offer("https://api.lody.ai", "https://lody.ai");
        let (trap_b, trap_hit, trap_done, trap_thread) = spawn_trap_listener();

        for (idx, env_key) in [
            lody_env::keys::LODY_SERVER_URL,
            lody_env::keys::LODY_AUTH_URL,
            lody_env::keys::LODY_AUTH_SITE_URL,
        ]
        .into_iter()
        .enumerate()
        {
            // Cloud platform with explicit env override for Server A.
            let cloud_data = tmp.path().join(format!("cloud-{idx}"));
            std::fs::create_dir_all(&cloud_data).expect("create cloud data");
            let cloud_env = HostEnv::from_lookup(|key| {
                if key == lody_env::keys::HOME {
                    Some(home.to_string_lossy().into_owned())
                } else if key == lody_env::keys::LODY_DATA_DIR {
                    Some(cloud_data.to_string_lossy().into_owned())
                } else if key == lody_env::keys::USER {
                    Some("tester".to_string())
                } else if key == lody_env::keys::LODY_PLATFORM {
                    Some("cloud".to_string())
                } else if key == env_key {
                    Some("https://server-a.example".to_string())
                } else if key == lody_env::keys::LODY_E2EE_DEV_CUSTODY {
                    Some("1".to_string())
                } else {
                    None
                }
            })
            .expect("cloud env");
            assert!(cloud_env.has_explicit_server_env_override);

            for (label, offer) in [("server-b", &offer_b), ("official-cloud", &offer_cloud)] {
                let err = resolve_pair_profile_for_offer(&cloud_env, offer)
                    .expect_err("cloud env override must reject foreign offer");
                assert_eq!(err.kind, PortErrorKind::Conflict, "{env_key}/{label}");
                assert_eq!(err.message, PAIR_CONFLICT_CODE, "{env_key}/{label}");
                assert!(
                    load_server_profile(&cloud_data).unwrap().is_none(),
                    "must not persist profile on rejected offer"
                );
            }

            #[cfg(feature = "dev-custody")]
            {
                let clock: Arc<dyn lody_ports::ClockPort> =
                    Arc::new(lody_ports::VirtualClock::new(1_760_000_000_000));
                let bundle = crate::e2ee_wiring::WiredE2eeBundle::prepare_paired(
                    &cloud_env,
                    &cloud_data,
                    "machine-env-a",
                    clock,
                )
                .expect("prepare paired bundle for env server a");
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("rt");
                let ctrl_err = rt
                    .block_on(bundle.controller.pair_remote_offer(&offer_b))
                    .expect_err("controller must reject foreign offer");
                assert_eq!(ctrl_err.kind, PortErrorKind::Conflict, "{env_key}");
                assert_eq!(ctrl_err.message, PAIR_CONFLICT_CODE, "{env_key}");
            }

            // Local platform (LODY_PLATFORM omitted) with explicit raw env override for Server A.
            let local_data = tmp.path().join(format!("local-{idx}"));
            std::fs::create_dir_all(&local_data).expect("create local data");
            let local_env = HostEnv::from_lookup(|key| {
                if key == lody_env::keys::HOME {
                    Some(home.to_string_lossy().into_owned())
                } else if key == lody_env::keys::LODY_DATA_DIR {
                    Some(local_data.to_string_lossy().into_owned())
                } else if key == lody_env::keys::USER {
                    Some("tester".to_string())
                } else if key == env_key {
                    Some("https://server-a.example".to_string())
                } else {
                    None
                }
            })
            .expect("local env");
            assert_eq!(local_env.platform, InstallationPlatform::Local);
            assert!(local_env.has_explicit_server_env_override);

            for (label, offer) in [("server-b", &offer_b), ("official-cloud", &offer_cloud)] {
                let err = resolve_pair_profile_for_offer(&local_env, offer)
                    .expect_err("local env with raw server override must reject offer");
                assert_eq!(err.kind, PortErrorKind::Conflict, "local/{env_key}/{label}");
                assert_eq!(err.message, PAIR_CONFLICT_CODE, "local/{env_key}/{label}");
            }
            let trap_err = resolve_pair_profile_for_endpoints(&local_env, &trap_b, &trap_b)
                .expect_err("local env override must not discover from loopback offer");
            assert_eq!(trap_err.kind, PortErrorKind::Conflict);
            assert_eq!(trap_err.message, PAIR_CONFLICT_CODE);
            assert!(load_server_profile(&local_data).unwrap().is_none());
        }

        assert!(!trap_hit.load(Ordering::SeqCst));
        trap_done.store(true, Ordering::SeqCst);
        trap_thread.join().expect("join trap b");
    }

    #[test]
    fn invalid_or_non_https_non_loopback_offer_urls_fail_closed() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path().join("data");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&data_dir).expect("create data");
        std::fs::create_dir_all(&home).expect("create home");

        let bare_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            _ => None,
        })
        .expect("bare env");

        for bad_url in [
            "http://evil.example",
            "http://192.168.1.10:8080",
            "http://169.254.169.254",
            "http://0.0.0.0:8080",
            "http://lody.ai",
            "http://localhost.evil.example",
            "ftp://selfhost.example",
            "https://user:pass@selfhost.example",
            "https://selfhost.example/path",
            "https://selfhost.example?x=1",
            "",
            "not-a-url",
        ] {
            let err_helper = validate_pairing_origin_transport(bad_url)
                .expect_err("bad origin must fail transport validation");
            assert_eq!(err_helper.kind, PortErrorKind::InvalidInput, "{bad_url:?}");
            assert_eq!(err_helper.message, PAIR_INVALID_CODE, "{bad_url:?}");

            let err_resolve = resolve_pair_profile_for_endpoints(&bare_env, bad_url, bad_url)
                .expect_err("bad offer url must fail closed");
            assert_eq!(err_resolve.kind, PortErrorKind::InvalidInput, "{bad_url:?}");
            assert_eq!(err_resolve.message, PAIR_INVALID_CODE, "{bad_url:?}");
        }

        // Encoded offer JSON carrying a plaintext non-loopback deploymentUrl must fail closed.
        let encoded_http_offer = URL_SAFE_NO_PAD.encode(
            json!({
                "version": REMOTE_MACHINE_OFFER_V2_VERSION,
                "deploymentUrl": "http://evil.example",
                "ingressUrl": "http://evil.example"
            })
            .to_string()
            .as_bytes(),
        );
        let offer_err = resolve_pair_profile_for_offer(&bare_env, &encoded_http_offer)
            .expect_err("plaintext http offer payload must fail closed");
        assert_eq!(offer_err.kind, PortErrorKind::InvalidInput);
        assert_eq!(offer_err.message, PAIR_INVALID_CODE);

        // Discovery returning non-loopback plaintext endpoints must fail closed without persisting.
        let cases = [
            json!({
                "schemaVersion": 1,
                "instanceId": "inst-bad-control",
                "controlApiUrl": "http://plaintext.example",
                "authIssuerUrl": "http://plaintext.example",
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            }),
            json!({
                "schemaVersion": 1,
                "instanceId": "inst-bad-blob",
                "controlApiUrl": "https://selfhost.example",
                "authIssuerUrl": "https://selfhost.example",
                "blobServiceUrl": "http://10.0.0.5",
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            }),
            json!({
                "schemaVersion": 1,
                "instanceId": "inst-bad-auth",
                "controlApiUrl": "https://selfhost.example",
                "authIssuerUrl": "http://10.0.0.5",
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            }),
            json!({
                "schemaVersion": 1,
                "instanceId": "inst-bad-site",
                "controlApiUrl": "https://selfhost.example",
                "authIssuerUrl": "https://selfhost.example",
                "siteOrigin": "http://10.0.0.5",
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            }),
            json!({
                "schemaVersion": 1,
                "instanceId": "inst-bad-streams-ws",
                "controlApiUrl": "https://selfhost.example",
                "authIssuerUrl": "https://selfhost.example",
                "streamsSyncUrl": "ws://10.0.0.5",
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            }),
            json!({
                "schemaVersion": 1,
                "instanceId": "inst-bad-streams-http",
                "controlApiUrl": "https://selfhost.example",
                "authIssuerUrl": "https://selfhost.example",
                "streamsSyncUrl": "http://10.0.0.5",
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            }),
        ];
        for doc in cases {
            let body = doc.to_string();
            let (disc_origin, disc_hits, disc_thread) =
                spawn_discovery_server(1, move |_| body.clone());
            let disc_err =
                resolve_pair_profile_for_endpoints(&bare_env, &disc_origin, &disc_origin)
                    .expect_err("plaintext non-loopback discovery endpoint must fail closed");
            assert_eq!(disc_err.kind, PortErrorKind::InvalidInput, "{doc}");
            assert_eq!(disc_err.message, PAIR_INVALID_CODE, "{doc}");
            assert_eq!(disc_hits.load(Ordering::SeqCst), 1);
            assert!(load_server_profile(&data_dir).unwrap().is_none());
            disc_thread.join().expect("join discovery server");
        }
    }

    #[test]
    fn flat_official_cloud_bindings_reject_foreign_offers_without_discovery() {
        use sha2::{Digest as _, Sha256};

        let tmp = tempfile::tempdir().expect("tempdir");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&home).expect("create home");

        let (trap_b, trap_hit, trap_done, trap_thread) = spawn_trap_listener();

        // Case 1: flat `credentials.json` without `server-profile.json`.
        let creds_data = tmp.path().join("flat-creds");
        std::fs::create_dir_all(&creds_data).expect("create creds data");
        std::fs::write(
            creds_data.join("credentials.json"),
            json!({ "token": "tok_official", "user": { "id": "u_cloud" } }).to_string(),
        )
        .expect("write credentials");

        // Case 2: flat `e2ee/<sha256(account)>/<workspace>/remote-bootstrap.json` without profile.
        let boot_data = tmp.path().join("flat-bootstrap");
        let acct_hash = hex::encode(Sha256::digest(b"acct_official"));
        let ws_dir = boot_data.join("e2ee").join(acct_hash).join("ws_official");
        std::fs::create_dir_all(&ws_dir).expect("create bootstrap dir");
        std::fs::write(
            ws_dir.join("remote-bootstrap.json"),
            json!({ "accountId": "acct_official", "workspaceId": "ws_official" }).to_string(),
        )
        .expect("write bootstrap");

        for (label, data_dir) in [
            ("credentials.json", creds_data),
            ("remote-bootstrap.json", boot_data),
        ] {
            let env = HostEnv::from_lookup(|key| match key {
                lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
                lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
                lody_env::keys::USER => Some("tester".to_string()),
                _ => None,
            })
            .expect("host env");

            let err = resolve_pair_profile_for_endpoints(&env, &trap_b, &trap_b)
                .expect_err("foreign offer must conflict against flat official binding");
            assert_eq!(err.kind, PortErrorKind::Conflict, "{label}");
            assert_eq!(err.message, PAIR_CONFLICT_CODE, "{label}");
            assert!(load_server_profile(&data_dir).unwrap().is_none(), "{label}");

            let other = make_server_a_profile("https://server-b.example");
            let persist_err = persist_discovered_pair_profile(&data_dir, &other)
                .expect_err("persisting foreign profile over flat binding must conflict");
            assert_eq!(persist_err.kind, PortErrorKind::Conflict, "{label}");
            assert_eq!(persist_err.message, PAIR_CONFLICT_CODE, "{label}");
            assert!(load_server_profile(&data_dir).unwrap().is_none(), "{label}");

            let official =
                resolve_pair_profile_for_endpoints(&env, "https://api.lody.ai", "https://lody.ai")
                    .expect("official offer must still succeed on flat official binding");
            assert!(official.runtime_profile.server_id.is_official_cloud());
            assert!(official.profile_to_persist.is_none());
        }

        assert!(!trap_hit.load(Ordering::SeqCst));
        trap_done.store(true, Ordering::SeqCst);
        trap_thread.join().expect("join trap b");
    }

    #[test]
    fn pairing_discovery_refuses_http_redirects() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path().join("data");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&data_dir).expect("create data");
        std::fs::create_dir_all(&home).expect("create home");

        let (trap_origin, trap_hit, trap_done, trap_thread) = spawn_trap_listener();
        let redirect_listener = TcpListener::bind("127.0.0.1:0").expect("bind redirect listener");
        let redirect_origin = format!(
            "http://127.0.0.1:{}",
            redirect_listener.local_addr().unwrap().port()
        );
        let redirect_hits = Arc::new(AtomicUsize::new(0));
        let redirect_hits_c = Arc::clone(&redirect_hits);
        let location = format!("{trap_origin}/.well-known/lody-configuration");
        let redirect_thread = std::thread::spawn(move || {
            let (mut stream, _) = redirect_listener.accept().expect("accept redirect");
            redirect_hits_c.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 2048];
            drop(stream.read(&mut buf));
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(resp.as_bytes()).expect("write 302");
        });

        let bare_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            _ => None,
        })
        .expect("bare env");

        let err = resolve_pair_profile_for_endpoints(&bare_env, &redirect_origin, &redirect_origin)
            .expect_err("redirecting discovery endpoint must fail closed");
        assert_eq!(redirect_hits.load(Ordering::SeqCst), 1);
        assert!(!trap_hit.load(Ordering::SeqCst));
        assert!(load_server_profile(&data_dir).unwrap().is_none());
        assert!(
            !err.message.is_empty(),
            "redirect failure should return an error message"
        );

        trap_done.store(true, Ordering::SeqCst);
        trap_thread.join().expect("join trap listener");
        redirect_thread.join().expect("join redirect listener");
    }
}
