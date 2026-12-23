//! Modular ACP stdio session lifecycle, single-lock `ConnPhase` FSM, and `AcpSessionPort`.

pub mod client_fs;
pub mod elicitation;
pub mod goal;
pub mod handshake;
pub mod process;
pub mod reader;
pub mod router;
pub mod rpc;
pub mod terminal;

use crate::extensions::{
    AcknowledgedSteerCapability, SteerTransport, parse_legacy_codex_bracketed_model_id,
};
use crate::protocol::ProtocolVersionCache;
use crate::quirks::ProviderQuirks;
use handshake::{
    NegotiateOptions, fork_session_over_channel, negotiate, open_session_with_policy,
    source_version_hint,
};
use lody_ports::{
    AcpEventSink, AcpFailure, AcpForkRequest, AcpGoalCapability, AcpGoalControlResult,
    AcpInboundEvent, AcpObservedSessionCapabilities, AcpPhase, AcpPromptBlock, AcpProtocolVersion,
    AcpSessionPort, AcpSpawnSpec, PermissionDecision, PortError, PortErrorKind, PortResult,
    SteerVerdict,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use process::{ProcessSupervisor, WriteErrorSink, serialize_json_line};
use reader::{ReaderCallbacks, spawn_stdout_reader};
use router::RouterObservationState;
use rpc::{
    HttpMcpBridgeTarget, PendingRpcTable, PendingRpcWaiter, PendingSteerTable, RpcChannel, RpcId,
    STEER_WAIT_TIMEOUT, SteerWaiter,
};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::fmt;
use std::sync::{Arc, mpsc};
use std::time::Duration;
use terminal::AcpTerminalManager;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Illegal {
    pub from: &'static str,
    pub event: &'static str,
}

impl fmt::Display for Illegal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "illegal ACP connection transition from '{}' on '{}'",
            self.from, self.event
        )
    }
}

impl std::error::Error for Illegal {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnPhase {
    Spawned,
    Negotiating,
    Negotiated {
        version: AcpProtocolVersion,
        supports_resume: bool,
        supports_load: bool,
    },
    Authenticating {
        version: AcpProtocolVersion,
        supports_resume: bool,
        supports_load: bool,
        method_id: String,
    },
    Opening {
        version: AcpProtocolVersion,
        supports_resume: bool,
        supports_load: bool,
    },
    Ready {
        version: AcpProtocolVersion,
        session_id: String,
    },
    InTurn {
        version: AcpProtocolVersion,
        session_id: String,
        prompt_rpc_id: u64,
        v2_prompt_accepted: bool,
    },
    Cancelling {
        version: AcpProtocolVersion,
        session_id: String,
        prompt_rpc_id: u64,
        v2_prompt_accepted: bool,
    },
    Closing {
        version: Option<AcpProtocolVersion>,
        session_id: Option<String>,
        was_in_flight: bool,
    },
    Closed {
        reason: AcpFailure,
    },
}

impl ConnPhase {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Spawned => "spawned",
            Self::Negotiating => "negotiating",
            Self::Negotiated { .. } => "negotiated",
            Self::Authenticating { .. } => "authenticating",
            Self::Opening { .. } => "opening",
            Self::Ready { .. } => "ready",
            Self::InTurn { .. } => "in_turn",
            Self::Cancelling { .. } => "cancelling",
            Self::Closing { .. } => "closing",
            Self::Closed { .. } => "closed",
        }
    }
}

pub(crate) fn classify_prompt_rpc_error(
    session_id: Option<&str>,
    code: i64,
    message: String,
    data: Option<Value>,
) -> AcpFailure {
    match AcpFailure::from_rpc_error("session/prompt", code, message, data) {
        AcpFailure::AgentRpc {
            code: -32001,
            message,
            ..
        } => AcpFailure::SessionNotFound {
            session_id: session_id.unwrap_or("").to_string(),
            detail: message,
        },
        AcpFailure::AgentRpc { code: -32800, .. } => AcpFailure::TurnCancelled,
        other => other,
    }
}

pub(crate) enum ConnEvent {
    BeginNegotiating,
    NegotiationSucceeded {
        version: AcpProtocolVersion,
        supports_resume: bool,
        supports_load: bool,
        agent_info_name: Option<String>,
        advertises_session_activity: bool,
        advertises_subagent_events: bool,
        steer_capability: Option<AcknowledgedSteerCapability>,
    },
    BeginAuthenticating {
        method_id: String,
    },
    AuthSucceeded,
    BeginOpening,
    SessionOpened {
        session_id: String,
    },
    StartPrompt {
        rpc_id: u64,
        payload: Value,
    },
    PromptWriteFailed {
        rpc_id: u64,
    },
    V2PromptAccepted {
        rpc_id: u64,
    },
    PermissionRequested {
        request_id: String,
        raw_id: Value,
        tool_call_id: String,
        title: String,
        options: Vec<Value>,
        meta: Option<Value>,
    },
    ElicitationRequested {
        request_id: String,
        raw_id: Value,
        params: Value,
        property_order: Vec<String>,
        now_ms: u64,
    },
    ReplyPermission {
        request_id: String,
        outcome_json: Value,
    },
    RemoteCancelRequest {
        request_id: String,
    },
    CancelTurn,
    FinishTurn {
        rpc_id: Option<u64>,
        outcome: Result<String, AcpFailure>,
    },
    BeginClosing,
    FinishClose,
    ProcessExited {
        exit_code: Option<i32>,
        stderr_tail: String,
    },
}

pub(crate) enum ConnEffect {
    WriteJson(Value),
    SendCancelNotification {
        session_id: String,
    },
    ReplyPermissionCancelled {
        raw_id: Value,
    },
    ReplyElicitationCancelled {
        raw_id: Value,
    },
    FailPendingRpcs {
        waiters: Vec<PendingRpcWaiter>,
        failure: AcpFailure,
    },
    FailPendingSteers {
        waiters: Vec<SteerWaiter>,
        failure: AcpFailure,
    },
    SettleSteersUnknown {
        waiters: Vec<SteerWaiter>,
    },
    EmitEvent(AcpInboundEvent),
}

pub(crate) struct ConnState {
    pub phase: ConnPhase,
    pub last_op_phase: AcpPhase,
    pub pending_rpc: PendingRpcTable,
    pub steer_waiters: PendingSteerTable,
    pub pending_permissions: HashMap<String, Value>,
    pub pending_elicitations: HashMap<String, (Value, elicitation::AskUserQuestionElicitation)>,
    pub turn_saw_assistant_output: bool,
    pub antigravity_verification_error: Option<&'static str>,
    pub close_session_on_shutdown: bool,
    pub quirks: ProviderQuirks,
    pub router_obs: RouterObservationState,
    pub advertises_session_activity: bool,
    pub advertises_subagent_events: bool,
    pub subagent_tracker: crate::subagent_events::SubagentTracker,
    pub steer_capability: Option<AcknowledgedSteerCapability>,
    pub mcp_http_bridges: HashMap<String, HttpMcpBridgeTarget>,
    pub v2_child_session_ids: BTreeSet<String>,
    /// Latest `_meta.lody.turnId` seen on an active-session `session/update`.
    pub last_adapter_turn_id: Option<String>,
    pub session_workdir: Option<std::path::PathBuf>,
    pub prompt_skill_block: bool,
}

impl ConnState {
    pub(crate) fn new(adapter_id: &str) -> Self {
        Self {
            phase: ConnPhase::Spawned,
            last_op_phase: AcpPhase::Initialize,
            pending_rpc: PendingRpcTable::default(),
            steer_waiters: PendingSteerTable::default(),
            pending_permissions: HashMap::new(),
            pending_elicitations: HashMap::new(),
            turn_saw_assistant_output: false,
            antigravity_verification_error: None,
            close_session_on_shutdown: false,
            quirks: ProviderQuirks::from_adapter_id(adapter_id),
            router_obs: RouterObservationState::default(),
            advertises_session_activity: false,
            advertises_subagent_events: false,
            subagent_tracker: crate::subagent_events::SubagentTracker::default(),
            steer_capability: None,
            mcp_http_bridges: HashMap::new(),
            v2_child_session_ids: BTreeSet::new(),
            last_adapter_turn_id: None,
            session_workdir: None,
            prompt_skill_block: false,
        }
    }

    pub(crate) fn protocol_version(&self) -> Option<AcpProtocolVersion> {
        match &self.phase {
            ConnPhase::Negotiated { version, .. }
            | ConnPhase::Authenticating { version, .. }
            | ConnPhase::Opening { version, .. }
            | ConnPhase::Ready { version, .. }
            | ConnPhase::InTurn { version, .. }
            | ConnPhase::Cancelling { version, .. } => Some(*version),
            ConnPhase::Closing { version, .. } => *version,
            ConnPhase::Spawned | ConnPhase::Negotiating | ConnPhase::Closed { .. } => None,
        }
    }

    pub(crate) fn acp_session_id(&self) -> Option<&str> {
        match &self.phase {
            ConnPhase::Ready { session_id, .. }
            | ConnPhase::InTurn { session_id, .. }
            | ConnPhase::Cancelling { session_id, .. } => Some(session_id.as_str()),
            ConnPhase::Closing { session_id, .. } => session_id.as_deref(),
            _ => None,
        }
    }

    pub(crate) fn closed_error_for_method(&self, method: &str) -> Option<AcpFailure> {
        match &self.phase {
            ConnPhase::Closed { reason } => Some(reason.clone()),
            ConnPhase::Closing { .. } if method != "session/close" => {
                Some(AcpFailure::TransportIo {
                    operation: "acp_process".to_string(),
                    detail: "ACP process closing".to_string(),
                })
            }
            _ => None,
        }
    }

    fn drain_cancelled_interactions(&mut self, effects: &mut Vec<ConnEffect>) {
        for (_, raw_id) in self.pending_permissions.drain() {
            effects.push(ConnEffect::ReplyPermissionCancelled { raw_id });
        }
        for (_, (raw_id, _)) in self.pending_elicitations.drain() {
            effects.push(ConnEffect::ReplyElicitationCancelled { raw_id });
        }
    }

    fn drain_terminal(&mut self, failure: &AcpFailure, effects: &mut Vec<ConnEffect>) {
        self.pending_permissions.clear();
        self.pending_elicitations.clear();
        let rpc_waiters = self.pending_rpc.drain_all();
        if !rpc_waiters.is_empty() {
            effects.push(ConnEffect::FailPendingRpcs {
                waiters: rpc_waiters,
                failure: failure.clone(),
            });
        }
        let steer_waiters = self.steer_waiters.drain_all();
        if !steer_waiters.is_empty() {
            effects.push(ConnEffect::FailPendingSteers {
                waiters: steer_waiters,
                failure: failure.clone(),
            });
        }
    }

    fn collect_turn_end_steers(&mut self, finished_prompt_id: u64) -> Vec<SteerWaiter> {
        let mut ready_keys = Vec::new();
        for (key, waiter) in self.steer_waiters.waiters.iter_mut() {
            if !waiter.is_prompt_transport && waiter.target_prompt_id == finished_prompt_id {
                waiter.turn_completed = true;
                if waiter.submission_settled {
                    ready_keys.push(key.clone());
                }
            }
        }
        ready_keys
            .into_iter()
            .filter_map(|k| self.steer_waiters.waiters.remove(&k))
            .collect()
    }

