#![forbid(unsafe_code)]

use lody_ports::{EpochMs, ErrorDisposition, PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};

pub const CLOUD_SYNC_BASE_BACKOFF_MS: u64 = 500;
pub const CLOUD_SYNC_MAX_BACKOFF_MS: u64 = 30_000;
pub const CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS: u64 = 60_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum CloudSyncPhase {
    Unbootstrapped,
    BootstrappingMeta,
    MetaBootstrapped {
        remote_machine_name: Option<String>,
        meta_offset: String,
    },
    LiveSyncing {
        remote_machine_name: Option<String>,
        token_expires_at_ms: u64,
        backoff_ms: u64,
        consecutive_failures: u32,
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
    RefreshAuthToken,
    ScheduleReconnect {
        delay_ms: u64,
    },
    StopSync {
        reason: String,
    },
}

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

    pub fn begin_bootstrap(&mut self) -> PortResult<Vec<CloudSyncEffect>> {
        match &self.phase {
            CloudSyncPhase::Unbootstrapped => {
                self.phase = CloudSyncPhase::BootstrappingMeta;
                Ok(vec![CloudSyncEffect::FetchMetaBootstrap])
            }
            CloudSyncPhase::AuthRevoked { reason } => Err(PortError::auth_revoked(reason.clone())),
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                "cloud sync bootstrap already started",
            )),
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
                "cannot register local machine before bootstrapping remote meta",
            )),
        }
    }

    pub fn on_local_machine_registered(
        &mut self,
        token_expires_at_ms: u64,
    ) -> PortResult<Vec<CloudSyncEffect>> {
        let current = std::mem::replace(&mut self.phase, CloudSyncPhase::Unbootstrapped);
        match current {
            CloudSyncPhase::MetaBootstrapped {
                remote_machine_name,
                meta_offset,
            } => {
                self.phase = CloudSyncPhase::LiveSyncing {
                    remote_machine_name,
                    token_expires_at_ms,
                    backoff_ms: CLOUD_SYNC_BASE_BACKOFF_MS,
                    consecutive_failures: 0,
                };
                Ok(vec![CloudSyncEffect::StartLiveStreams { meta_offset }])
            }
            other => {
                self.phase = other;
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    "cannot enter live syncing before meta bootstrap and machine registration",
                ))
            }
        }
    }

    pub fn on_stream_connected(&mut self) {
        if let CloudSyncPhase::LiveSyncing {
            backoff_ms,
            consecutive_failures,
            ..
        } = &mut self.phase
        {
            *backoff_ms = CLOUD_SYNC_BASE_BACKOFF_MS;
            *consecutive_failures = 0;
        }
    }

    pub fn on_token_tick(&self, now: EpochMs) -> Vec<CloudSyncEffect> {
        if let CloudSyncPhase::LiveSyncing {
            token_expires_at_ms,
            ..
        } = self.phase
            && now
                .as_u64()
                .saturating_add(CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS)
                >= token_expires_at_ms
        {
            return vec![CloudSyncEffect::RefreshAuthToken];
        }
        Vec::new()
    }

    pub fn on_token_refreshed(&mut self, new_expires_at_ms: u64) {
        if let CloudSyncPhase::LiveSyncing {
            token_expires_at_ms,
            backoff_ms,
            consecutive_failures,
            ..
        } = &mut self.phase
        {
            *token_expires_at_ms = new_expires_at_ms;
            *backoff_ms = CLOUD_SYNC_BASE_BACKOFF_MS;
            *consecutive_failures = 0;
        }
    }

    pub fn on_stream_error(&mut self, err: &PortError, now: EpochMs) -> Vec<CloudSyncEffect> {
        if err.disposition.is_auth_revoked() {
            let reason = err.message.clone();
            self.phase = CloudSyncPhase::AuthRevoked {
                reason: reason.clone(),
            };
            return vec![CloudSyncEffect::StopSync { reason }];
        }

        if let CloudSyncPhase::AuthRevoked { reason } = &self.phase {
            return vec![CloudSyncEffect::StopSync {
                reason: reason.clone(),
            }];
        }

        let mut effects = Vec::new();
        let delay_ms = match &mut self.phase {
            CloudSyncPhase::LiveSyncing {
                token_expires_at_ms,
                backoff_ms,
                consecutive_failures,
                ..
            } => {
                if now
                    .as_u64()
                    .saturating_add(CLOUD_SYNC_TOKEN_REFRESH_LEAD_MS)
                    >= *token_expires_at_ms
                {
                    effects.push(CloudSyncEffect::RefreshAuthToken);
                }
                let shift = (*consecutive_failures).min(6);
                let exp_delay = CLOUD_SYNC_BASE_BACKOFF_MS
                    .saturating_mul(1u64 << shift)
                    .min(CLOUD_SYNC_MAX_BACKOFF_MS);
                *consecutive_failures = consecutive_failures.saturating_add(1);
                let chosen = match err.disposition {
                    ErrorDisposition::Retryable {
                        retry_after_ms: Some(ms),
                    } => ms.max(100),
                    _ => exp_delay,
                };
                *backoff_ms = chosen;
                chosen
            }
            _ => match err.disposition {
                ErrorDisposition::Retryable {
                    retry_after_ms: Some(ms),
                } => ms.max(100),
                _ => CLOUD_SYNC_BASE_BACKOFF_MS,
            },
        };
        effects.push(CloudSyncEffect::ScheduleReconnect { delay_ms });
        effects
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootstrap_ordering_invariant_forbids_registration_before_meta_bootstrap() {
        let mut fsm = CloudSyncMachine::new();
        assert_eq!(fsm.phase(), &CloudSyncPhase::Unbootstrapped);

        let err = fsm
            .on_meta_bootstrapped(Some("Cloud Box".to_string()), "0001".to_string())
            .expect_err("cannot register before begin_bootstrap");
        assert_eq!(err.kind, PortErrorKind::Conflict);

        let err2 = fsm
            .on_local_machine_registered(100_000)
            .expect_err("cannot enter live syncing from unbootstrapped");
        assert_eq!(err2.kind, PortErrorKind::Conflict);

        assert_eq!(
            fsm.begin_bootstrap().expect("begin"),
            vec![CloudSyncEffect::FetchMetaBootstrap]
        );
        assert_eq!(fsm.phase(), &CloudSyncPhase::BootstrappingMeta);

        let reg_fx = fsm
            .on_meta_bootstrapped(Some("  Cloud Box  ".to_string()), "00042".to_string())
            .expect("meta bootstrapped");
        assert_eq!(
            reg_fx,
            vec![CloudSyncEffect::RegisterLocalMachine {
                preserved_remote_name: Some("Cloud Box".to_string()),
            }]
        );

        let live_fx = fsm
            .on_local_machine_registered(200_000)
            .expect("registered");
        assert_eq!(
            live_fx,
            vec![CloudSyncEffect::StartLiveStreams {
                meta_offset: "00042".to_string(),
            }]
        );
    }

    #[test]
    fn retryable_errors_apply_exponential_backoff_and_retry_after_override() {
        let mut fsm = CloudSyncMachine::new();
        fsm.begin_bootstrap().expect("begin");
        fsm.on_meta_bootstrapped(None, "0".to_string())
            .expect("meta");
        fsm.on_local_machine_registered(1_000_000).expect("live");

        let e1 = PortError::retryable("temporary 503", None);
        assert_eq!(
            fsm.on_stream_error(&e1, EpochMs(10_000)),
            vec![CloudSyncEffect::ScheduleReconnect { delay_ms: 500 }]
        );
        assert_eq!(
            fsm.on_stream_error(&e1, EpochMs(10_500)),
            vec![CloudSyncEffect::ScheduleReconnect { delay_ms: 1_000 }]
        );
        assert_eq!(
            fsm.on_stream_error(&e1, EpochMs(11_500)),
            vec![CloudSyncEffect::ScheduleReconnect { delay_ms: 2_000 }]
        );

        let rate_limited = PortError::retryable("rate limited", Some(4_500));
        assert_eq!(
            fsm.on_stream_error(&rate_limited, EpochMs(13_500)),
            vec![CloudSyncEffect::ScheduleReconnect { delay_ms: 4_500 }]
        );

        assert_eq!(
            fsm.on_token_tick(EpochMs(950_000)),
            vec![CloudSyncEffect::RefreshAuthToken]
        );
        fsm.on_stream_connected();
        assert_eq!(
            fsm.on_stream_error(&e1, EpochMs(20_000)),
            vec![CloudSyncEffect::ScheduleReconnect { delay_ms: 500 }]
        );
    }

    #[test]
    fn auth_revoked_terminates_fail_closed() {
        let mut fsm = CloudSyncMachine::new();
        fsm.begin_bootstrap().expect("begin");
        fsm.on_meta_bootstrapped(None, "0".to_string())
            .expect("meta");
        fsm.on_local_machine_registered(1_000_000).expect("live");

        let auth_err = PortError::auth_revoked("cli token revoked");
        let fx = fsm.on_stream_error(&auth_err, EpochMs(50_000));
        assert_eq!(
            fx,
            vec![CloudSyncEffect::StopSync {
                reason: "cli token revoked".to_string(),
            }]
        );
        assert!(fsm.is_revoked());
        assert_eq!(
            fsm.phase(),
            &CloudSyncPhase::AuthRevoked {
                reason: "cli token revoked".to_string(),
            }
        );

        let follow_up = fsm.on_stream_error(&PortError::retryable("net", None), EpochMs(51_000));
        assert_eq!(
            follow_up,
            vec![CloudSyncEffect::StopSync {
                reason: "cli token revoked".to_string(),
            }]
        );
    }
}
