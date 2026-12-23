#![forbid(unsafe_code)]

use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum CloudSyncPhase {
    Unbootstrapped,
    BootstrappingMeta,
    MetaBootstrapped {
        remote_machine_name: Option<String>,
        meta_offset: String,
    },
    Live {
        remote_machine_name: Option<String>,
        meta_offset: String,
    },
    AuthRevoked {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloudSyncEffect {
    FetchMetaBootstrap,
    RegisterLocalMachine {
        preserved_remote_name: Option<String>,
    },
    StartLiveStreams {
        meta_offset: String,
    },
}

/// Pure bootstrap FSM managing `Unbootstrapped -> BootstrappingMeta -> MetaBootstrapped -> Live`.
///
/// Post-bootstrap auth refresh and per-stream exponential backoff live in `cloud_link::AuthCell`
/// and `cloud_link::StreamBackoff` so individual streams never overwrite each other's backoff.
#[derive(Debug, Clone)]
pub struct CloudSyncMachine {
    phase: CloudSyncPhase,
}

impl Default for CloudSyncMachine {
    fn default() -> Self {
        Self::new()
    }
}

impl CloudSyncMachine {
    pub fn new() -> Self {
        Self {
            phase: CloudSyncPhase::Unbootstrapped,
        }
    }

    pub fn phase(&self) -> &CloudSyncPhase {
        &self.phase
    }

    pub fn is_revoked(&self) -> bool {
        matches!(self.phase, CloudSyncPhase::AuthRevoked { .. })
    }

    /// Starts meta bootstrap if currently [`CloudSyncPhase::Unbootstrapped`].
    ///
    /// Idempotent when bootstrap is already in progress or [`CloudSyncPhase::Live`].
    pub fn begin_bootstrap(&mut self) -> PortResult<Vec<CloudSyncEffect>> {
        match &self.phase {
            CloudSyncPhase::Unbootstrapped => {
                self.phase = CloudSyncPhase::BootstrappingMeta;
                Ok(vec![CloudSyncEffect::FetchMetaBootstrap])
            }
            CloudSyncPhase::BootstrappingMeta
            | CloudSyncPhase::MetaBootstrapped { .. }
            | CloudSyncPhase::Live { .. } => Ok(Vec::new()),
            CloudSyncPhase::AuthRevoked { reason } => Err(PortError::auth_revoked(reason.clone())),
        }
    }

    pub fn on_meta_bootstrapped(
        &mut self,
        remote_machine_name: Option<String>,
        meta_offset: String,
    ) -> PortResult<Vec<CloudSyncEffect>> {
        match &self.phase {
            CloudSyncPhase::BootstrappingMeta => {
                let preserved_remote_name = remote_machine_name
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                self.phase = CloudSyncPhase::MetaBootstrapped {
                    remote_machine_name: preserved_remote_name.clone(),
                    meta_offset,
                };
                Ok(vec![CloudSyncEffect::RegisterLocalMachine {
                    preserved_remote_name,
                }])
            }
            CloudSyncPhase::AuthRevoked { reason } => Err(PortError::auth_revoked(reason.clone())),
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                "cannot complete meta bootstrap from current sync phase",
            )),
        }
    }

    pub fn on_local_machine_registered(&mut self) -> PortResult<Vec<CloudSyncEffect>> {
        let current = std::mem::replace(&mut self.phase, CloudSyncPhase::Unbootstrapped);
        match current {
            CloudSyncPhase::MetaBootstrapped {
                remote_machine_name,
                meta_offset,
            } => {
                self.phase = CloudSyncPhase::Live {
                    remote_machine_name,
                    meta_offset: meta_offset.clone(),
                };
                Ok(vec![CloudSyncEffect::StartLiveStreams { meta_offset }])
            }
            CloudSyncPhase::AuthRevoked { reason } => {
                self.phase = CloudSyncPhase::AuthRevoked {
                    reason: reason.clone(),
                };
                Err(PortError::auth_revoked(reason))
            }
            other => {
                self.phase = other;
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    "cannot transition to live sync before meta bootstrap",
                ))
            }
        }
    }

    /// Resets transient bootstrap failures back to [`CloudSyncPhase::Unbootstrapped`] so callers
    /// can retry, or transitions to [`CloudSyncPhase::AuthRevoked`] on permanent revocation.
    pub fn on_bootstrap_failed(&mut self, err: &PortError) {
        if err.disposition.is_auth_revoked() {
            self.phase = CloudSyncPhase::AuthRevoked {
                reason: err.message.clone(),
            };
        } else if !matches!(self.phase, CloudSyncPhase::Live { .. }) {
            self.phase = CloudSyncPhase::Unbootstrapped;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootstrap_ordering_idempotent_and_retryable_on_transient_failure() {
        let mut fsm = CloudSyncMachine::new();
        assert_eq!(fsm.phase(), &CloudSyncPhase::Unbootstrapped);

        let err = fsm
            .on_meta_bootstrapped(Some("Cloud Box".to_string()), "0001".to_string())
            .expect_err("cannot register before begin_bootstrap");
        assert_eq!(err.kind, PortErrorKind::Conflict);

        assert_eq!(
            fsm.begin_bootstrap().expect("begin"),
            vec![CloudSyncEffect::FetchMetaBootstrap]
        );
        // Repeated begin_bootstrap is idempotent.
        assert!(fsm.begin_bootstrap().expect("idempotent begin").is_empty());

        // Transient bootstrap failure resets cleanly to Unbootstrapped for retry.
        fsm.on_bootstrap_failed(&PortError::retryable("503", None));
        assert_eq!(fsm.phase(), &CloudSyncPhase::Unbootstrapped);
        assert_eq!(
            fsm.begin_bootstrap().expect("retry begin"),
            vec![CloudSyncEffect::FetchMetaBootstrap]
        );

        let reg_fx = fsm
            .on_meta_bootstrapped(Some("  Cloud Box  ".to_string()), "00042".to_string())
            .expect("meta bootstrapped");
        assert_eq!(
            reg_fx,
            vec![CloudSyncEffect::RegisterLocalMachine {
                preserved_remote_name: Some("Cloud Box".to_string()),
            }]
        );

        let live_fx = fsm.on_local_machine_registered().expect("registered");
        assert_eq!(
            live_fx,
            vec![CloudSyncEffect::StartLiveStreams {
                meta_offset: "00042".to_string(),
            }]
        );
        assert!(matches!(fsm.phase(), CloudSyncPhase::Live { .. }));
        assert!(fsm.begin_bootstrap().expect("live begin").is_empty());

        fsm.on_bootstrap_failed(&PortError::auth_revoked("revoked"));
        assert!(fsm.is_revoked());
        assert_eq!(
            fsm.begin_bootstrap()
                .expect_err("revoked blocks bootstrap")
                .kind,
            PortErrorKind::Unauthorized
        );
    }
}
