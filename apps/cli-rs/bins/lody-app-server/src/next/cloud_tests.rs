//! Synthetic host and membership responses only. No product credentials,
//! external services, real timers, or renderer trust.
use super::*;
use lody_ports::VirtualClock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tokio::sync::{Notify, oneshot};

#[derive(Default)]
struct Gate {
    entered: Notify,
    receiver: Mutex<Option<oneshot::Receiver<()>>>,
}

impl Gate {
    fn suspend(&self) -> oneshot::Sender<()> {
        let (tx, rx) = oneshot::channel();
        *self.receiver.lock() = Some(rx);
        tx
    }

    async fn enter(&self) {
        let pending = self.receiver.lock().take();
        if let Some(rx) = pending {
            self.entered.notify_one();
            let _cancelled = rx.await;
        }
    }
}

struct Synthetic {
    epoch: AtomicU64,
    role: Mutex<Admission>,
    login: Mutex<Option<(&'static str, &'static str)>>,
    rows: Mutex<(Value, Value)>,
    catalog_gate: Gate,
    check_gate: Gate,
}

#[async_trait]
impl Source for Synthetic {
    fn epoch(&self) -> Option<u64> {
        Some(self.epoch.load(Ordering::SeqCst))
    }

    async fn session(&self) -> Result<Session, Error> {
        let (user, token) = (*self.login.lock()).ok_or(Error::Unauthorized)?;
        Session::verified(self.epoch().unwrap(), user.to_owned(), token.to_owned())
    }

    async fn catalog(&self, _session: &Session) -> Result<Vec<Row>, Error> {
        let (ordinary, encrypted) = self.rows.lock().clone();
        self.catalog_gate.enter().await;
        service::merge(&ordinary, &encrypted)
    }

    async fn check(&self, _session: &Session, ws: &WorkspaceId) -> Result<Admission, Error> {
        self.check_gate.enter().await;
        match ws.0.as_str() {
            "a" => Ok(*self.role.lock()),
            "b" => Ok(Admission::NoRole),
            _ => Err(Error::Unconfirmed),
        }
    }
}

fn fixture() -> (Arc<Directory>, Arc<Synthetic>, Arc<VirtualClock>) {
    let source = Arc::new(Synthetic {
        epoch: AtomicU64::new(1),
        role: Mutex::new(Admission::Member),
        login: Mutex::new(Some(("alice", "private-credential"))),
        rows: Mutex::new((
            json!({"data":[
                {"id":"c","name":"Secret","contentMode":"plaintext"},
                {"id":"a","name":"One","path":"/private/data","token":"private-credential"},
                {"id":"b","name":"Two"}
            ]}),
            json!([{"id":"c","name":"Secret","members":[{"email":"private@example.org"}]}]),
        )),
        catalog_gate: Gate::default(),
        check_gate: Gate::default(),
    });
    let clock = Arc::new(VirtualClock::new(123));
    let directory = Arc::new(Directory {
        server: lody_core::ServerId::official_cloud(),
        host: Mutex::default(),
        source: source.clone(),
        clock: clock.clone(),
        login: Default::default(),
    });
    directory.bind_host(1, &CancellationToken::new());
    (directory, source, clock)
}

fn no_resolution(_: &lody_core::ServerId, _: &UserId, _: &WorkspaceId) -> ResolveMode {
    panic!("passive checks and known workspaces must not resolve a mode")
}

async fn call(directory: &Arc<Directory>, window: &Window, payload: Value) -> Result<Value, Error> {
    directory
        .request(
            window,
            |_| WorkspaceSecurityMode::Plaintext,
            no_resolution,
            parse(payload)?,
        )
        .await
}

#[tokio::test]
async fn paged_discovery_is_window_scoped_and_never_grants_plaintext() {
    let (dir, source, clock) = fixture();
    let a = Window::default();
    let b = Window::default();
    let first = call(&dir, &a, json!({"op":"list","limit":1}))
        .await
        .unwrap();
    assert_eq!(
        first["items"],
        json!([{"workspaceId":"a","name":"One","mode":"unverified"}])
    );
    assert_eq!(first["previousCursor"], Value::Null);
    let page = json!({"op":"list","after":first["nextCursor"]});
    assert_eq!(call(&dir, &b, page.clone()).await, Err(Error::Stale));
    let mut invalid = page.clone();
    invalid["refresh"] = json!(false);
    assert_eq!(call(&dir, &a, invalid).await, Err(Error::InvalidRequest));
    let last = call(&dir, &a, page.clone()).await.unwrap();
    assert_eq!(
        last["items"],
        json!([
            {"workspaceId":"b","name":"Two","mode":"unverified"},
            {"workspaceId":"c","name":"Secret","mode":"encrypted"}
        ])
    );
    assert_eq!(last["nextCursor"], Value::Null);
    assert!(last["previousCursor"].is_string());
    assert_eq!(call(&dir, &a, page).await, Err(Error::Stale));
    assert_eq!(
        call(&dir, &a, json!({"op":"reconnect","workspaceId":"c"}))
            .await
            .unwrap(),
        json!({"result":"blocked","reason":"encrypted"})
    );
    clock.advance_ms(FRESH_MS);
    let expired = call(&dir, &b, json!({"op":"status"})).await.unwrap();
    assert_eq!(expired["cloud"], "unknown");
    *source.rows.lock() = (json!([]), json!([]));
    let empty = call(&dir, &b, json!({"op":"list"})).await.unwrap();
    assert_eq!(empty["items"], json!([]));
    assert_eq!(
        call(&dir, &a, json!({"op":"status","workspaceId":"a"})).await,
        Err(Error::Unauthorized)
    );
}

#[tokio::test]
async fn two_windows_share_one_empty_directory_refresh_then_observe_a_new_member() {
    let (dir, source, _) = fixture();
    let a = Window::default();
    let b = Window::default();
    let initial = std::mem::replace(&mut *source.rows.lock(), (json!([]), json!([])));
    let release = source.catalog_gate.suspend();
    let payload = json!({"op":"list","refresh":true});
    let first = call(&dir, &a, payload.clone());
    let second = call(&dir, &b, payload.clone());
    tokio::pin!(first, second);
    tokio::select! {
        biased;
        result = &mut first => panic!("unexpected completion before catalog release: {result:?}"),
        () = source.catalog_gate.entered.notified() => {}
    }
    *source.rows.lock() = initial;
    // Poll the second refresh while the first response is explicitly held.
    // A separate query would already see the new membership.
    tokio::select! {
        biased;
        result = &mut second => panic!("refresh bypassed the in-flight response: {result:?}"),
        () = std::future::ready(()) => {}
    }
    release.send(()).unwrap();
    let (one, two) = tokio::join!(first, second);
    assert_eq!(one.unwrap()["items"], json!([]));
    assert_eq!(two.unwrap()["items"], json!([]));
    let updated = call(&dir, &b, payload).await.unwrap();
    assert_eq!(updated["items"][0]["workspaceId"], "a");
}

