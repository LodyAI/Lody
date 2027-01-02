use super::super::test_support::{NoData, context, coordinator};
use super::*;
use lody_ports::VirtualClock;
use std::collections::HashMap;
use std::sync::Arc;

const WORKSPACE: &str = "ws-1";
const HEARTBEAT_MS: u64 = 30_000;

struct Fixture {
    clock: Arc<VirtualClock>,
    coord: Arc<CloudCoordinator>,
}

impl Fixture {
    fn new() -> Self {
        let clock = Arc::new(VirtualClock::new(1_000));
        let mut ctx = context(Arc::new(NoData));
        ctx.clock = Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>;
        let coord = coordinator(ctx, &crate::fake_rooms::FakeRooms::default());
        Self { clock, coord }
    }

    /// Writes the received entry directly: merging encoded updates orders them by wall clock.
    fn receive(&self, instance_id: &str, updated_at: i64) {
        let entry = HashMap::from([
            ("kind", LoroValue::String("machine".into())),
            ("machineId", LoroValue::String("machine".into())),
            ("instanceId", LoroValue::String(instance_id.into())),
            ("updatedAt", LoroValue::I64(updated_at)),
        ]);
        self.coord
            .presence_states
            .lock()
            .entry(WORKSPACE.to_string())
            .or_default()
            .store
            .set(
                &format!("machine:machine:{instance_id}"),
                LoroValue::from(entry),
            );
    }

    fn own_heartbeat(&self) -> bool {
        self.clock.advance_ms(HEARTBEAT_MS);
        self.coord.check_duplicate_machine(WORKSPACE);
        self.coord.has_duplicate_machine(WORKSPACE)
    }
}

#[test]
fn a_crashed_predecessor_is_not_a_duplicate() {
    let fixture = Fixture::new();
    fixture.receive("before-crash", 900);
    let own = fixture.coord.presence_instance_id.clone();
    for beat in 1..=4 {
        fixture.receive(&own, 1_000 * beat);
        assert!(!fixture.own_heartbeat());
    }
}

#[test]
fn a_running_clone_is_reported_until_its_heartbeat_stops() {
    let fixture = Fixture::new();
    fixture.receive("clone", 1_000);
    assert!(!fixture.own_heartbeat());
    fixture.receive("clone", 31_000);
    assert!(fixture.own_heartbeat());

    // The clone quits: its last entry no longer advances.
    assert!(fixture.own_heartbeat());
    assert!(fixture.own_heartbeat());
    assert!(!fixture.own_heartbeat());
}
