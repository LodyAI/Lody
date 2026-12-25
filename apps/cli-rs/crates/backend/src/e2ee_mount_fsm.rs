//! Pure, zero-I/O state machine governing E2EE workspace mounting, upgrade halts,
//! write-grace sealing holds, anti-downgrade locking, and fail-closed revocation wipes.

#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};

/// Pure mount state of an encrypted workspace on a paired machine or client host.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum E2eeWorkspaceMountState {
    #[default]
    Unpaired,
    PairingPrepared {
        pairing_session_id: [u8; 16],
    },
    AwaitingKeyInstall {
        genesis_hash: [u8; 32],
    },
    Unlocked {
        genesis_hash: [u8; 32],
        active_epoch: u32,
        sealing_held: bool,
    },
    UpgradeRequired {
        genesis_hash: [u8; 32],
        required_version: u64,
    },
    LocalDataIncompatible {
        workspace_id: String,
    },
    DowngradeBlocked {
        retained_genesis: [u8; 32],
    },
    RevokedWiping {
        genesis_hash: [u8; 32],
        pending_wipe_persisted: bool,
    },
    Removed,
}

impl E2eeWorkspaceMountState {
    /// Returns `true` only when the workspace is unlocked and can decrypt inbound content.
    #[must_use]
    pub const fn allows_reads(&self) -> bool {
        matches!(self, Self::Unlocked { .. })
    }

    /// Returns `true` only when the workspace is unlocked and `sealing_held` is `false`.
    #[must_use]
    pub const fn allows_writes(&self) -> bool {
        matches!(
            self,
            Self::Unlocked {
                sealing_held: false,
                ..
            }
        )
    }

    /// Returns `true` only when live encrypted sync pulls are permitted.
    #[must_use]
    pub const fn allows_sync_pulls(&self) -> bool {
        matches!(self, Self::Unlocked { .. })
    }

    /// Encrypted workspace mount state machines never fall back to plaintext mounting.
    #[must_use]
    pub const fn allows_plaintext_mount(&self) -> bool {
        false
    }

    /// Returns `true` when the workspace is in a fail-closed blocked, halted, wiping, or removed state.
    #[must_use]
    pub const fn is_fail_closed(&self) -> bool {
        matches!(
            self,
            Self::UpgradeRequired { .. }
                | Self::LocalDataIncompatible { .. }
                | Self::DowngradeBlocked { .. }
                | Self::RevokedWiping { .. }
                | Self::Removed
        )
    }

    /// Whether the periodic sync cycle reads this workspace's ledger. An upgrade halt stays in it:
    /// only a ledger read shows that this version supports what an older one stopped at.
    #[must_use]
    pub const fn wants_periodic_sync(&self) -> bool {
        !self.is_fail_closed() || matches!(self, Self::UpgradeRequired { .. })
    }
}

/// Pure input events driving [`transition`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum E2eeMountEvent {
    PreparePairing {
        pairing_session_id: [u8; 16],
    },
    PairingCancelled,
    PairingAdmitted {
        genesis_hash: [u8; 32],
    },
    KeyInstalled {
        genesis_hash: [u8; 32],
        active_epoch: u32,
    },
    UpgradeRequired {
        required_version: u64,
    },
    WriteGraceExpired,
    WriteGraceRestored {
        active_epoch: u32,
    },
    IncompatibleLocalData {
        workspace_id: String,
    },
    DowngradeDetected {
        retained_genesis: [u8; 32],
    },
    DeviceRevoked,
    WorkspaceRemoved,
    PendingWipePersisted,
    DropWorkspaceSucceeded,
    DropWorkspaceFailed {
        reason: String,
    },
    ResumeWipe,
}

/// Ordered side-effect directives returned by [`transition`] for the runtime shell to execute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum E2eeMountEffect {
    HoldReceiving,
    ReleaseReceiving,
    ClearKeyringUnderHold,
    SetSealingHeld(bool),
    BlockPlaintextFallback,
    ScrubMemoryAndHoldReceiving,
    PersistPendingWipe { genesis_hash: [u8; 32] },
    DropWorkspaceFailClosed,
    DeleteCustodyAndBinding,
    WriteRemovedTombstone,
}