#[tokio::test]
async fn confirmed_membership_needs_local_mode_and_cannot_open_content() {
    let (dir, source, _) = fixture();
    let a = Window::default();
    let b = Window::default();
    call(&dir, &a, json!({"op":"list","limit":1}))
        .await
        .unwrap();
    let release = source.check_gate.suspend();
    let retry = json!({"op":"reconnect","workspaceId":"a"});
    assert_eq!(
        call(&dir, &a, retry.clone()).await.unwrap()["result"],
        "started"
    );
    source.check_gate.entered.notified().await;
    assert_eq!(call(&dir, &b, retry).await.unwrap()["result"], "joined");
    let status = json!({"op":"status","workspaceId":"a"});
    assert_eq!(
        call(&dir, &b, status.clone()).await.unwrap()["recovery"],
        "checking"
    );
    release.send(()).unwrap();
    let confirmed = call(
        &dir,
        &a,
        json!({"op":"status","workspaceId":"a","wait":true}),
    )
    .await
    .unwrap();
    assert_eq!(confirmed["access"], "authorized");
    assert_eq!(
        confirmed["actions"],
        json!({"open":false,"edit":false,"sync":false,"reconnect":true})
    );
    let unknown = dir
        .request(
            &a,
            |_| WorkspaceSecurityMode::Unknown,
            no_resolution,
            parse(status.clone()).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unknown["access"], "unverified");
    let encrypted = dir
        .request(
            &b,
            |_| WorkspaceSecurityMode::Encrypted {
                genesis_hash: "never-expose".into(),
            },
            no_resolution,
            parse(status).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(encrypted["access"], "unverified");
    assert_eq!(encrypted["actions"]["reconnect"], false);
    assert!(!encrypted.to_string().contains("never-expose"));
    // Only "a" was on the first page. Membership checks use the entire
    // verified catalog, without inferring rights from page boundaries.
    call(&dir, &a, json!({"op":"reconnect","workspaceId":"b"}))
        .await
        .unwrap();
    let absent = call(
        &dir,
        &a,
        json!({"op":"status","workspaceId":"b","wait":true}),
    )
    .await
    .unwrap();
    assert_eq!(absent["access"], "unverified");
    assert_eq!(absent["reason"], "membershipUnverified");
}

#[tokio::test]
async fn cold_owner_verification_waits_for_the_engine_and_never_grants_on_role_alone() {
    let (dir, source, _) = fixture();
    let a = Window::default();
    let b = Window::default();
    let pins = Arc::new(lody_client::WorkspaceModePins::new());
    let mode = |ws: &WorkspaceId| pins.get(ws).unwrap_or(WorkspaceSecurityMode::Unknown);
    let gate = Arc::new(Gate::default());
    let resolve = |server: &lody_core::ServerId, user: &UserId, ws: &WorkspaceId| -> ResolveMode {
        let (server, user, ws) = (server.clone(), user.clone(), ws.clone());
        let (gate, pins) = (gate.clone(), pins.clone());
        Box::pin(async move {
            assert_eq!(user.0, "alice");
            gate.enter().await;
            let proof = lody_client::VerifiedPinProof::from_backend_workspace_describe(
                ws,
                &WorkspaceSecurityMode::Plaintext,
                &json!({"workspaceId":"a","contentModeVersion":1,"contentMode":"plaintext"}),
            )?;
            pins.commit_verified_pin(server.as_str(), proof)
        })
    };
    let reconnect = || parse(json!({"op":"reconnect","workspaceId":"a"})).unwrap();
    let status = |wait: bool| parse(json!({"op":"status","workspaceId":"a","wait":wait})).unwrap();
    dir.request(
        &a,
        mode,
        no_resolution,
        parse(json!({"op":"list"})).unwrap(),
    )
    .await
    .unwrap();
    dir.request(&a, mode, resolve, reconnect()).await.unwrap();
    let member = dir
        .request(&a, mode, no_resolution, status(true))
        .await
        .unwrap();
    assert_eq!(member["reason"], "modeUnverified");
    assert!(pins.snapshot().is_empty());

    *source.role.lock() = Admission::Owner;
    let release = gate.suspend();
    assert_eq!(
        dir.request(&a, mode, resolve, reconnect()).await.unwrap()["result"],
        "started"
    );
    tokio::select! {
        biased;
        () = gate.entered.notified() => {}
        result = dir.request(&a, mode, no_resolution, status(true)) => {
            panic!("role alone finished a cold verification: {result:?}")
        }
    }
    let checking = dir
        .request(&a, mode, no_resolution, status(false))
        .await
        .unwrap();
    assert_eq!(checking["recovery"], "checking");
    assert_eq!(checking["actions"]["open"], false);
    assert_eq!(
        dir.request(&b, mode, resolve, reconnect()).await.unwrap()["result"],
        "joined"
    );
    release.send(()).unwrap();
    let ready = dir
        .request(&b, mode, no_resolution, status(true))
        .await
        .unwrap();
    assert_eq!(ready["actions"]["open"], true);
    assert_eq!(ready["reason"], "detached");
    assert_eq!(ready["meta"], "idle");
    assert_eq!(
        mode(&WorkspaceId("b".into())),
        WorkspaceSecurityMode::Unknown
    );
    dir.request(&a, mode, no_resolution, reconnect())
        .await
        .unwrap();
    assert_eq!(
        dir.request(&a, mode, no_resolution, status(true))
            .await
            .unwrap()["actions"]["open"],
        true
    );
}

#[tokio::test]
async fn unresolved_mode_does_not_open_a_cold_owner_workspace() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let window = Window::default();
    let mode = |_: &WorkspaceId| WorkspaceSecurityMode::Unknown;
    dir.request(
        &window,
        mode,
        no_resolution,
        parse(json!({"op":"list"})).unwrap(),
    )
    .await
    .unwrap();
    dir.request(
        &window,
        mode,
        |_, _, _| Box::pin(async { Err(lody_ports::PortError::capability_unavailable("mode")) }),
        parse(json!({"op":"reconnect","workspaceId":"a"})).unwrap(),
    )
    .await
    .unwrap();
    let result = dir
        .request(
            &window,
            mode,
            no_resolution,
            parse(json!({"op":"status","workspaceId":"a","wait":true})).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(result["recovery"], "failed");
    assert_eq!(result["actions"]["open"], false);
}

#[tokio::test]
async fn superseded_host_or_account_cannot_publish_a_late_first_page() {
    for change in ["account", "session", "host"] {
        let (dir, source, _) = fixture();
        let a = Window::default();
        let release = source.catalog_gate.suspend();
        let read = call(&dir, &a, json!({"op":"list"}));
        let switch = async {
            source.catalog_gate.entered.notified().await;
            match change {
                "account" => *source.login.lock() = Some(("bob", "another")),
                "session" => *source.login.lock() = Some(("alice", "rotated")),
                _ => {
                    source.epoch.store(2, Ordering::SeqCst);
                    dir.bind_host(2, &CancellationToken::new());
                }
            }
            *source.rows.lock() = (json!([]), json!([]));
            release.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(read, switch);
        assert_eq!(result, Err(Error::Stale));
        assert_eq!(
            call(&dir, &a, json!({"op":"list"})).await,
            Err(Error::Stale)
        );
        let next = call(&dir, &Window::default(), json!({"op":"list"}))
            .await
            .unwrap();
        assert_eq!(next["items"], json!([]));
    }
}

#[tokio::test]
async fn access_invalidation_cancels_a_check_and_retires_all_pages() {
    let (dir, source, _) = fixture();
    let window = Window::default();
    let (changed, authority) = watch::channel(0);
    window.authority.set(authority).unwrap();
    let first = call(&dir, &window, json!({"op":"list","limit":1}))
        .await
        .unwrap();
    let second = call(
        &dir,
        &window,
        json!({"op":"list","after":first["nextCursor"],"limit":1}),
    )
    .await
    .unwrap();
    let mut release = source.check_gate.suspend();
    let started = call(&dir, &window, json!({"op":"reconnect","workspaceId":"a"}))
        .await
        .unwrap();
    assert_eq!(started["result"], "started");
    source.check_gate.entered.notified().await;
    changed.send(1).unwrap();
    release.closed().await;
    assert_eq!(
        call(
            &dir,
            &window,
            json!({"op":"list","before":second["previousCursor"]})
        )
        .await,
        Err(Error::Stale)
    );
    assert_eq!(
        call(
            &dir,
            &window,
            json!({"op":"list","after":second["nextCursor"]})
        )
        .await,
        Err(Error::Stale)
    );
    assert_eq!(
        call(&dir, &window, json!({"op":"status","workspaceId":"a"})).await,
        Err(Error::Stale)
    );
    *source.rows.lock() = (json!([]), json!([]));
    let fresh = call(&dir, &window, json!({"op":"list"})).await.unwrap();
    assert_eq!(fresh["items"], json!([]));
}

#[tokio::test]
async fn missing_identity_and_incomplete_catalog_do_not_authorize_a_row() {
    let (dir, source, _) = fixture();
    let window = Window::default();
    for invalid in [
        json!({"op":"list","userId":"alice"}),
        json!({"op":"list","serverId":"host"}),
        json!({"op":"list","limit":0}),
        json!({"op":"reconnect","workspaceId":"a","token":"credential"}),
    ] {
        assert_eq!(
            call(&dir, &window, invalid).await,
            Err(Error::InvalidRequest)
        );
    }
    *source.login.lock() = None;
    assert_eq!(
        call(&dir, &window, json!({"op":"status"})).await.unwrap()["account"],
        "signedOut"
    );
    *source.login.lock() = Some(("", "token-only"));
    assert_eq!(
        call(&dir, &window, json!({"op":"list"})).await,
        Err(Error::Unconfirmed)
    );
    *source.login.lock() = Some(("alice", "opaque"));
    source.rows.lock().1 = Value::Null;
    assert_eq!(
        call(&dir, &window, json!({"op":"list"})).await,
        Err(Error::Unconfirmed)
    );
    assert!(service::merge(&json!([{"id":"lw_host","name":"Local"}]), &json!([])).is_err());
}

#[test]
fn descriptor_is_bound_to_the_requested_workspace_and_explicit_mode() {
    let ws = WorkspaceId("a".into());
    let valid = json!({"workspaceId":"a","contentMode":"plaintext","contentModeVersion":1});
    assert_eq!(service::is_encrypted(&ws, &valid), Ok(false));
    for (field, value) in [
        ("workspaceId", json!("other")),
        ("contentModeVersion", json!(2)),
        ("contentMode", Value::Null),
        ("genesisHash", json!("retained")),
        ("admission", json!("legacy-unclassified")),
    ] {
        let mut malformed = valid.clone();
        malformed[field] = value;
        assert_eq!(
            service::is_encrypted(&ws, &malformed),
            Err(Error::Unconfirmed)
        );
    }
}

#[tokio::test]
async fn host_session_directory_uses_the_issuer_and_checks_the_account_before_role() {
    use crate::mock_convex_server::{MockConvexServer, MockHttpResponse};
    use lody_backend::convex_client::HostOrganizations;
    use lody_core::ServerProfile;
    let issuer = MockConvexServer::start_sync(|req| {
        if req.method != "GET" || req.header("authorization") != Some("Bearer synthetic-session") {
            return MockHttpResponse::json(401, "Unauthorized", Value::Null);
        }
        match req.path.as_str() {
            "/api/auth/organization/list" => MockHttpResponse::ok_json(json!([
                {"id":"a","name":"Org","role":"owner","cookie":"must-not-appear"}
            ])),
            "/api/auth/get-session" => MockHttpResponse::ok_json(json!({
                "user":{"id":"alice"},"session":{"userId":"alice"}
            })),
            "/api/auth/organization/get-active-member-role?organizationId=a" => {
                MockHttpResponse::ok_json(json!({"role":"member"}))
            }
            _ => MockHttpResponse::json(404, "Not Found", Value::Null),
        }
    })
    .await;
    let control = MockConvexServer::fixed_convex_success(Value::Null).await;
    let profile = ServerProfile::from_discovery_json(
        control.url(),
        &json!({
            "schemaVersion":1,"instanceId":"directory",
            "controlApiUrl":control.url(),"authIssuerUrl":issuer.url(),
            "capabilities":{"features":{"capabilities":["cloudSync"]}}
        })
        .to_string(),
        Default::default(),
    )
    .unwrap();
    let port = HostOrganizations::new(&profile).unwrap();
    let orgs = port.list("synthetic-session").await.unwrap();
    let rows = service::merge(&orgs, &json!([])).unwrap();
    assert_eq!(rows[0].name, "Org");
    assert!(!rows[0].encrypted);
    let ws = WorkspaceId("a".to_owned());
    let role = port
        .role("synthetic-session", &ws, &UserId("alice".to_owned()))
        .await
        .unwrap();
    assert_eq!(role.as_deref(), Some("member"));
    let wrong = port
        .role("synthetic-session", &ws, &UserId("bob".to_owned()))
        .await
        .unwrap();
    assert_eq!(wrong, None);
    assert!(port.list("unrecognized").await.is_err());
    assert!(control.requests().is_empty());
}

#[derive(Default)]
struct Desktop {
    retained: bool,
    device: Option<CancellationToken>,
    page: Arc<Gate>,
    released: Arc<Notify>,
    visibility: Arc<AtomicU64>,
    transcript: Arc<Transcript>,
}

struct Reader {
    device: Option<CancellationToken>,
    page: Arc<Gate>,
    released: Arc<Notify>,
    visibility: Arc<AtomicU64>,
    transcript: Arc<Transcript>,
}

impl Drop for Reader {
    fn drop(&mut self) {
        self.released.notify_one();
    }
}

#[async_trait]
impl open::Desktop for Desktop {
    fn encrypted(&self, _ws: &WorkspaceId) -> bool {
        self.retained
    }

    async fn encrypted_status(
        &self,
        _: &lody_core::ServerId,
        user: &UserId,
        _: &WorkspaceId,
    ) -> Result<&'static str, Error> {
        assert_eq!(user.0, "alice");
        Ok(if self.device.is_some() {
            "locked"
        } else {
            "missingBinding"
        })
    }

    async fn open_encrypted(
        &self,
        server: &lody_core::ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> Result<Arc<dyn open::Reader>, Error> {
        if self
            .device
            .as_ref()
            .is_none_or(CancellationToken::is_cancelled)
        {
            return Err(Error::Unauthorized);
        }
        self.open(server, user, ws).await
    }

    async fn open(
        &self,
        server: &lody_core::ServerId,
        user: &UserId,
        ws: &WorkspaceId,
    ) -> Result<Arc<dyn open::Reader>, Error> {
        assert_eq!(server, &lody_core::ServerId::official_cloud());
        assert_eq!(user.0, "alice");
        assert_eq!(ws.0, "a");
        Ok(Arc::new(Reader {
            device: self.device.clone(),
            page: self.page.clone(),
            released: self.released.clone(),
            visibility: self.visibility.clone(),
            transcript: self.transcript.clone(),
        }))
    }
}

#[async_trait]
impl open::Reader for Reader {
    fn encrypted_stop(&self) -> Option<CancellationToken> {
        self.device.as_ref().map(CancellationToken::child_token)
    }

    async fn encrypted_wait(&self) -> Result<bool, Error> {
        Ok(self.visibility.load(Ordering::SeqCst) != 0)
    }

    async fn sessions_wait(
        &self,
        revision: u64,
        visibility: [u8; 32],
    ) -> Result<(u64, bool), Error> {
        self.page.enter().await;
        Ok((
            revision + 1,
            visibility != [self.visibility.load(Ordering::SeqCst) as u8; 32],
        ))
    }

    async fn page(
        &self,
        offset: usize,
        limit: usize,
    ) -> Result<lody_client::desktop_workspace::NextCloudPage, Error> {
        self.page.enter().await;
        let end = (offset + limit).min(2);
        Ok(lody_client::desktop_workspace::NextCloudPage {
            revision: 10,
            visibility: [self.visibility.load(Ordering::SeqCst) as u8; 32],
            titles: (offset..end)
                .map(|i| {
                    (
                        format!("s{i}"),
                        format!("Title {i}"),
                        "verified-machine".to_owned(),
                    )
                })
                .collect(),
            next: (end < 2).then_some(end),
        })
    }

    async fn history(
        &self,
        id: &str,
        machine: &str,
        stop: CancellationToken,
    ) -> Result<Arc<dyn open::history::Stream>, Error> {
        assert!(matches!(id, "s0" | "s1"));
        assert_eq!(machine, "verified-machine");
        Ok(Arc::new(ObservedHistory {
            data: self.transcript.clone(),
            stop,
            encrypted: self.device.is_some(),
        }))
    }
}

#[derive(Default)]
struct Transcript {
    page: Gate,
    catching_up: AtomicBool,
    changed: CancellationToken,
    revision: AtomicU64,
    long_tail: AtomicBool,
    released: Notify,
    inputs: Mutex<BTreeMap<String, String>>,
    active: Mutex<Option<String>>,
    publishing: Gate,
    lost_binding: AtomicBool,
}

struct ObservedHistory {
    data: Arc<Transcript>,
    stop: CancellationToken,
    encrypted: bool,
}

impl Drop for ObservedHistory {
    fn drop(&mut self) {
        self.data.released.notify_one();
    }
}

#[async_trait]
impl open::history::Stream for ObservedHistory {
    fn sender(&self) -> Option<&dyn open::history::send::Sender> {
        Some(self)
    }

    fn current(&self) -> bool {
        !self.stop.is_cancelled() && !self.data.changed.is_cancelled()
    }

    fn tail_authorized(&self) -> bool {
        !self.stop.is_cancelled() && !self.data.lost_binding.load(Ordering::SeqCst)
    }

    async fn changed(&self) {
        tokio::select! {
            () = self.stop.cancelled() => {}
            () = self.data.changed.cancelled() => {}
        }
    }

    async fn verify(&self) -> Result<(), Error> {
        if self.data.catching_up.load(Ordering::SeqCst)
            && self.data.lost_binding.load(Ordering::SeqCst)
        {
            return Err(Error::Unauthorized);
        }
        self.current().then_some(()).ok_or(Error::Stale)
    }

    async fn page_step(
        &self,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
    ) -> Result<open::history::HistoryStep, Error> {
        if boundary.is_some() && self.data.catching_up.load(Ordering::SeqCst) {
            self.data.page.enter().await;
            return Ok(open::history::HistoryStep::CatchingUp);
        }
        self.page(reverse, boundary, limit)
            .await
            .map(open::history::HistoryStep::Page)
    }

    async fn page(
        &self,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
    ) -> Result<lody_client::desktop_workspace::NextRoostPage, Error> {
        use lody_client::desktop_workspace::{NextPrimary, NextRoostPage};
        const LAST: u64 = 1_000_000;
        self.data.page.enter().await;
        let mut key = match boundary {
            Some(raw) => u64::from_str_radix(raw, 16).map_err(|_| Error::InvalidRequest)?,
            None if reverse => LAST + 1,
            None => return Err(Error::InvalidRequest),
        };
        let mut entries = Vec::new();
        for _ in 0..limit {
            key = if reverse { key - 1 } else { key + 1 };
            if !(1..=LAST).contains(&key) {
                break;
            }
            let repeat = if key == LAST && self.data.long_tail.load(Ordering::SeqCst) {
                5000
            } else {
                48
            };
            entries.push(NextPrimary {
                key: format!("{key:032x}"),
                entry: Some(json!({
                    "id":format!("u{key}"),"role":"user",
                    "items":[{"type":"text","text":"文字".repeat(repeat)}]
                })),
            });
        }
        let more = if reverse { key > 1 } else { key < LAST };
        Ok(NextRoostPage {
            continuation: more.then(|| format!("{key:032x}")),
            scanned: entries.len(),
            entries,
            more,
            partial: true,
            revision: self.data.revision.load(Ordering::SeqCst) + 1,
        })
    }
}

async fn workspace(
    dir: &Arc<Directory>,
    window: &Window,
    desktop: &Desktop,
    input: Value,
) -> Result<Value, Error> {
    let Input::Workspace(request) = parse(input)? else {
        return Err(Error::InvalidRequest);
    };
    dir.workspace(window, desktop, request).await
}

#[async_trait]
impl open::history::send::Sender for ObservedHistory {
    fn encrypted(&self) -> bool {
        self.encrypted && !self.data.lost_binding.load(Ordering::SeqCst)
    }

    fn target_id(&self) -> Result<String, Error> {
        Ok("original-target".to_owned())
    }

    async fn availability(&self) -> Result<(bool, Option<String>), Error> {
        let active = self.data.active.lock().clone();
        Ok((active.is_none(), active))
    }

    async fn submit(
        &self,
        id: &str,
        text: &str,
    ) -> Result<lody_client::desktop_workspace::PlaintextCloudReceipt, Error> {
        self.data
            .inputs
            .lock()
            .insert(id.to_owned(), text.to_owned());
        // The local commit retires the observer before publication completes.
        self.stop.cancel();
        self.data.publishing.enter().await;
        // The acceptance reply was lost after the mutation.
        Ok(lody_client::desktop_workspace::PlaintextCloudReceipt::Unknown)
    }

    async fn receipt(
        &self,
        id: &str,
    ) -> Result<lody_client::desktop_workspace::PlaintextCloudReceipt, Error> {
        Ok(if self.data.inputs.lock().contains_key(id) {
            lody_client::desktop_workspace::PlaintextCloudReceipt::Accepted
        } else {
            lody_client::desktop_workspace::PlaintextCloudReceipt::Unknown
        })
    }

    async fn stop(&self, expected: &str) -> Result<bool, Error> {
        let mut active = self.data.active.lock();
        if active.as_deref() != Some(expected) {
            return Err(Error::Stale);
        }
        *active = None;
        Ok(true)
    }
}

async fn history(dir: &Arc<Directory>, window: &Window, input: Value) -> Result<Value, Error> {
    let Input::History(request) = parse(input)? else {
        return Err(Error::InvalidRequest);
    };
    dir.history(window, request).await
}

async fn select_history(dir: &Arc<Directory>, window: &Window, desktop: &Desktop) -> Value {
    call(dir, window, json!({"op":"list"})).await.unwrap();
    let opened = workspace(
        dir,
        window,
        desktop,
        json!({
            "op":"open","workspaceId":"a","limit":1
        }),
    )
    .await
    .unwrap();
    json!({
        "op":"history","workspaceId":"a","scopeId":opened["scopeId"],
        "sessionId":opened["items"][0]["sessionId"],"limit":2
    })
}

fn input_request(op: &str, tail: &Value, page: &Value) -> Value {
    json!({
        "op":op,"workspaceId":tail["workspaceId"],"scopeId":tail["scopeId"],
        "sessionId":tail["sessionId"],"historyId":page["historyId"],
    })
}

#[tokio::test]
async fn cloud_input_lost_reply_can_only_be_checked_on_the_original_authorized_target() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    let tail = select_history(&dir, &window, &desktop).await;
    let first = history(&dir, &window, tail.clone()).await.unwrap();
    let request = input_request("inputState", &tail, &first);
    let grant = history(&dir, &window, request).await.unwrap();
    assert_eq!(grant["canSend"], true);
    assert_eq!(grant["canStop"], false);
    let id = grant["inputId"].as_str().unwrap();
    let mut submit = input_request("inputSubmit", &tail, &first);
    submit["inputId"] = json!(id);
    submit["targetId"] = grant["targetId"].clone();
    submit["text"] = json!("owned input");
    for key in ["machineId", "userId", "token", "deployment", "inputConfig"] {
        let mut forged = submit.clone();
        forged[key] = json!("forged");
        assert_eq!(
            history(&dir, &window, forged).await,
            Err(Error::InvalidRequest)
        );
    }
    let mut wrong = submit.clone();
    wrong["targetId"] = json!("other-machine");
    assert_eq!(history(&dir, &window, wrong).await, Err(Error::Stale));
    assert!(desktop.transcript.inputs.lock().is_empty());
    let release = desktop.transcript.publishing.suspend();
    let (reply, ()) = tokio::join!(history(&dir, &window, submit.clone()), async {
        desktop.transcript.publishing.entered.notified().await;
        release
            .send(())
            .expect("history refresh cancelled an admitted input");
    });
    let reply = reply.unwrap();
    assert_eq!(reply["state"], "unknown");
    submit["text"] = json!("second payload");
    assert_eq!(history(&dir, &window, submit).await, Err(Error::Stale));
    assert_eq!(
        desktop.transcript.inputs.lock().get(id).unwrap(),
        "owned input"
    );

    let fresh = history(&dir, &window, tail.clone()).await.unwrap();
    let mut lookup = input_request("inputReceipt", &tail, &first);
    lookup["inputId"] = json!(id);
    lookup["targetId"] = grant["targetId"].clone();
    assert_eq!(
        history(&dir, &window, lookup.clone()).await,
        Err(Error::Stale)
    );
    lookup["historyId"] = fresh["historyId"].clone();
    let found = history(&dir, &window, lookup.clone()).await.unwrap();
    assert_eq!(found["state"], "accepted");
    lookup["inputId"] = json!(Uuid::new_v4().to_string());
    let missing = history(&dir, &window, lookup.clone()).await.unwrap();
    assert_eq!(missing["state"], "unknown");
    *source.role.lock() = Admission::NoRole;
    assert_eq!(
        history(&dir, &window, lookup).await,
        Err(Error::Unauthorized)
    );
    assert_eq!(desktop.transcript.inputs.lock().len(), 1);
}

#[tokio::test]
async fn encrypted_turn_commands_require_the_original_native_scope_and_live_device() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let window = Window::default();
    let device = CancellationToken::new();
    let desktop = Desktop {
        retained: true,
        device: Some(device.clone()),
        ..Default::default()
    };
    call(&dir, &window, json!({"op":"list"})).await.unwrap();
    let page = workspace(
        &dir,
        &window,
        &desktop,
        json!({"op":"encryptedOpen","workspaceId":"a"}),
    )
    .await
    .unwrap();
    let tail = json!({"op":"history","workspaceId":"a","scopeId":page["scopeId"],"sessionId":"s0"});
    let first = history(&dir, &window, tail.clone()).await.unwrap();
    let request = input_request("inputState", &tail, &first);
    let grant = history(&dir, &window, request).await.unwrap();
    let mut submit = input_request("inputSubmit", &tail, &first);
    submit["targetId"] = grant["targetId"].clone();
    submit["inputId"] = grant["inputId"].clone();
    submit["text"] = json!("one signed turn");
    for field in [
        "e2eeIntent",
        "genesisHash",
        "readerOwner",
        "encrypted",
        "credential",
        "prepared",
    ] {
        let mut forged = submit.clone();
        forged[field] = json!("supplied");
        assert_eq!(
            history(&dir, &window, forged).await,
            Err(Error::InvalidRequest)
        );
    }
    // An ordinary owner role must not rescue a lost encrypted binding.
    desktop
        .transcript
        .lost_binding
        .store(true, Ordering::SeqCst);
    assert_eq!(
        history(&dir, &window, submit.clone()).await,
        Err(Error::Unauthorized)
    );
    assert!(desktop.transcript.inputs.lock().is_empty());
    desktop
        .transcript
        .lost_binding
        .store(false, Ordering::SeqCst);
    assert_eq!(
        history(&dir, &window, submit.clone()).await.unwrap()["state"],
        "unknown"
    );
    let second = history(&dir, &window, tail.clone()).await.unwrap();
    assert_eq!(history(&dir, &window, submit).await, Err(Error::Stale));
    let mut receipt = input_request("inputReceipt", &tail, &second);
    receipt["targetId"] = grant["targetId"].clone();
    receipt["inputId"] = grant["inputId"].clone();
    assert_eq!(
        history(&dir, &window, receipt.clone()).await.unwrap()["state"],
        "accepted"
    );
    *desktop.transcript.active.lock() = Some("observed".to_owned());
    let state = history(&dir, &window, input_request("inputState", &tail, &second))
        .await
        .unwrap();
    let mut stop = input_request("turnStop", &tail, &second);
    stop["targetId"] = state["targetId"].clone();
    stop["expectedTurnId"] = state["activeTurnId"].clone();
    device.cancel();
    assert_eq!(history(&dir, &window, stop).await, Err(Error::Closed));
    assert_eq!(history(&dir, &window, receipt).await, Err(Error::Closed));
    assert_eq!(
        desktop.transcript.active.lock().as_deref(),
        Some("observed")
    );
    assert_eq!(desktop.transcript.inputs.lock().len(), 1);
}

