//! Assumptions of `specs/e2ee/execution-freshness-outage.md`, on injected clocks.

use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;
const DEVICE: [u8; 32] = [7; 32];
const GENESIS: [u8; 32] = [1; 32];

/// Unlike `VirtualClock`, moves the wall and monotonic clocks apart.
struct SplitClock {
    wall: AtomicU64,
    monotonic: AtomicU64,
}

impl ClockPort for SplitClock {
    fn now_epoch_ms(&self) -> EpochMs {
        EpochMs(self.wall.load(Ordering::SeqCst))
    }
    fn now_monotonic_ms(&self) -> MonotonicMs {
        MonotonicMs(self.monotonic.load(Ordering::SeqCst))
    }
    fn now_iso_utc(&self) -> String {
        String::new()
    }
}

struct Fixture {
    clock: Arc<SplitClock>,
    authority: Arc<LedgerAuthority>,
    ws: WorkspaceId,
}

impl Fixture {
    fn new() -> Self {
        let clock = Arc::new(SplitClock {
            wall: AtomicU64::new(1_760_000_000_000),
            monotonic: AtomicU64::new(HOUR),
        });
        Self {
            authority: Arc::new(LedgerAuthority::new(
                Arc::clone(&clock) as Arc<dyn ClockPort>
            )),
            clock,
            ws: WorkspaceId("ws".to_string()),
        }
    }

    fn advance(&self, ms: u64) {
        self.clock.wall.fetch_add(ms, Ordering::SeqCst);
        self.clock.monotonic.fetch_add(ms, Ordering::SeqCst);
    }

    fn read(&self, outcome: LatestReadOutcome) {
        let read = self.authority.begin_read(&self.ws, GENESIS);
        self.authority.finish_read(read, outcome);
    }

    /// One request: reads only when a read is due, as the gate does.
    fn request(
        &self,
        own_member: bool,
        access: AuthorityAccess,
        if_read: LatestReadOutcome,
    ) -> Option<AuthorityGrant> {
        let basis = match self.authority.basis(&self.ws, GENESIS, &DEVICE) {
            Some(basis) => basis,
            None => {
                self.read(if_read);
                self.authority.basis_after_read(&self.ws, GENESIS)?
            }
        };
        self.authority
            .admit(&self.ws, GENESIS, &DEVICE, basis, own_member, access)
    }

    fn during_outage(&self, own_member: bool, access: AuthorityAccess) -> bool {
        self.request(own_member, access, LatestReadOutcome::Unanswered)
            .is_some()
    }
}

#[test]
fn each_window_ends_strictly_at_its_limit() {
    use AuthorityAccess::{Execute, Fresh, Read};
    for (own_member, access, limit) in [
        (true, Execute, 4 * HOUR),
        (true, Read, 24 * HOUR),
        (true, Fresh, 15 * MINUTE),
        (false, Execute, 15 * MINUTE),
        (false, Read, 15 * MINUTE),
    ] {
        let fx = Fixture::new();
        // A slow read: every window counts from its start.
        let read = fx.authority.begin_read(&fx.ws, GENESIS);
        fx.advance(5 * MINUTE);
        fx.authority.finish_read(read, LatestReadOutcome::Confirmed);
        fx.advance(limit - 5 * MINUTE - 1);
        assert!(
            fx.during_outage(own_member, access),
            "own={own_member} {access:?} just below"
        );
        fx.advance(1);
        assert!(
            !fx.during_outage(own_member, access),
            "own={own_member} {access:?} at the limit"
        );
    }
}

#[test]
fn a_grant_lasts_fifteen_minutes_from_the_start_of_its_read() {
    let fx = Fixture::new();
    let read = fx.authority.begin_read(&fx.ws, GENESIS);
    fx.advance(5 * MINUTE);
    fx.authority.finish_read(read, LatestReadOutcome::Confirmed);
    let basis = fx.authority.basis_after_read(&fx.ws, GENESIS).unwrap();
    let grant = fx
        .authority
        .admit(
            &fx.ws,
            GENESIS,
            &DEVICE,
            basis,
            true,
            AuthorityAccess::Execute,
        )
        .unwrap();
    fx.advance(10 * MINUTE - 1);
    assert!(grant.is_current());
    assert!(fx.authority.basis(&fx.ws, GENESIS, &DEVICE).is_some());
    fx.advance(1);
    assert!(!grant.is_current());
    assert!(
        fx.authority.basis(&fx.ws, GENESIS, &DEVICE).is_none(),
        "an expired grant asks for a new read"
    );
}

