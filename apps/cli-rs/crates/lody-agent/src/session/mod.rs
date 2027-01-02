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
    AcpInboundEvent, AcpLiveConfigOption, AcpObservedSessionCapabilities, AcpPhase, AcpPromptBlock,
    AcpProtocolVersion, AcpSessionPort, AcpSpawnSpec, PermissionDecision, PortError, PortErrorKind,
    PortResult, SteerConfigPolicy, SteerVerdict,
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
        AcpFailure::SessionNotFound { detail, .. } => AcpFailure::SessionNotFound {
            session_id: session_id.unwrap_or("").to_string(),
            detail,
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
        kind: Option<String>,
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

    fn drain_cancelled_turn_interactions(&mut self, effects: &mut Vec<ConnEffect>) {
        for (_, raw_id) in self.pending_permissions.drain() {
            effects.push(ConnEffect::ReplyPermissionCancelled { raw_id });
        }
        let cancelled_ids: Vec<String> = self
            .pending_elicitations
            .iter()
            .filter(|(_, (_, elic))| !elic.is_async)
            .map(|(id, _)| id.clone())
            .collect();
        for id in cancelled_ids {
            if let Some((raw_id, _)) = self.pending_elicitations.remove(&id) {
                effects.push(ConnEffect::ReplyElicitationCancelled { raw_id });
            }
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
                        effects.push(ConnEffect::EmitEvent(AcpInboundEvent::PromptAccepted));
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
                kind,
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
                            kind,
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
                            kind: None,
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
                        self.drain_cancelled_turn_interactions(&mut effects);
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
                        self.drain_cancelled_turn_interactions(&mut effects);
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

    fn encode_prompt_blocks(&self, blocks: &[AcpPromptBlock]) -> Vec<Value> {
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
                        // Self-heal legacy/external image blocks before crossing the ACP wire.
                        "mimeType": lody_ports::SessionImageMime::heal_from_base64(
                            data,
                            Some(mime_type.as_str()),
                        ),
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
        let st = self.rpc.state.lock();
        if st.protocol_version() == Some(AcpProtocolVersion::V2) && st.prompt_skill_block {
            router::expand_leading_slash_skill_blocks(
                &prompt_items,
                &st.router_obs.available_commands,
            )
        } else {
            prompt_items
        }
    }

    #[cfg(test)]
    pub(crate) fn steer_internal(&self, prompt_text: &str) -> Result<SteerVerdict, AcpFailure> {
        self.steer_blocks_internal(&[AcpPromptBlock::Text {
            text: prompt_text.to_string(),
        }])
    }

    pub(crate) fn steer_blocks_internal(
        &self,
        blocks: &[AcpPromptBlock],
    ) -> Result<SteerVerdict, AcpFailure> {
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
            let prompt_items = self.encode_prompt_blocks(blocks);
            let req_id = self.rpc.allocate_id();
            let idempotency_key = format!("v2-steer-{}-{req_id}", self.rpc.supervisor.pid());
            let mut res = self.rpc.call_blocking_with_phase(
                RpcId::Uint(req_id),
                "session/prompt",
                json!({
                    "sessionId": self.acp_session_id,
                    "prompt": prompt_items,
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
                        "prompt": prompt_items,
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

        let prompt_items = self.encode_prompt_blocks(blocks);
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
                    "prompt": prompt_items,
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
                        "prompt": prompt_items,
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

    fn apply_set_config_option_response(&self, res: &Value, config_id: &str, value: &Value) {
        if let Some(opts) = res.get("configOptions").and_then(Value::as_array) {
            self.rpc.state.lock().quirks.update_config_options(opts);
            self.rpc
                .sink
                .on_acp_event(AcpInboundEvent::ConfigOptionsUpdated {
                    config_options: opts.clone(),
                });
        } else {
            self.rpc
                .state
                .lock()
                .quirks
                .retain_config_option_value(config_id, value);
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
            self.apply_set_config_option_response(&res, config_id, value);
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
            self.apply_set_config_option_response(ok_val, config_id, value);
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
            self.rpc
                .state
                .lock()
                .quirks
                .retain_config_option_value("model", value);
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

    fn steer_config_policy(&self) -> Option<SteerConfigPolicy> {
        if self.protocol_version == AcpProtocolVersion::V2 {
            Some(
                self.steer_capability
                    .as_ref()
                    .map(|cap| cap.config_policy)
                    .unwrap_or(SteerConfigPolicy::Active),
            )
        } else {
            self.steer_capability.as_ref().map(|cap| cap.config_policy)
        }
    }

    fn current_config_options(&self) -> Vec<AcpLiveConfigOption> {
        self.rpc.state.lock().quirks.live_config_options()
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
        let prompt_items = self.encode_prompt_blocks(blocks);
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
        self.steer_blocks(&[AcpPromptBlock::Text {
            text: prompt_text.to_string(),
        }])
    }

    fn steer_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<SteerVerdict> {
        match self.steer_blocks_internal(blocks) {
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
#[path = "session_tests.rs"]
mod tests;

#[cfg(test)]
mod steer_blocks_wire_tests {
    use super::*;

    struct NoopSink;
    impl AcpEventSink for NoopSink {
        fn on_acp_event(&self, _: AcpInboundEvent) {}
    }

    #[allow(clippy::disallowed_methods)]
    #[test]
    fn steer_blocks_serializes_image_and_text_onto_v1_and_v2_wire_payloads() {
        for is_v2 in [false, true] {
            let dir = tempfile::tempdir().expect("tempdir");
            let log_file = dir.path().join("steer.json");
            let script_path = dir.path().join("fake-steer-peer.mjs");
            let init_result = if is_v2 {
                r#"{
                    protocolVersion: 2,
                    info: { name: "fake-steer-v2", version: "1.0" },
                    capabilities: { session: {} }
                }"#
            } else {
                r#"{
                    protocolVersion: 1,
                    agentCapabilities: {
                        _meta: {
                            lody: {
                                steering: {
                                    version: 1,
                                    upstreamTurn: "same",
                                    configPolicy: "active",
                                    transport: "request"
                                }
                            }
                        }
                    }
                }"#
            };
            let script = format!(
                r#"
import fs from "node:fs";
import readline from "node:readline";
const logFile = {log_file};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {init_result}
    }}) + "\n");
  }} else if (msg.method === "session/new") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ sessionId: "sess-steer-blocks" }}
    }}) + "\n");
  }} else if (msg.method === "session/prompt" && msg.params?.steer === true) {{
    fs.writeFileSync(logFile, JSON.stringify(msg));
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ messageId: "steer-msg-1" }}
    }}) + "\n");
  }} else if (msg.method === "session/prompt") {{
    // Hold initial prompt open while steer arrives.
  }} else if (msg.method === "_lody/session/steer" || msg.method === "ai.lody/steer" || msg.method === "session/steer") {{
    fs.writeFileSync(logFile, JSON.stringify(msg));
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ outcome: "injected" }}
    }}) + "\n");
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      method: "_lody/session/steer_applied",
      params: {{
        sessionId: msg.params.sessionId,
        steerId: msg.params.steerId
      }}
    }}) + "\n");
  }}
}});
"#,
                log_file = serde_json::to_string(&log_file.to_string_lossy().to_string())
                    .expect("serialize log path"),
                init_result = init_result,
            );
            std::fs::write(&script_path, script).expect("write script");

            let session = StdioAcpSession::spawn(
                &AcpSpawnSpec {
                    adapter_id: "fake-steer".to_string(),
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
            )
            .expect("spawn fake steer peer");

            AcpSessionPort::send_prompt(&session, "initial").expect("start prompt");
            let png_b64 = "iVBORw0KGgo=";
            let verdict = AcpSessionPort::steer_blocks(
                &session,
                &[
                    AcpPromptBlock::Image {
                        data: png_b64.to_string(),
                        mime_type: "image/jpeg".to_string(),
                    },
                    AcpPromptBlock::Text {
                        text: "look at this screenshot".to_string(),
                    },
                    AcpPromptBlock::ResourceLink {
                        uri: "file:///tmp/report.txt".to_string(),
                        name: "report.txt".to_string(),
                        mime_type: Some("text/plain".to_string()),
                        size: Some(42),
                        title: None,
                        description: None,
                    },
                ],
            )
            .expect("steer_blocks");
            assert_eq!(verdict, SteerVerdict::Applied, "is_v2={is_v2}");
            drop(session.terminate());

            let wire: Value =
                serde_json::from_str(&std::fs::read_to_string(&log_file).expect("read log"))
                    .expect("parse wire json");
            if is_v2 {
                assert_eq!(wire["method"], "session/prompt");
                assert_eq!(wire["params"]["steer"], true);
            } else {
                assert_eq!(wire["method"], "_lody/session/steer");
            }
            assert_eq!(wire["params"]["sessionId"], "sess-steer-blocks");
            let prompt = wire["params"]["prompt"].as_array().expect("prompt array");
            assert_eq!(prompt.len(), 3, "wire={wire}");
            assert_eq!(prompt[0]["type"], "image");
            assert_eq!(prompt[0]["data"], png_b64);
            // Image MIME must be healed from PNG magic bytes.
            assert_eq!(prompt[0]["mimeType"], "image/png");
            assert_eq!(prompt[1]["type"], "text");
            assert_eq!(prompt[1]["text"], "look at this screenshot");
            assert_eq!(prompt[2]["type"], "resource_link");
            assert_eq!(prompt[2]["uri"], "file:///tmp/report.txt");
            assert_eq!(prompt[2]["name"], "report.txt");
            assert_eq!(prompt[2]["mimeType"], "text/plain");
            assert_eq!(prompt[2]["size"], 42);
        }
    }
}