#[tokio::test]
async fn cloud_stop_requires_the_observed_turn_and_cannot_follow_a_replacement() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    *desktop.transcript.active.lock() = Some("old".to_owned());
    let tail = select_history(&dir, &window, &desktop).await;
    let page = history(&dir, &window, tail.clone()).await.unwrap();
    let state = input_request("inputState", &tail, &page);
    let grant = history(&dir, &window, state.clone()).await.unwrap();
    assert_eq!(grant["canStop"], true);
    assert!(grant["inputId"].is_null());
    let mut stop = input_request("turnStop", &tail, &page);
    stop["targetId"] = grant["targetId"].clone();
    stop["expectedTurnId"] = json!("new");
    *desktop.transcript.active.lock() = Some("new".to_owned());
    assert_eq!(
        history(&dir, &window, stop.clone()).await,
        Err(Error::Stale)
    );
    stop["expectedTurnId"] = grant["activeTurnId"].clone();
    let outcome = history(&dir, &window, stop.clone()).await.unwrap();
    assert_eq!(outcome["state"], "conflict");
    assert_eq!(desktop.transcript.active.lock().as_deref(), Some("new"));
    let grant = history(&dir, &window, state).await.unwrap();
    stop["expectedTurnId"] = grant["activeTurnId"].clone();
    let outcome = history(&dir, &window, stop).await.unwrap();
    assert_eq!(outcome["state"], "acknowledged");
    assert!(desktop.transcript.active.lock().is_none());
}