fn wipe_effects(genesis_hash: [u8; 32], include_persist_marker: bool) -> Vec<E2eeMountEffect> {
    let mut effects = Vec::with_capacity(5);
    effects.push(E2eeMountEffect::ScrubMemoryAndHoldReceiving);
    if include_persist_marker {
        effects.push(E2eeMountEffect::PersistPendingWipe { genesis_hash });
    }
    effects.push(E2eeMountEffect::DropWorkspaceFailClosed);
    effects.push(E2eeMountEffect::DeleteCustodyAndBinding);
    effects.push(E2eeMountEffect::WriteRemovedTombstone);
    effects
}

fn state_genesis_or_zero(state: &E2eeWorkspaceMountState) -> [u8; 32] {
    match state {
        E2eeWorkspaceMountState::AwaitingKeyInstall { genesis_hash }
        | E2eeWorkspaceMountState::Unlocked { genesis_hash, .. }
        | E2eeWorkspaceMountState::UpgradeRequired { genesis_hash, .. }
        | E2eeWorkspaceMountState::RevokedWiping { genesis_hash, .. } => *genesis_hash,
        E2eeWorkspaceMountState::DowngradeBlocked { retained_genesis } => *retained_genesis,
        E2eeWorkspaceMountState::Unpaired
        | E2eeWorkspaceMountState::PairingPrepared { .. }
        | E2eeWorkspaceMountState::LocalDataIncompatible { .. }
        | E2eeWorkspaceMountState::Removed => [0u8; 32],
    }
}