    pub(crate) fn apply(&mut self, ev: ConnEvent) -> Result<Vec<ConnEffect>, Illegal> {
        let mut effects = Vec::new();
        match ev {
            ConnEvent::BeginNegotiating => match self.phase {
                ConnPhase::Spawned => {
                    self.phase = ConnPhase::Negotiating;
                    self.last_op_phase = AcpPhase::Initialize;
                    Ok(effects)
                }
                _ => Err(Illegal {
                    from: self.phase.name(),
                    event: "BeginNegotiating",
                }),
            },
            ConnEvent::NegotiationSucceeded {
                version,
                supports_resume,
                supports_load,
                agent_info_name,
                advertises_session_activity,
                advertises_subagent_events,
                steer_capability,
            } => match self.phase {
                ConnPhase::Negotiating => {
                    self.quirks.on_agent_info(agent_info_name.as_deref());
                    self.advertises_session_activity = advertises_session_activity;
                    self.advertises_subagent_events = advertises_subagent_events;
                    self.steer_capability = steer_capability;
                    self.phase = ConnPhase::Negotiated {
                        version,
                        supports_resume,
                        supports_load,
                    };
                    self.last_op_phase = AcpPhase::Running;
                    Ok(effects)
                }
                _ => Err(Illegal {
                    from: self.phase.name(),
                    event: "NegotiationSucceeded",
                }),
            },
            ConnEvent::BeginAuthenticating { method_id } => match self.phase {
                ConnPhase::Negotiated {
                    version,
                    supports_resume,
                    supports_load,
                } => {
                    self.phase = ConnPhase::Authenticating {
                        version,
                        supports_resume,
                        supports_load,
                        method_id,
                    };
                    self.last_op_phase = AcpPhase::Authenticate;
                    Ok(effects)
                }
                _ => Err(Illegal {
                    from: self.phase.name(),
                    event: "BeginAuthenticating",
                }),
            },
            ConnEvent::AuthSucceeded => {
                let current = std::mem::replace(&mut self.phase, ConnPhase::Spawned);
                match current {
                    ConnPhase::Authenticating {
                        version,
                        supports_resume,
                        supports_load,
                        ..
                    } => {
                        self.phase = ConnPhase::Negotiated {
                            version,
                            supports_resume,
                            supports_load,
                        };
                        self.last_op_phase = AcpPhase::Running;
                        Ok(effects)
                    }
                    other => {
                        let from = other.name();
                        self.phase = other;
                        Err(Illegal {
                            from,
                            event: "AuthSucceeded",
                        })
                    }
                }
            }
            ConnEvent::BeginOpening => match self.phase {
                ConnPhase::Negotiated {
                    version,
                    supports_resume,
                    supports_load,
                } => {
                    self.phase = ConnPhase::Opening {
                        version,
                        supports_resume,
                        supports_load,
                    };
                    self.last_op_phase = AcpPhase::SessionOpen;
                    Ok(effects)
                }
                _ => Err(Illegal {
                    from: self.phase.name(),
                    event: "BeginOpening",
                }),
            },
            ConnEvent::SessionOpened { session_id } => {
                if session_id.trim().is_empty() {
                    return Err(Illegal {
                        from: self.phase.name(),
                        event: "SessionOpened(empty)",
                    });
                }
                let current = std::mem::replace(&mut self.phase, ConnPhase::Spawned);
                match current {
                    ConnPhase::Opening { version, .. } | ConnPhase::Negotiated { version, .. } => {
                        self.phase = ConnPhase::Ready {
                            version,
                            session_id,
                        };
                        self.last_op_phase = AcpPhase::Running;
                        Ok(effects)
                    }
                    other => {
                        let from = other.name();
                        self.phase = other;
                        Err(Illegal {
                            from,
                            event: "SessionOpened",
                        })
                    }
                }
            }
            ConnEvent::StartPrompt { rpc_id, payload } => {
                let current = std::mem::replace(&mut self.phase, ConnPhase::Spawned);
                match current {
                    ConnPhase::Ready {
                        version,
                        session_id,
                    } => {
                        self.phase = ConnPhase::InTurn {
                            version,
                            session_id,
                            prompt_rpc_id: rpc_id,
                            v2_prompt_accepted: false,
                        };
                        self.last_op_phase = AcpPhase::Prompt;
                        self.turn_saw_assistant_output = false;
                        self.antigravity_verification_error = None;
                        effects.push(ConnEffect::WriteJson(payload));
                        Ok(effects)
                    }
                    other => {
                        let from = other.name();
                        self.phase = other;
                        Err(Illegal {
                            from,
                            event: "StartPrompt",
                        })
                    }
                }
            }
            ConnEvent::PromptWriteFailed { rpc_id } => {
                let current = std::mem::replace(&mut self.phase, ConnPhase::Spawned);
                match current {
                    ConnPhase::InTurn {
                        version,
                        session_id,
                        prompt_rpc_id,
                        ..
                    }
                    | ConnPhase::Cancelling {
                        version,
                        session_id,
                        prompt_rpc_id,
                        ..
                    } if prompt_rpc_id == rpc_id => {
                        self.phase = ConnPhase::Ready {
                            version,
                            session_id,
                        };
                        self.last_op_phase = AcpPhase::Running;
                        Ok(effects)
                    }
                    other => {
                        self.phase = other;
                        Ok(effects)
                    }
                }
            }
            ConnEvent::V2PromptAccepted { rpc_id } => {
                match &mut self.phase {
                    ConnPhase::InTurn {
                        prompt_rpc_id,
                        v2_prompt_accepted,
                        ..
                    }
                    | ConnPhase::Cancelling {
                        prompt_rpc_id,
                        v2_prompt_accepted,
                        ..
                    } if *prompt_rpc_id == rpc_id => {
                        *v2_prompt_accepted = true;
                    }
                    _ => {}
                }
                Ok(effects)
            }
            ConnEvent::PermissionRequested {
                request_id,
                raw_id,
                tool_call_id,
                title,
                options,
                meta,
            } => {
                match &self.phase {
                    ConnPhase::Cancelling { .. } | ConnPhase::Closing { .. } => {
                        effects.push(ConnEffect::ReplyPermissionCancelled { raw_id });
                    }
                    ConnPhase::Closed { .. } => {}
                    _ => {
                        self.pending_permissions.insert(request_id.clone(), raw_id);
                        effects.push(ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest {
                            request_id,
                            tool_call_id,
                            title,
                            options,
                            meta,
                        }));
                    }
                }
                Ok(effects)
            }
            ConnEvent::ElicitationRequested {
                request_id,
                raw_id,
                params,
                property_order,
                now_ms,
            } => {
                match &self.phase {
                    ConnPhase::Cancelling { .. } | ConnPhase::Closing { .. } => {
                        effects.push(ConnEffect::ReplyElicitationCancelled { raw_id });
                    }
                    ConnPhase::Closed { .. } => {}
                    _ => {
                        let provider = self.quirks.provider_id();
                        let Some(parsed) = elicitation::parse_ask_user_question_elicitation(
                            &params,
                            provider,
                            &property_order,
                        ) else {
                            effects.push(ConnEffect::WriteJson(json!({
                                "jsonrpc": "2.0",
                                "id": raw_id,
                                "result": { "action": "decline" },
                            })));
                            return Ok(effects);
                        };
                        let version = self.protocol_version().unwrap_or(AcpProtocolVersion::V1);
                        let (tool_call_id, title, options, meta) =
                            elicitation::build_bridged_permission_fields(
                                &request_id,
                                &params,
                                &parsed,
                                version,
                                provider,
                                now_ms,
                            );
                        self.pending_elicitations
                            .insert(request_id.clone(), (raw_id, parsed));
                        effects.push(ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest {
                            request_id,
                            tool_call_id,
                            title,
                            options,
                            meta: Some(meta),
                        }));
                    }
                }
                Ok(effects)
            }
            ConnEvent::ReplyPermission {
                request_id,
                outcome_json,
            } => {
                if let Some(raw_id) = self.pending_permissions.remove(&request_id) {
                    effects.push(ConnEffect::WriteJson(json!({
                        "jsonrpc": "2.0",
                        "id": raw_id,
                        "result": { "outcome": outcome_json },
                    })));
                } else if let Some((raw_id, elic)) = self.pending_elicitations.remove(&request_id) {
                    let result = elicitation::build_ask_user_question_elicitation_response(
                        &elic,
                        &outcome_json,
                    );
                    effects.push(ConnEffect::WriteJson(json!({
                        "jsonrpc": "2.0",
                        "id": raw_id,
                        "result": result,
                    })));
                }
                Ok(effects)
            }
            ConnEvent::RemoteCancelRequest { request_id } => {
                if let Some(raw_id) = self.pending_permissions.remove(&request_id) {
                    effects.push(ConnEffect::ReplyPermissionCancelled { raw_id });
                }
                if let Some((raw_id, _)) = self.pending_elicitations.remove(&request_id) {
                    effects.push(ConnEffect::ReplyElicitationCancelled { raw_id });
                }
                Ok(effects)
            }
            ConnEvent::CancelTurn => {
                let current = std::mem::replace(&mut self.phase, ConnPhase::Spawned);
                match current {
                    ConnPhase::InTurn {
                        version,
                        session_id,
                        prompt_rpc_id,
                        v2_prompt_accepted,
                    } => {
                        let sid = session_id.clone();
                        self.phase = ConnPhase::Cancelling {
                            version,
                            session_id,
                            prompt_rpc_id,
                            v2_prompt_accepted,
                        };
                        self.last_op_phase = AcpPhase::Cancel;
                        self.drain_cancelled_interactions(&mut effects);
                        effects.push(ConnEffect::SendCancelNotification { session_id: sid });
                        Ok(effects)
                    }
                    ConnPhase::Cancelling {
                        version,
                        session_id,
                        prompt_rpc_id,
                        v2_prompt_accepted,
                    } => {
                        self.phase = ConnPhase::Cancelling {
                            version,
                            session_id,
                            prompt_rpc_id,
                            v2_prompt_accepted,
                        };
                        self.drain_cancelled_interactions(&mut effects);
                        Ok(effects)
                    }
                    ConnPhase::Ready {
                        version,
                        session_id,
                    } => {
                        self.phase = ConnPhase::Ready {
                            version,
                            session_id,
                        };
                        Ok(effects)
                    }
                    other => {
                        let from = other.name();
                        self.phase = other;
                        Err(Illegal {
                            from,
                            event: "CancelTurn",
                        })
                    }
                }
            }
            ConnEvent::FinishTurn { rpc_id, outcome } => {
                let current = std::mem::replace(&mut self.phase, ConnPhase::Spawned);
                let was_cancelling = matches!(current, ConnPhase::Cancelling { .. });
                match current {
                    ConnPhase::InTurn {
                        version,
                        session_id,
                        prompt_rpc_id,
                        ..
                    }
                    | ConnPhase::Cancelling {
                        version,
                        session_id,
                        prompt_rpc_id,
                        ..
                    } if rpc_id.is_none_or(|id| id == prompt_rpc_id) => {
                        self.phase = ConnPhase::Ready {
                            version,
                            session_id,
                        };
                        self.last_op_phase = AcpPhase::Running;
                        self.turn_saw_assistant_output = false;
                        self.antigravity_verification_error = None;
                        for ev in router::flush_quirks_turn_end(&mut self.quirks) {
                            effects.push(ConnEffect::EmitEvent(ev));
                        }
                        let settled_steers = self.collect_turn_end_steers(prompt_rpc_id);
                        if !settled_steers.is_empty() {
                            effects.push(ConnEffect::SettleSteersUnknown {
                                waiters: settled_steers,
                            });
                        }
                        match outcome {
                            Ok(stop_reason) => {
                                effects.push(ConnEffect::EmitEvent(
                                    AcpInboundEvent::PromptFinished { stop_reason },
                                ));
                            }
                            Err(mut failure) => {
                                if was_cancelling
                                    && !matches!(failure, AcpFailure::AuthRequired { .. })
                                {
                                    failure = AcpFailure::TurnCancelled;
                                }
                                if matches!(failure, AcpFailure::AuthRequired { .. }) {
                                    self.close_session_on_shutdown = true;
                                }
                                let message = match &failure {
                                    AcpFailure::AgentRpc { message, .. } => message.clone(),
                                    other => other.to_string(),
                                };
                                effects.push(ConnEffect::EmitEvent(
                                    AcpInboundEvent::PromptFailed {
                                        message,
                                        failure: Some(failure),
                                    },
                                ));
                            }
                        }
                        Ok(effects)
                    }
                    other => {
                        self.phase = other;
                        Ok(effects)
                    }
                }
            }
            ConnEvent::BeginClosing => {
                if matches!(
                    self.phase,
                    ConnPhase::Closing { .. } | ConnPhase::Closed { .. }
                ) {
                    return Ok(effects);
                }
                let version = self.protocol_version();
                let session_id = self.acp_session_id().map(ToOwned::to_owned);
                let was_in_flight = matches!(
                    self.phase,
                    ConnPhase::InTurn { .. } | ConnPhase::Cancelling { .. }
                );
                self.phase = ConnPhase::Closing {
                    version,
                    session_id,
                    was_in_flight,
                };
                self.drain_cancelled_interactions(&mut effects);
                let closing_err = AcpFailure::TransportIo {
                    operation: "acp_process".to_string(),
                    detail: "ACP process terminated".to_string(),
                };
                let rpc_waiters = self.pending_rpc.drain_all();
                if !rpc_waiters.is_empty() {
                    effects.push(ConnEffect::FailPendingRpcs {
                        waiters: rpc_waiters,
                        failure: closing_err.clone(),
                    });
                }
                let steer_waiters = self.steer_waiters.drain_all();
                if !steer_waiters.is_empty() {
                    effects.push(ConnEffect::FailPendingSteers {
                        waiters: steer_waiters,
                        failure: closing_err,
                    });
                }
                Ok(effects)
            }
            ConnEvent::FinishClose => {
                if matches!(self.phase, ConnPhase::Closed { .. }) {
                    return Ok(effects);
                }
                let reason = AcpFailure::TransportIo {
                    operation: "acp_process".to_string(),
                    detail: "ACP process terminated".to_string(),
                };
                self.phase = ConnPhase::Closed {
                    reason: reason.clone(),
                };
                self.drain_terminal(&reason, &mut effects);
                Ok(effects)
            }
            ConnEvent::ProcessExited {
                exit_code,
                stderr_tail,
            } => {
                if matches!(self.phase, ConnPhase::Closed { .. }) {
                    return Ok(effects);
                }
                if matches!(self.phase, ConnPhase::Closing { .. }) {
                    let reason = AcpFailure::TransportIo {
                        operation: "acp_process".to_string(),
                        detail: "ACP process terminated".to_string(),
                    };
                    self.phase = ConnPhase::Closed {
                        reason: reason.clone(),
                    };
                    self.drain_terminal(&reason, &mut effects);
                    return Ok(effects);
                }
                let was_in_flight = matches!(
                    self.phase,
                    ConnPhase::InTurn { .. } | ConnPhase::Cancelling { .. }
                );
                let reason = AcpFailure::ProcessCrashed {
                    exit: exit_code,
                    phase: self.last_op_phase,
                    stderr_tail,
                };
                self.phase = ConnPhase::Closed {
                    reason: reason.clone(),
                };
                self.drain_terminal(&reason, &mut effects);
                effects.push(ConnEffect::EmitEvent(AcpInboundEvent::ProcessExited {
                    exit_code,
                    prompt_was_in_flight: was_in_flight,
                }));
                Ok(effects)
            }
        }
    }
}