#[tokio::test]
async fn ordinary_history_seeks_in_both_directions_with_private_edges_and_a_byte_limit() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (a, b, desktop) = (Window::default(), Window::default(), Desktop::default());
    let tail = select_history(&dir, &a, &desktop).await;
    let other = select_history(&dir, &b, &desktop).await;
    assert_eq!(history(&dir, &b, tail.clone()).await, Err(Error::Stale));
    let mut forged = tail.clone();
    forged["sessionId"] = json!("s1");
    assert_eq!(history(&dir, &a, forged).await, Err(Error::Unauthorized));
    let mut local_anchor = tail.clone();
    local_anchor["at"] = json!({"anchor":"u1"});
    assert_eq!(
        history(&dir, &a, local_anchor).await,
        Err(Error::InvalidRequest)
    );
    for key in ["userId", "machineId", "historyId", "path"] {
        let mut request = tail.clone();
        request[key] = json!("forged");
        assert_eq!(history(&dir, &a, request).await, Err(Error::InvalidRequest));
    }
    let first = history(&dir, &a, tail.clone()).await.unwrap();
    assert_eq!(first["page"]["items"][0]["id"], "u999999");
    assert_eq!(first["page"]["items"][1]["id"], "u1000000");
    assert_eq!(first["page"]["after"], Value::Null);
    assert_eq!(first["page"]["sync"], "local");
    assert_eq!(first["page"]["coverage"], "partial");
    assert!(!first.to_string().contains("verified-machine"));
    let mut before = tail.clone();
    before["at"] = json!({"before":first["page"]["before"]});
    let older = history(&dir, &a, before.clone()).await.unwrap();
    assert_eq!(older["historyId"], first["historyId"]);
    assert_eq!(older["page"]["items"][0]["id"], "u999997");
    let mut after = tail.clone();
    after["at"] = json!({"after":older["page"]["after"]});
    let newer = history(&dir, &a, after).await.unwrap();
    assert_eq!(newer["page"]["items"], first["page"]["items"]);
    let _other = history(&dir, &b, other.clone()).await.unwrap();
    let mut cross_window = other;
    cross_window["at"] = before["at"].clone();
    assert_eq!(history(&dir, &b, cross_window).await, Err(Error::Stale));
    let mut small = tail;
    small["bytes"] = json!(2048);
    small["limit"] = json!(40);
    let bounded = history(&dir, &a, small).await.unwrap();
    let rows = bounded["page"]["items"].as_array().unwrap();
    assert!(!rows.is_empty() && rows.len() < 40);
    assert!(serde_json::to_vec(&json!({"value":bounded})).unwrap().len() <= 2048);
    let mut live = before.clone();
    live["at"] = json!({"before":bounded["page"]["before"]});
    assert_eq!(history(&dir, &a, before).await, Err(Error::Stale));
    assert_eq!(
        history(&dir, &a, live).await.unwrap()["historyId"],
        bounded["historyId"]
    );
}

#[tokio::test]
async fn history_progress_keeps_the_exact_edge_until_native_authority_is_lost() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    let tail = select_history(&dir, &window, &desktop).await;
    let first = history(&dir, &window, tail.clone()).await.unwrap();
    let mut older = tail.clone();
    older["at"] = json!({"before":first["page"]["before"]});
    desktop.transcript.catching_up.store(true, Ordering::SeqCst);
    let progress = history(&dir, &window, older.clone()).await.unwrap();
    assert_eq!(
        progress,
        json!({
            "workspaceId":"a","scopeId":tail["scopeId"],"sessionId":"s0",
            "historyId":first["historyId"],"page":null,"catchingUp":older["at"]
        })
    );
    desktop
        .transcript
        .catching_up
        .store(false, Ordering::SeqCst);
    let page = history(&dir, &window, older).await.unwrap();
    assert_eq!(page["historyId"], first["historyId"]);
    assert_eq!(page["page"]["items"][0]["id"], "u999997");

    let mut newer = tail;
    newer["at"] = json!({"after":page["page"]["after"]});
    desktop.transcript.catching_up.store(true, Ordering::SeqCst);
    let release = desktop.transcript.page.suspend();
    let (reply, ()) = tokio::join!(history(&dir, &window, newer.clone()), async {
        desktop.transcript.page.entered.notified().await;
        desktop
            .transcript
            .lost_binding
            .store(true, Ordering::SeqCst);
        release.send(()).unwrap();
    });
    assert_eq!(reply, Err(Error::Unauthorized));
    assert_eq!(history(&dir, &window, newer).await, Err(Error::Stale));
}

