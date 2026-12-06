#![forbid(unsafe_code)]

use lody_ports::{AcpProtocolVersion, PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum AcpProtocolPhase {
    Uninitialized,
    Negotiated {
        version: AcpProtocolVersion,
        supports_resume: bool,
    },
    Authenticating {
        version: AcpProtocolVersion,
        method_id: String,
        pending_elicitation_id: Option<String>,
    },
    Ready {
        version: AcpProtocolVersion,
        acp_session_id: String,
    },
    InTurn {
        version: AcpProtocolVersion,
        acp_session_id: String,
        pending_permissions: BTreeSet<String>,
    },
    Cancelling {
        version: AcpProtocolVersion,
        acp_session_id: String,
    },
    Closed,
}

impl AcpProtocolPhase {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Uninitialized => "uninitialized",
            Self::Negotiated { .. } => "negotiated",
            Self::Authenticating { .. } => "authenticating",
            Self::Ready { .. } => "ready",
            Self::InTurn { .. } => "in_turn",
            Self::Cancelling { .. } => "cancelling",
            Self::Closed => "closed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcpSessionOpenMethod {
    Resume { session_id: String },
    New,
}

#[derive(Debug, Clone)]
pub struct AcpProtocolMachine {
    phase: AcpProtocolPhase,
}

impl Default for AcpProtocolMachine {
    fn default() -> Self {
        Self::new()
    }
}

impl AcpProtocolMachine {
    pub fn new() -> Self {
        Self {
            phase: AcpProtocolPhase::Uninitialized,
        }
    }

    pub fn phase(&self) -> &AcpProtocolPhase {
        &self.phase
    }

    pub fn protocol_version(&self) -> Option<AcpProtocolVersion> {
        match &self.phase {
            AcpProtocolPhase::Negotiated { version, .. }
            | AcpProtocolPhase::Authenticating { version, .. }
            | AcpProtocolPhase::Ready { version, .. }
            | AcpProtocolPhase::InTurn { version, .. }
            | AcpProtocolPhase::Cancelling { version, .. } => Some(*version),
            AcpProtocolPhase::Uninitialized | AcpProtocolPhase::Closed => None,
        }
    }

    pub fn acp_session_id(&self) -> Option<&str> {
        match &self.phase {
            AcpProtocolPhase::Ready { acp_session_id, .. }
            | AcpProtocolPhase::InTurn { acp_session_id, .. }
            | AcpProtocolPhase::Cancelling { acp_session_id, .. } => Some(acp_session_id.as_str()),
            _ => None,
        }
    }

    pub fn is_in_turn(&self) -> bool {
        matches!(
            self.phase,
            AcpProtocolPhase::InTurn { .. } | AcpProtocolPhase::Cancelling { .. }
        )
    }

    pub fn on_initialized(
        &mut self,
        version: AcpProtocolVersion,
        supports_resume: bool,
    ) -> PortResult<()> {
        match self.phase {
            AcpProtocolPhase::Uninitialized => {
                self.phase = AcpProtocolPhase::Negotiated {
                    version,
                    supports_resume,
                };
                Ok(())
            }
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                format!("cannot initialize ACP from phase '{}'", self.phase.name()),
            )),
        }
    }

    pub fn on_auth_started(&mut self, method_id: impl Into<String>) -> PortResult<()> {
        match self.phase {
            AcpProtocolPhase::Negotiated { version, .. } => {
                self.phase = AcpProtocolPhase::Authenticating {
                    version,
                    method_id: method_id.into(),
                    pending_elicitation_id: None,
                };
                Ok(())
            }
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                format!("cannot start ACP auth from phase '{}'", self.phase.name()),
            )),
        }
    }

    pub fn on_auth_elicitation(&mut self, elicitation_id: impl Into<String>) -> PortResult<()> {
        match &mut self.phase {
            AcpProtocolPhase::Authenticating {
                pending_elicitation_id,
                ..
            } => {
                *pending_elicitation_id = Some(elicitation_id.into());
                Ok(())
            }
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "cannot record ACP elicitation in phase '{}'",
                    self.phase.name()
                ),
            )),
        }
    }

    pub fn on_auth_completed(&mut self, supports_resume: bool) -> PortResult<()> {
        match self.phase {
            AcpProtocolPhase::Authenticating { version, .. } => {
                self.phase = AcpProtocolPhase::Negotiated {
                    version,
                    supports_resume,
                };
                Ok(())
            }
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "cannot complete ACP auth from phase '{}'",
                    self.phase.name()
                ),
            )),
        }
    }

    pub fn select_session_open_method(
        &self,
        resume_id: Option<&str>,
    ) -> PortResult<AcpSessionOpenMethod> {
        match self.phase {
            AcpProtocolPhase::Negotiated {
                supports_resume, ..
            } => {
                if supports_resume
                    && let Some(sid) = resume_id.map(str::trim).filter(|s| !s.is_empty())
                {
                    return Ok(AcpSessionOpenMethod::Resume {
                        session_id: sid.to_string(),
                    });
                }
                Ok(AcpSessionOpenMethod::New)
            }
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "cannot select ACP session open method in phase '{}'",
                    self.phase.name()
                ),
            )),
        }
    }

    pub fn on_session_opened(&mut self, acp_session_id: impl Into<String>) -> PortResult<()> {
        let sid = acp_session_id.into();
        if sid.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "acp_session_id must not be empty",
            ));
        }
        match self.phase {
            AcpProtocolPhase::Negotiated { version, .. } => {
                self.phase = AcpProtocolPhase::Ready {
                    version,
                    acp_session_id: sid,
                };
                Ok(())
            }
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "cannot open ACP session from phase '{}'",
                    self.phase.name()
                ),
            )),
        }
    }

    pub fn on_prompt_started(&mut self) -> PortResult<()> {
        let current = std::mem::replace(&mut self.phase, AcpProtocolPhase::Closed);
        match current {
            AcpProtocolPhase::Ready {
                version,
                acp_session_id,
            } => {
                self.phase = AcpProtocolPhase::InTurn {
                    version,
                    acp_session_id,
                    pending_permissions: BTreeSet::new(),
                };
                Ok(())
            }
            other => {
                let from = other.name();
                self.phase = other;
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("cannot start ACP prompt from phase '{from}'"),
                ))
            }
        }
    }

    pub fn on_permission_requested(&mut self, request_id: impl Into<String>) -> PortResult<()> {
        match &mut self.phase {
            AcpProtocolPhase::InTurn {
                pending_permissions,
                ..
            } => {
                pending_permissions.insert(request_id.into());
                Ok(())
            }
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "cannot record ACP permission request in phase '{}'",
                    self.phase.name()
                ),
            )),
        }
    }

    pub fn on_permission_replied(&mut self, request_id: &str) -> PortResult<()> {
        match &mut self.phase {
            AcpProtocolPhase::InTurn {
                pending_permissions,
                ..
            } => {
                if pending_permissions.remove(request_id) {
                    Ok(())
                } else {
                    Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("ACP permission request '{request_id}' is not pending"),
                    ))
                }
            }
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                format!(
                    "cannot reply to ACP permission in phase '{}'",
                    self.phase.name()
                ),
            )),
        }
    }

    pub fn on_cancel_requested(&mut self) -> PortResult<()> {
        let current = std::mem::replace(&mut self.phase, AcpProtocolPhase::Closed);
        match current {
            AcpProtocolPhase::InTurn {
                version,
                acp_session_id,
                ..
            } => {
                self.phase = AcpProtocolPhase::Cancelling {
                    version,
                    acp_session_id,
                };
                Ok(())
            }
            AcpProtocolPhase::Cancelling {
                version,
                acp_session_id,
            } => {
                self.phase = AcpProtocolPhase::Cancelling {
                    version,
                    acp_session_id,
                };
                Ok(())
            }
            AcpProtocolPhase::Ready {
                version,
                acp_session_id,
            } => {
                self.phase = AcpProtocolPhase::Ready {
                    version,
                    acp_session_id,
                };
                Ok(())
            }
            other => {
                let from = other.name();
                self.phase = other;
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("cannot cancel ACP turn from phase '{from}'"),
                ))
            }
        }
    }

    pub fn on_turn_finished(&mut self) -> PortResult<()> {
        let current = std::mem::replace(&mut self.phase, AcpProtocolPhase::Closed);
        match current {
            AcpProtocolPhase::InTurn {
                version,
                acp_session_id,
                ..
            }
            | AcpProtocolPhase::Cancelling {
                version,
                acp_session_id,
            } => {
                self.phase = AcpProtocolPhase::Ready {
                    version,
                    acp_session_id,
                };
                Ok(())
            }
            other => {
                let from = other.name();
                self.phase = other;
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("cannot finish ACP turn from phase '{from}'"),
                ))
            }
        }
    }

    pub fn on_closed(&mut self) {
        self.phase = AcpProtocolPhase::Closed;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiates_version_and_selects_resume_or_new() {
        let mut v2 = AcpProtocolMachine::new();
        assert_eq!(v2.phase(), &AcpProtocolPhase::Uninitialized);
        v2.on_initialized(AcpProtocolVersion::V2, true)
            .expect("v2 init");
        assert_eq!(v2.protocol_version(), Some(AcpProtocolVersion::V2));
        assert_eq!(
            v2.select_session_open_method(Some("acp-42"))
                .expect("select resume"),
            AcpSessionOpenMethod::Resume {
                session_id: "acp-42".to_string()
            }
        );
        assert_eq!(
            v2.select_session_open_method(None).expect("select new"),
            AcpSessionOpenMethod::New
        );

        let mut v1 = AcpProtocolMachine::new();
        v1.on_initialized(AcpProtocolVersion::V1, false)
            .expect("v1 init");
        assert_eq!(
            v1.select_session_open_method(Some("acp-42"))
                .expect("fallback new"),
            AcpSessionOpenMethod::New
        );
    }

    #[test]
    fn tracks_auth_turn_permissions_cancel_and_rejects_invalid_transitions() {
        let mut fsm = AcpProtocolMachine::new();
        assert!(fsm.on_prompt_started().is_err());

        fsm.on_initialized(AcpProtocolVersion::V2, true)
            .expect("init");
        fsm.on_auth_started("oauth").expect("auth start");
        fsm.on_auth_elicitation("elicit-1").expect("elicit");
        fsm.on_auth_completed(true).expect("auth done");

        fsm.on_session_opened("sid-9").expect("open");
        assert_eq!(fsm.acp_session_id(), Some("sid-9"));
        assert!(!fsm.is_in_turn());

        fsm.on_prompt_started().expect("prompt");
        assert!(fsm.is_in_turn());

        fsm.on_permission_requested("req-1").expect("perm req");
        assert!(fsm.on_permission_replied("missing").is_err());
        fsm.on_permission_replied("req-1").expect("perm reply");

        fsm.on_cancel_requested().expect("cancel");
        assert!(matches!(fsm.phase(), AcpProtocolPhase::Cancelling { .. }));

        fsm.on_turn_finished().expect("finish");
        assert!(matches!(fsm.phase(), AcpProtocolPhase::Ready { .. }));

        fsm.on_closed();
        assert!(fsm.on_prompt_started().is_err());
        assert!(fsm.on_session_opened("sid-10").is_err());
    }
}
