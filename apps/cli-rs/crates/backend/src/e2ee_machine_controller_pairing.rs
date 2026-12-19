//! Remote claim routing and polling. Only locally computed confirmation fields leave this boundary.
use super::{CustodyProtection, E2eeMachineLifecycleController, map_remote_pairing_error};
use lody_core::e2ee::machine_pairing::{
    E2eeMachinePairingClaimRequest, RemoteMachineCommandV2, RemoteMachinePairingState,
};
use lody_ports::{PortError, PortErrorKind, PortResult};

/// Public fields the claimant can compare with the approving device before admission.
pub struct PairingConfirmation<'a> {
    pub workspace_id: &'a str,
    pub machine_id: &'a str,
    pub protection: &'static str,
    pub confirmation_summary: &'a str,
}

impl E2eeMachineLifecycleController {
    pub(super) async fn claim_until_admitted(
        &self,
        command: &RemoteMachineCommandV2,
        claim_req: &E2eeMachinePairingClaimRequest,
        show: impl FnOnce(PairingConfirmation<'_>) -> PortResult<()> + Send,
    ) -> PortResult<String> {
        let offer = &command.offer;
        let material = &claim_req.material;
        let control_url = self.cfg.profile.discovery.control_api_url.trim();
        let is_loopback_http = reqwest::Url::parse(control_url).is_ok_and(|u| {
            u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "localhost"))
        });
        let claim_base = if is_loopback_http {
            self.cfg
                .profile
                .discovery
                .blob_service_url
                .as_deref()
                .unwrap_or(self.machine_backend.convex_base_url())
        } else {
            if !matches_deployment(
                &offer.deployment_url,
                control_url,
                &self.cfg.profile.server_origin,
            ) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_pairing_conflict_create_new_command",
                ));
            }
            if offer.ingress_url.trim().is_empty() {
                &offer.deployment_url
            } else {
                &offer.ingress_url
            }
        };
        let summary = offer.summary(material)?;
        show(PairingConfirmation {
            workspace_id: &offer.workspace_id,
            machine_id: &material.machine_id,
            protection: CustodyProtection::from(material.protection).as_str(),
            confirmation_summary: &summary,
        })?;

        // Re-submit the identical signed claim until admission, checking every reply.
        let max_polls = self.cfg.remote_pair_max_polls.max(1);
        let mut claimed = false;
        for attempt in 0..max_polls {
            let status = self
                .machine_backend
                .pairing_claim(claim_base, claim_req)
                .await
                .map_err(|err| map_remote_pairing_error(err, claimed))?;
            if status
                .material
                .as_ref()
                .is_some_and(|echo| echo != material)
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee_pairing_claimed_by_another_machine",
                ));
            }
            if let Some(secret) = command.claim_secret.as_ref()
                && status.claim_mac.is_some()
            {
                status.verify_claim_mac(secret, &offer.genesis_hash)?;
            }
            match status.status {
                RemoteMachinePairingState::Admitted | RemoteMachinePairingState::Ready => {
                    return Ok(summary);
                }
                RemoteMachinePairingState::Cancelled => {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_pairing_cancelled_create_new_command",
                    ));
                }
                RemoteMachinePairingState::Conflict => {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "e2ee_pairing_conflict_create_new_command",
                    ));
                }
                RemoteMachinePairingState::Expired => {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "e2ee_pairing_expired_create_new_command",
                    ));
                }
                RemoteMachinePairingState::Pending => {
                    if attempt + 1 < max_polls && self.cfg.remote_pair_poll_interval_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            self.cfg.remote_pair_poll_interval_ms,
                        ))
                        .await;
                    }
                }
                RemoteMachinePairingState::Claimed | RemoteMachinePairingState::Admitting => {
                    claimed = true;
                    if attempt + 1 < max_polls && self.cfg.remote_pair_poll_interval_ms > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            self.cfg.remote_pair_poll_interval_ms,
                        ))
                        .await;
                    }
                }
            }
        }

        Err(PortError::new(
            PortErrorKind::Timeout,
            if claimed {
                "e2ee_pairing_conflict_create_new_command"
            } else {
                "e2ee_pairing_unavailable_retry_same_command"
            },
        ))
    }
}

fn matches_deployment(deployment: &str, control: &str, server: &str) -> bool {
    let Ok(candidate) = lody_core::normalize_server_origin(deployment) else {
        return false;
    };
    let official = |origin: &str| {
        lody_core::ServerId::from_origin(origin).is_ok_and(|id| id.is_official_cloud())
    };
    [control, server].into_iter().any(|endpoint| {
        reqwest::Url::parse(endpoint).is_ok_and(|url| {
            let trusted = url.origin().ascii_serialization();
            candidate == trusted || (official(&candidate) && official(&trusted))
        })
    })
}