#[tokio::test]
async fn oversized_nearest_message_keeps_its_version_and_older_edge() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    desktop.transcript.long_tail.store(true, Ordering::SeqCst);
    let mut tail = select_history(&dir, &window, &desktop).await;
    let full = history(&dir, &window, tail.clone()).await.unwrap();
    let last = full["page"]["items"].as_array().unwrap().last().unwrap();
    assert_eq!(last["body"], "文字".repeat(5000));
    tail["bytes"] = json!(1024);
    let small = history(&dir, &window, tail.clone()).await.unwrap();
    assert!(serde_json::to_vec(&json!({"value":small})).unwrap().len() <= 1024);
    let row = &small["page"]["items"][0];
    assert_eq!(row["id"], last["id"]);
    assert_eq!(row["version"], last["version"]);
    assert_eq!(row["detail"]["truncated"], true);
    let text = row["body"].as_str().unwrap();
    assert!(!text.is_empty() && last["body"].as_str().unwrap().starts_with(text));
    tail["at"] = json!({"before":small["page"]["before"]});
    let older = history(&dir, &window, tail).await.unwrap();
    assert_eq!(
        older["page"]["items"].as_array().unwrap().last().unwrap()["id"],
        "u999999"
    );
}

#[tokio::test]
async fn ordinary_history_loses_the_snapshot_on_revision_change_observation_loss_or_revocation() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    let tail = select_history(&dir, &window, &desktop).await;
    let first = history(&dir, &window, tail.clone()).await.unwrap();
    let mut older = tail.clone();
    older["at"] = json!({"before":first["page"]["before"]});
    desktop.transcript.revision.store(2, Ordering::SeqCst);
    assert_eq!(
        history(&dir, &window, older.clone()).await,
        Err(Error::Stale)
    );
    desktop.transcript.released.notified().await;
    let next = history(&dir, &window, tail.clone()).await.unwrap();
    let wait = json!({
        "op":"historyWait","workspaceId":"a","scopeId":tail["scopeId"],
        "sessionId":"s0","historyId":next["historyId"]
    });
    desktop.transcript.changed.cancel();
    assert_eq!(
        history(&dir, &window, wait.clone()).await,
        Ok(json!({"changed":true}))
    );
    desktop.transcript.released.notified().await;
    assert_eq!(history(&dir, &window, wait).await, Err(Error::Stale));
    let desktop = Desktop::default();
    let window = Window::default();
    let tail = select_history(&dir, &window, &desktop).await;
    let page = history(&dir, &window, tail.clone()).await.unwrap();
    let mut older = tail;
    older["at"] = json!({"before":page["page"]["before"]});
    *source.role.lock() = Admission::NoRole;
    assert_eq!(
        history(&dir, &window, older).await,
        Err(Error::Unauthorized)
    );
    desktop.transcript.released.notified().await;
}

#[tokio::test]
async fn stable_tail_preserves_late_wakes_but_never_publishes_with_a_lost_grant() {
    for revoked in [false, true] {
        let (dir, source, _) = fixture();
        *source.role.lock() = Admission::Owner;
        let (window, desktop) = (Window::default(), Desktop::default());
        let tail = select_history(&dir, &window, &desktop).await;
        let release = desktop.transcript.page.suspend();
        let (result, ()) = tokio::join!(history(&dir, &window, tail.clone()), async {
            desktop.transcript.page.entered.notified().await;
            desktop
                .transcript
                .lost_binding
                .store(revoked, Ordering::SeqCst);
            desktop.transcript.changed.cancel();
            release.send(()).unwrap();
        });
        if revoked {
            assert_eq!(result, Err(Error::Stale));
            continue;
        }
        let page = result.unwrap();
        assert_eq!(page["page"]["items"][0]["id"], "u999999");
        let wait = input_request("historyWait", &tail, &page);
        assert_eq!(
            history(&dir, &window, wait).await,
            Ok(json!({"changed":true}))
        );
        let mut older = tail;
        older["at"] = json!({"before":page["page"]["before"]});
        assert_eq!(history(&dir, &window, older).await, Err(Error::Stale));
    }
}

#[tokio::test(start_paused = true)]
async fn content_change_during_idle_owner_check_retires_only_the_history_page() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    let tail = select_history(&dir, &window, &desktop).await;
    let first = history(&dir, &window, tail.clone()).await.unwrap();
    let request = input_request("historyWait", &tail, &first);
    let release_owner = source.check_gate.suspend();
    let mut wait = Box::pin(history(&dir, &window, request.clone()));
    tokio::select! {
        result = &mut wait => panic!("heartbeat bypassed its check: {result:?}"),
        () = source.check_gate.entered.notified() => {}
    }
    desktop.transcript.changed.cancel();
    release_owner.send(()).unwrap();
    assert_eq!(wait.await, Ok(json!({"changed":true})));
    assert_eq!(history(&dir, &window, request).await, Err(Error::Stale));
    let status = json!({"op":"status","workspaceId":"a","wait":true});
    assert_eq!(
        call(&dir, &window, status).await.unwrap()["reason"],
        "readOnly"
    );
    assert!(window.selection.is_open("a"));
}

#[tokio::test]
async fn ordinary_history_close_cancels_a_blocked_page_without_touching_a_replacement() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    let tail = select_history(&dir, &window, &desktop).await;
    let original = history(&dir, &window, tail.clone()).await.unwrap();
    let current = history(&dir, &window, tail.clone()).await.unwrap();
    desktop.transcript.released.notified().await;
    let mut close = json!({
        "op":"historyClose","scopeId":tail["scopeId"],"historyId":original["historyId"]
    });
    assert_eq!(
        history(&dir, &window, close.clone()).await,
        Err(Error::Stale)
    );
    close["historyId"] = current["historyId"].clone();
    let mut older = tail;
    older["at"] = json!({"before":current["page"]["before"]});
    let mut resume = desktop.transcript.page.suspend();
    let closed = async {
        desktop.transcript.page.entered.notified().await;
        *source.login.lock() = None;
        assert_eq!(
            history(&dir, &window, close).await,
            Ok(json!({"closed":true}))
        );
        resume.closed().await;
    };
    let (page, ()) = tokio::join!(history(&dir, &window, older), closed);
    assert_eq!(page, Err(Error::Closed));
    desktop.transcript.released.notified().await;
}

#[tokio::test]
async fn failed_history_reads_never_publish_after_login_switch_or_keep_an_abandoned_observer() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    let tail = select_history(&dir, &window, &desktop).await;
    let first = history(&dir, &window, tail.clone()).await.unwrap();
    let mut older = tail.clone();
    older["at"] = json!({"before":first["page"]["before"]});
    let mut resume = desktop.transcript.page.suspend();
    let mut abandoned = Box::pin(history(&dir, &window, older.clone()));
    tokio::select! {
        () = desktop.transcript.page.entered.notified() => {}
        reply = &mut abandoned => panic!("blocked read completed early: {reply:?}"),
    }
    // An RPC timeout drops the pending future before there is a reply.
    drop(abandoned);
    resume.closed().await;
    desktop.transcript.released.notified().await;
    assert_eq!(
        history(&dir, &window, older.clone()).await,
        Err(Error::Stale)
    );

    let fresh = history(&dir, &window, tail).await.unwrap();
    older["at"] = json!({"before":fresh["page"]["before"]});
    let release = desktop.transcript.page.suspend();
    let switch = async {
        desktop.transcript.page.entered.notified().await;
        *source.login.lock() = Some(("bob", "different-session"));
        release.send(()).unwrap();
    };
    let (read, ()) = tokio::join!(history(&dir, &window, older), switch);
    assert_eq!(read, Err(Error::Stale));
    desktop.transcript.released.notified().await;
}

#[tokio::test]
async fn encrypted_scope_requires_native_custody_and_releases_on_policy_change() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let window = Window::default();
    let mut desktop = Desktop {
        retained: true,
        ..Default::default()
    };
    call(&dir, &window, json!({"op":"list"})).await.unwrap();
    let status = json!({"op":"encryptedStatus","workspaceId":"a"});
    let open = json!({"op":"encryptedOpen","workspaceId":"a","limit":1});
    assert_eq!(
        workspace(&dir, &window, &desktop, status.clone())
            .await
            .unwrap(),
        json!({"workspaceId":"a","readOnly":true,"state":"missingBinding"})
    );
    assert!(!window.selection.is_open("a"));
    assert_eq!(
        workspace(&dir, &window, &desktop, open.clone()).await,
        Err(Error::Unauthorized)
    );
    for field in [
        "readerOwner",
        "expectedAccountId",
        "deviceId",
        "genesisHash",
        "keyMode",
        "file",
    ] {
        let mut forged = open.clone();
        forged[field] = json!("forged");
        assert_eq!(
            workspace(&dir, &window, &desktop, forged).await,
            Err(Error::InvalidRequest)
        );
    }
    desktop.device = Some(CancellationToken::new());
    *source.role.lock() = Admission::NoRole;
    assert_eq!(
        workspace(&dir, &window, &desktop, status).await.unwrap()["state"],
        "locked"
    );
    assert_eq!(
        workspace(
            &dir,
            &window,
            &desktop,
            json!({"op":"open","workspaceId":"a"})
        )
        .await,
        Err(Error::Unauthorized)
    );
    let first = workspace(&dir, &window, &desktop, open).await.unwrap();
    assert_eq!(first["encrypted"], true);
    assert_eq!(first["historyAvailable"], true);
    assert_eq!(first["readOnly"], true);
    let continuation = json!({"op":"sessions","workspaceId":"a","scopeId":first["scopeId"],"after":first["nextCursor"]});
    let second = workspace(&dir, &window, &desktop, continuation)
        .await
        .unwrap();
    assert_eq!(second["items"][0]["sessionId"], "s1");
    let back = json!({"op":"sessions","workspaceId":"a","scopeId":first["scopeId"],"before":second["previousCursor"]});
    assert_eq!(
        workspace(&dir, &window, &desktop, back.clone())
            .await
            .unwrap()["items"][0]["sessionId"],
        "s0"
    );
    assert_eq!(
        workspace(&dir, &window, &desktop, back.clone()).await,
        Err(Error::Stale)
    );
    let tail = json!({"op":"history","workspaceId":"a","scopeId":first["scopeId"],"sessionId":"s0","limit":1});
    assert_eq!(
        history(&dir, &window, tail.clone()).await.unwrap()["page"]["items"][0]["id"],
        "u1000000"
    );
    let wait = json!({"op":"encryptedWait","workspaceId":"a","scopeId":first["scopeId"]});
    let ordinary = json!({"op":"sessionsWait","workspaceId":"a","scopeId":first["scopeId"]});
    assert_eq!(
        workspace(&dir, &window, &desktop, ordinary).await,
        Err(Error::Stale)
    );
    assert_eq!(
        workspace(&dir, &window, &desktop, wait.clone()).await,
        Ok(json!({"changed":false}))
    );
    desktop.visibility.store(1, Ordering::SeqCst);
    assert_eq!(
        workspace(&dir, &window, &desktop, wait).await,
        Ok(json!({"changed":true}))
    );
    assert_eq!(
        workspace(&dir, &window, &desktop, back).await,
        Err(Error::Stale)
    );
    assert_eq!(history(&dir, &window, tail).await, Err(Error::Closed));
    assert!(!window.selection.is_open("a"));
    let next = workspace(
        &dir,
        &window,
        &desktop,
        json!({"op":"encryptedOpen","workspaceId":"a"}),
    )
    .await
    .unwrap();
    assert_ne!(next["scopeId"], first["scopeId"]);
    desktop.released.notified().await;
    desktop.transcript.released.notified().await;
    assert!(window.selection.is_open("a"));
}