#[test]
fn a_refusal_ends_the_window_and_no_answer_does_not() {
    let fx = Fixture::new();
    fx.read(LatestReadOutcome::Confirmed);
    fx.advance(HOUR);
    let grant = fx
        .request(
            true,
            AuthorityAccess::Execute,
            LatestReadOutcome::Unanswered,
        )
        .expect("no answer: the window applies");
    assert!(fx.authority.is_window_in_use(&fx.ws));

    fx.read(LatestReadOutcome::Inconclusive);
    assert!(grant.is_current(), "an inconclusive read changes nothing");

    fx.read(LatestReadOutcome::Refused);
    assert!(
        !grant.is_current(),
        "a refusal ends a window already in use"
    );
    assert!(!fx.authority.is_window_in_use(&fx.ws));
    assert!(
        !fx.during_outage(true, AuthorityAccess::Read),
        "a later outage cannot reopen the ended window"
    );
}

#[test]
fn a_failed_read_renews_nothing_and_is_not_repeated_for_a_minute() {
    let fx = Fixture::new();
    fx.read(LatestReadOutcome::Confirmed);
    fx.advance(4 * HOUR - MINUTE);
    assert!(fx.during_outage(true, AuthorityAccess::Execute));
    let reads = fx.authority.finished_reads(&fx.ws, GENESIS);

    fx.advance(MINUTE - 1);
    assert!(fx.during_outage(true, AuthorityAccess::Execute));
    assert_eq!(fx.authority.finished_reads(&fx.ws, GENESIS), reads);

    fx.advance(1);
    assert!(!fx.during_outage(true, AuthorityAccess::Execute));
    assert_eq!(fx.authority.finished_reads(&fx.ws, GENESIS), reads + 1);
}

#[test]
fn a_successful_read_restores_every_member() {
    let fx = Fixture::new();
    fx.read(LatestReadOutcome::Confirmed);
    fx.advance(30 * HOUR);
    assert!(!fx.during_outage(true, AuthorityAccess::Read));
    fx.advance(MINUTE);
    assert!(
        fx.request(
            false,
            AuthorityAccess::Execute,
            LatestReadOutcome::Confirmed
        )
        .is_some()
    );
    assert!(!fx.authority.is_window_in_use(&fx.ws));
}

#[test]
fn a_read_that_a_refusal_overtook_cannot_reopen_the_window() {
    let fx = Fixture::new();
    fx.read(LatestReadOutcome::Confirmed);
    let slow = fx.authority.begin_read(&fx.ws, GENESIS);
    fx.read(LatestReadOutcome::Refused);
    fx.authority.finish_read(slow, LatestReadOutcome::Confirmed);
    assert!(!fx.during_outage(true, AuthorityAccess::Read));
}

#[test]
fn a_new_process_has_no_window() {
    let fx = Fixture::new();
    fx.read(LatestReadOutcome::Confirmed);
    let restarted = Fixture::new();
    assert!(!restarted.during_outage(true, AuthorityAccess::Read));
    assert!(
        restarted
            .authority
            .basis(&restarted.ws, GENESIS, &DEVICE)
            .is_none()
    );
}

#[test]
fn elapsed_time_is_the_greater_of_both_clocks() {
    // Suspend: the monotonic clock stood still while the wall clock moved on.
    let suspended = Fixture::new();
    suspended.read(LatestReadOutcome::Confirmed);
    suspended.clock.wall.fetch_add(4 * HOUR, Ordering::SeqCst);
    assert!(!suspended.during_outage(true, AuthorityAccess::Execute));
    assert!(suspended.during_outage(true, AuthorityAccess::Read));

    // A wall clock set back neither extends nor ends the window.
    let corrected = Fixture::new();
    corrected.read(LatestReadOutcome::Confirmed);
    corrected.advance(4 * HOUR - 1);
    corrected.clock.wall.fetch_sub(3 * HOUR, Ordering::SeqCst);
    assert!(corrected.during_outage(true, AuthorityAccess::Execute));
    corrected.clock.monotonic.fetch_add(1, Ordering::SeqCst);
    assert!(!corrected.during_outage(true, AuthorityAccess::Execute));

    // Monotonic rollback refuses.
    let rolled_back = Fixture::new();
    rolled_back.read(LatestReadOutcome::Confirmed);
    let grant = rolled_back
        .request(true, AuthorityAccess::Execute, LatestReadOutcome::Confirmed)
        .unwrap();
    rolled_back.clock.monotonic.fetch_sub(1, Ordering::SeqCst);
    assert!(!grant.is_current());
    assert!(!rolled_back.during_outage(true, AuthorityAccess::Execute));
}

#[test]
fn grants_do_not_cross_devices_or_workspace_genesis() {
    let fx = Fixture::new();
    assert!(
        fx.request(true, AuthorityAccess::Execute, LatestReadOutcome::Confirmed)
            .is_some()
    );
    assert!(fx.authority.basis(&fx.ws, GENESIS, &DEVICE).is_some());
    assert!(fx.authority.basis(&fx.ws, GENESIS, &[8; 32]).is_none());
    assert!(fx.authority.basis(&fx.ws, [2; 32], &DEVICE).is_none());
    fx.authority.forget_device(&fx.ws, GENESIS, &DEVICE);
    assert!(fx.authority.basis(&fx.ws, GENESIS, &DEVICE).is_none());
}
