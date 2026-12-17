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
        for attempt in 0..max_polls {
            let status = self
                .machine_backend
                .pairing_claim(claim_base, claim_req)
                .await
                .map_err(map_remote_pairing_error)?;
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
                RemoteMachinePairingState::Pending
                | RemoteMachinePairingState::Claimed
                | RemoteMachinePairingState::Admitting => {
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
            "e2ee_pairing_unavailable_retry_same_command",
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