pub(crate) fn enqueue_write_effects(
    supervisor: &ProcessSupervisor,
    effects: Vec<ConnEffect>,
) -> Vec<ConnEffect> {
    let mut deferred = Vec::with_capacity(effects.len());
    for eff in effects {
        match eff {
            ConnEffect::WriteJson(payload) => {
                supervisor
                    .write_json(&payload)
                    .log_warn_if_err("acp.effect_write_json");
            }
            ConnEffect::SendCancelNotification { session_id } => {
                supervisor
                    .write_json(&json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": { "sessionId": session_id }
                    }))
                    .log_warn_if_err("acp.effect_cancel_notification");
            }
            ConnEffect::ReplyPermissionCancelled { raw_id } => {
                supervisor
                    .write_json(&json!({
                        "jsonrpc": "2.0",
                        "id": raw_id,
                        "result": { "outcome": { "outcome": "cancelled" } }
                    }))
                    .log_trace_if_err("acp.effect_permission_cancelled");
            }
            ConnEffect::ReplyElicitationCancelled { raw_id } => {
                supervisor
                    .write_json(&json!({
                        "jsonrpc": "2.0",
                        "id": raw_id,
                        "result": { "action": "cancel" }
                    }))
                    .log_trace_if_err("acp.effect_elicitation_cancelled");
            }
            other => deferred.push(other),
        }
    }
    deferred
}

pub(crate) fn execute_effects(
    supervisor: &ProcessSupervisor,
    sink: &dyn AcpEventSink,
    effects: Vec<ConnEffect>,
) {
    for eff in enqueue_write_effects(supervisor, effects) {
        match eff {
            ConnEffect::WriteJson(_)
            | ConnEffect::SendCancelNotification { .. }
            | ConnEffect::ReplyPermissionCancelled { .. }
            | ConnEffect::ReplyElicitationCancelled { .. } => {}
            ConnEffect::FailPendingRpcs { waiters, failure } => {
                for w in waiters {
                    w.tx.send(Err(failure.clone()))
                        .log_trace_if_err("acp.pending_rpc_close_send");
                }
            }
            ConnEffect::FailPendingSteers { waiters, failure } => {
                for w in waiters {
                    w.verdict_tx
                        .send(Err(failure.clone()))
                        .log_trace_if_err("acp.steer_close_send");
                }
            }
            ConnEffect::SettleSteersUnknown { waiters } => {
                for w in waiters {
                    w.verdict_tx
                        .send(Ok(SteerVerdict::Unknown))
                        .log_trace_if_err("acp.steer_verdict_send");
                }
            }
            ConnEffect::EmitEvent(ev) => sink.on_acp_event(ev),
        }
    }
}

enum PermissionReply {
    Selected(String),
    Cancelled,
}

impl TryFrom<&PermissionDecision> for PermissionReply {
    type Error = AcpFailure;

    fn try_from(decision: &PermissionDecision) -> Result<Self, Self::Error> {
        if decision.cancelled {
            return Ok(Self::Cancelled);
        }
        match decision
            .selected_option_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(option_id) => Ok(Self::Selected(option_id.to_string())),
            None => Err(AcpFailure::LaunchConfig {
                agent_type: "acp".to_string(),
                detail: format!(
                    "Invalid permission decision for '{}': selected_option_id is required when cancelled is false",
                    decision.request_id
                ),
            }),
        }
    }
}

fn is_keyed_prompt_unsupported(err: &AcpFailure) -> bool {
    matches!(
        err,
        AcpFailure::AgentRpc {
            code: -32602,
            data: Some(Value::String(detail)),
            ..
        } if detail == "Keyed prompts are not supported"
    ) || matches!(
        err,
        AcpFailure::AgentRpc {
            code: -32602,
            message,
            ..
        } if message == "Keyed prompts are not supported"
    )
}

pub struct StdioAcpSession {
    acp_session_id: String,
    protocol_version: AcpProtocolVersion,
    advertises_session_activity: bool,
    goal_capability: Option<AcpGoalCapability>,
    steer_capability: Option<AcknowledgedSteerCapability>,
    subagents_cancel: bool,
    session_delete: bool,
    observed_capabilities: AcpObservedSessionCapabilities,
    pub(crate) rpc: Arc<RpcChannel>,
}

impl StdioAcpSession {
    pub fn spawn(
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
        handshake_timeout: Duration,
    ) -> Result<Self, AcpFailure> {
        Self::spawn_with_cache(spec, sink, handshake_timeout, None)
    }

    pub fn spawn_with_cache(
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
        handshake_timeout: Duration,
        version_cache: Option<&ProtocolVersionCache>,
    ) -> Result<Self, AcpFailure> {
        Self::spawn_with_options(spec, sink, handshake_timeout, version_cache, None)
    }

    pub fn spawn_with_options(
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
        handshake_timeout: Duration,
        version_cache: Option<&ProtocolVersionCache>,
        terminal_enabled_override: Option<bool>,
    ) -> Result<Self, AcpFailure> {
        Self::spawn_with_policy(
            spec,
            sink,
            handshake_timeout,
            version_cache,
            terminal_enabled_override,
            true,
            None,
        )
    }

    pub fn spawn_strict_resume_with_cache(
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
        handshake_timeout: Duration,
        version_cache: Option<&ProtocolVersionCache>,
    ) -> Result<Self, AcpFailure> {
        Self::spawn_with_policy(
            spec,
            sink,
            handshake_timeout,
            version_cache,
            None,
            false,
            None,
        )
    }

    /// Spawns the agent and opens its session with native `session/fork` from `fork`.
    pub fn spawn_fork_with_cache(
        spec: &AcpSpawnSpec,
        fork: &AcpForkRequest,
        sink: Arc<dyn AcpEventSink>,
        handshake_timeout: Duration,
        version_cache: Option<&ProtocolVersionCache>,
    ) -> Result<Self, AcpFailure> {
        Self::spawn_with_policy(
            spec,
            sink,
            handshake_timeout,
            version_cache,
            None,
            false,
            Some(fork),
        )
    }