#[tokio::test]
async fn native_reader_loss_aborts_in_flight_encrypted_content_without_reopening() {
    let (dir, _, _) = fixture();
    let window = Window::default();
    let stop = CancellationToken::new();
    let desktop = Desktop {
        retained: true,
        device: Some(stop.clone()),
        ..Default::default()
    };
    call(&dir, &window, json!({"op":"list"})).await.unwrap();
    let first = workspace(
        &dir,
        &window,
        &desktop,
        json!({"op":"encryptedOpen","workspaceId":"a"}),
    )
    .await
    .unwrap();
    let mut blocked = desktop.transcript.page.suspend();
    let tail = history(
        &dir,
        &window,
        json!({
            "op":"history","workspaceId":"a","scopeId":first["scopeId"],"sessionId":"s0"
        }),
    );
    let revoke = async {
        desktop.transcript.page.entered.notified().await;
        stop.cancel();
        blocked.closed().await;
    };
    let (read, ()) = tokio::join!(tail, revoke);
    assert_eq!(read, Err(Error::Closed));
    desktop.released.notified().await;
    assert!(!window.selection.is_open("a"));
}

#[tokio::test]
async fn ordinary_owner_scope_is_read_only_and_per_window() {
    let (dir, source, _) = fixture();
    let a = Window::default();
    let b = Window::default();
    let mut desktop = Desktop::default();
    let open = json!({"op":"open","workspaceId":"a","limit":1});
    assert_eq!(
        workspace(&dir, &a, &desktop, open.clone()).await,
        Err(Error::Stale)
    );
    call(&dir, &a, json!({"op":"list"})).await.unwrap();
    call(&dir, &b, json!({"op":"list"})).await.unwrap();
    assert_eq!(
        workspace(&dir, &a, &desktop, open.clone()).await,
        Err(Error::Unauthorized)
    );
    *source.role.lock() = Admission::Owner;
    desktop.retained = true;
    assert_eq!(
        workspace(&dir, &a, &desktop, open.clone()).await,
        Err(Error::Unauthorized)
    );
    desktop.retained = false;
    for forged in [
        json!({"op":"open","workspaceId":"a","userId":"alice"}),
        json!({"op":"open","workspaceId":"a","role":"owner"}),
        json!({"op":"open","workspaceId":"a","readOnly":false}),
        json!({"op":"submit","workspaceId":"a"}),
    ] {
        assert_eq!(
            workspace(&dir, &a, &desktop, forged).await,
            Err(Error::InvalidRequest)
        );
    }
    let first = workspace(&dir, &a, &desktop, open.clone()).await.unwrap();
    assert_eq!(first["readOnly"], true);
    assert_eq!(first["previousCursor"], Value::Null);
    assert_eq!(
        first["items"],
        json!([{"sessionId":"s0","title":"Title 0"}])
    );
    let continuation = json!({
        "op":"sessions", "workspaceId":"a", "scopeId":first["scopeId"], "after":first["nextCursor"]
    });
    assert_eq!(
        workspace(&dir, &b, &desktop, continuation.clone()).await,
        Err(Error::Stale)
    );
    let second = workspace(&dir, &a, &desktop, continuation.clone())
        .await
        .unwrap();
    assert_eq!(
        second["items"],
        json!([{"sessionId":"s1","title":"Title 1"}])
    );
    assert_eq!(second["nextCursor"], Value::Null);
    assert!(second["previousCursor"].is_string());
    assert_eq!(
        workspace(&dir, &a, &desktop, continuation).await,
        Err(Error::Stale)
    );
    // Backward pagination with variable limit stays bounded and non-overlapping.
    let back_req = json!({
        "op":"sessions", "workspaceId":"a", "scopeId":first["scopeId"],
        "before":second["previousCursor"], "limit":2
    });
    assert_eq!(
        workspace(&dir, &b, &desktop, back_req.clone()).await,
        Err(Error::Stale)
    );
    let back = workspace(&dir, &a, &desktop, back_req.clone())
        .await
        .unwrap();
    assert_eq!(back["items"], json!([{"sessionId":"s0","title":"Title 0"}]));
    assert_eq!(back["previousCursor"], Value::Null);
    assert!(back["nextCursor"].is_string());
    // Replaying an earlier previousCursor fails closed after replacing page edges.
    assert_eq!(
        workspace(&dir, &a, &desktop, back_req).await,
        Err(Error::Stale)
    );
    assert_eq!(
        workspace(
            &dir,
            &a,
            &desktop,
            json!({
                "op":"sessions", "workspaceId":"a", "scopeId":first["scopeId"],
                "after":back["nextCursor"], "before":back["nextCursor"]
            })
        )
        .await,
        Err(Error::InvalidRequest)
    );
    let again = workspace(&dir, &a, &desktop, open.clone()).await.unwrap();
    assert_eq!(first["scopeId"], again["scopeId"]);
    assert_eq!(again["previousCursor"], Value::Null);
    let tail = workspace(
        &dir,
        &a,
        &desktop,
        json!({
            "op":"sessions","workspaceId":"a","scopeId":again["scopeId"],"after":again["nextCursor"]
        }),
    )
    .await
    .unwrap();
    let refreshed = workspace(
        &dir,
        &a,
        &desktop,
        json!({
            "op":"sessions","workspaceId":"a","scopeId":again["scopeId"],"limit":1
        }),
    )
    .await
    .unwrap();
    assert_eq!(workspace(&dir, &a, &desktop, json!({
        "op":"sessions","workspaceId":"a","scopeId":again["scopeId"],"before":tail["previousCursor"]
    })).await, Err(Error::Stale));
    desktop.visibility.store(1, Ordering::SeqCst);
    let obsolete = json!({
        "op":"sessions","workspaceId":"a","scopeId":again["scopeId"],"after":refreshed["nextCursor"]
    });
    assert_eq!(
        workspace(&dir, &a, &desktop, obsolete).await,
        Err(Error::Stale)
    );
    *source.role.lock() = Admission::NoRole;
    let read = json!({"op":"sessions","workspaceId":"a","scopeId":first["scopeId"]});
    assert_eq!(
        workspace(&dir, &a, &desktop, read).await,
        Err(Error::Unauthorized)
    );
    desktop.released.notified().await;
    assert!(!a.selection.is_open("a"));
    *source.role.lock() = Admission::Owner;
    assert_eq!(workspace(&dir, &a, &desktop, json!({
        "op":"sessions","workspaceId":"a","scopeId":first["scopeId"],"before":tail["previousCursor"]
    })).await, Err(Error::Stale));
    let reopened = workspace(&dir, &a, &desktop, open).await.unwrap();
    let active = workspace(&dir, &a, &desktop, json!({
        "op":"sessions","workspaceId":"a","scopeId":reopened["scopeId"],"after":reopened["nextCursor"]
    })).await.unwrap();
    call(&dir, &a, json!({"op":"list","refresh":true}))
        .await
        .unwrap();
    assert!(!a.selection.is_open("a"));
    assert_eq!(workspace(&dir, &a, &desktop, json!({
        "op":"sessions","workspaceId":"a","scopeId":reopened["scopeId"],"before":active["previousCursor"]
    })).await, Err(Error::Stale));
}