#[test]
fn pairing_matches_only_discovered_or_official_origins() {
    let cloud = "https://lody.ai";
    let api = "https://api.example.org:8443/api";
    let host = "https://app.example.org";
    let official = |url| matches_deployment(url, cloud, cloud);
    assert!(official("https://convex.lody.ai"));
    assert!(official("https://backend.lody.ai:443/"));
    assert!(!official("https://lody.ai.evil.org"));
    assert!(!official("https://evillody.ai"));
    assert!(!official("https://convex.lody.ai:444"));
    assert!(!official("http://lody.ai"));
    assert!(!official("https://evil.org@lody.ai"));
    let discovered = |url| matches_deployment(url, api, host);
    assert!(discovered("https://API.EXAMPLE.org:8443/"));
    assert!(discovered(host));
    assert!(!discovered("https://api.example.org"));
    assert!(!discovered(cloud));
}

#[cfg(test)]
mod custody_prepare_tests {
    use super::super::{
        CUSTODY_SUBDIR_NAME, E2eeMachineControllerConfig, E2eeMachineLifecycleController,
        MachineKeyProtection, ServerProfile, identity_directory,
    };
    use lody_ports::{BackendNetworkPolicy, ClockPort, EpochMs, MonotonicMs, PortErrorKind};
    use std::path::PathBuf;
    use std::sync::Arc;

    struct FixedClock(u64);
    impl ClockPort for FixedClock {
        fn now_epoch_ms(&self) -> EpochMs {
            EpochMs(self.0)
        }
        fn now_monotonic_ms(&self) -> MonotonicMs {
            MonotonicMs(self.0)
        }
        fn now_iso_utc(&self) -> String {
            "2026-01-01T00:00:00Z".to_string()
        }
    }

    fn test_controller(data_dir: PathBuf) -> E2eeMachineLifecycleController {
        let origin = "http://127.0.0.1:9";
        let doc = serde_json::json!({
            "schemaVersion": 1,
            "instanceId": "inst-e2ee-test",
            "controlApiUrl": origin,
            "authIssuerUrl": origin,
            "blobServiceUrl": origin,
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string();
        let profile =
            ServerProfile::from_discovery_json(origin, &doc, BackendNetworkPolicy::default())
                .expect("test server profile");
        let cfg = E2eeMachineControllerConfig::new(
            profile,
            data_dir,
            "machine-1",
            Arc::new(FixedClock(1_000)),
        );
        E2eeMachineLifecycleController::new(cfg).expect("controller")
    }

    #[tokio::test]
    async fn open_custody_does_not_precreate_dir_and_prepare_selects_file_protection() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let ctrl = test_controller(tmp.path().to_path_buf());
        let id_dir = identity_directory(tmp.path(), "acct-1", "ws-1").expect("id dir");
        let custody_dir = id_dir.join(CUSTODY_SUBDIR_NAME);

        // B1: opening custody must leave custody directory creation to MachineCustody so first-time
        // initialization applies owner-only directory permissions / Windows DACLs.
        let _custody = ctrl
            .open_custody_for("acct-1", "ws-1")
            .expect("open custody");
        assert!(
            !custody_dir.exists(),
            "controller must not pre-create custody directory before MachineCustody initializes it"
        );

        let (_custody, protection) = ctrl
            .custody_protection_for_prepare("acct-1", "ws-1")
            .await
            .expect("first-time prepare protection");
        assert_eq!(protection, MachineKeyProtection::File);
        assert!(custody_dir.is_dir());
    }

    #[tokio::test]
    async fn prepare_propagates_legacy_os_keystore_identity_lost_before_pairing() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let ctrl = test_controller(tmp.path().to_path_buf());
        let id_dir = identity_directory(tmp.path(), "acct-1", "ws-1").expect("id dir");
        let custody_dir = id_dir.join(CUSTODY_SUBDIR_NAME);
        std::fs::create_dir_all(&custody_dir).expect("create legacy custody dir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&custody_dir, std::fs::Permissions::from_mode(0o700))
                .expect("chmod 0700");
        }
        let protection_file = custody_dir.join("protection");
        std::fs::write(&protection_file, "os-keystore").expect("write legacy protection");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&protection_file, std::fs::Permissions::from_mode(0o600))
                .expect("chmod 0600");
        }

        let err = match ctrl.custody_protection_for_prepare("acct-1", "ws-1").await {
            Ok(_) => panic!("legacy os-keystore custody must fail closed during pairing prepare"),
            Err(err) => err,
        };
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(
            err.message.contains("e2ee_identity_lost"),
            "unexpected error message: {}",
            err.message
        );
        // Existing protection marker must remain untouched (fail closed, never overwrite).
        assert_eq!(
            std::fs::read_to_string(&protection_file).expect("read protection"),
            "os-keystore"
        );
    }
}
