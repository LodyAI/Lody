use super::*;
use crate::cloud_link::{SecretString, TokenSnapshot, no_refresher};
use crate::fake_rooms::FakeRooms;
use lody_ports::{DataPlaneDelta, DataPlaneSyncResult, VirtualClock};

const HOUR_MS: u64 = 3_600_000;

struct NoEdits;

impl DataPlanePushSink for NoEdits {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
    fn push_session_presence(&self, _: &str, _: &str, _: Option<serde_json::Value>) {}
}

struct PlainWorkspaces;

impl DataPlaneSyncPort for PlainWorkspaces {
    fn roost_is_plaintext_sync_allowed(&self, ws: &WorkspaceId) -> PortResult<bool> {
        Ok(ws.0 != "encrypted")
    }

    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        unreachable!("the engine moves the data")
    }

    fn import_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        unreachable!("the engine moves the data")
    }
}

struct UnlockedWorkspace;

#[async_trait::async_trait]
impl E2eeWorkspaceAccessProvider for UnlockedWorkspace {
    fn workspace_stream_mode(&self, workspace_id: &str) -> WorkspaceStreamMode {
        match workspace_id {
            "encrypted" => WorkspaceStreamMode::Encrypted,
            _ => WorkspaceStreamMode::Plaintext,
        }
    }

    fn allows_remote_pulls(&self, _: &str) -> PortResult<bool> {
        Ok(true)
    }

    async fn fetch_e2ee_content_streams_token(
        &self,
        _: &str,
    ) -> PortResult<crate::convex_client::LoroStreamsAuthToken> {
        unreachable!("the fake rooms need no token")
    }
}

struct Daemon {
    rooms: FakeRooms,
    clock: Arc<VirtualClock>,
    watchers: Arc<RoostWatchers>,
    changed: tokio::sync::mpsc::UnboundedReceiver<DataPlaneRoom>,
}

impl Daemon {
    fn new(max_resident_rooms: usize) -> Self {
        let (tx, changed) = tokio::sync::mpsc::unbounded_channel();
        let clock = Arc::new(VirtualClock::new(1_800_000_000_000));
        let watchers = RoostWatchers::new(
            Arc::new(PlainWorkspaces),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            Arc::new(move |_, room| drop(tx.send(room.clone()))),
            Arc::new(NoEdits),
            "machine".to_string(),
        );
        Self {
            rooms: FakeRooms::default(),
            clock,
            watchers: Arc::new(watchers.with_limits(60_000, max_resident_rooms)),
            changed,
        }
    }

    fn link(&self, workspace_id: &str) -> Arc<WorkspaceCloudLink> {
        WorkspaceCloudLink::new(
            workspace_id,
            TokenSnapshot {
                token: SecretString::new("token"),
                gateway_base_url: "https://gateway.test".to_string(),
                generation: 1,
                exp_ms: u64::MAX,
            },
            Arc::clone(&self.clock) as Arc<dyn ClockPort>,
            &CancellationToken::new(),
            &self.rooms,
            no_refresher(),
        )
    }

    fn ask(&self, link: &Arc<WorkspaceCloudLink>, session: &str, demand: RoostSessionDemand) {
        self.watchers
            .request_session_sync(Arc::clone(link), session.to_string(), demand);
    }

    async fn until_watched(&self, workspace_id: &str, session: &str) {
        let entry = (workspace_id.to_string(), history_room(session));
        self.rooms
            .wait_for(|log| log.watched.contains(&entry))
            .await;
    }

    async fn until_active(&self, count: usize) {
        let settled = async {
            while self.watchers.active_sse_count() != count {
                tokio::task::yield_now().await;
            }
        };
        let limit = tokio::time::timeout(Duration::from_secs(20), settled);
        limit.await.expect("followed session count");
    }
}

#[tokio::test]
async fn sessions_with_work_keep_their_place_and_waiting_ones_start_in_order() {
    let daemon = Daemon::new(2);
    let link = daemon.link("ws");
    for session in ["a", "b", "c", "d"] {
        daemon.ask(&link, session, RoostSessionDemand::OwnerPending(true));
    }
    daemon.until_watched("ws", "a").await;
    daemon.until_watched("ws", "b").await;
    assert_eq!(daemon.watchers.active_sse_count(), 2);
    assert_eq!(daemon.watchers.deferred_sync_count(), 2);
    let all = ["a", "b", "c", "d"].map(String::from);
    assert_eq!(daemon.watchers.owner_pending_session_ids("ws"), all);

    daemon.ask(&link, "a", RoostSessionDemand::OwnerPending(false));
    daemon.until_watched("ws", "c").await;
    assert_eq!(daemon.watchers.deferred_sync_count(), 1);
    let watched = daemon.rooms.log().watched;
    assert!(!watched.contains(&("ws".to_string(), history_room("d"))));
}

#[tokio::test(start_paused = true)]
async fn an_observed_session_stays_and_a_read_one_goes_after_its_time() {
    let daemon = Daemon::new(8);
    let link = daemon.link("ws");
    daemon.ask(&link, "open", RoostSessionDemand::RetainObserver);
    daemon.ask(
        &link,
        "read",
        RoostSessionDemand::TransientRead { retain_ms: 5_000 },
    );
    daemon.until_watched("ws", "open").await;
    daemon.until_watched("ws", "read").await;

    daemon.clock.advance_ms(HOUR_MS);
    tokio::time::advance(Duration::from_millis(HOUR_MS)).await;
    daemon.until_active(1).await;

    daemon.ask(&link, "open", RoostSessionDemand::ReleaseObserver);
    assert_eq!(daemon.watchers.active_sse_count(), 1, "kept while idle");
    daemon.clock.advance_ms(HOUR_MS);
    tokio::time::advance(Duration::from_millis(HOUR_MS)).await;
    daemon.until_active(0).await;
}

#[tokio::test]
async fn a_remote_edit_of_a_followed_session_reaches_the_runtime() {
    let mut daemon = Daemon::new(8);
    let link = daemon.link("ws");
    daemon.ask(&link, "s", RoostSessionDemand::RetainObserver);
    daemon.until_watched("ws", "s").await;
    daemon.rooms.change("ws", &history_room("s"));
    assert_eq!(daemon.changed.recv().await, Some(history_room("s")));
}

#[tokio::test]
async fn losing_the_keys_or_the_link_ends_only_the_sessions_that_need_them() {
    let daemon = Daemon::new(8);
    daemon
        .watchers
        .set_e2ee_provider(Some(Arc::new(UnlockedWorkspace)));
    let (encrypted, plain) = (daemon.link("encrypted"), daemon.link("plain"));
    for link in [&encrypted, &plain] {
        daemon.ask(link, "s", RoostSessionDemand::OwnerPending(true));
        daemon.until_watched(&link.workspace_id, "s").await;
    }

    daemon.watchers.set_e2ee_provider(None);
    let pending = |ws| daemon.watchers.owner_pending_session_ids(ws).len();
    assert_eq!((pending("encrypted"), pending("plain")), (0, 1));

    plain.shutdown();
    plain.wait_closed().await;
    daemon.until_active(0).await;
}
