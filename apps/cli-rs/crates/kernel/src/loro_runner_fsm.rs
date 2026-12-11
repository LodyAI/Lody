#![forbid(unsafe_code)]

use crate::KernelError;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum LoroRunnerPhase {
    Idle {
        dirty: bool,
    },
    Draining,
    SpawningAcp {
        turn_id: String,
        assistant_id: String,
        started_at_ms: u64,
    },
    RunningTurn {
        turn_id: String,
        assistant_id: String,
        started_at_ms: u64,
        last_output_at_ms: u64,
        current_action: Option<String>,
        pending_permissions: BTreeMap<String, String>,
        cancelling: bool,
    },
    WaitingPermission {
        turn_id: String,
        assistant_id: String,
        started_at_ms: u64,
        last_output_at_ms: u64,
        pending_permissions: BTreeMap<String, String>,
        cancelling: bool,
    },
    Archived,
}

impl LoroRunnerPhase {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Idle { .. } => "idle",
            Self::Draining => "draining",
            Self::SpawningAcp { .. } => "spawning_acp",
            Self::RunningTurn { .. } => "running_turn",
            Self::WaitingPermission { .. } => "waiting_permission",
            Self::Archived => "archived",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoroRunnerLiveSnapshot {
    pub state: &'static str,
    pub turn_started_at: Option<u64>,
    pub last_output_at: Option<u64>,
    pub current_action: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoroRunnerEvent {
    ScheduleDrain,
    TurnDequeued {
        turn_id: String,
        assistant_id: String,
    },
    AcpReady,
    OutputObserved,
    PermissionRequested {
        request_id: String,
        tool_call_id: String,
    },
    PermissionResolved {
        request_id: String,
    },
    CancelRequested {
        marker: Option<String>,
    },
    TurnCompleted {
        cancelled: bool,
    },
    DrainExhausted,
    ArchiveRequested,
    ShutdownRequested,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoroRunnerEffect {
    StartDrainLoop,
    ContinueDrainLoop,
    SendAcpCancel,
    SendAcpPermissionReply { request_id: String },
    PublishRunningMeta,
    TerminateWarmAgent,
    ClearPresence,
}

#[derive(Debug, Clone)]
pub struct LoroRunnerMachine {
    session_id: String,
    phase: LoroRunnerPhase,
    seen_cancel_markers: BTreeSet<String>,
    pending_redrain: bool,
    cancel_requested_during_spawn: bool,
    last_turn_was_cancelled: bool,
    last_output_at_ms: Option<u64>,
}

impl LoroRunnerMachine {
    pub fn new(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            phase: LoroRunnerPhase::Idle { dirty: false },
            seen_cancel_markers: BTreeSet::new(),
            pending_redrain: false,
            cancel_requested_during_spawn: false,
            last_turn_was_cancelled: false,
            last_output_at_ms: None,
        }
    }

    pub fn phase(&self) -> &LoroRunnerPhase {
        &self.phase
    }

    pub fn is_busy(&self) -> bool {
        matches!(
            self.phase,
            LoroRunnerPhase::Draining
                | LoroRunnerPhase::SpawningAcp { .. }
                | LoroRunnerPhase::RunningTurn { .. }
                | LoroRunnerPhase::WaitingPermission { .. }
        )
    }

    pub fn is_archived(&self) -> bool {
        matches!(self.phase, LoroRunnerPhase::Archived)
    }

    pub fn is_cancelling(&self) -> bool {
        match &self.phase {
            LoroRunnerPhase::SpawningAcp { .. } => self.cancel_requested_during_spawn,
            LoroRunnerPhase::RunningTurn { cancelling, .. }
            | LoroRunnerPhase::WaitingPermission { cancelling, .. } => *cancelling,
            LoroRunnerPhase::Archived => true,
            LoroRunnerPhase::Idle { .. } | LoroRunnerPhase::Draining => false,
        }
    }

    pub fn last_turn_was_cancelled(&self) -> bool {
        self.last_turn_was_cancelled
    }

    pub fn has_pending_permission(&self, request_id: &str) -> bool {
        match &self.phase {
            LoroRunnerPhase::WaitingPermission {
                pending_permissions,
                ..
            }
            | LoroRunnerPhase::RunningTurn {
                pending_permissions,
                ..
            } => pending_permissions.contains_key(request_id),
            _ => false,
        }
    }

    pub fn live_snapshot(&self) -> LoroRunnerLiveSnapshot {
        match &self.phase {
            LoroRunnerPhase::Idle { .. }
            | LoroRunnerPhase::Draining
            | LoroRunnerPhase::Archived => LoroRunnerLiveSnapshot {
                state: "idle",
                turn_started_at: None,
                last_output_at: self.last_output_at_ms,
                current_action: None,
            },
            LoroRunnerPhase::SpawningAcp { started_at_ms, .. } => LoroRunnerLiveSnapshot {
                state: "initializing",
                turn_started_at: Some(*started_at_ms),
                last_output_at: Some(*started_at_ms),
                current_action: Some("initializing".to_string()),
            },
            LoroRunnerPhase::RunningTurn {
                started_at_ms,
                last_output_at_ms,
                current_action,
                ..
            } => LoroRunnerLiveSnapshot {
                state: "running",
                turn_started_at: Some(*started_at_ms),
                last_output_at: Some(*last_output_at_ms),
                current_action: current_action.clone(),
            },
            LoroRunnerPhase::WaitingPermission {
                started_at_ms,
                last_output_at_ms,
                ..
            } => LoroRunnerLiveSnapshot {
                state: "waiting",
                turn_started_at: Some(*started_at_ms),
                last_output_at: Some(*last_output_at_ms),
                current_action: Some("waiting_permission".to_string()),
            },
        }
    }

    pub fn step(
        &mut self,
        event: LoroRunnerEvent,
        now_ms: u64,
    ) -> Result<Vec<LoroRunnerEffect>, KernelError> {
        match event {
            LoroRunnerEvent::ScheduleDrain => match self.phase {
                LoroRunnerPhase::Idle { .. } => {
                    self.pending_redrain = false;
                    self.phase = LoroRunnerPhase::Draining;
                    Ok(vec![LoroRunnerEffect::StartDrainLoop])
                }
                LoroRunnerPhase::Draining
                | LoroRunnerPhase::SpawningAcp { .. }
                | LoroRunnerPhase::RunningTurn { .. }
                | LoroRunnerPhase::WaitingPermission { .. } => {
                    self.pending_redrain = true;
                    Ok(Vec::new())
                }
                LoroRunnerPhase::Archived => Ok(Vec::new()),
            },
            LoroRunnerEvent::TurnDequeued {
                turn_id,
                assistant_id,
            } => match &self.phase {
                LoroRunnerPhase::Draining => {
                    self.last_turn_was_cancelled = false;
                    self.cancel_requested_during_spawn = false;
                    self.last_output_at_ms = Some(now_ms);
                    self.phase = LoroRunnerPhase::SpawningAcp {
                        turn_id,
                        assistant_id,
                        started_at_ms: now_ms,
                    };
                    Ok(Vec::new())
                }
                LoroRunnerPhase::Archived => Err(KernelError::SessionArchived {
                    session_id: self.session_id.clone(),
                }),
                LoroRunnerPhase::SpawningAcp {
                    turn_id: active, ..
                }
                | LoroRunnerPhase::RunningTurn {
                    turn_id: active, ..
                }
                | LoroRunnerPhase::WaitingPermission {
                    turn_id: active, ..
                } => Err(KernelError::TurnAlreadyActive {
                    turn_id: active.clone(),
                }),
                LoroRunnerPhase::Idle { .. } => Err(KernelError::InvalidTransition {
                    from: self.phase.name().to_string(),
                    event: "turn_dequeued".to_string(),
                }),
            },
            LoroRunnerEvent::AcpReady => {
                match std::mem::replace(&mut self.phase, LoroRunnerPhase::Draining) {
                    LoroRunnerPhase::SpawningAcp {
                        turn_id,
                        assistant_id,
                        started_at_ms,
                    } => {
                        self.last_output_at_ms = Some(now_ms);
                        self.phase = LoroRunnerPhase::RunningTurn {
                            turn_id,
                            assistant_id,
                            started_at_ms,
                            last_output_at_ms: now_ms,
                            current_action: Some("running".to_string()),
                            pending_permissions: BTreeMap::new(),
                            cancelling: self.cancel_requested_during_spawn,
                        };
                        Ok(vec![LoroRunnerEffect::PublishRunningMeta])
                    }
                    other => {
                        let from = other.name().to_string();
                        self.phase = other;
                        if matches!(self.phase, LoroRunnerPhase::Archived) {
                            Err(KernelError::SessionArchived {
                                session_id: self.session_id.clone(),
                            })
                        } else {
                            Err(KernelError::InvalidTransition {
                                from,
                                event: "acp_ready".to_string(),
                            })
                        }
                    }
                }
            }
            LoroRunnerEvent::OutputObserved => {
                match &mut self.phase {
                    LoroRunnerPhase::RunningTurn {
                        last_output_at_ms, ..
                    }
                    | LoroRunnerPhase::WaitingPermission {
                        last_output_at_ms, ..
                    } => {
                        *last_output_at_ms = now_ms;
                        self.last_output_at_ms = Some(now_ms);
                    }
                    _ => {}
                }
                Ok(Vec::new())
            }
            LoroRunnerEvent::PermissionRequested {
                request_id,
                tool_call_id,
            } => {
                let current = std::mem::replace(&mut self.phase, LoroRunnerPhase::Draining);
                match current {
                    LoroRunnerPhase::RunningTurn {
                        turn_id,
                        assistant_id,
                        started_at_ms,
                        mut pending_permissions,
                        cancelling,
                        ..
                    }
                    | LoroRunnerPhase::WaitingPermission {
                        turn_id,
                        assistant_id,
                        started_at_ms,
                        mut pending_permissions,
                        cancelling,
                        ..
                    } => {
                        pending_permissions.insert(request_id, tool_call_id);
                        self.last_output_at_ms = Some(now_ms);
                        self.phase = LoroRunnerPhase::WaitingPermission {
                            turn_id,
                            assistant_id,
                            started_at_ms,
                            last_output_at_ms: now_ms,
                            pending_permissions,
                            cancelling,
                        };
                        Ok(Vec::new())
                    }
                    other => {
                        let from = other.name().to_string();
                        self.phase = other;
                        if matches!(self.phase, LoroRunnerPhase::Archived) {
                            Err(KernelError::SessionArchived {
                                session_id: self.session_id.clone(),
                            })
                        } else {
                            Err(KernelError::InvalidTransition {
                                from,
                                event: "permission_requested".to_string(),
                            })
                        }
                    }
                }
            }
            LoroRunnerEvent::PermissionResolved { request_id } => {
                if matches!(self.phase, LoroRunnerPhase::Archived) {
                    return Err(KernelError::SessionArchived {
                        session_id: self.session_id.clone(),
                    });
                }
                let current = std::mem::replace(&mut self.phase, LoroRunnerPhase::Draining);
                match current {
                    LoroRunnerPhase::WaitingPermission {
                        turn_id,
                        assistant_id,
                        started_at_ms,
                        last_output_at_ms,
                        mut pending_permissions,
                        cancelling,
                    } => {
                        if pending_permissions.remove(&request_id).is_none() {
                            self.phase = LoroRunnerPhase::WaitingPermission {
                                turn_id,
                                assistant_id,
                                started_at_ms,
                                last_output_at_ms,
                                pending_permissions,
                                cancelling,
                            };
                            return Err(KernelError::PermissionNotPending { request_id });
                        }
                        if pending_permissions.is_empty() {
                            self.phase = LoroRunnerPhase::RunningTurn {
                                turn_id,
                                assistant_id,
                                started_at_ms,
                                last_output_at_ms,
                                current_action: Some("running".to_string()),
                                pending_permissions,
                                cancelling,
                            };
                            Ok(vec![
                                LoroRunnerEffect::SendAcpPermissionReply { request_id },
                                LoroRunnerEffect::PublishRunningMeta,
                            ])
                        } else {
                            self.phase = LoroRunnerPhase::WaitingPermission {
                                turn_id,
                                assistant_id,
                                started_at_ms,
                                last_output_at_ms,
                                pending_permissions,
                                cancelling,
                            };
                            Ok(vec![LoroRunnerEffect::SendAcpPermissionReply {
                                request_id,
                            }])
                        }
                    }
                    other => {
                        self.phase = other;
                        Err(KernelError::PermissionNotPending { request_id })
                    }
                }
            }
            LoroRunnerEvent::CancelRequested { marker } => {
                if let Some(m) = marker {
                    let trimmed = m.trim();
                    if trimmed.is_empty() || !self.seen_cancel_markers.insert(trimmed.to_string()) {
                        return Ok(Vec::new());
                    }
                }
                match &mut self.phase {
                    LoroRunnerPhase::SpawningAcp { .. } => {
                        self.cancel_requested_during_spawn = true;
                        self.last_turn_was_cancelled = true;
                        Ok(vec![LoroRunnerEffect::SendAcpCancel])
                    }
                    LoroRunnerPhase::RunningTurn { cancelling, .. }
                    | LoroRunnerPhase::WaitingPermission { cancelling, .. } => {
                        *cancelling = true;
                        self.last_turn_was_cancelled = true;
                        Ok(vec![LoroRunnerEffect::SendAcpCancel])
                    }
                    LoroRunnerPhase::Draining => {
                        self.last_turn_was_cancelled = true;
                        Ok(vec![LoroRunnerEffect::SendAcpCancel])
                    }
                    LoroRunnerPhase::Idle { .. } | LoroRunnerPhase::Archived => Ok(Vec::new()),
                }
            }
            LoroRunnerEvent::TurnCompleted { cancelled } => match &self.phase {
                LoroRunnerPhase::SpawningAcp { .. }
                | LoroRunnerPhase::RunningTurn { .. }
                | LoroRunnerPhase::WaitingPermission { .. } => {
                    self.last_turn_was_cancelled = cancelled || self.is_cancelling();
                    self.cancel_requested_during_spawn = false;
                    self.phase = LoroRunnerPhase::Draining;
                    Ok(Vec::new())
                }
                LoroRunnerPhase::Archived => {
                    self.last_turn_was_cancelled = true;
                    self.cancel_requested_during_spawn = false;
                    Ok(Vec::new())
                }
                LoroRunnerPhase::Idle { .. } | LoroRunnerPhase::Draining => {
                    Err(KernelError::InvalidTransition {
                        from: self.phase.name().to_string(),
                        event: "turn_completed".to_string(),
                    })
                }
            },
            LoroRunnerEvent::DrainExhausted => match self.phase {
                LoroRunnerPhase::Draining => {
                    if self.pending_redrain {
                        self.pending_redrain = false;
                        Ok(vec![LoroRunnerEffect::ContinueDrainLoop])
                    } else {
                        self.phase = LoroRunnerPhase::Idle { dirty: false };
                        Ok(Vec::new())
                    }
                }
                LoroRunnerPhase::Archived => Ok(Vec::new()),
                _ => {
                    self.pending_redrain = false;
                    self.phase = LoroRunnerPhase::Idle { dirty: false };
                    Ok(Vec::new())
                }
            },
            LoroRunnerEvent::ArchiveRequested => {
                if matches!(self.phase, LoroRunnerPhase::Archived) {
                    return Ok(Vec::new());
                }
                self.pending_redrain = false;
                self.cancel_requested_during_spawn = false;
                self.last_turn_was_cancelled = true;
                self.phase = LoroRunnerPhase::Archived;
                Ok(vec![
                    LoroRunnerEffect::TerminateWarmAgent,
                    LoroRunnerEffect::ClearPresence,
                ])
            }
            LoroRunnerEvent::ShutdownRequested => {
                self.pending_redrain = false;
                self.cancel_requested_during_spawn = false;
                self.last_turn_was_cancelled = true;
                if !matches!(self.phase, LoroRunnerPhase::Archived) {
                    self.phase = LoroRunnerPhase::Idle { dirty: false };
                }
                Ok(vec![LoroRunnerEffect::TerminateWarmAgent])
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_turn_lifecycle_and_dirty_redrain() {
        let mut fsm = LoroRunnerMachine::new("sess-1");
        assert_eq!(fsm.live_snapshot().state, "idle");

        let fx = fsm
            .step(LoroRunnerEvent::ScheduleDrain, 100)
            .expect("drain");
        assert_eq!(fx, vec![LoroRunnerEffect::StartDrainLoop]);
        assert!(fsm.is_busy());

        fsm.step(
            LoroRunnerEvent::TurnDequeued {
                turn_id: "t1".to_string(),
                assistant_id: "a1".to_string(),
            },
            110,
        )
        .expect("dequeue");
        assert_eq!(fsm.live_snapshot().state, "initializing");

        let fx = fsm.step(LoroRunnerEvent::AcpReady, 120).expect("ready");
        assert_eq!(fx, vec![LoroRunnerEffect::PublishRunningMeta]);
        assert_eq!(fsm.live_snapshot().state, "running");

        let fx = fsm
            .step(LoroRunnerEvent::ScheduleDrain, 125)
            .expect("dirty");
        assert!(fx.is_empty());

        fsm.step(LoroRunnerEvent::OutputObserved, 130).expect("out");
        assert_eq!(fsm.live_snapshot().last_output_at, Some(130));

        fsm.step(LoroRunnerEvent::TurnCompleted { cancelled: false }, 140)
            .expect("complete");
        assert!(!fsm.last_turn_was_cancelled());

        let fx = fsm
            .step(LoroRunnerEvent::DrainExhausted, 150)
            .expect("redrain");
        assert_eq!(fx, vec![LoroRunnerEffect::ContinueDrainLoop]);
        assert!(fsm.is_busy());

        let fx = fsm
            .step(LoroRunnerEvent::DrainExhausted, 160)
            .expect("idle");
        assert!(fx.is_empty());
        assert!(!fsm.is_busy());
        assert_eq!(fsm.live_snapshot().state, "idle");
    }

    #[test]
    fn permission_wait_requires_all_pending_permissions_resolved() {
        let mut fsm = LoroRunnerMachine::new("sess-2");
        fsm.step(LoroRunnerEvent::ScheduleDrain, 1).expect("drain");
        fsm.step(
            LoroRunnerEvent::TurnDequeued {
                turn_id: "t1".to_string(),
                assistant_id: "a1".to_string(),
            },
            2,
        )
        .expect("dequeue");
        fsm.step(LoroRunnerEvent::AcpReady, 3).expect("ready");

        fsm.step(
            LoroRunnerEvent::PermissionRequested {
                request_id: "p1".to_string(),
                tool_call_id: "tc1".to_string(),
            },
            4,
        )
        .expect("p1");
        fsm.step(
            LoroRunnerEvent::PermissionRequested {
                request_id: "p2".to_string(),
                tool_call_id: "tc2".to_string(),
            },
            5,
        )
        .expect("p2");
        assert_eq!(fsm.live_snapshot().state, "waiting");

        let err = fsm
            .step(
                LoroRunnerEvent::PermissionResolved {
                    request_id: "unknown".to_string(),
                },
                6,
            )
            .expect_err("unknown perm rejected");
        assert!(matches!(err, KernelError::PermissionNotPending { .. }));

        let fx1 = fsm
            .step(
                LoroRunnerEvent::PermissionResolved {
                    request_id: "p1".to_string(),
                },
                7,
            )
            .expect("resolve p1");
        assert_eq!(
            fx1,
            vec![LoroRunnerEffect::SendAcpPermissionReply {
                request_id: "p1".to_string()
            }]
        );
        assert_eq!(fsm.live_snapshot().state, "waiting");

        let fx2 = fsm
            .step(
                LoroRunnerEvent::PermissionResolved {
                    request_id: "p2".to_string(),
                },
                8,
            )
            .expect("resolve p2");
        assert_eq!(
            fx2,
            vec![
                LoroRunnerEffect::SendAcpPermissionReply {
                    request_id: "p2".to_string()
                },
                LoroRunnerEffect::PublishRunningMeta,
            ]
        );
        assert_eq!(fsm.live_snapshot().state, "running");
    }

    #[test]
    fn cancel_markers_deduplicate_and_archive_is_mutually_exclusive_with_turns() {
        let mut fsm = LoroRunnerMachine::new("sess-3");
        fsm.step(LoroRunnerEvent::ScheduleDrain, 1).expect("drain");
        fsm.step(
            LoroRunnerEvent::TurnDequeued {
                turn_id: "t1".to_string(),
                assistant_id: "a1".to_string(),
            },
            2,
        )
        .expect("dequeue");
        fsm.step(LoroRunnerEvent::AcpReady, 3).expect("ready");

        let fx1 = fsm
            .step(
                LoroRunnerEvent::CancelRequested {
                    marker: Some("c-1".to_string()),
                },
                4,
            )
            .expect("cancel 1");
        assert_eq!(fx1, vec![LoroRunnerEffect::SendAcpCancel]);
        assert!(fsm.is_cancelling());

        let fx2 = fsm
            .step(
                LoroRunnerEvent::CancelRequested {
                    marker: Some("c-1".to_string()),
                },
                5,
            )
            .expect("dedup cancel");
        assert!(fx2.is_empty());

        let arch_fx = fsm
            .step(LoroRunnerEvent::ArchiveRequested, 6)
            .expect("archive");
        assert_eq!(
            arch_fx,
            vec![
                LoroRunnerEffect::TerminateWarmAgent,
                LoroRunnerEffect::ClearPresence,
            ]
        );
        assert!(fsm.is_archived());

        let err = fsm
            .step(
                LoroRunnerEvent::TurnDequeued {
                    turn_id: "t2".to_string(),
                    assistant_id: "a2".to_string(),
                },
                7,
            )
            .expect_err("archived rejects turn");
        assert!(matches!(err, KernelError::SessionArchived { .. }));

        let drain_fx = fsm.step(LoroRunnerEvent::ScheduleDrain, 8).expect("noop");
        assert!(drain_fx.is_empty());
    }
}