    fn spawn_with_policy(
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
        handshake_timeout: Duration,
        version_cache: Option<&ProtocolVersionCache>,
        terminal_enabled_override: Option<bool>,
        allow_resume_fallback: bool,
        fork: Option<&AcpForkRequest>,
    ) -> Result<Self, AcpFailure> {
        const CODEX_REFRESH_RETRY_DELAY: Duration = Duration::from_millis(750);
        Self::spawn_with_policy_retry_delay(
            spec,
            sink,
            handshake_timeout,
            version_cache,
            terminal_enabled_override,
            allow_resume_fallback,
            fork,
            CODEX_REFRESH_RETRY_DELAY,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_with_policy_retry_delay(
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
        handshake_timeout: Duration,
        version_cache: Option<&ProtocolVersionCache>,
        terminal_enabled_override: Option<bool>,
        allow_resume_fallback: bool,
        fork: Option<&AcpForkRequest>,
        retry_delay: Duration,
    ) -> Result<Self, AcpFailure> {
        let is_codex = spec.adapter_id == "codex"
            || spec.adapter_id.starts_with("builtin:codex")
            || spec.adapter_id.starts_with("registry:codex");
        match Self::spawn_with_policy_once(
            spec,
            Arc::clone(&sink),
            handshake_timeout,
            version_cache,
            terminal_enabled_override,
            allow_resume_fallback,
            fork,
        ) {
            Ok(session) => Ok(session),
            Err(err) if is_codex && err.is_codex_refresh_contention() => {
                lody_telemetry::tracing::warn!(
                    adapter_id = %spec.adapter_id,
                    retry_delay_ms = retry_delay.as_millis() as u64,
                    "Retrying Codex session startup once after refresh contention"
                );
                if !retry_delay.is_zero() {
                    std::thread::sleep(retry_delay);
                }
                Self::spawn_with_policy_once(
                    spec,
                    sink,
                    handshake_timeout,
                    version_cache,
                    terminal_enabled_override,
                    allow_resume_fallback,
                    fork,
                )
            }
            Err(err) => Err(err),
        }
    }

    fn spawn_with_policy_once(
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
        handshake_timeout: Duration,
        version_cache: Option<&ProtocolVersionCache>,
        terminal_enabled_override: Option<bool>,
        allow_resume_fallback: bool,
        fork: Option<&AcpForkRequest>,
    ) -> Result<Self, AcpFailure> {
        let quirks = ProviderQuirks::from_adapter_id(&spec.adapter_id);
        let terminal_enabled =
            terminal_enabled_override.unwrap_or_else(|| quirks.default_terminal_enabled());
        let (supervisor, stdout) = ProcessSupervisor::spawn(
            &spec.command,
            &spec.args,
            Some(&spec.cwd),
            &spec.env,
            &spec.adapter_id,
        )?;
        let mut conn_state = ConnState::new(&spec.adapter_id);
        conn_state.session_workdir = Some(spec.cwd.clone());
        let state = Arc::new(Mutex::new(conn_state));
        let terminal_manager = terminal_enabled
            .then(|| Arc::new(AcpTerminalManager::new(spec.cwd.clone(), spec.env.clone())));
        let rpc = RpcChannel::new_with_terminal(supervisor, state, sink, terminal_manager);
        drop(spawn_stdout_reader(
            stdout,
            Arc::clone(&rpc),
            ReaderCallbacks::default(),
        ));

        let ver_hint = source_version_hint(spec);
        let cache_tuple =
            version_cache.map(|c| (c, spec.adapter_id.as_str(), Some(ver_hint.as_str())));

        let handshake =
            (|| -> Result<(String, Value, handshake::NegotiatedAcpCapabilities), AcpFailure> {
                let negotiated = negotiate(
                    &rpc,
                    &NegotiateOptions {
                        include_auth_elicitation: false,
                        terminal_enabled,
                        session_hint: spec.resume_session_id.as_deref(),
                        timeout: handshake_timeout,
                    },
                    cache_tuple,
                )?;
                rpc.state.lock().prompt_skill_block = negotiated.prompt_skill_block;
                let (sid, session_resp) = match fork {
                    Some(fork) => {
                        fork_session_over_channel(&rpc, spec, &negotiated, fork, handshake_timeout)?
                    }
                    None => open_session_with_policy(
                        &rpc,
                        spec,
                        &negotiated,
                        handshake_timeout,
                        allow_resume_fallback,
                    )?,
                };
                Ok((sid, session_resp, negotiated))
            })();

        match handshake {
            Ok((acp_session_id, session_resp, negotiated)) => {
                let router_obs_cmds = rpc.state.lock().router_obs.available_commands.clone();
                let observed_capabilities =
                    crate::capabilities_probe::extract_observed_session_capabilities(
                        &negotiated,
                        &session_resp,
                        &router_obs_cmds,
                        ver_hint,
                    );
                lody_telemetry::tracing::debug!(
                    adapter_id = %rpc.supervisor.adapter_id(),
                    pid = rpc.supervisor.pid(),
                    acp_session_id = %acp_session_id,
                    protocol_version = ?negotiated.protocol_version,
                    "acp session handshake ready"
                );
                Ok(Self {
                    acp_session_id,
                    protocol_version: negotiated.protocol_version,
                    advertises_session_activity: negotiated.advertises_session_activity,
                    goal_capability: negotiated.goal_capability,
                    steer_capability: negotiated.steer_capability,
                    subagents_cancel: negotiated.subagents_cancel,
                    session_delete: negotiated.session_delete,
                    observed_capabilities,
                    rpc,
                })
            }
            Err(err) => {
                let stderr_tail = rpc.supervisor.stderr_summary();
                lody_telemetry::tracing::warn!(
                    adapter_id = %rpc.supervisor.adapter_id(),
                    pid = rpc.supervisor.pid(),
                    error = %err,
                    stderr_bytes = stderr_tail.len(),
                    "acp session handshake failed"
                );
                rpc.shutdown();
                Err(err)
            }
        }
    }

    pub(crate) fn steer_internal(&self, prompt_text: &str) -> Result<SteerVerdict, AcpFailure> {
        if self.protocol_version == AcpProtocolVersion::V2 {
            let is_in_turn = {
                let mut st = self.rpc.state.lock();
                if let Some(closed_err) = st.closed_error_for_method("session/prompt") {
                    return Err(closed_err);
                }
                st.last_op_phase = AcpPhase::Steer;
                matches!(st.phase, ConnPhase::InTurn { .. })
            };
            if !is_in_turn {
                return Ok(SteerVerdict::NotApplied);
            }
            let req_id = self.rpc.allocate_id();
            let idempotency_key = format!("v2-steer-{}-{req_id}", self.rpc.supervisor.pid());
            let mut res = self.rpc.call_blocking_with_phase(
                RpcId::Uint(req_id),
                "session/prompt",
                json!({
                    "sessionId": self.acp_session_id,
                    "prompt": [{ "type": "text", "text": prompt_text }],
                    "idempotencyKey": idempotency_key,
                    "steer": true,
                }),
                STEER_WAIT_TIMEOUT,
                AcpPhase::Steer,
            );
            if let Err(ref err) = res
                && is_keyed_prompt_unsupported(err)
            {
                let retry_id = self.rpc.allocate_id();
                res = self.rpc.call_blocking_with_phase(
                    RpcId::Uint(retry_id),
                    "session/prompt",
                    json!({
                        "sessionId": self.acp_session_id,
                        "prompt": [{ "type": "text", "text": prompt_text }],
                        "steer": true,
                    }),
                    STEER_WAIT_TIMEOUT,
                    AcpPhase::Steer,
                );
            }
            return match res {
                Ok(_) => Ok(SteerVerdict::Applied),
                Err(
                    err @ (AcpFailure::ProcessCrashed { .. }
                    | AcpFailure::Timeout { .. }
                    | AcpFailure::TransportIo { .. }
                    | AcpFailure::AuthRequired { .. }
                    | AcpFailure::ProtocolNegotiation { .. }),
                ) => Err(err),
                Err(_) => Ok(SteerVerdict::NotApplied),
            };
        }

        let Some(cap) = &self.steer_capability else {
            return Ok(SteerVerdict::NotApplied);
        };

        let req_id = self.rpc.allocate_id();
        let steer_id = format!("steer-{}-{req_id}", self.rpc.supervisor.pid());
        let (verdict_tx, verdict_rx) = mpsc::channel();
        let is_prompt_transport = matches!(cap.transport, SteerTransport::Prompt { .. });

        let payload = match &cap.transport {
            SteerTransport::Request { method } => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": method,
                "params": {
                    "sessionId": self.acp_session_id,
                    "prompt": [{ "type": "text", "text": prompt_text }],
                    "steerId": steer_id,
                }
            }),
            SteerTransport::Prompt { meta_namespace } => {
                let mut meta = serde_json::Map::new();
                meta.insert(
                    (*meta_namespace).to_string(),
                    json!({ "steer": { "id": steer_id } }),
                );
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "session/prompt",
                    "params": {
                        "sessionId": self.acp_session_id,
                        "prompt": [{ "type": "text", "text": prompt_text }],
                        "_meta": Value::Object(meta),
                    }
                })
            }
        };
        let serialized = serialize_json_line(&payload)?;

        let immediate_write_err = {
            let mut st = self.rpc.state.lock();
            if let Some(closed_err) = st.closed_error_for_method("session/steer") {
                return Err(closed_err);
            }
            let target_prompt_id = match st.phase {
                ConnPhase::InTurn { prompt_rpc_id, .. } => prompt_rpc_id,
                _ => return Ok(SteerVerdict::NotApplied),
            };
            st.last_op_phase = AcpPhase::Steer;
            st.steer_waiters.waiters.insert(
                steer_id.clone(),
                SteerWaiter {
                    session_id: self.acp_session_id.clone(),
                    applied_notification_method: cap.applied_notification_method.clone(),
                    rpc_id: req_id,
                    target_prompt_id,
                    is_prompt_transport,
                    submission_settled: false,
                    turn_completed: false,
                    verdict_tx: verdict_tx.clone(),
                },
            );
            self.rpc
                .supervisor
                .write_serialized_with_sink(serialized, Some(WriteErrorSink::Steer(verdict_tx)))
                .err()
        };

        if let Some(err) = immediate_write_err {
            let res = self.rpc.resolve_write_error_or_crash(
                err,
                &verdict_rx,
                STEER_WAIT_TIMEOUT.min(Duration::from_millis(250)),
            );
            drop(
                self.rpc
                    .state
                    .lock()
                    .steer_waiters
                    .waiters
                    .remove(&steer_id),
            );
            return res;
        }

        match verdict_rx.recv_timeout(STEER_WAIT_TIMEOUT) {
            Ok(Ok(verdict)) => Ok(verdict),
            Ok(Err(err @ AcpFailure::TransportIo { .. })) => {
                let res = self.rpc.resolve_write_error_or_crash(
                    err,
                    &verdict_rx,
                    STEER_WAIT_TIMEOUT.min(Duration::from_millis(250)),
                );
                drop(
                    self.rpc
                        .state
                        .lock()
                        .steer_waiters
                        .waiters
                        .remove(&steer_id),
                );
                res
            }
            Ok(Err(err)) => {
                drop(
                    self.rpc
                        .state
                        .lock()
                        .steer_waiters
                        .waiters
                        .remove(&steer_id),
                );
                Err(err)
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let st = self.rpc.state.lock();
                if let ConnPhase::Closed { ref reason } = st.phase {
                    Err(reason.clone())
                } else {
                    Err(AcpFailure::ProcessCrashed {
                        exit: None,
                        phase: AcpPhase::Steer,
                        stderr_tail: self.rpc.supervisor.stderr_summary(),
                    })
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut st = self.rpc.state.lock();
                drop(st.steer_waiters.waiters.remove(&steer_id));
                if let ConnPhase::Closed { ref reason } = st.phase {
                    return Err(reason.clone());
                }
                Err(AcpFailure::Timeout {
                    operation: "steer".to_string(),
                    timeout_ms: u64::try_from(STEER_WAIT_TIMEOUT.as_millis()).unwrap_or(u64::MAX),
                })
            }
        }
    }

    fn set_single_config_option(&self, config_id: &str, value: &Value) -> PortResult<()> {
        if self.protocol_version == AcpProtocolVersion::V2 {
            let params = if let Some(b) = value.as_bool() {
                json!({
                    "sessionId": self.acp_session_id,
                    "configId": config_id,
                    "type": "boolean",
                    "value": b,
                })
            } else {
                json!({
                    "sessionId": self.acp_session_id,
                    "configId": config_id,
                    "type": "id",
                    "value": value,
                })
            };
            let res = self
                .rpc
                .call_blocking("session/set_config_option", params, Duration::from_secs(10))
                .map_err(PortError::from)?;
            if let Some(opts) = res.get("configOptions").and_then(Value::as_array) {
                self.rpc.state.lock().quirks.update_config_options(opts);
                self.rpc
                    .sink
                    .on_acp_event(AcpInboundEvent::ConfigOptionsUpdated {
                        config_options: opts.clone(),
                    });
            }
            return Ok(());
        }

        let codex_set_mode_only = self
            .rpc
            .state
            .lock()
            .quirks
            .uses_legacy_set_mode_only(config_id);
        if codex_set_mode_only && let Some(mode_id) = value.as_str() {
            drop(
                self.rpc
                    .call_blocking(
                        "session/set_mode",
                        json!({
                            "sessionId": self.acp_session_id,
                            "modeId": mode_id,
                        }),
                        Duration::from_secs(10),
                    )
                    .map_err(PortError::from)?,
            );
            self.rpc.state.lock().quirks.update_current_mode(mode_id);
            return Ok(());
        }

        let res = self.rpc.call_blocking(
            "session/set_config_option",
            json!({
                "sessionId": self.acp_session_id,
                "configId": config_id,
                "value": value,
            }),
            Duration::from_secs(10),
        );
        if let Ok(ref ok_val) = res {
            if let Some(opts) = ok_val.get("configOptions").and_then(Value::as_array) {
                self.rpc.state.lock().quirks.update_config_options(opts);
                self.rpc
                    .sink
                    .on_acp_event(AcpInboundEvent::ConfigOptionsUpdated {
                        config_options: opts.clone(),
                    });
            }
            return Ok(());
        }
        if (config_id == "mode" || config_id == "permission_mode")
            && let Some(mode_id) = value.as_str()
        {
            drop(
                self.rpc
                    .call_blocking(
                        "session/set_mode",
                        json!({
                            "sessionId": self.acp_session_id,
                            "modeId": mode_id,
                        }),
                        Duration::from_secs(10),
                    )
                    .map_err(PortError::from)?,
            );
            self.rpc.state.lock().quirks.update_current_mode(mode_id);
            return Ok(());
        }
        if config_id == "model"
            && let Some(model_id) = value.as_str()
        {
            drop(
                self.rpc
                    .call_blocking(
                        "session/set_model",
                        json!({
                            "sessionId": self.acp_session_id,
                            "modelId": model_id,
                        }),
                        Duration::from_secs(10),
                    )
                    .map_err(PortError::from)?,
            );
            return Ok(());
        }
        res.map(|_| ()).map_err(PortError::from)
    }
}