/// Pure deterministic transition function for an E2EE workspace mount lifecycle.
#[must_use]
pub fn transition(
    state: E2eeWorkspaceMountState,
    event: E2eeMountEvent,
) -> (E2eeWorkspaceMountState, Vec<E2eeMountEffect>) {
    match state {
        E2eeWorkspaceMountState::Removed => (E2eeWorkspaceMountState::Removed, Vec::new()),

        E2eeWorkspaceMountState::RevokedWiping {
            genesis_hash,
            pending_wipe_persisted,
        } => match event {
            E2eeMountEvent::PendingWipePersisted => (
                E2eeWorkspaceMountState::RevokedWiping {
                    genesis_hash,
                    pending_wipe_persisted: true,
                },
                Vec::new(),
            ),
            E2eeMountEvent::DropWorkspaceSucceeded => {
                (E2eeWorkspaceMountState::Removed, Vec::new())
            }
            E2eeMountEvent::DropWorkspaceFailed { .. } => (
                E2eeWorkspaceMountState::RevokedWiping {
                    genesis_hash,
                    pending_wipe_persisted,
                },
                Vec::new(),
            ),
            E2eeMountEvent::ResumeWipe
            | E2eeMountEvent::DeviceRevoked
            | E2eeMountEvent::WorkspaceRemoved => (
                E2eeWorkspaceMountState::RevokedWiping {
                    genesis_hash,
                    pending_wipe_persisted,
                },
                wipe_effects(genesis_hash, !pending_wipe_persisted),
            ),
            _ => (
                E2eeWorkspaceMountState::RevokedWiping {
                    genesis_hash,
                    pending_wipe_persisted,
                },
                Vec::new(),
            ),
        },

        E2eeWorkspaceMountState::DowngradeBlocked { retained_genesis } => match event {
            E2eeMountEvent::DeviceRevoked | E2eeMountEvent::WorkspaceRemoved => (
                E2eeWorkspaceMountState::RevokedWiping {
                    genesis_hash: retained_genesis,
                    pending_wipe_persisted: false,
                },
                wipe_effects(retained_genesis, true),
            ),
            E2eeMountEvent::DowngradeDetected { .. } => (
                E2eeWorkspaceMountState::DowngradeBlocked { retained_genesis },
                vec![E2eeMountEffect::BlockPlaintextFallback],
            ),
            _ => (
                E2eeWorkspaceMountState::DowngradeBlocked { retained_genesis },
                Vec::new(),
            ),
        },

        E2eeWorkspaceMountState::LocalDataIncompatible { workspace_id } => match event {
            E2eeMountEvent::DeviceRevoked | E2eeMountEvent::WorkspaceRemoved => (
                E2eeWorkspaceMountState::RevokedWiping {
                    genesis_hash: [0u8; 32],
                    pending_wipe_persisted: false,
                },
                wipe_effects([0u8; 32], true),
            ),
            E2eeMountEvent::IncompatibleLocalData { .. } => (
                E2eeWorkspaceMountState::LocalDataIncompatible { workspace_id },
                vec![E2eeMountEffect::BlockPlaintextFallback],
            ),
            _ => (
                E2eeWorkspaceMountState::LocalDataIncompatible { workspace_id },
                Vec::new(),
            ),
        },

        other_state => match event {
            E2eeMountEvent::DeviceRevoked | E2eeMountEvent::WorkspaceRemoved => {
                let genesis_hash = state_genesis_or_zero(&other_state);
                (
                    E2eeWorkspaceMountState::RevokedWiping {
                        genesis_hash,
                        pending_wipe_persisted: false,
                    },
                    wipe_effects(genesis_hash, true),
                )
            }

            E2eeMountEvent::DowngradeDetected { retained_genesis } => (
                E2eeWorkspaceMountState::DowngradeBlocked { retained_genesis },
                vec![
                    E2eeMountEffect::HoldReceiving,
                    E2eeMountEffect::ClearKeyringUnderHold,
                    E2eeMountEffect::BlockPlaintextFallback,
                ],
            ),

            E2eeMountEvent::IncompatibleLocalData { workspace_id } => (
                E2eeWorkspaceMountState::LocalDataIncompatible { workspace_id },
                vec![
                    E2eeMountEffect::HoldReceiving,
                    E2eeMountEffect::ClearKeyringUnderHold,
                    E2eeMountEffect::BlockPlaintextFallback,
                ],
            ),

            E2eeMountEvent::UpgradeRequired { required_version } => match other_state {
                E2eeWorkspaceMountState::AwaitingKeyInstall { genesis_hash }
                | E2eeWorkspaceMountState::Unlocked { genesis_hash, .. } => (
                    E2eeWorkspaceMountState::UpgradeRequired {
                        genesis_hash,
                        required_version,
                    },
                    vec![
                        E2eeMountEffect::HoldReceiving,
                        E2eeMountEffect::ClearKeyringUnderHold,
                        E2eeMountEffect::SetSealingHeld(true),
                    ],
                ),
                E2eeWorkspaceMountState::UpgradeRequired {
                    genesis_hash,
                    required_version: current,
                } => (
                    E2eeWorkspaceMountState::UpgradeRequired {
                        genesis_hash,
                        required_version: current.max(required_version),
                    },
                    vec![
                        E2eeMountEffect::HoldReceiving,
                        E2eeMountEffect::ClearKeyringUnderHold,
                        E2eeMountEffect::SetSealingHeld(true),
                    ],
                ),
                unchanged => (unchanged, Vec::new()),
            },

            E2eeMountEvent::PreparePairing { pairing_session_id } => match other_state {
                E2eeWorkspaceMountState::Unpaired => (
                    E2eeWorkspaceMountState::PairingPrepared { pairing_session_id },
                    Vec::new(),
                ),
                unchanged => (unchanged, Vec::new()),
            },

            E2eeMountEvent::PairingCancelled => match other_state {
                E2eeWorkspaceMountState::PairingPrepared { .. } => {
                    (E2eeWorkspaceMountState::Unpaired, Vec::new())
                }
                unchanged => (unchanged, Vec::new()),
            },

            E2eeMountEvent::PairingAdmitted { genesis_hash } => match other_state {
                E2eeWorkspaceMountState::Unpaired
                | E2eeWorkspaceMountState::PairingPrepared { .. } => (
                    E2eeWorkspaceMountState::AwaitingKeyInstall { genesis_hash },
                    Vec::new(),
                ),
                E2eeWorkspaceMountState::AwaitingKeyInstall {
                    genesis_hash: retained,
                }
                | E2eeWorkspaceMountState::Unlocked {
                    genesis_hash: retained,
                    ..
                } if retained != genesis_hash => (
                    E2eeWorkspaceMountState::DowngradeBlocked {
                        retained_genesis: retained,
                    },
                    vec![
                        E2eeMountEffect::HoldReceiving,
                        E2eeMountEffect::ClearKeyringUnderHold,
                        E2eeMountEffect::BlockPlaintextFallback,
                    ],
                ),
                unchanged => (unchanged, Vec::new()),
            },

            E2eeMountEvent::KeyInstalled {
                genesis_hash,
                active_epoch,
            } => match other_state {
                E2eeWorkspaceMountState::AwaitingKeyInstall {
                    genesis_hash: expected,
                } => {
                    if genesis_hash == expected {
                        (
                            E2eeWorkspaceMountState::Unlocked {
                                genesis_hash,
                                active_epoch,
                                sealing_held: false,
                            },
                            vec![
                                E2eeMountEffect::ReleaseReceiving,
                                E2eeMountEffect::SetSealingHeld(false),
                            ],
                        )
                    } else {
                        (
                            E2eeWorkspaceMountState::DowngradeBlocked {
                                retained_genesis: expected,
                            },
                            vec![
                                E2eeMountEffect::HoldReceiving,
                                E2eeMountEffect::ClearKeyringUnderHold,
                                E2eeMountEffect::BlockPlaintextFallback,
                            ],
                        )
                    }
                }
                E2eeWorkspaceMountState::Unlocked {
                    genesis_hash: expected,
                    sealing_held,
                    ..
                } => {
                    if genesis_hash == expected {
                        (
                            E2eeWorkspaceMountState::Unlocked {
                                genesis_hash,
                                active_epoch,
                                sealing_held,
                            },
                            Vec::new(),
                        )
                    } else {
                        (
                            E2eeWorkspaceMountState::DowngradeBlocked {
                                retained_genesis: expected,
                            },
                            vec![
                                E2eeMountEffect::HoldReceiving,
                                E2eeMountEffect::ClearKeyringUnderHold,
                                E2eeMountEffect::BlockPlaintextFallback,
                            ],
                        )
                    }
                }
                unchanged => (unchanged, Vec::new()),
            },

            E2eeMountEvent::WriteGraceExpired => match other_state {
                E2eeWorkspaceMountState::Unlocked {
                    genesis_hash,
                    active_epoch,
                    sealing_held,
                } => {
                    let fx = if sealing_held {
                        Vec::new()
                    } else {
                        vec![E2eeMountEffect::SetSealingHeld(true)]
                    };
                    (
                        E2eeWorkspaceMountState::Unlocked {
                            genesis_hash,
                            active_epoch,
                            sealing_held: true,
                        },
                        fx,
                    )
                }
                unchanged => (unchanged, Vec::new()),
            },

            E2eeMountEvent::WriteGraceRestored { active_epoch } => match other_state {
                E2eeWorkspaceMountState::Unlocked {
                    genesis_hash,
                    sealing_held,
                    ..
                } => {
                    let fx = if sealing_held {
                        vec![E2eeMountEffect::SetSealingHeld(false)]
                    } else {
                        Vec::new()
                    };
                    (
                        E2eeWorkspaceMountState::Unlocked {
                            genesis_hash,
                            active_epoch,
                            sealing_held: false,
                        },
                        fx,
                    )
                }
                unchanged => (unchanged, Vec::new()),
            },

            E2eeMountEvent::PendingWipePersisted
            | E2eeMountEvent::DropWorkspaceSucceeded
            | E2eeMountEvent::DropWorkspaceFailed { .. }
            | E2eeMountEvent::ResumeWipe => (other_state, Vec::new()),
        },
    }
}
