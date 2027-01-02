//! Port-based exact-once journal for encrypted realtime RPC frames.
//!
//! Callers pass opaque encrypted request and response bytes. Storage adapters must
//! make `receive`, `claim`, and `finish` atomic across every transport that shares
//! the journal. A claimed request is never offered to another executor; after a
//! restart an unfinished claim is reported as uncertain and must be reconciled.

use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::future::Future;
use std::sync::Arc;
use tokio::sync::watch;
use uuid::Uuid;

/// Local time more than this far ahead of authenticated time is rejected.
pub const REALTIME_CLOCK_SKEW_LIMIT_MS: u64 = 600_000;

/// Stable journal identity shared by Streams and Iroh transports.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RealtimeRequestKey {
    pub genesis: [u8; 32],
    pub workspace_id: WorkspaceId,
    pub target_machine_id: String,
    pub request_id: String,
}

/// An already authenticated request's immutable opaque frame and expiry metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RealtimeJournalRequest {
    pub key: RealtimeRequestKey,
    pub requester_device_id: [u8; 32],
    /// Zero identifies a durable execution input and skips every clock check.
    pub expires_at_ms: u64,
    /// The exact encrypted request frame, never decoded or rewritten by this module.
    pub encrypted_frame: Vec<u8>,
}

/// Persisted request state. A restarted `started` row is deliberately exposed as `Uncertain`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RealtimeJournalState {
    Received,
    Uncertain,
    Completed { encrypted_outcome: Vec<u8> },
}

/// Immutable evidence returned by the journal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RealtimeJournalRecord {
    pub request: RealtimeJournalRequest,
    pub request_digest: [u8; 32],
    pub state: RealtimeJournalState,
}

/// Opaque ownership token returned only to the caller that atomically claimed a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RealtimeClaimPermit {
    key: RealtimeRequestKey,
    claim_id: String,
}

impl RealtimeClaimPermit {
    /// Constructs a storage claim token after the implementation atomically wins a claim.
    ///
    /// `finish` still validates both the key and token against persisted claim state.
    pub fn new(key: RealtimeRequestKey, claim_id: impl Into<String>) -> Self {
        Self {
            key,
            claim_id: claim_id.into(),
        }
    }

    /// Returns the immutable request identity owned by this permit.
    pub fn key(&self) -> &RealtimeRequestKey {
        &self.key
    }
}

/// Result of an atomic claim attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RealtimeClaimResult {
    Claimed(RealtimeClaimPermit),
    Existing(RealtimeJournalRecord),
    Expired(RealtimeJournalRecord),
}

/// Persistence boundary for journal evidence.
///
/// Implementations must atomically reject changed originals under an existing key,
/// serialize competing claims, and permit `finish` only for the winning token.
pub trait RealtimeJournalStorePort: Send + Sync {
    /// Retains an exact original or returns its existing immutable record.
    fn receive(&self, request: RealtimeJournalRequest) -> PortResult<RealtimeJournalRecord>;

    /// Atomically checks expiry and changes a received request to started.
    fn claim(
        &self,
        key: &RealtimeRequestKey,
        claim_id: String,
        local_now_ms: u64,
        authenticated_now_ms: Option<u64>,
    ) -> PortResult<RealtimeClaimResult>;

    /// Stores the first opaque outcome. Repeating the same outcome is safe.
    fn finish(
        &self,
        permit: &RealtimeClaimPermit,
        encrypted_outcome: Vec<u8>,
    ) -> PortResult<RealtimeJournalRecord>;