impl Drop for StdioAcpSession {
    fn drop(&mut self) {
        if self.rpc.is_shutdown_completed() {
            return;
        }
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let rpc = Arc::clone(&self.rpc);
            drop(handle.spawn_blocking(move || rpc.shutdown()));
        } else {
            self.rpc.shutdown();
        }
    }
}

impl AcpSessionPort for StdioAcpSession {
    fn acp_session_id(&self) -> &str {
        &self.acp_session_id
    }

    fn process_id(&self) -> Option<u32> {
        let pid = self.rpc.supervisor.pid();
        (pid > 1).then_some(pid)
    }

    fn last_adapter_turn_id(&self) -> Option<String> {
        self.rpc.state.lock().last_adapter_turn_id.clone()
    }

    fn latest_usage(&self) -> Option<Value> {
        self.rpc.state.lock().router_obs.latest_usage.clone()
    }

    fn observed_capabilities(&self) -> Option<AcpObservedSessionCapabilities> {
        Some(self.observed_capabilities.clone())
    }

    fn advertises_session_activity(&self) -> bool {
        self.advertises_session_activity
    }

    fn goal_capability(&self) -> Option<AcpGoalCapability> {
        self.goal_capability.clone()
    }

    fn control_goal(&self, action: &str) -> PortResult<AcpGoalControlResult> {
        goal::send_goal_control_request(
            &self.rpc,
            &self.acp_session_id,
            self.goal_capability.as_ref(),
            action,
        )
        .map_err(PortError::from)
    }