#[tokio::test]
async fn workspace_list_supports_bounded_previous_and_next_cursors_only_for_active_page() {
    let (dir, source, clock) = fixture();
    let a = Window::default();
    let b = Window::default();
    let p1 = call(&dir, &a, json!({"op":"list","limit":1}))
        .await
        .unwrap();
    assert_eq!(p1["items"][0]["workspaceId"], "a");
    assert_eq!(p1["previousCursor"], Value::Null);
    assert!(p1["nextCursor"].is_string());

    let p2 = call(
        &dir,
        &a,
        json!({"op":"list","after":p1["nextCursor"],"limit":1}),
    )
    .await
    .unwrap();
    assert_eq!(p2["items"][0]["workspaceId"], "b");
    assert!(p2["previousCursor"].is_string());
    assert!(p2["nextCursor"].is_string());

    let p3 = call(
        &dir,
        &a,
        json!({"op":"list","after":p2["nextCursor"],"limit":1}),
    )
    .await
    .unwrap();
    assert_eq!(p3["items"][0]["workspaceId"], "c");
    assert!(p3["previousCursor"].is_string());
    assert_eq!(p3["nextCursor"], Value::Null);

    let prefix = call(
        &dir,
        &a,
        json!({"op":"list","before":p3["previousCursor"],"limit":2}),
    )
    .await
    .unwrap();
    assert_eq!(prefix["items"][0]["workspaceId"], "a");
    assert_eq!(prefix["items"][1]["workspaceId"], "b");
    assert_eq!(prefix["previousCursor"], Value::Null);
    let p3 = call(
        &dir,
        &a,
        json!({"op":"list","after":prefix["nextCursor"],"limit":1}),
    )
    .await
    .unwrap();

    // Reject simultaneous after+before, before+refresh, and stale/cross-window cursors.
    assert_eq!(
        call(
            &dir,
            &a,
            json!({"op":"list","after":p3["previousCursor"],"before":p3["previousCursor"]})
        )
        .await,
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        call(
            &dir,
            &a,
            json!({"op":"list","before":p3["previousCursor"],"refresh":true})
        )
        .await,
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        call(
            &dir,
            &b,
            json!({"op":"list","before":p3["previousCursor"],"limit":1})
        )
        .await,
        Err(Error::Stale)
    );
    assert_eq!(
        call(
            &dir,
            &a,
            json!({"op":"list","before":p2["previousCursor"],"limit":1})
        )
        .await,
        Err(Error::Stale)
    );

    // Walk back page by page to the beginning.
    let back2 = call(
        &dir,
        &a,
        json!({"op":"list","before":p3["previousCursor"],"limit":1}),
    )
    .await
    .unwrap();
    assert_eq!(back2["items"][0]["workspaceId"], "b");
    assert!(back2["previousCursor"].is_string());
    assert!(back2["nextCursor"].is_string());
    assert_eq!(
        call(
            &dir,
            &a,
            json!({"op":"list","before":p3["previousCursor"],"limit":1})
        )
        .await,
        Err(Error::Stale)
    );
    let back1 = call(
        &dir,
        &a,
        json!({"op":"list","before":back2["previousCursor"],"limit":1}),
    )
    .await
    .unwrap();
    assert_eq!(back1["items"][0]["workspaceId"], "a");
    assert_eq!(back1["previousCursor"], Value::Null);
    assert!(back1["nextCursor"].is_string());

    // Refresh within TTL, TTL expiry, and logout/re-login retire active cursors.
    let next = call(
        &dir,
        &a,
        json!({"op":"list","after":back1["nextCursor"],"limit":1}),
    )
    .await
    .unwrap();
    let refreshed = call(&dir, &a, json!({"op":"list","refresh":true,"limit":1}))
        .await
        .unwrap();
    assert_eq!(
        call(
            &dir,
            &a,
            json!({"op":"list","before":next["previousCursor"],"limit":1})
        )
        .await,
        Err(Error::Stale)
    );
    assert_eq!(
        call(
            &dir,
            &a,
            json!({"op":"list","after":next["nextCursor"],"limit":1})
        )
        .await,
        Err(Error::Stale)
    );
    let next = call(
        &dir,
        &a,
        json!({"op":"list","after":refreshed["nextCursor"],"limit":1}),
    )
    .await
    .unwrap();
    clock.advance_ms(FRESH_MS);
    assert_eq!(
        call(
            &dir,
            &a,
            json!({"op":"list","before":next["previousCursor"],"limit":1})
        )
        .await,
        Err(Error::Stale)
    );
    let fresh = call(&dir, &a, json!({"op":"list","refresh":true,"limit":1}))
        .await
        .unwrap();
    let mid = call(
        &dir,
        &a,
        json!({"op":"list","after":fresh["nextCursor"],"limit":1}),
    )
    .await
    .unwrap();
    *source.login.lock() = None;
    assert_eq!(
        call(
            &dir,
            &a,
            json!({"op":"list","before":mid["previousCursor"],"limit":1})
        )
        .await,
        Err(Error::Unauthorized)
    );
    *source.login.lock() = Some(("alice", "private-credential"));
    assert_eq!(
        call(
            &dir,
            &a,
            json!({"op":"list","before":mid["previousCursor"],"limit":1})
        )
        .await,
        Err(Error::Stale)
    );
}

#[tokio::test]
async fn idle_sessions_watch_rechecks_owner_and_does_not_reissue_stale_cursors() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    call(&dir, &window, json!({"op":"list"})).await.unwrap();
    let first = workspace(
        &dir,
        &window,
        &desktop,
        json!({"op":"open","workspaceId":"a","limit":1}),
    )
    .await
    .unwrap();
    let wait = json!({"op":"sessionsWait","workspaceId":"a","scopeId":first["scopeId"]});
    let mut forged = wait.clone();
    forged["revision"] = json!(10);
    assert_eq!(
        workspace(&dir, &window, &desktop, forged).await,
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        workspace(&dir, &Window::default(), &desktop, wait.clone()).await,
        Err(Error::Closed)
    );
    assert_eq!(
        workspace(&dir, &window, &desktop, wait.clone()).await,
        Ok(json!({"changed":false}))
    );
    desktop.visibility.store(1, Ordering::SeqCst);
    assert_eq!(
        workspace(&dir, &window, &desktop, wait.clone()).await,
        Ok(json!({"changed":true}))
    );
    // A hidden list can discard the first result while the user opens a
    // conversation, then re-arm on close. Do not lose its creation receipt.
    assert_eq!(
        workspace(&dir, &window, &desktop, wait.clone()).await,
        Ok(json!({"changed":true}))
    );
    let mut page = json!({"op":"sessions","workspaceId":"a","scopeId":first["scopeId"],"after":first["nextCursor"]});
    assert_eq!(
        workspace(&dir, &window, &desktop, page.clone()).await,
        Err(Error::Stale)
    );
    page["after"] = Value::Null;
    workspace(&dir, &window, &desktop, page).await.unwrap();
    *source.role.lock() = Admission::Member;
    assert_eq!(
        workspace(&dir, &window, &desktop, wait).await,
        Err(Error::Unauthorized)
    );
}

#[tokio::test]
async fn idle_sessions_watch_does_not_outlive_its_scope_or_cancel_a_new_one() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let (window, desktop) = (Window::default(), Desktop::default());
    let first = select_history(&dir, &window, &desktop).await;
    let wait = json!({"op":"sessionsWait","workspaceId":"a","scopeId":first["scopeId"]});
    let mut release = desktop.page.suspend();
    let pending = workspace(&dir, &window, &desktop, wait.clone());
    let close = async {
        desktop.page.entered.notified().await;
        assert_eq!(
            workspace(&dir, &window, &desktop, wait.clone()).await,
            Err(Error::Busy)
        );
        workspace(
            &dir,
            &window,
            &desktop,
            json!({"op":"close","scopeId":first["scopeId"]}),
        )
        .await
        .unwrap();
        release.closed().await;
    };
    let (result, ()) = tokio::join!(pending, close);
    assert_eq!(result, Err(Error::Closed));
    let fresh = workspace(
        &dir,
        &window,
        &desktop,
        json!({"op":"open","workspaceId":"a"}),
    )
    .await
    .unwrap();
    assert_ne!(first["scopeId"], fresh["scopeId"]);
    assert_eq!(
        workspace(&dir, &window, &desktop, wait).await,
        Err(Error::Stale)
    );
    assert!(window.selection.is_open("a"));
}

#[tokio::test]
async fn session_page_waits_for_overlapping_owner_check_and_rejects_lost_ownership() {
    for owner in [true, false] {
        let (dir, source, _) = fixture();
        *source.role.lock() = Admission::Owner;
        let (window, desktop) = (Window::default(), Desktop::default());
        call(&dir, &window, json!({"op":"list"})).await.unwrap();
        let first = workspace(
            &dir,
            &window,
            &desktop,
            json!({"op":"open","workspaceId":"a","limit":1}),
        )
        .await
        .unwrap();
        let release_page = desktop.page.suspend();
        let mut page = Box::pin(workspace(
            &dir,
            &window,
            &desktop,
            json!({
                "op":"sessions","workspaceId":"a","scopeId":first["scopeId"],"after":first["nextCursor"]
            }),
        ));
        tokio::select! {
            result = &mut page => panic!("page bypassed its read barrier: {result:?}"),
            () = desktop.page.entered.notified() => {}
        }
        let release_owner = source.check_gate.suspend();
        call(&dir, &window, json!({"op":"reconnect","workspaceId":"a"}))
            .await
            .unwrap();
        source.check_gate.entered.notified().await;
        release_page.send(()).unwrap();
        tokio::select! {
            biased;
            result = &mut page => panic!("page completed during an unresolved check: {result:?}"),
            () = std::future::ready(()) => {}
        }
        if !owner {
            *source.role.lock() = Admission::Member;
        }
        release_owner.send(()).unwrap();
        if owner {
            let reply = page.await.unwrap();
            assert_eq!(reply["scopeId"], first["scopeId"]);
            assert_eq!(reply["items"][0]["sessionId"], "s1");
        } else {
            assert!(matches!(page.await, Err(Error::Closed | Error::Stale)));
        }
        assert_eq!(window.selection.is_open("a"), owner);
    }
}

#[tokio::test]
async fn close_during_a_page_releases_the_reader_even_without_a_host() {
    let (dir, source, _) = fixture();
    let a = Window::default();
    let desktop = Desktop::default();
    *source.role.lock() = Admission::Owner;
    call(&dir, &a, json!({"op":"list"})).await.unwrap();
    let first = workspace(&dir, &a, &desktop, json!({"op":"open","workspaceId":"a"}))
        .await
        .unwrap();
    let mut release = desktop.page.suspend();
    let read = workspace(
        &dir,
        &a,
        &desktop,
        json!({
            "op":"sessions","workspaceId":"a","scopeId":first["scopeId"]
        }),
    );
    let close = async {
        desktop.page.entered.notified().await;
        *source.login.lock() = None;
        let result = workspace(
            &dir,
            &a,
            &desktop,
            json!({"op":"close","scopeId":first["scopeId"]}),
        )
        .await;
        assert_eq!(result, Ok(json!({"closed":true})));
        release.closed().await;
    };
    let (result, ()) = tokio::join!(read, close);
    assert_eq!(result, Err(Error::Closed));
    desktop.released.notified().await;
    assert!(!a.selection.is_open("a"));
}

#[tokio::test]
async fn account_change_during_open_discards_the_projection() {
    let (dir, source, _) = fixture();
    let a = Window::default();
    let desktop = Desktop::default();
    *source.role.lock() = Admission::Owner;
    call(&dir, &a, json!({"op":"list"})).await.unwrap();
    let release = desktop.page.suspend();
    let read = workspace(&dir, &a, &desktop, json!({"op":"open","workspaceId":"a"}));
    let switch = async {
        desktop.page.entered.notified().await;
        *source.login.lock() = Some(("bob", "new-session"));
        release.send(()).unwrap();
    };
    let (result, ()) = tokio::join!(read, switch);
    assert_eq!(result, Err(Error::Stale));
    desktop.released.notified().await;
    assert!(!a.selection.is_open("a"));
}