    /// Reads committed request evidence without creating an execution permit.
    fn read(&self, key: &RealtimeRequestKey) -> PortResult<Option<RealtimeJournalRecord>>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum StoredState {
    Received,
    Started {
        claim_id: String,
    },
    Completed {
        claim_id: String,
        encrypted_outcome: Vec<u8>,
        outcome_digest: [u8; 32],
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StoredRecord {
    request: RealtimeJournalRequest,
    request_digest: [u8; 32],
    state: StoredState,
}

#[derive(Default)]
struct InMemoryJournalState {
    records: BTreeMap<RealtimeRequestKey, StoredRecord>,
    observed_time_ms: BTreeMap<([u8; 32], WorkspaceId), u64>,
}

/// Reference in-memory store for tests and composition previews.
///
/// Production adapters must implement the same transaction contract in durable
/// storage. Sharing this instance across transports makes their claims compete.
#[derive(Default)]
pub struct InMemoryRealtimeJournalStore {
    state: Mutex<InMemoryJournalState>,
}

impl InMemoryRealtimeJournalStore {
    /// Creates an empty reference store.
    pub fn new() -> Self {
        Self::default()
    }
}

impl RealtimeJournalStorePort for InMemoryRealtimeJournalStore {
    fn receive(&self, request: RealtimeJournalRequest) -> PortResult<RealtimeJournalRecord> {
        validate_request(&request)?;
        let mut state = self.state.lock();
        let digest = digest(&request.encrypted_frame);
        match state.records.get(&request.key) {
            Some(existing) if existing.request == request => Ok(to_record(existing)),
            Some(_) => Err(journal_error(
                PortErrorKind::Conflict,
                "e2ee_realtime_identity_conflict: request identity already has different original bytes or metadata",
            )),
            None => {
                let stored = StoredRecord {
                    request,
                    request_digest: digest,
                    state: StoredState::Received,
                };
                let record = to_record(&stored);
                state.records.insert(record.request.key.clone(), stored);
                Ok(record)
            }
        }
    }

    fn claim(
        &self,
        key: &RealtimeRequestKey,
        claim_id: String,
        local_now_ms: u64,
        authenticated_now_ms: Option<u64>,
    ) -> PortResult<RealtimeClaimResult> {
        let mut state = self.state.lock();
        let Some(stored) = state.records.get(key) else {
            return Err(journal_error(
                PortErrorKind::NotFound,
                "e2ee_realtime_request_missing: receive must commit before claim",
            ));
        };
        if !matches!(stored.state, StoredState::Received) {
            return Ok(RealtimeClaimResult::Existing(to_record(stored)));
        }

        let expires_at_ms = stored.request.expires_at_ms;
        if expires_at_ms != 0 {
            let clock_key = (key.genesis, key.workspace_id.clone());
            let previous = state.observed_time_ms.get(&clock_key).copied().unwrap_or(0);
            if authenticated_now_ms.is_some_and(|trusted| {
                local_now_ms.saturating_sub(trusted) > REALTIME_CLOCK_SKEW_LIMIT_MS
                    || previous.saturating_sub(trusted) > REALTIME_CLOCK_SKEW_LIMIT_MS
            }) {
                return Err(journal_error(
                    PortErrorKind::Conflict,
                    "e2ee_realtime_clock_skew: local time or retained time is more than 10 minutes ahead of authenticated time",
                ));
            }

            let accepted_now = authenticated_now_ms
                .map(|trusted| trusted.max(previous))
                .unwrap_or(local_now_ms);
            state.observed_time_ms.insert(clock_key, accepted_now);
            if expires_at_ms <= accepted_now {
                let stored = state.records.get(key).ok_or_else(|| {
                    lody_telemetry::tracing::error!("realtime journal record missing under lock");
                    journal_error(PortErrorKind::Internal, "e2ee_realtime_record_missing")
                })?;
                return Ok(RealtimeClaimResult::Expired(to_record(stored)));
            }
        }

        let stored = state.records.get_mut(key).ok_or_else(|| {
            lody_telemetry::tracing::error!("realtime journal record missing under lock");
            journal_error(PortErrorKind::Internal, "e2ee_realtime_record_missing")
        })?;
        stored.state = StoredState::Started {
            claim_id: claim_id.clone(),
        };
        Ok(RealtimeClaimResult::Claimed(RealtimeClaimPermit::new(
            key.clone(),
            claim_id,
        )))
    }

    fn finish(
        &self,
        permit: &RealtimeClaimPermit,
        encrypted_outcome: Vec<u8>,
    ) -> PortResult<RealtimeJournalRecord> {
        let mut state = self.state.lock();
        let Some(stored) = state.records.get_mut(&permit.key) else {
            return Err(journal_error(
                PortErrorKind::Conflict,
                "e2ee_realtime_permit_invalid: request evidence is missing",
            ));
        };
        match &stored.state {
            StoredState::Started { claim_id } if claim_id == &permit.claim_id => {
                stored.state = StoredState::Completed {
                    claim_id: permit.claim_id.clone(),
                    outcome_digest: digest(&encrypted_outcome),
                    encrypted_outcome,
                };
                Ok(to_record(stored))
            }
            StoredState::Completed {
                claim_id,
                encrypted_outcome: existing,
                outcome_digest,
            } if claim_id == &permit.claim_id => {
                if existing != &encrypted_outcome || *outcome_digest != digest(&encrypted_outcome) {
                    return Err(journal_error(
                        PortErrorKind::Conflict,
                        "e2ee_realtime_outcome_conflict: the first outcome is immutable",
                    ));
                }
                Ok(to_record(stored))
            }
            _ => Err(journal_error(
                PortErrorKind::Conflict,
                "e2ee_realtime_permit_invalid: only the original live claimant may finish",
            )),
        }
    }

    fn read(&self, key: &RealtimeRequestKey) -> PortResult<Option<RealtimeJournalRecord>> {
        Ok(self.state.lock().records.get(key).map(to_record))
    }
}

struct ActiveExecution {
    result: watch::Sender<Option<PortResult<Vec<u8>>>>,
}

/// Exact-once request coordinator over a shared persistence port.
pub struct RealtimeJournal {
    store: Arc<dyn RealtimeJournalStorePort>,
    active: Mutex<BTreeMap<RealtimeRequestKey, ActiveExecution>>,
}

impl RealtimeJournal {
    /// Creates a journal over a caller-owned store shared by all transports.
    pub fn new(store: Arc<dyn RealtimeJournalStorePort>) -> Self {
        Self {
            store,
            active: Mutex::new(BTreeMap::new()),
        }
    }

    /// Retains, claims and executes one opaque encrypted RPC exactly once.
    ///
    /// Concurrent identical calls in this process join the live result. A claim
    /// recovered without its original process-local flight remains uncertain and
    /// is never silently transferred to a later connection.
    pub async fn execute_async<F, Fut>(
        &self,
        request: RealtimeJournalRequest,
        local_now_ms: u64,
        authenticated_now_ms: Option<u64>,
        execute: F,
    ) -> PortResult<Vec<u8>>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = PortResult<Vec<u8>>>,
    {
        validate_request(&request)?;
        self.store.receive(request.clone())?;

        struct ActiveFlightGuard<'a> {
            active: &'a Mutex<BTreeMap<RealtimeRequestKey, ActiveExecution>>,
            key: RealtimeRequestKey,
        }

        impl Drop for ActiveFlightGuard<'_> {
            fn drop(&mut self) {
                self.active.lock().remove(&self.key);
            }
        }

        enum Next<'a> {
            Owner(
                RealtimeClaimPermit,
                watch::Sender<Option<PortResult<Vec<u8>>>>,
                ActiveFlightGuard<'a>,
            ),
            Wait(watch::Receiver<Option<PortResult<Vec<u8>>>>),
            Return(PortResult<Vec<u8>>),
        }

        let next = {
            let mut active = self.active.lock();
            if let Some(flight) = active.get(&request.key) {
                Next::Wait(flight.result.subscribe())
            } else {
                match self.store.claim(
                    &request.key,
                    Uuid::new_v4().to_string(),
                    local_now_ms,
                    authenticated_now_ms,
                )? {
                    RealtimeClaimResult::Claimed(permit) => {
                        let (sender, receiver) = watch::channel(None);
                        drop(receiver);
                        active.insert(
                            request.key.clone(),
                            ActiveExecution {
                                result: sender.clone(),
                            },
                        );
                        Next::Owner(
                            permit,
                            sender,
                            ActiveFlightGuard {
                                active: &self.active,
                                key: request.key.clone(),
                            },
                        )
                    }
                    RealtimeClaimResult::Expired(record) => Next::Return(Err(journal_error(
                        PortErrorKind::Conflict,
                        format!(
                            "e2ee_realtime_expired: request '{}' expired at {}",
                            record.request.key.request_id, record.request.expires_at_ms
                        ),
                    ))),
                    RealtimeClaimResult::Existing(record) => match record.state {
                        RealtimeJournalState::Completed { encrypted_outcome } => {
                            Next::Return(Ok(encrypted_outcome))
                        }
                        RealtimeJournalState::Uncertain => Next::Return(Err(journal_error(
                            PortErrorKind::Conflict,
                            "e2ee_realtime_uncertain: the original execution has no committed result and cannot be replayed",
                        ))),
                        RealtimeJournalState::Received => Next::Return(Err(journal_error(
                            PortErrorKind::Conflict,
                            "e2ee_realtime_claim_unavailable: request remains received",
                        ))),
                    },
                }
            }
        };

        match next {
            Next::Return(result) => result,
            Next::Wait(mut receiver) => loop {
                if let Some(result) = receiver.borrow().clone() {
                    return result;
                }
                if receiver.changed().await.is_err() {
                    return Err(journal_error(
                        PortErrorKind::Conflict,
                        "e2ee_realtime_uncertain: original execution owner ended without a committed result",
                    ));
                }
            },
            Next::Owner(permit, sender, _guard) => {
                let result = match execute().await {
                    Ok(outcome) => match self.store.finish(&permit, outcome) {
                        Ok(RealtimeJournalRecord {
                            state: RealtimeJournalState::Completed { encrypted_outcome },
                            ..
                        }) => Ok(encrypted_outcome),
                        Ok(_) => Err(journal_error(
                            PortErrorKind::Conflict,
                            "e2ee_realtime_finish_unconfirmed: storage did not retain the first outcome",
                        )),
                        Err(error) => Err(error),
                    },
                    Err(error) => Err(error),
                };
                sender.send_replace(Some(result.clone()));
                drop(_guard);
                result
            }
        }
    }