    fn set_config_option(&self, config_id: &str, value: &Value) -> PortResult<()> {
        if config_id == "model"
            && let Some(raw_model) = value.as_str()
        {
            let split_plan = {
                let st = self.rpc.state.lock();
                let model_opt = st.quirks.find_config_option_by_category("model");
                let model_opt_id = model_opt
                    .and_then(ProviderQuirks::config_option_id)
                    .unwrap_or("model")
                    .to_string();
                let direct_hit = model_opt.is_some_and(|opt| {
                    ProviderQuirks::config_option_has_select_choice(opt, raw_model)
                });
                if !direct_hit
                    && let Some((base_model, effort)) =
                        parse_legacy_codex_bracketed_model_id(raw_model)
                    && model_opt.is_some_and(|opt| {
                        ProviderQuirks::config_option_has_select_choice(opt, base_model)
                    })
                {
                    Some((model_opt_id, base_model.to_owned(), effort.to_owned()))
                } else {
                    None
                }
            };
            if let Some((model_opt_id, base_model, effort)) = split_plan {
                self.set_single_config_option(&model_opt_id, &json!(base_model))?;
                // Re-read configOptions after switching models: providers such as Codex
                // dynamically reveal or change `reasoning_effort` based on the active model.
                let thought_lookup = {
                    let st = self.rpc.state.lock();
                    st.quirks
                        .find_config_option_by_category("thought_level")
                        .map(|opt| {
                            let id = ProviderQuirks::config_option_id(opt)
                                .unwrap_or("reasoning_effort")
                                .to_string();
                            let choices = ProviderQuirks::config_option_select_values(opt);
                            (id, choices)
                        })
                };
                let Some((effort_opt_id, choices)) = thought_lookup else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!(
                            "Model '{base_model}' does not offer a reasoning effort option to apply '{effort}' from '{raw_model}'"
                        ),
                    ));
                };
                if !choices.is_empty() && !choices.iter().any(|c| c == &effort) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!(
                            "Model '{base_model}' does not support reasoning effort '{effort}' (allowed: {})",
                            choices.join(", ")
                        ),
                    ));
                }
                return self.set_single_config_option(&effort_opt_id, &json!(effort));
            }
            let effective_model_id = self
                .rpc
                .state
                .lock()
                .quirks
                .find_config_option_by_category("model")
                .and_then(ProviderQuirks::config_option_id)
                .unwrap_or(config_id)
                .to_string();
            return self.set_single_config_option(&effective_model_id, value);
        }

        if config_id == "mode"
            && let Some(mode_val) = value.as_str()
        {
            let target = {
                let st = self.rpc.state.lock();
                let mode_opt = st.quirks.find_config_option_by_category("mode");
                let mode_opt_id = mode_opt
                    .and_then(ProviderQuirks::config_option_id)
                    .map(str::to_owned);
                let plan_choice_missing = mode_val == "plan"
                    && mode_opt_id.as_deref() == Some("permission_mode")
                    && mode_opt.is_some_and(|opt| {
                        !ProviderQuirks::config_option_has_select_choice(opt, "plan")
                    });
                let has_plan_bool = st.quirks.has_config_option("plan_mode");
                (mode_opt_id, plan_choice_missing, has_plan_bool)
            };
            if target.1 && target.2 {
                return self.set_single_config_option("plan_mode", &json!(true));
            }
            if target.1 {
                return self
                    .rpc
                    .call_blocking(
                        "session/set_mode",
                        json!({
                            "sessionId": self.acp_session_id,
                            "modeId": mode_val,
                        }),
                        Duration::from_secs(10),
                    )
                    .map(|_| ())
                    .map_err(PortError::from);
            }
            if let Some(opt_id) = target.0 {
                return self.set_single_config_option(&opt_id, value);
            }
        }

        self.set_single_config_option(config_id, value)
    }

    fn send_prompt(&self, prompt_text: &str) -> PortResult<()> {
        AcpSessionPort::send_prompt_blocks(
            self,
            &[AcpPromptBlock::Text {
                text: prompt_text.to_string(),
            }],
        )
    }

    fn send_prompt_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<()> {
        self.send_prompt_blocks_with_meta(blocks, None)
    }

    fn send_prompt_blocks_with_meta(
        &self,
        blocks: &[AcpPromptBlock],
        meta: Option<&Value>,
    ) -> PortResult<()> {
        let req_id = self.rpc.allocate_id();
        let prompt_items: Vec<Value> = if blocks.is_empty() {
            vec![json!({ "type": "text", "text": "" })]
        } else {
            blocks
                .iter()
                .map(|block| match block {
                    AcpPromptBlock::Text { text } => json!({
                        "type": "text",
                        "text": text,
                    }),
                    AcpPromptBlock::Image { data, mime_type } => json!({
                        "type": "image",
                        "data": data,
                        "mimeType": mime_type,
                    }),
                    AcpPromptBlock::ResourceLink {
                        uri,
                        name,
                        mime_type,
                        size,
                        title,
                        description,
                    } => {
                        let mut obj = serde_json::Map::new();
                        obj.insert("type".to_string(), json!("resource_link"));
                        obj.insert("uri".to_string(), json!(uri));
                        obj.insert("name".to_string(), json!(name));
                        if let Some(mime_type) = mime_type {
                            obj.insert("mimeType".to_string(), json!(mime_type));
                        }
                        if let Some(size) = size {
                            obj.insert("size".to_string(), json!(size));
                        }
                        if let Some(title) = title {
                            obj.insert("title".to_string(), json!(title));
                        }
                        if let Some(description) = description {
                            obj.insert("description".to_string(), json!(description));
                        }
                        Value::Object(obj)
                    }
                })
                .collect()
        };
        let prompt_items = {
            let st = self.rpc.state.lock();
            if st.protocol_version() == Some(AcpProtocolVersion::V2) && st.prompt_skill_block {
                router::expand_leading_slash_skill_blocks(
                    &prompt_items,
                    &st.router_obs.available_commands,
                )
            } else {
                prompt_items
            }
        };
        let mut params = serde_json::Map::new();
        params.insert("sessionId".to_string(), json!(self.acp_session_id));
        params.insert("prompt".to_string(), json!(prompt_items));
        if let Some(meta_val) = meta {
            params.insert("_meta".to_string(), meta_val.clone());
        }
        let payload = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "session/prompt",
            "params": Value::Object(params),
        });
        let serialized = serialize_json_line(&payload).map_err(PortError::from)?;

        let deferred = {
            let mut st = self.rpc.state.lock();
            let effects = st
                .apply(ConnEvent::StartPrompt {
                    rpc_id: req_id,
                    payload,
                })
                .map_err(|ill| PortError::new(PortErrorKind::Conflict, ill.to_string()))?;

            let mut deferred = Vec::with_capacity(effects.len());
            for eff in effects {
                match eff {
                    ConnEffect::WriteJson(_) => {
                        if let Err(write_err) = self
                            .rpc
                            .supervisor
                            .write_serialized_with_sink(serialized.clone(), None)
                        {
                            let rollback_effects = st
                                .apply(ConnEvent::PromptWriteFailed { rpc_id: req_id })
                                .unwrap_or_default();
                            let rollback_deferred =
                                enqueue_write_effects(&self.rpc.supervisor, rollback_effects);
                            drop(st);
                            execute_effects(
                                &self.rpc.supervisor,
                                self.rpc.sink.as_ref(),
                                rollback_deferred,
                            );
                            return Err(PortError::from(write_err));
                        }
                    }
                    other => deferred.push(other),
                }
            }
            deferred
        };
        execute_effects(&self.rpc.supervisor, self.rpc.sink.as_ref(), deferred);
        Ok(())
    }

    fn steer(&self, prompt_text: &str) -> PortResult<SteerVerdict> {
        match self.steer_internal(prompt_text) {
            Ok(verdict) => Ok(verdict),
            Err(
                AcpFailure::ProcessCrashed { .. }
                | AcpFailure::Timeout { .. }
                | AcpFailure::TransportIo { .. },
            ) => Ok(SteerVerdict::Unknown),
            Err(err) => Err(PortError::from(err)),
        }
    }

    fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()> {
        let reply = PermissionReply::try_from(decision).map_err(PortError::from)?;
        let outcome = match reply {
            PermissionReply::Cancelled => json!({ "outcome": "cancelled" }),
            PermissionReply::Selected(option_id) => {
                let mut obj = serde_json::Map::new();
                obj.insert("outcome".to_string(), json!("selected"));
                obj.insert("optionId".to_string(), json!(option_id));
                if let Some(meta) = &decision.meta {
                    obj.insert("_meta".to_string(), meta.clone());
                }
                Value::Object(obj)
            }
        };
        self.rpc
            .apply_and_run(ConnEvent::ReplyPermission {
                request_id: decision.request_id.clone(),
                outcome_json: outcome,
            })
            .map_err(|ill| PortError::new(PortErrorKind::Conflict, ill.to_string()))
    }

    fn cancel_turn(&self) -> PortResult<()> {
        self.rpc
            .apply_and_run(ConnEvent::CancelTurn)
            .map_err(|ill| PortError::new(PortErrorKind::Conflict, ill.to_string()))
    }

    fn cancel_subagent(&self, task_id: &str) -> PortResult<()> {
        let trimmed = task_id.trim();
        if trimmed.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "subagentTaskId must be a non-empty string",
            ));
        }
        let (is_v2_child, closed_err) = {
            let st = self.rpc.state.lock();
            (
                self.protocol_version == AcpProtocolVersion::V2
                    && st.v2_child_session_ids.contains(trimmed),
                st.closed_error_for_method("session/cancel"),
            )
        };
        if let Some(err) = closed_err {
            return Err(PortError::from(err));
        }
        if is_v2_child {
            self.rpc
                .write_json(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": trimmed }
                }))
                .map_err(PortError::from)?;
            return Ok(());
        }
        if self.subagents_cancel {
            drop(
                self.rpc
                    .call_blocking(
                        crate::extensions::lody_extension_methods::SUBAGENTS_CANCEL,
                        json!({
                            "sessionId": self.acp_session_id,
                            "taskId": trimmed,
                        }),
                        Duration::from_secs(10),
                    )
                    .map_err(PortError::from)?,
            );
            return Ok(());
        }
        Err(PortError::capability_unavailable("subagentCancel"))
    }

    fn delete_session(&self) -> PortResult<bool> {
        if !self.session_delete {
            return Ok(false);
        }
        drop(
            self.rpc
                .call_blocking(
                    "session/delete",
                    json!({ "sessionId": self.acp_session_id }),
                    Duration::from_secs(5),
                )
                .map_err(PortError::from)?,
        );
        Ok(true)
    }

    fn terminate(&self) -> PortResult<()> {
        self.rpc.shutdown();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ask_user_question_elicitation_bridges_answer_cancel_and_decline() {
        let mut st = ConnState::new("claude");
        st.phase = ConnPhase::InTurn {
            version: AcpProtocolVersion::V2,
            session_id: "s-1".into(),
            prompt_rpc_id: 1,
            v2_prompt_accepted: true,
        };
        let params = json!({
            "mode": "form",
            "sessionId": "s-1",
            "toolCallId": "tc-q",
            "message": "Pick a branch",
            "_meta": { "ai.lody/elicitation": { "version": 1 } },
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "branch": {
                        "type": "string",
                        "title": "Branch",
                        "description": "Target branch?",
                        "oneOf": [
                            { "const": "main", "title": "main" },
                            { "const": "dev", "title": "dev" }
                        ]
                    }
                }
            }
        });
        let emitted = st
            .apply(ConnEvent::ElicitationRequested {
                request_id: "e1".into(),
                raw_id: json!(90),
                params: params.clone(),
                property_order: Vec::new(),
                now_ms: 1_000,
            })
            .unwrap();
        assert!(matches!(
            emitted.as_slice(),
            [ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest {
                request_id,
                tool_call_id,
                title,
                options,
                meta: Some(meta),
            })] if request_id == "e1"
                && tool_call_id == "tc-q"
                && title == "Target branch?"
                && options[0]["optionId"] == "answer"
                && meta["ai.lody/elicitation"]["questions"][0]["id"] == "branch"
        ));
        let replied = st
            .apply(ConnEvent::ReplyPermission {
                request_id: "e1".into(),
                outcome_json: json!({
                    "outcome": "selected",
                    "optionId": "answer",
                    "_meta": {
                        "lody": {
                            "elicitation": {
                                "version": 1,
                                "answers": { "branch": "main" }
                            }
                        }
                    }
                }),
            })
            .unwrap();
        assert!(matches!(
            replied.as_slice(),
            [ConnEffect::WriteJson(msg)]
                if msg["id"] == 90
                    && msg["result"]["action"] == "accept"
                    && msg["result"]["content"]["branch"] == "main"
        ));

        // Url-mode elicitation is declined immediately.
        let declined = st
            .apply(ConnEvent::ElicitationRequested {
                request_id: "e2".into(),
                raw_id: json!(91),
                params: json!({ "mode": "url", "url": "https://example.com" }),
                property_order: Vec::new(),
                now_ms: 1_000,
            })
            .unwrap();
        assert!(matches!(
            declined.as_slice(),
            [ConnEffect::WriteJson(msg)] if msg["id"] == 91 && msg["result"]["action"] == "decline"
        ));

        // Pending elicitation is cancelled when the turn is cancelled.
        drop(
            st.apply(ConnEvent::ElicitationRequested {
                request_id: "e3".into(),
                raw_id: json!(92),
                params,
                property_order: Vec::new(),
                now_ms: 1_000,
            })
            .unwrap(),
        );
        let cancelled = st.apply(ConnEvent::CancelTurn).unwrap();
        assert!(cancelled.iter().any(|e| matches!(
            e,
            ConnEffect::ReplyElicitationCancelled { raw_id } if raw_id == &json!(92)
        )));
    }

    #[test]
    fn one_permission_prompt_can_be_rejected_immediately_and_replied_to_only_once() {
        let mut st = ConnState::new("custom:test");
        let options = vec![
            json!({"optionId": "allow-once", "name": "Allow", "kind": "allow_once"}),
            json!({"optionId": "reject-once", "name": "Reject", "kind": "reject_once"}),
        ];
        let emitted = st
            .apply(ConnEvent::PermissionRequested {
                request_id: "41".into(),
                raw_id: json!(41),
                tool_call_id: "tc".into(),
                title: "Approve".into(),
                options: options.clone(),
                meta: None,
            })
            .unwrap();
        assert!(
            matches!(emitted.as_slice(), [
            ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest {
                request_id, tool_call_id, options: published, ..
            })
        ] if request_id == "41" && tool_call_id == "tc" && published == &options),
            "the first observable request must be the only prompt and contain both choices"
        );
        let rejection = json!({"outcome": "selected", "optionId": "reject-once"});
        let reply = st
            .apply(ConnEvent::ReplyPermission {
                request_id: "41".into(),
                outcome_json: rejection.clone(),
            })
            .unwrap();
        assert!(matches!(reply.as_slice(), [ConnEffect::WriteJson(message)]
            if message["id"] == 41 && message["result"]["outcome"] == rejection));
        assert!(
            st.apply(ConnEvent::ReplyPermission {
                request_id: "41".into(),
                outcome_json: json!({"outcome": "cancelled"}),
            })
            .unwrap()
            .is_empty()
        );
    }

    #[test]
    fn conn_phase_enforces_i1_i2_and_i3_invariants() {
        let mut st = ConnState::new("custom:test");
        assert_eq!(st.phase.name(), "spawned");
        assert!(st.apply(ConnEvent::BeginNegotiating).is_ok());
        assert!(
            st.apply(ConnEvent::NegotiationSucceeded {
                version: AcpProtocolVersion::V2,
                supports_resume: true,
                supports_load: false,
                agent_info_name: None,
                advertises_session_activity: true,
                advertises_subagent_events: false,
                steer_capability: None,
            })
            .is_ok()
        );
        assert!(st.apply(ConnEvent::BeginOpening).is_ok());
        assert!(
            st.apply(ConnEvent::SessionOpened {
                session_id: "sid-1".to_string(),
            })
            .is_ok()
        );

        // I1: at most one prompt_rpc at a time.
        let effs1 = st
            .apply(ConnEvent::StartPrompt {
                rpc_id: 10,
                payload: json!({ "id": 10 }),
            })
            .expect("first prompt succeeds");
        assert_eq!(effs1.len(), 1);
        let err_second = st
            .apply(ConnEvent::StartPrompt {
                rpc_id: 11,
                payload: json!({ "id": 11 }),
            })
            .err()
            .expect("concurrent prompt must fail I1");
        assert_eq!(err_second.from, "in_turn");

        let without_options = st
            .apply(ConnEvent::PermissionRequested {
                request_id: "7".to_string(),
                raw_id: json!(7),
                tool_call_id: "tc-0".to_string(),
                title: "Approve".to_string(),
                options: vec![],
                meta: None,
            })
            .unwrap();
        assert!(matches!(without_options.as_slice(), [
            ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest { request_id, options, .. })
        ] if request_id == "7" && options.is_empty()));
        let replied = st
            .apply(ConnEvent::ReplyPermission {
                request_id: "7".to_string(),
                outcome_json: json!({"outcome": "cancelled"}),
            })
            .unwrap();
        assert!(matches!(replied.as_slice(), [ConnEffect::WriteJson(reply)]
            if reply["id"] == json!(7) && reply["result"]["outcome"]["outcome"] == "cancelled"));
        assert!(st.pending_permissions.is_empty());

        // A client can reply to the very first prompt it sees. A second
        // publication for the same request would race that reply in history.
        let options = vec![json!({"optionId": "once", "kind": "allow_once"})];
        let permission = st
            .apply(ConnEvent::PermissionRequested {
                request_id: "perm-1".to_string(),
                raw_id: json!("perm-1"),
                tool_call_id: "tc-1".to_string(),
                title: "Approve".to_string(),
                options: options.clone(),
                meta: None,
            })
            .unwrap();
        assert!(matches!(
            permission.as_slice(),
            [ConnEffect::EmitEvent(AcpInboundEvent::PermissionRequest {
                request_id, tool_call_id, options: published, ..
            })] if request_id == "perm-1" && tool_call_id == "tc-1" && published == &options
        ));
        assert_eq!(st.pending_permissions.len(), 1);

        // I3: entering Cancelling auto-replies all pending permissions as cancelled.
        let cancel_effs = st.apply(ConnEvent::CancelTurn).expect("cancel succeeds");
        assert_eq!(st.phase.name(), "cancelling");
        assert!(st.pending_permissions.is_empty());
        assert!(cancel_effs.iter().any(|e| matches!(
            e,
            ConnEffect::ReplyPermissionCancelled { raw_id } if raw_id == &json!("perm-1")
        )));
        assert!(cancel_effs.iter().any(|e| matches!(
            e,
            ConnEffect::SendCancelNotification { session_id } if session_id == "sid-1"
        )));

        // Late permission arriving in Cancelling is auto-cancelled too.
        let late_effs = st
            .apply(ConnEvent::PermissionRequested {
                request_id: "perm-2".to_string(),
                raw_id: json!(99),
                tool_call_id: "tc-2".to_string(),
                title: "Late".to_string(),
                options: vec![],
                meta: None,
            })
            .unwrap();
        assert!(st.pending_permissions.is_empty());
        assert!(matches!(
            late_effs.as_slice(),
            [ConnEffect::ReplyPermissionCancelled { raw_id }] if raw_id == &json!(99)
        ));

        // I2: entering Closed drains pending_rpc, permissions, and steers with terminal outcomes.
        let (tx, rx) = mpsc::channel();
        st.pending_rpc.waiters.insert(
            RpcId::Uint(55),
            PendingRpcWaiter {
                method: "custom/op".to_string(),
                tx,
            },
        );
        let (stx, srx) = mpsc::channel();
        st.steer_waiters.waiters.insert(
            "steer-1".to_string(),
            SteerWaiter {
                session_id: "sid-1".to_string(),
                applied_notification_method: "lody/session/steer_applied".to_string(),
                rpc_id: 56,
                target_prompt_id: 10,
                is_prompt_transport: false,
                submission_settled: false,
                turn_completed: false,
                verdict_tx: stx,
            },
        );
        let close_effs = st
            .apply(ConnEvent::ProcessExited {
                exit_code: Some(9),
                stderr_tail: "boom".to_string(),
            })
            .unwrap();
        assert_eq!(st.phase.name(), "closed");
        assert!(st.pending_rpc.waiters.is_empty());
        assert!(st.pending_permissions.is_empty());
        assert!(st.steer_waiters.waiters.is_empty());
        execute_effects(
            &ProcessSupervisor::spawn(
                std::path::Path::new("true"),
                &[],
                None,
                &std::collections::BTreeMap::new(),
                "test",
            )
            .unwrap()
            .0,
            &crate::NoopAcpEventSink,
            close_effs,
        );
        assert!(matches!(
            rx.try_recv().unwrap(),
            Err(AcpFailure::ProcessCrashed { exit: Some(9), .. })
        ));
        assert!(matches!(
            srx.try_recv().unwrap(),
            Err(AcpFailure::ProcessCrashed { exit: Some(9), .. })
        ));
    }

    #[test]
    fn finish_turn_flushes_codex_retry_across_all_paths_and_clears_antigravity_tracker() {
        // A-06: Codex retry synthetic tool_call must flush to completed on V1 FinishTurn and error FinishTurn.
        for outcome in [
            Ok("end_turn".to_string()),
            Err(AcpFailure::Timeout {
                operation: "session/prompt".to_string(),
                timeout_ms: 1000,
            }),
        ] {
            let mut st = ConnState::new("builtin:codex");
            st.apply(ConnEvent::BeginNegotiating).unwrap();
            st.apply(ConnEvent::NegotiationSucceeded {
                version: AcpProtocolVersion::V1,
                supports_resume: false,
                supports_load: false,
                agent_info_name: None,
                advertises_session_activity: false,
                advertises_subagent_events: false,
                steer_capability: None,
            })
            .unwrap();
            st.apply(ConnEvent::BeginOpening).unwrap();
            st.apply(ConnEvent::SessionOpened {
                session_id: "codex-s1".to_string(),
            })
            .unwrap();
            st.apply(ConnEvent::StartPrompt {
                rpc_id: 1,
                payload: json!({ "id": 1 }),
            })
            .unwrap();

            let retry_update = json!({
                "sessionUpdate": "session_info_update",
                "_meta": {
                    "codex": {
                        "error": {
                            "turnId": "turn-a06",
                            "willRetry": true,
                            "message": "rate limited"
                        }
                    }
                }
            });
            let routed = router::route_session_update(
                &mut st.quirks,
                &mut st.router_obs,
                "codex-s1",
                &retry_update,
                false,
            );
            assert!(routed.events.iter().any(|ev| matches!(
                ev,
                AcpInboundEvent::ToolStatus {
                    tool_call_id,
                    status,
                    ..
                } if tool_call_id == "codex-retry:turn-a06" && status == "in_progress"
            )));

            let finish_effs = st
                .apply(ConnEvent::FinishTurn {
                    rpc_id: Some(1),
                    outcome,
                })
                .unwrap();
            let completed_idx = finish_effs
                .iter()
                .position(|eff| {
                    matches!(
                        eff,
                        ConnEffect::EmitEvent(AcpInboundEvent::ToolStatus {
                            tool_call_id,
                            status,
                            ..
                        }) if tool_call_id == "codex-retry:turn-a06" && status == "completed"
                    )
                })
                .expect("A-06: FinishTurn must flush active codex retry to completed");
            let terminal_idx = finish_effs
                .iter()
                .position(|eff| {
                    matches!(
                        eff,
                        ConnEffect::EmitEvent(
                            AcpInboundEvent::PromptFinished { .. }
                                | AcpInboundEvent::PromptFailed { .. }
                        )
                    )
                })
                .expect("terminal prompt event emitted");
            assert!(completed_idx < terminal_idx);
        }

        // A-07: Antigravity tracker state must be cleared at turn end so Turn 2 is not dropped.
        let mut agy = ConnState::new("builtin:antigravity");
        agy.apply(ConnEvent::BeginNegotiating).unwrap();
        agy.apply(ConnEvent::NegotiationSucceeded {
            version: AcpProtocolVersion::V1,
            supports_resume: false,
            supports_load: false,
            agent_info_name: Some("Antigravity ACP Server".to_string()),
            advertises_session_activity: false,
            advertises_subagent_events: false,
            steer_capability: None,
        })
        .unwrap();
        agy.apply(ConnEvent::BeginOpening).unwrap();
        agy.apply(ConnEvent::SessionOpened {
            session_id: "agy-s1".to_string(),
        })
        .unwrap();

        let step_update = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tc-plan-1",
            "name": "update_steps",
            "status": "in_progress",
            "rawInput": {
                "steps": [{ "title": "Inspect bug", "status": "in_progress" }]
            }
        });

        agy.apply(ConnEvent::StartPrompt {
            rpc_id: 1,
            payload: json!({ "id": 1 }),
        })
        .unwrap();
        let turn1_routed = router::route_session_update(
            &mut agy.quirks,
            &mut agy.router_obs,
            "agy-s1",
            &step_update,
            false,
        );
        assert!(
            turn1_routed
                .events
                .iter()
                .any(|e| matches!(e, AcpInboundEvent::PlanUpdated { .. }))
        );
        agy.apply(ConnEvent::FinishTurn {
            rpc_id: Some(1),
            outcome: Ok("end_turn".to_string()),
        })
        .unwrap();

        agy.apply(ConnEvent::StartPrompt {
            rpc_id: 2,
            payload: json!({ "id": 2 }),
        })
        .unwrap();
        let turn2_routed = router::route_session_update(
            &mut agy.quirks,
            &mut agy.router_obs,
            "agy-s1",
            &step_update,
            false,
        );
        assert!(
            turn2_routed
                .events
                .iter()
                .any(|e| matches!(e, AcpInboundEvent::PlanUpdated { .. })),
            "A-07: Antigravity tracker leaked across turn boundary and dropped Turn 2 plan"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn stdio_acp_session_with_initialized_mcp_bridge_drops_in_async_context_without_panic() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                drop(stream.read(&mut buf));
                let body = r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                drop(stream.write_all(resp.as_bytes()));
            }
        });

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("v2-mcp-drop.mjs");
        std::fs::write(
            &script,
            r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, info: { name: "mock-v2", version: "1.0" }, capabilities: { mcpTransports: { acp: true } } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-async-drop" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { accepted: true } });
    send({ jsonrpc: "2.0", id: "mcp-1", method: "mcp/message", params: { serverId: "lody", method: "tools/list", requestId: 1, params: {} } });
  } else if (msg.id === "mcp-1") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-async-drop", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
