//! Bounds how old the verified ledger may be when it admits a remote request
//! (`specs/e2ee/execution-freshness-outage.md`; Node twin: `execution-authorization.ts`).
//!
//! Memory only: a restarted machine has no window until a latest read succeeds.

use lody_ports::{ClockPort, EpochMs, MonotonicMs, WorkspaceId};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// Lifetime of a grant, from the start of the latest ledger read that gave it.
pub const AUTHORITY_TTL_MS: u64 = 15 * 60_000;
/// Execution by the machine's own member while the latest read gets no answer.
pub const OUTAGE_EXECUTION_WINDOW_MS: u64 = 4 * 60 * 60_000;
/// Reads by the machine's own member while the latest read gets no answer.
pub const OUTAGE_READ_WINDOW_MS: u64 = 24 * 60 * 60_000;
/// Requests do not repeat an unanswered read for this long.
pub const OUTAGE_RETRY_MS: u64 = 60_000;
/// Bounded cache; clearing it can only require an earlier read.
const MAX_DEVICE_GRANTS: usize = 1024;

/// One reading of both clocks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AuthorityStamp {
    wall: EpochMs,
    monotonic: MonotonicMs,
}

impl AuthorityStamp {
    fn capture(clock: &dyn ClockPort) -> Self {
        Self {
            wall: clock.now_epoch_ms(),
            monotonic: clock.now_monotonic_ms(),
        }
    }

    /// The greater elapsed time counts: a wall clock set back or a monotonic clock paused
    /// during suspend cannot extend a limit. Monotonic rollback refuses.
    fn within(self, now: Self, limit_ms: u64) -> bool {
        let wall = now.wall.as_u64().saturating_sub(self.wall.as_u64());
        now.monotonic
            .as_u64()
            .checked_sub(self.monotonic.as_u64())
            .is_some_and(|monotonic| wall.max(monotonic) < limit_ms)
    }
}

/// What a remote request needs, which decides its window during an outage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthorityAccess {
    /// Reads such as file preview and live status.
    Read,
    /// Execution and every other write.
    Execute,
    /// Work that never uses the outage window (plugin requests).
    Fresh,
}

/// How one latest ledger read ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LatestReadOutcome {
    /// The server's current ledger was read and verified in full.
    Confirmed,
    /// No answer: the outage windows apply.
    Unanswered,
    /// A refusal, an unusable reply, or a ledger that moved back: nothing is relaxed.
    Refused,
    /// The ledger kept growing while it was paged: this read failed and changes nothing.
    Inconclusive,
}

type WorkspaceKey = (WorkspaceId, [u8; 32]);

/// A started latest read. Its start, not its end, dates the authority it confirms.
#[derive(Debug)]
pub struct LatestLedgerRead {
    key: WorkspaceKey,
    started: AuthorityStamp,
    generation: u64,
}

#[derive(Default)]
struct WorkspaceAuthority {
    grants: BTreeMap<[u8; 32], AuthorityStamp>,
    last_read: Option<AuthorityStamp>,
    outage: Option<AuthorityStamp>,
    /// Start of the last finished read, if that read confirmed the ledger.
    last_finished: Option<AuthorityStamp>,
    finished_reads: u64,
    generation: u64,
    window_in_use: bool,
}

impl WorkspaceAuthority {
    fn end_window(&mut self) {
        self.generation += 1;
        self.last_read = None;
        self.outage = None;
        self.window_in_use = false;
    }

    fn confirm(&mut self, started: AuthorityStamp) {
        if self
            .last_read
            .is_none_or(|last| started.monotonic > last.monotonic)
        {
            self.last_read = Some(started);
        }
        self.outage = None;
        self.window_in_use = false;
    }

    fn basis(&self, start: AuthorityStamp, relaxed: bool) -> AuthorityBasis {
        AuthorityBasis {
            start,
            relaxed,
            generation: self.generation,
        }
    }

    fn fresh_grant(&self, device: &[u8; 32], now: AuthorityStamp) -> Option<AuthorityBasis> {
        self.grants
            .get(device)
            .filter(|start| start.within(now, AUTHORITY_TTL_MS))
            .map(|start| self.basis(*start, false))
    }

