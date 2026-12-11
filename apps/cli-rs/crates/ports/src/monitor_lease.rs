#![forbid(unsafe_code)]

use crate::effects::EpochMs;
use crate::machine_monitor::MachineMonitorObserverState;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum MonitorLeasePhase {
    Idle {
        last_force_sample_at_ms: u64,
    },
    Leased {
        active_until_ms: u64,
        last_force_sample_at_ms: u64,
        next_sample_at_ms: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MonitorLeaseEffect {
    StartSampling,
    SampleNow,
    StopSampling,
}

#[derive(Debug, Clone)]
pub struct MonitorLeaseMachine {
    machine_id: String,
    sample_interval_ms: u64,
    phase: MonitorLeasePhase,
}

impl MonitorLeaseMachine {
    pub fn new(machine_id: impl Into<String>, sample_interval_ms: u64) -> Self {
        Self {
            machine_id: machine_id.into(),
            sample_interval_ms: sample_interval_ms.max(1),
            phase: MonitorLeasePhase::Idle {
                last_force_sample_at_ms: 0,
            },
        }
    }

    pub fn phase(&self) -> &MonitorLeasePhase {
        &self.phase
    }

    pub fn is_leased(&self) -> bool {
        matches!(self.phase, MonitorLeasePhase::Leased { .. })
    }

    pub fn on_observers_updated(
        &mut self,
        observers: &[MachineMonitorObserverState],
        now: EpochMs,
    ) -> Vec<MonitorLeaseEffect> {
        let now_ms = now.as_u64();
        let mut max_expires_at_ms: Option<u64> = None;
        let mut newest_force_at_ms: u64 = 0;

        for obs in observers {
            if obs.kind != "observer"
                || obs.protocol_version != 1
                || obs.machine_id != self.machine_id
                || obs.expires_at_ms <= now_ms
            {
                continue;
            }
            max_expires_at_ms = Some(
                max_expires_at_ms.map_or(obs.expires_at_ms, |prev| prev.max(obs.expires_at_ms)),
            );
            if let Some(force_at) = obs.force_sample_at_ms {
                newest_force_at_ms = newest_force_at_ms.max(force_at);
            }
        }

        match (max_expires_at_ms, &self.phase) {
            (None, MonitorLeasePhase::Idle { .. }) => Vec::new(),
            (
                None,
                MonitorLeasePhase::Leased {
                    last_force_sample_at_ms,
                    ..
                },
            ) => {
                self.phase = MonitorLeasePhase::Idle {
                    last_force_sample_at_ms: *last_force_sample_at_ms,
                };
                vec![MonitorLeaseEffect::StopSampling]
            }
            (
                Some(active_until_ms),
                MonitorLeasePhase::Idle {
                    last_force_sample_at_ms,
                },
            ) => {
                let updated_force = (*last_force_sample_at_ms).max(newest_force_at_ms);
                self.phase = MonitorLeasePhase::Leased {
                    active_until_ms,
                    last_force_sample_at_ms: updated_force,
                    next_sample_at_ms: now_ms.saturating_add(self.sample_interval_ms),
                };
                vec![
                    MonitorLeaseEffect::StartSampling,
                    MonitorLeaseEffect::SampleNow,
                ]
            }
            (
                Some(active_until_ms),
                MonitorLeasePhase::Leased {
                    last_force_sample_at_ms,
                    next_sample_at_ms,
                    ..
                },
            ) => {
                let force_triggered = newest_force_at_ms > *last_force_sample_at_ms;
                let updated_force = (*last_force_sample_at_ms).max(newest_force_at_ms);
                let updated_next = if force_triggered {
                    now_ms.saturating_add(self.sample_interval_ms)
                } else {
                    *next_sample_at_ms
                };
                self.phase = MonitorLeasePhase::Leased {
                    active_until_ms,
                    last_force_sample_at_ms: updated_force,
                    next_sample_at_ms: updated_next,
                };
                if force_triggered {
                    vec![MonitorLeaseEffect::SampleNow]
                } else {
                    Vec::new()
                }
            }
        }
    }

    pub fn on_tick(&mut self, now: EpochMs) -> Vec<MonitorLeaseEffect> {
        let now_ms = now.as_u64();
        match &mut self.phase {
            MonitorLeasePhase::Idle { .. } => Vec::new(),
            MonitorLeasePhase::Leased {
                active_until_ms,
                last_force_sample_at_ms,
                next_sample_at_ms,
            } => {
                if now_ms >= *active_until_ms {
                    let preserved_force = *last_force_sample_at_ms;
                    self.phase = MonitorLeasePhase::Idle {
                        last_force_sample_at_ms: preserved_force,
                    };
                    return vec![MonitorLeaseEffect::StopSampling];
                }
                if now_ms >= *next_sample_at_ms {
                    *next_sample_at_ms = now_ms.saturating_add(self.sample_interval_ms);
                    return vec![MonitorLeaseEffect::SampleNow];
                }
                Vec::new()
            }
        }
    }

    pub fn mark_stopped(&mut self) {
        if let MonitorLeasePhase::Leased {
            last_force_sample_at_ms,
            ..
        } = self.phase
        {
            self.phase = MonitorLeasePhase::Idle {
                last_force_sample_at_ms,
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::{ClockPort, VirtualClock};

    fn make_observer(
        machine_id: &str,
        protocol_version: u32,
        kind: &str,
        expires_at_ms: u64,
        force_sample_at_ms: Option<u64>,
    ) -> MachineMonitorObserverState {
        MachineMonitorObserverState {
            kind: kind.to_string(),
            protocol_version,
            machine_id: machine_id.to_string(),
            observer_id: "obs-1".to_string(),
            updated_at_ms: 1_000,
            expires_at_ms,
            force_sample_at_ms,
        }
    }

    #[test]
    fn ignores_foreign_expired_and_invalid_observers() {
        let clock = VirtualClock::new(10_000);
        let mut fsm = MonitorLeaseMachine::new("m-local", 2_000);

        let observers = vec![
            make_observer("m-other", 1, "observer", 20_000, None),
            make_observer("m-local", 2, "observer", 20_000, None),
            make_observer("m-local", 1, "snapshot", 20_000, None),
            make_observer("m-local", 1, "observer", 10_000, None),
        ];

        let fx = fsm.on_observers_updated(&observers, clock.now_epoch_ms());
        assert!(fx.is_empty());
        assert!(!fsm.is_leased());
    }

    #[test]
    fn valid_observer_starts_sampling_honors_force_bump_and_stops_on_expiry() {
        let clock = VirtualClock::new(10_000);
        let mut fsm = MonitorLeaseMachine::new("m-local", 2_000);

        let obs1 = vec![make_observer(
            "m-local",
            1,
            "observer",
            15_000,
            Some(10_000),
        )];
        let fx = fsm.on_observers_updated(&obs1, clock.now_epoch_ms());
        assert_eq!(
            fx,
            vec![
                MonitorLeaseEffect::StartSampling,
                MonitorLeaseEffect::SampleNow,
            ]
        );
        assert!(fsm.is_leased());

        let fx_dup = fsm.on_observers_updated(&obs1, clock.now_epoch_ms());
        assert!(fx_dup.is_empty());

        clock.advance_ms(500);
        let obs_force = vec![make_observer(
            "m-local",
            1,
            "observer",
            15_000,
            Some(10_500),
        )];
        let fx_force = fsm.on_observers_updated(&obs_force, clock.now_epoch_ms());
        assert_eq!(fx_force, vec![MonitorLeaseEffect::SampleNow]);

        clock.advance_ms(1_999);
        assert!(fsm.on_tick(clock.now_epoch_ms()).is_empty());

        clock.advance_ms(1);
        assert_eq!(
            fsm.on_tick(clock.now_epoch_ms()),
            vec![MonitorLeaseEffect::SampleNow]
        );

        clock.advance_ms(2_500);
        assert_eq!(
            fsm.on_tick(clock.now_epoch_ms()),
            vec![MonitorLeaseEffect::StopSampling]
        );
        assert!(!fsm.is_leased());
    }
}