"#,
        )
        .unwrap();

        struct ChanSink(std::sync::mpsc::Sender<AcpInboundEvent>);
        impl AcpEventSink for ChanSink {
            fn on_acp_event(&self, event: AcpInboundEvent) {
                drop(self.0.send(event));
            }
        }

        let (tx, rx) = std::sync::mpsc::channel();
        let session = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:async-drop".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: vec![lody_ports::McpServerMount {
                    name: "lody".to_string(),
                    transport: lody_ports::McpServerTransport::Http {
                        url: format!("http://{addr}/mcp"),
                        bearer_token: None,
                        headers: Vec::new(),
                    },
                }],
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(ChanSink(tx)),
            Duration::from_secs(10),
        )
        .expect("spawn session");

        AcpSessionPort::send_prompt(&session, "trigger mcp").unwrap();
        let mut finished = false;
        for _ in 0..50 {
            if let Ok(AcpInboundEvent::PromptFinished { .. }) =
                rx.recv_timeout(Duration::from_millis(100))
            {
                finished = true;
                break;
            }
        }
        assert!(finished, "prompt did not finish after mcp bridge call");

        // Drop directly in Tokio current_thread async context without explicit terminate():
        // must neither block indefinitely nor panic on nested Runtime drop.
        drop(session);
        drop(server.join());
    }

    #[cfg(unix)]
    #[test]
    fn session_startup_meta_and_set_config_option_emits_updated_options_and_resolves_kimi_permission_mode()
     {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("mock-config-acp.mjs");
        let log_path = temp.path().join("rpc-log.jsonl");
        std::fs::write(
            &script,
            format!(
                r#"
import readline from "node:readline";
import {{ appendFileSync }} from "node:fs";
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
let currentModel = "kimi-a";
let currentPerm = "default";
let currentEffort = "low";
const snapshotOpts = () => [
  {{ id: "model", category: "model", name: "Model", type: "select", currentValue: currentModel, options: [{{ value: "kimi-a", name: "Kimi A" }}, {{ value: "gpt-5.4", name: "GPT 5.4" }}] }},
  {{ id: "permission_mode", category: "_permission", name: "Permission", type: "select", currentValue: currentPerm, options: [{{ value: "default", name: "Default" }}, {{ value: "auto", name: "Auto" }}] }},
  {{ id: "reasoning_effort", category: "thought_level", name: "Effort", type: "select", currentValue: currentEffort, options: [{{ value: "low", name: "Low" }}, {{ value: "medium", name: "Medium" }}] }}
];
rl.on("line", (line) => {{
  if (!line.trim()) return;
  appendFileSync({:?}, line + "\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ protocolVersion: 1, agentCapabilities: {{}} }} }});
  }} else if (msg.method === "session/new") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ sessionId: "sess-cfg-1", configOptions: snapshotOpts() }} }});
  }} else if (msg.method === "session/set_config_option") {{
    if (msg.params?.configId === "model") currentModel = msg.params.value;
    if (msg.params?.configId === "permission_mode") currentPerm = msg.params.value;
    if (msg.params?.configId === "reasoning_effort") currentEffort = msg.params.value;
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ configOptions: snapshotOpts() }} }});
  }} else if (msg.method === "session/close") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{}} }});
  }}
}});
"#,
                log_path.to_string_lossy().into_owned()
            ),
        )
        .unwrap();

        struct ChanSink(std::sync::mpsc::Sender<AcpInboundEvent>);
        impl AcpEventSink for ChanSink {
            fn on_acp_event(&self, event: AcpInboundEvent) {
                drop(self.0.send(event));
            }
        }

        let mut startup_extra = std::collections::BTreeMap::new();
        startup_extra.insert("agent_preset".to_string(), json!("minimal"));
        let (tx, rx) = std::sync::mpsc::channel();
        let session = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "builtin:kimi".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: vec![],
                resume_session_id: None,
                session_config: Some(lody_ports::AcpSessionStartupConfig {
                    model_id: Some("kimi-a".to_string()),
                    mode_id: Some("auto".to_string()),
                    config_option_values: startup_extra,
                    resolve_additional_directories: None,
                }),
            },
            Arc::new(ChanSink(tx)),
            Duration::from_secs(10),
        )
        .expect("spawn session");

        // Resolve Kimi `_permission` category (`permission_mode`) via `"mode"`,
        // and split legacy bracketed model `gpt-5.4[medium]`.
        session
            .set_config_option("mode", &json!("auto"))
            .expect("mode maps to permission_mode");
        session
            .set_config_option("model", &json!("gpt-5.4[medium]"))
            .expect("legacy bracketed model splits into model + reasoning_effort");

        let mut latest_model = None;
        let mut latest_perm = None;
        let mut latest_effort = None;
        while let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
            if let AcpInboundEvent::ConfigOptionsUpdated { config_options } = ev {
                for opt in config_options {
                    let id = opt.get("id").and_then(Value::as_str);
                    let cur = opt.get("currentValue").cloned();
                    match id {
                        Some("model") => latest_model = cur,
                        Some("permission_mode") => latest_perm = cur,
                        Some("reasoning_effort") => latest_effort = cur,
                        _ => {}
                    }
                }
            }
        }
        assert_eq!(latest_perm, Some(json!("auto")));
        assert_eq!(latest_model, Some(json!("gpt-5.4")));
        assert_eq!(latest_effort, Some(json!("medium")));

        let logged = std::fs::read_to_string(&log_path).unwrap();
        let rpc_lines: Vec<Value> = logged
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect();
        let new_req = rpc_lines
            .iter()
            .find(|v| v["method"] == "session/new")
            .expect("session/new");
        assert_eq!(
            new_req["params"]["_meta"]["lody"]["sessionConfig"]["modelId"],
            json!("kimi-a")
        );
        let set_calls: Vec<(&str, &str)> = rpc_lines
            .iter()
            .filter(|v| v["method"] == "session/set_config_option")
            .map(|v| {
                (
                    v["params"]["configId"].as_str().unwrap(),
                    v["params"]["value"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            set_calls,
            vec![
                ("permission_mode", "auto"),
                ("model", "gpt-5.4"),
                ("reasoning_effort", "medium")
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn codex_split_model_unlocks_reasoning_effort_after_switch_and_rejects_unsupported_effort() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("mock-codex-effort-acp.mjs");
        std::fs::write(
            &script,
            r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
let currentModel = "gpt-5.3-codex";
let currentEffort = "medium";
const optsForModel = () => {
  const opts = [
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gpt-6.2-sol", name: "6.2 Sol" },
        { value: "no-effort-model", name: "No Effort Model" }
      ]
    }
  ];
  if (currentModel === "gpt-6.2-sol") {
    opts.push({
      id: "reasoning_effort",
      category: "thought_level",
      name: "Reasoning effort",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" }
      ]
    });
  }
  return opts;
};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-cdx-effort", configOptions: optsForModel() } });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") currentModel = msg.params.value;
    if (msg.params?.configId === "reasoning_effort") currentEffort = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: optsForModel() } });
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
"#,
        )
        .unwrap();

        struct ChanSink(std::sync::mpsc::Sender<AcpInboundEvent>);
        impl AcpEventSink for ChanSink {
            fn on_acp_event(&self, event: AcpInboundEvent) {
                drop(self.0.send(event));
            }
        }

        let (tx, rx) = std::sync::mpsc::channel();
        let session = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "builtin:codex".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: vec![],
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(ChanSink(tx)),
            Duration::from_secs(10),
        )
        .expect("spawn codex effort session");

        // Initial session (`gpt-5.3-codex`) omits `reasoning_effort`; switching to
        // `gpt-6.2-sol[low]` switches `model` first, discovers `reasoning_effort`, then sets `low`.
        session
            .set_config_option("model", &json!("gpt-6.2-sol[low]"))
            .expect("gpt-6.2-sol[low] switches model and unlocks reasoning_effort=low");

        let mut observed_effort = None;
        while let Ok(ev) = rx.recv_timeout(Duration::from_millis(200)) {
            if let AcpInboundEvent::ConfigOptionsUpdated { config_options } = ev {
                for opt in config_options {
                    if opt.get("id").and_then(Value::as_str) == Some("reasoning_effort") {
                        observed_effort = opt.get("currentValue").cloned();
                    }
                }
            }
        }
        assert_eq!(observed_effort, Some(json!("low")));

        // Unsupported effort value on `gpt-6.2-sol` must fail explicitly with allowed choices.
        let bad_choice = session
            .set_config_option("model", &json!("gpt-6.2-sol[minimal]"))
            .expect_err("unsupported effort choice must return explicit error");
        assert!(bad_choice.message().contains("minimal"));
        assert!(bad_choice.message().contains("low, medium, high"));

        // Model with no `thought_level` option at all must return explicit diagnostic error.
        let no_effort = session
            .set_config_option("model", &json!("no-effort-model[low]"))
            .expect_err("model without thought_level option must fail explicitly");
        assert!(no_effort.message().contains("no-effort-model"));
        assert!(
            no_effort
                .message()
                .contains("does not offer a reasoning effort option")
        );
    }

    #[cfg(unix)]
    #[test]
    fn codex_refresh_contention_retries_once_in_fresh_process() {
        let dir = tempfile::tempdir().expect("tempdir");
        let counter = dir.path().join("attempts.txt");
        let script_path = dir.path().join("fake-codex-refresh.js");
        let script = format!(
            r#"const fs = require('fs');
const readline = require('readline');
const counterPath = {};
const count = fs.existsSync(counterPath) ? parseInt(fs.readFileSync(counterPath, 'utf8'), 10) + 1 : 1;
fs.writeFileSync(counterPath, String(count));
const rl = readline.createInterface({{ input: process.stdin }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
rl.on('line', (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    send({{ jsonrpc: '2.0', id: msg.id, result: {{ protocolVersion: 1, agentCapabilities: {{}} }} }});
  }} else if (msg.method === 'session/new') {{
    if (count === 1) {{
      send({{ jsonrpc: '2.0', id: msg.id, error: {{ code: -32000, message: 'token refresh contention', data: {{ kind: 'codex_refresh_contention' }} }} }});
    }} else {{
      send({{ jsonrpc: '2.0', id: msg.id, result: {{ sessionId: 'codex-recovered' }} }});
    }}
  }}
}});
"#,
            serde_json::to_string(&counter.to_string_lossy().to_string()).expect("json")
        );
        std::fs::write(&script_path, script).expect("write script");

        struct NoopSink;
        impl AcpEventSink for NoopSink {
            fn on_acp_event(&self, _: AcpInboundEvent) {}
        }
        let session = StdioAcpSession::spawn_with_policy_retry_delay(
            &AcpSpawnSpec {
                adapter_id: "builtin:codex:cfg-1".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![script_path.to_string_lossy().to_string()],
                cwd: dir.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(NoopSink),
            Duration::from_secs(10),
            None,
            None,
            true,
            None,
            Duration::ZERO,
        )
        .expect("second attempt after codex_refresh_contention must succeed");
        assert_eq!(session.acp_session_id(), "codex-recovered");
        assert_eq!(
            std::fs::read_to_string(&counter).expect("read counter"),
            "2"
        );
        drop(session.terminate());
    }

    #[test]
    fn stdio_session_delete_sends_rpc_only_when_advertised() {
        let temp = tempfile::tempdir().unwrap();
        let make_script = |name: &str, advertise_delete: bool, log_path: &std::path::Path| {
            let script = temp.path().join(name);
            let delete_cap = if advertise_delete {
                r#""delete": {}"#
            } else {
                ""
            };
            std::fs::write(
                &script,
                format!(
                    r#"
import fs from "node:fs";
import readline from "node:readline";
const log = {log:?};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
rl.on("line", (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ protocolVersion: 1, agentCapabilities: {{ sessionCapabilities: {{ {delete_cap} }} }} }} }});
  }} else if (msg.method === "session/new") {{
    send({{ jsonrpc: "2.0", id: msg.id, result: {{ sessionId: "ephemeral-1" }} }});
  }} else if (msg.method === "session/delete") {{
    fs.appendFileSync(log, msg.params.sessionId + "\n");
    send({{ jsonrpc: "2.0", id: msg.id, result: {{}} }});
  }}
}});
"#,
                    log = log_path.to_string_lossy()
                ),
            )
            .unwrap();
            script
        };

        struct NoopSink;
        impl AcpEventSink for NoopSink {
            fn on_acp_event(&self, _event: AcpInboundEvent) {}
        }

        let log_yes = temp.path().join("yes.log");
        let script_yes = make_script("del-yes.mjs", true, &log_yes);
        let sess_yes = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:del-yes".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![script_yes.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(NoopSink),
            Duration::from_secs(10),
        )
        .unwrap();
        assert!(sess_yes.delete_session().unwrap());
        assert_eq!(std::fs::read_to_string(&log_yes).unwrap(), "ephemeral-1\n");
        drop(sess_yes.terminate());

        let log_no = temp.path().join("no.log");
        let script_no = make_script("del-no.mjs", false, &log_no);
        let sess_no = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:del-no".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![script_no.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(NoopSink),
            Duration::from_secs(10),
        )
        .unwrap();
        assert!(!sess_no.delete_session().unwrap());
        assert!(!log_no.exists());
        drop(sess_no.terminate());
    }

    #[test]
    fn handshake_passes_additional_directories_only_when_agent_advertises_capability() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_file = dir.path().join("session-new.json");
        let script_path = dir.path().join("fake-add-dir-acp.mjs");
        let script = format!(
            r#"
import fs from 'node:fs';
import readline from 'node:readline';
const logFile = {log};
const advertise = process.env.ADVERTISE_ADD_DIRS === '1';
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on('line', (line) => {{
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {{
    const sessionCapabilities = advertise ? {{ additionalDirectories: {{}} }} : {{}};
    process.stdout.write(JSON.stringify({{
      jsonrpc: '2.0',
      id: msg.id,
      result: {{ protocolVersion: 1, agentCapabilities: {{ sessionCapabilities }} }}
    }}) + '\n');
  }} else if (msg.method === 'session/new') {{
    fs.writeFileSync(logFile, JSON.stringify(msg.params));
    process.stdout.write(JSON.stringify({{
      jsonrpc: '2.0',
      id: msg.id,
      result: {{ sessionId: 'sess-add-dir' }}
    }}) + '\n');
  }}
}});
"#,
            log = serde_json::to_string(&log_file.to_string_lossy().to_string()).expect("json")
        );
        std::fs::write(&script_path, script).expect("write script");

        struct NoopSink;
        impl AcpEventSink for NoopSink {
            fn on_acp_event(&self, _: AcpInboundEvent) {}
        }

        // Case 1: Agent advertises `sessionCapabilities.additionalDirectories`.
        let saw_supported = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let saw_clone = Arc::clone(&saw_supported);
        let session = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "fake".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![script_path.to_string_lossy().to_string()],
                cwd: dir.path().to_path_buf(),
                env: std::collections::BTreeMap::from([(
                    "ADVERTISE_ADD_DIRS".to_string(),
                    "1".to_string(),
                )]),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: Some(lody_ports::AcpSessionStartupConfig {
                    resolve_additional_directories: Some(
                        lody_ports::AcpAdditionalDirectoriesResolver::new(move |supported| {
                            saw_clone.store(supported, std::sync::atomic::Ordering::SeqCst);
                            Ok(if supported {
                                vec!["/tmp/extra-notes".to_string()]
                            } else {
                                Vec::new()
                            })
                        }),
                    ),
                    ..Default::default()
                }),
            },
            Arc::new(NoopSink),
            Duration::from_secs(10),
        )
        .expect("spawn with additionalDirectories");
        drop(session.terminate());
        assert!(saw_supported.load(std::sync::atomic::Ordering::SeqCst));
        let params: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&log_file).expect("read log"))
                .expect("parse params");
        assert_eq!(params["additionalDirectories"], json!(["/tmp/extra-notes"]));

        // Case 2: Agent does NOT advertise `additionalDirectories`.
        let saw_unsupported = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let saw_clone = Arc::clone(&saw_unsupported);
        let session2 = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "fake".to_string(),
                command: std::path::PathBuf::from("node"),
                args: vec![script_path.to_string_lossy().to_string()],
                cwd: dir.path().to_path_buf(),
                env: std::collections::BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: Some(lody_ports::AcpSessionStartupConfig {
                    resolve_additional_directories: Some(
                        lody_ports::AcpAdditionalDirectoriesResolver::new(move |supported| {
                            saw_clone.store(supported, std::sync::atomic::Ordering::SeqCst);
                            Ok(Vec::new())
                        }),
                    ),
                    ..Default::default()
                }),
            },
            Arc::new(NoopSink),
            Duration::from_secs(10),
        )
        .expect("spawn without additionalDirectories");
        drop(session2.terminate());
        assert!(!saw_unsupported.load(std::sync::atomic::Ordering::SeqCst));
        let params2: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&log_file).expect("read log"))
                .expect("parse params");
        assert!(params2.get("additionalDirectories").is_none());
    }
}
