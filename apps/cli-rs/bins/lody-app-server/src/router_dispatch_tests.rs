use super::*;

#[tokio::test]
async fn abort_all_marks_subscriptions_closed_and_prevents_new_desktop_window() {
    let subs = ConnectionSubscriptions::new();
    assert!(!subs.is_closed());
    subs.abort_all();
    assert!(subs.is_closed());
    let stub = Arc::new(crate::ports::StubLodyClientPort::new(Arc::new(
        lody_ports::VirtualClock::new(1_000),
    )));
    let client_port: Arc<dyn lody_client::LodyClientPort> = stub;
    assert!(
        subs.open_desktop_window(&client_port, Arc::new(|_| {}))
            .is_none()
    );
}