    fn relaxed_basis(&self) -> Option<AuthorityBasis> {
        self.outage?;
        self.last_read.map(|start| self.basis(start, true))
    }
}

/// The read a device's authority rests on, before the ledger says whose device it is.
#[derive(Clone, Copy, Debug)]
pub struct AuthorityBasis {
    start: AuthorityStamp,
    relaxed: bool,
    generation: u64,
}

impl AuthorityBasis {
    /// Whether this rests on an old read because the latest one got no answer.
    #[must_use]
    pub fn is_relaxed(&self) -> bool {
        self.relaxed
    }
}

/// Admission of one remote device for one immediate action. Never persist or forward it.
#[derive(Clone)]
pub struct AuthorityGrant {
    authority: Arc<LedgerAuthority>,
    key: WorkspaceKey,
    basis: AuthorityBasis,
    limit_ms: u64,
}

impl fmt::Debug for AuthorityGrant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthorityGrant")
            .field("basis", &self.basis)
            .field("limit_ms", &self.limit_ms)
            .finish_non_exhaustive()
    }
}

impl AuthorityGrant {
    /// Whether the grant still holds now. Known revocation is a separate ledger check.
    #[must_use]
    pub fn is_current(&self) -> bool {
        let now = self.authority.now();
        self.basis.start.within(now, self.limit_ms)
            && (!self.basis.relaxed
                || self
                    .authority
                    .state()
                    .get(&self.key)
                    .is_some_and(|state| state.generation == self.basis.generation))
    }
}

/// Process-wide record of latest ledger reads and the remote grants they give.
pub struct LedgerAuthority {
    clock: Arc<dyn ClockPort>,
    workspaces: Mutex<BTreeMap<WorkspaceKey, WorkspaceAuthority>>,
}

impl fmt::Debug for LedgerAuthority {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LedgerAuthority").finish_non_exhaustive()
    }
}

impl LedgerAuthority {
    /// Creates an empty record: nothing is authorized until a latest read succeeds.
    #[must_use]
    pub fn new(clock: Arc<dyn ClockPort>) -> Self {
        Self {
            clock,
            workspaces: Mutex::new(BTreeMap::new()),
        }
    }

    fn now(&self) -> AuthorityStamp {
        AuthorityStamp::capture(self.clock.as_ref())
    }

    fn state(&self) -> MutexGuard<'_, BTreeMap<WorkspaceKey, WorkspaceAuthority>> {
        self.workspaces
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Stamps the start of a latest read. Call it before the first network request.
    #[must_use]
    pub fn begin_read(&self, workspace_id: &WorkspaceId, genesis: [u8; 32]) -> LatestLedgerRead {
        let key = (workspace_id.clone(), genesis);
        let started = self.now();
        let generation = self
            .state()
            .get(&key)
            .map_or(0, |workspace| workspace.generation);
        LatestLedgerRead {
            key,
            started,
            generation,
        }
    }

    /// Records how `read` ended.
    pub fn finish_read(&self, read: LatestLedgerRead, outcome: LatestReadOutcome) {
        let now = self.now();
        let mut state = self.state();
        let workspace = state.entry(read.key).or_default();
        workspace.finished_reads += 1;
        workspace.last_finished = None;
        match outcome {
            LatestReadOutcome::Confirmed if !read.started.within(now, AUTHORITY_TTL_MS) => {
                workspace.end_window();
            }
            // A window that ended while this read ran cannot be reopened by it.
            LatestReadOutcome::Confirmed if workspace.generation == read.generation => {
                workspace.confirm(read.started);
                workspace.last_finished = Some(read.started);
            }
            LatestReadOutcome::Confirmed | LatestReadOutcome::Inconclusive => {}
            LatestReadOutcome::Unanswered => workspace.outage = Some(now),
            LatestReadOutcome::Refused => workspace.end_window(),
        }
    }