#[tokio::test]
async fn host_preemption_releases_idle_windows_before_the_next_read() {
    let (dir, source, _) = fixture();
    let preempted = CancellationToken::new();
    dir.bind_host(1, &preempted);
    *source.role.lock() = Admission::Owner;
    let desktop = Desktop::default();
    let window = Window::default();
    call(&dir, &window, json!({"op":"list"})).await.unwrap();
    workspace(
        &dir,
        &window,
        &desktop,
        json!({"op":"open","workspaceId":"a"}),
    )
    .await
    .unwrap();
    preempted.cancel();
    desktop.released.notified().await;
    assert!(!window.selection.is_open("a"));
    assert_eq!(
        call(&dir, &window, json!({"op":"list"})).await,
        Err(Error::Stale)
    );
}

#[tokio::test]
async fn scope_and_watch_ids_are_monotonic_connection_local_and_isolated_at_wire_boundary() {
    let (dir, source, _) = fixture();
    *source.role.lock() = Admission::Owner;
    let desktop = Desktop::default();
    let conn_a = Window::default();
    let conn_b = Window::default();
    call(&dir, &conn_a, json!({"op":"list"})).await.unwrap();
    call(&dir, &conn_b, json!({"op":"list"})).await.unwrap();

    // Connection A allocates internal ScopeId(1), WatchId(1), WatchId(2) behind opaque wire tokens.
    let open_a1 = workspace(
        &dir,
        &conn_a,
        &desktop,
        json!({"op":"open","workspaceId":"a","limit":1}),
    )
    .await
    .unwrap();
    let scope_a1_wire = open_a1["scopeId"].as_str().unwrap().to_owned();
    let scope_a1 = conn_a.selection.active_scope().unwrap();
    assert_eq!(scope_a1.scope_id, lody_app_protocol::next::ScopeId(1));
    assert_eq!(
        scope_a1.resolve_scope(&scope_a1_wire),
        Ok(scope_a1.scope_id)
    );

    let tail_a = json!({"op":"history","workspaceId":"a","scopeId":scope_a1_wire,"sessionId":"s0","limit":1});
    let h1 = history(&dir, &conn_a, tail_a.clone()).await.unwrap();
    let h1_wire = h1["historyId"].as_str().unwrap().to_owned();
    assert_eq!(
        scope_a1.history.resolve_watch(&h1_wire),
        Ok(lody_app_protocol::next::WatchId(1))
    );
    let h2 = history(&dir, &conn_a, tail_a.clone()).await.unwrap();
    let h2_wire = h2["historyId"].as_str().unwrap().to_owned();
    assert_eq!(
        scope_a1.history.resolve_watch(&h2_wire),
        Ok(lody_app_protocol::next::WatchId(2))
    );
    assert_eq!(scope_a1.history.resolve_watch(&h1_wire), Err(Error::Stale));

    // Connection B has an independent monotonic sequence starting at ScopeId(1) / WatchId(1),
    // yet its wire token stays distinct from connection A's so cross-window replay fails Stale.
    let open_b1 = workspace(
        &dir,
        &conn_b,
        &desktop,
        json!({"op":"open","workspaceId":"a","limit":1}),
    )
    .await
    .unwrap();
    let scope_b1_wire = open_b1["scopeId"].as_str().unwrap().to_owned();
    let scope_b1 = conn_b.selection.active_scope().unwrap();
    assert_eq!(scope_b1.scope_id, lody_app_protocol::next::ScopeId(1));
    assert_ne!(scope_a1_wire, scope_b1_wire);
    assert_eq!(
        history(&dir, &conn_b, tail_a.clone()).await,
        Err(Error::Stale)
    );
    let hb1 = history(
        &dir,
        &conn_b,
        json!({"op":"history","workspaceId":"a","scopeId":scope_b1_wire,"sessionId":"s0","limit":1}),
    )
    .await
    .unwrap();
    let hb1_wire = hb1["historyId"].as_str().unwrap().to_owned();
    assert_eq!(
        scope_b1.history.resolve_watch(&hb1_wire),
        Ok(lody_app_protocol::next::WatchId(1))
    );
    assert_ne!(hb1_wire, h1_wire);

    // Close and reopen on connection A never resets or reuses ScopeId or WatchId.
    workspace(
        &dir,
        &conn_a,
        &desktop,
        json!({"op":"close","scopeId":scope_a1_wire}),
    )
    .await
    .unwrap();
    let open_a2 = workspace(
        &dir,
        &conn_a,
        &desktop,
        json!({"op":"open","workspaceId":"a","limit":1}),
    )
    .await
    .unwrap();
    let scope_a2_wire = open_a2["scopeId"].as_str().unwrap().to_owned();
    let scope_a2 = conn_a.selection.active_scope().unwrap();
    assert_eq!(scope_a2.scope_id, lody_app_protocol::next::ScopeId(2));
    let h3 = history(
        &dir,
        &conn_a,
        json!({"op":"history","workspaceId":"a","scopeId":scope_a2_wire,"sessionId":"s0","limit":1}),
    )
    .await
    .unwrap();
    let h3_wire = h3["historyId"].as_str().unwrap().to_owned();
    assert_eq!(
        scope_a2.history.resolve_watch(&h3_wire),
        Ok(lody_app_protocol::next::WatchId(3))
    );

    // Stale wire tokens from the closed scope and earlier watch are rejected.
    assert_eq!(history(&dir, &conn_a, tail_a).await, Err(Error::Stale));
    assert_eq!(
        history(
            &dir,
            &conn_a,
            json!({"op":"historyClose","scopeId":scope_a2_wire,"historyId":h2_wire})
        )
        .await,
        Err(Error::Stale)
    );

    // Exhausted IdSeq fails closed instead of wrapping to 0.
    let seq = IdSeq(Mutex::new(u32::MAX));
    assert_eq!(seq.next(), Err(Error::Busy));
}

#[test]
fn offset_edges_reuses_shared_cursors_with_direction_and_query_scoping() {
    use lody_app_protocol::next::WorkspaceId as NextWorkspaceId;
    let q_a = Arc::new(Query::WorkspaceCatalog {
        workspace_id: NextWorkspaceId("ws-a".into()),
    });
    let q_b = Arc::new(Query::WorkspaceCatalog {
        workspace_id: NextWorkspaceId("ws-b".into()),
    });
    let mut edges = OffsetEdges::default();
    let (prev, next) = edges.issue(Arc::clone(&q_a), 42, Some(10), Some(20));
    let (prev, next) = (prev.unwrap(), next.unwrap());

    // Wrong query and wrong direction both fail closed as Stale.
    assert_eq!(
        edges.resolve(&q_b, Some(42), Some(next.clone()), None, 5),
        Err(Error::Stale)
    );
    assert_eq!(
        edges.resolve(&q_a, Some(42), Some(prev.clone()), None, 5),
        Err(Error::Stale)
    );
    assert_eq!(
        edges.resolve(&q_a, Some(42), None, Some(next.clone()), 5),
        Err(Error::Stale)
    );
    assert_eq!(
        edges.resolve(&q_a, Some(99), Some(next.clone()), None, 5),
        Err(Error::Stale)
    );
    assert_eq!(
        edges.resolve(&q_a, Some(42), Some(next.clone()), None, 5),
        Ok((Some(42), 20, 5, false))
    );
    assert_eq!(
        edges.resolve(&q_a, Some(42), None, Some(prev.clone()), 4),
        Ok((Some(42), 6, 4, true))
    );

    // Re-issuing replaces the active page edges immediately.
    let (_p2, _n2) = edges.issue(Arc::clone(&q_a), 43, None, Some(5));
    assert_eq!(
        edges.resolve(&q_a, Some(42), Some(next), None, 5),
        Err(Error::Stale)
    );
    assert_eq!(
        edges.resolve(&q_a, Some(42), None, Some(prev), 4),
        Err(Error::Stale)
    );
}

#[test]
fn history_projection_enforces_cursors_direction_and_scope_isolation() {
    use crate::next::source::cloud_projection::HistoryProjection;
    use lody_app_protocol::next::{
        Position, ScopeId, SessionId, WatchId, Window as Limits, WorkspaceId as NextWorkspaceId,
    };
    use lody_client::desktop_workspace::{NextPrimary, NextRoostPage};

    let stop = CancellationToken::new();
    let proj_a = HistoryProjection::new(
        ScopeId(7),
        WatchId(11),
        NextWorkspaceId("ws-a".into()),
        SessionId("s-1".into()),
        stop.clone(),
    );
    let proj_b = HistoryProjection::new(
        ScopeId(8),
        WatchId(12),
        NextWorkspaceId("ws-a".into()),
        SessionId("s-2".into()),
        stop.clone(),
    );

    let seek = proj_a
        .seek(Limits {
            at: Position::Tail,
            rows: 2,
            bytes: 4096,
        })
        .unwrap();
    let raw = NextRoostPage {
        continuation: Some(format!("{:032x}", 100u64)),
        scanned: 2,
        entries: vec![
            NextPrimary {
                key: format!("{:032x}", 102u64),
                entry: Some(
                    json!({"id":"m2","role":"user","items":[{"type":"text","text":"two"}]}),
                ),
            },
            NextPrimary {
                key: format!("{:032x}", 101u64),
                entry: Some(
                    json!({"id":"m1","role":"user","items":[{"type":"text","text":"one"}]}),
                ),
            },
        ],
        more: true,
        partial: true,
        revision: 5,
    };
    let page = proj_a.page(seek, raw).unwrap();
    let before = page.info.before.unwrap();

    // Valid Before cursor works on owning projection; wrong direction and cross-session fail Stale.
    assert!(
        proj_a
            .check_position(&Position::Before(before.clone()))
            .is_ok()
    );
    assert_eq!(
        proj_a.check_position(&Position::After(before.clone())),
        Err(Error::Stale)
    );
    assert_eq!(
        proj_b.check_position(&Position::Before(before)),
        Err(Error::Stale)
    );

    // Revoking the stop token fails closed on further seeks.
    stop.cancel();
    let seek_after_cancel = proj_a
        .seek(Limits {
            at: Position::Tail,
            rows: 1,
            bytes: 1024,
        })
        .unwrap();
    assert_eq!(
        proj_a.page(
            seek_after_cancel,
            NextRoostPage {
                continuation: None,
                scanned: 0,
                entries: vec![],
                more: false,
                partial: false,
                revision: 5,
            }
        ),
        Err(Error::Unauthorized)
    );
}