    /// Returns the current durable record for a request, if present.
    pub fn read(&self, key: &RealtimeRequestKey) -> PortResult<Option<RealtimeJournalRecord>> {
        self.store.read(key)
    }
}

fn validate_request(request: &RealtimeJournalRequest) -> PortResult<()> {
    if request.key.workspace_id.0.trim().is_empty()
        || request.key.target_machine_id.trim().is_empty()
        || request.key.request_id.trim().is_empty()
        || request.encrypted_frame.is_empty()
    {
        return Err(journal_error(
            PortErrorKind::InvalidInput,
            "e2ee_realtime_request_invalid: workspace, machine, request id, and encrypted frame are required",
        ));
    }
    Ok(())
}

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn to_record(stored: &StoredRecord) -> RealtimeJournalRecord {
    let state = if digest(&stored.request.encrypted_frame) != stored.request_digest {
        RealtimeJournalState::Uncertain
    } else {
        match &stored.state {
            StoredState::Received => RealtimeJournalState::Received,
            StoredState::Started { .. } => RealtimeJournalState::Uncertain,
            StoredState::Completed {
                encrypted_outcome,
                outcome_digest,
                ..
            } if digest(encrypted_outcome) == *outcome_digest => RealtimeJournalState::Completed {
                encrypted_outcome: encrypted_outcome.clone(),
            },
            StoredState::Completed { .. } => RealtimeJournalState::Uncertain,
        }
    };
    RealtimeJournalRecord {
        request: stored.request.clone(),
        request_digest: stored.request_digest,
        state,
    }
}

fn journal_error(kind: PortErrorKind, message: impl Into<String>) -> PortError {
    PortError::new(kind, message)
}