    /// Counts finished reads, so that a waiter can use a read another caller just made.
    #[must_use]
    pub fn finished_reads(&self, workspace_id: &WorkspaceId, genesis: [u8; 32]) -> u64 {
        self.state()
            .get(&(workspace_id.clone(), genesis))
            .map_or(0, |workspace| workspace.finished_reads)
    }

    /// The authority `device` can use without another read, or `None` when a read is due.
    #[must_use]
    pub fn basis(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        device: &[u8; 32],
    ) -> Option<AuthorityBasis> {
        let now = self.now();
        let mut state = self.state();
        let workspace = state.get_mut(&(workspace_id.clone(), genesis))?;
        workspace
            .grants
            .retain(|_, start| start.within(now, AUTHORITY_TTL_MS));
        workspace.fresh_grant(device, now).or_else(|| {
            workspace
                .outage
                .filter(|at| at.within(now, OUTAGE_RETRY_MS))?;
            workspace
                .relaxed_basis()
                .filter(|basis| basis.start.within(now, OUTAGE_READ_WINDOW_MS))
        })
    }

    /// The authority left after a read that [`Self::basis`] asked for has finished.
    #[must_use]
    pub fn basis_after_read(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
    ) -> Option<AuthorityBasis> {
        let state = self.state();
        let workspace = state.get(&(workspace_id.clone(), genesis))?;
        workspace
            .last_finished
            .map(|start| workspace.basis(start, false))
            .or_else(|| workspace.relaxed_basis())
    }

    /// Admits `device` once the current ledger has named its member. `own_member` means the
    /// member who also holds this machine; everyone else keeps the ordinary limit.
    #[must_use]
    pub fn admit(
        self: &Arc<Self>,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        device: &[u8; 32],
        basis: AuthorityBasis,
        own_member: bool,
        access: AuthorityAccess,
    ) -> Option<AuthorityGrant> {
        let limit_ms = match access {
            AuthorityAccess::Read if basis.relaxed && own_member => OUTAGE_READ_WINDOW_MS,
            AuthorityAccess::Execute if basis.relaxed && own_member => OUTAGE_EXECUTION_WINDOW_MS,
            _ => AUTHORITY_TTL_MS,
        };
        let grant = AuthorityGrant {
            authority: Arc::clone(self),
            key: (workspace_id.clone(), genesis),
            basis,
            limit_ms,
        };
        if !grant.is_current() {
            return None;
        }
        let mut state = self.state();
        let workspace = state.entry(grant.key.clone()).or_default();
        if basis.relaxed {
            workspace.window_in_use |= own_member;
        } else {
            if workspace.grants.len() >= MAX_DEVICE_GRANTS {
                workspace.grants.clear();
            }
            workspace.grants.insert(*device, basis.start);
        }
        drop(state);
        Some(grant)
    }

    /// Whether an action already admitted for `device` may still take effect. Never reads.
    #[must_use]
    pub fn still_holds(
        self: &Arc<Self>,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        device: &[u8; 32],
        own_member: bool,
        access: AuthorityAccess,
    ) -> bool {
        let now = self.now();
        let basis = self
            .state()
            .get(&(workspace_id.clone(), genesis))
            .and_then(|workspace| {
                workspace
                    .fresh_grant(device, now)
                    .or_else(|| workspace.relaxed_basis())
            });
        basis.is_some_and(|basis| {
            self.admit(workspace_id, genesis, device, basis, own_member, access)
                .is_some()
        })
    }

    /// Drops the grant of a device the ledger or the sharing policy refused.
    pub fn forget_device(&self, workspace_id: &WorkspaceId, genesis: [u8; 32], device: &[u8; 32]) {
        if let Some(workspace) = self.state().get_mut(&(workspace_id.clone(), genesis)) {
            workspace.grants.remove(device);
        }
    }

    /// Whether this workspace is working from the local ledger because access could not be
    /// confirmed. It clears once access is confirmed or refused again.
    #[must_use]
    pub fn is_window_in_use(&self, workspace_id: &WorkspaceId) -> bool {
        self.state()
            .iter()
            .any(|((id, _), workspace)| id == workspace_id && workspace.window_in_use)
    }
}

#[cfg(test)]
#[path = "ledger_authority_tests.rs"]
mod tests;
