//! Member management on the desktop actions, against an in-memory member relay that follows
//! `parity-e2e/mobile-selfhost-server.mts`.

use super::*;
use crate::e2ee_runtime::ops::{decode_v2_member_key_package, derive_invite_safety_number};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;

#[derive(Default)]
pub(super) struct MemberRelay {
    pub(super) genesis_records: BTreeMap<String, String>,
    /// token -> (workspace, offer, revoked)
    invitations: BTreeMap<String, (String, Value, bool)>,
    requests: Vec<Value>,
    after_submit: Option<Box<dyn FnOnce() + Send>>,
    failing_mailbox_puts: u32,
    cancel_pending_retires: u32,
    /// Keeps the next signed admission and answers as if the network had failed.
    pub(super) withhold_next_admission: bool,
    member_limit_reached: bool,
    /// Holds the next admission append until released: `(entered, release)`.
    pub(super) admission_gate: Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
    pub(super) machines: machine_tests::MachineRelay,
}

fn relay_missing(code: &str) -> PortError {
    PortError::new(PortErrorKind::NotFound, code.to_string())
}

fn without_signature(offer: &Value) -> Value {
    let mut offer = offer.clone();
    if let Some(obj) = offer.as_object_mut() {
        drop(obj.remove("signature"));
    }
    offer
}

impl MemberRelay {
    pub(super) fn take_mailbox_fault(&mut self) -> PortResult<()> {
        if self.failing_mailbox_puts == 0 {
            return Ok(());
        }
        self.failing_mailbox_puts -= 1;
        Err(PortError::new(PortErrorKind::Unavailable, "network down"))
    }

    pub(super) fn commit_admission(&mut self, evidence_hex: &str) {
        for request in &mut self.requests {
            if request["keyPackageHex"]
                .as_str()
                .is_some_and(|pkg| pkg.contains(evidence_hex))
            {
                request["state"] = json!("committed");
            }
        }
    }

    fn request(&mut self, workspace_id: &str, request_id: &str) -> PortResult<&mut Value> {
        self.requests
            .iter_mut()
            .find(|r| r["workspaceId"] == workspace_id && r["requestId"] == request_id)
            .ok_or_else(|| relay_missing("e2ee_member_request_missing"))
    }

    pub(super) fn call(&mut self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        match endpoint {
            E2eeConvexEndpoint::E2eeMembersCreateInvitation {
                workspace_id,
                offer,
                ..
            } => {
                let token = offer["token"].as_str().unwrap().to_string();
                self.invitations
                    .insert(token, (workspace_id, offer.clone(), false));
                Ok(json!({ "offer": offer }))
            }
            E2eeConvexEndpoint::E2eeMembersPreview { token, .. } => {
                match self.invitations.get(&token) {
                    Some((ws, offer, false)) => Ok(json!({
                        "status": "available",
                        "offer": without_signature(offer),
                        "genesisRecordHex": self.genesis_records[ws],
                    })),
                    _ => Ok(json!({ "status": "unavailable" })),
                }
            }
            E2eeConvexEndpoint::E2eeMembersSubmit {
                token,
                key_package_hex,
                request_mac,
                ..
            } => {
                let Some((ws, offer, false)) = self.invitations.get(&token) else {
                    return Err(relay_missing("e2ee_invitation_unavailable"));
                };
                let fields = decode_v2_member_key_package(&key_package_hex)?.fields;
                let request_id = hex::encode(fields.request_id);
                let account_id =
                    crate::e2ee_runtime::account_id_from_ledger_user_id(&fields.user_id).unwrap();
                if let Some(existing) = self
                    .requests
                    .iter()
                    .find(|r| r["requestId"] == request_id.as_str())
                {
                    return Ok(existing.clone());
                }
                let mut request = json!({
                    "id": format!("mreq-{request_id}"),
                    "workspaceId": ws,
                    "accountId": account_id,
                    "keyPackageHex": key_package_hex,
                    "requestId": request_id,
                    "source": offer["mode"],
                    "state": "pending",
                    "expiresAt": offer["expiresAt"],
                    "offer": offer,
                });
                if let Some(mac) = request_mac {
                    request["requestMac"] = json!(mac);
                }
                self.requests.push(request.clone());
                if let Some(after_submit) = self.after_submit.take() {
                    after_submit();
                }
                Ok(request)
            }
            E2eeConvexEndpoint::E2eeMembersRetire {
                token,
                key_package_hex,
                cancel_pending,
                ..
            } => {
                self.cancel_pending_retires += u32::from(cancel_pending);
                let Some(found) = self.requests.iter_mut().find(|r| {
                    r["offer"]["token"].as_str() == token.as_deref()
                        && r["keyPackageHex"].as_str() == key_package_hex.as_deref()
                }) else {
                    return Ok(json!({ "state": "cancelled" }));
                };
                if found["state"] == "pending" {
                    found["state"] = json!("cancelled");
                }
                Ok(json!({ "state": found["state"] }))
            }
            E2eeConvexEndpoint::E2eeMembersPending { workspace_id, .. } => {
                let invitations: Vec<Value> = self
                    .invitations
                    .values()
                    .filter(|(ws, _, revoked)| *ws == workspace_id && !revoked)
                    .map(|(_, offer, _)| without_signature(offer))
                    .collect();
                let items: Vec<Value> = self
                    .requests
                    .iter()
                    .filter(|r| r["workspaceId"] == workspace_id && r["state"] == "pending")
                    .cloned()
                    .map(|mut item| {
                        item["memberLimitReached"] = json!(self.member_limit_reached);
                        item
                    })
                    .collect();
                Ok(json!({
                    "invitations": invitations,
                    "items": items,
                    "hasMore": false,
                    "seatPreview": { "status": "not_billed", "reason": "free" },
                }))
            }
            E2eeConvexEndpoint::E2eeMembersRead {
                workspace_id,
                request_id,
                ..
            }
            | E2eeConvexEndpoint::E2eeMembersClaim {
                workspace_id,
                request_id,
            } => Ok(self.request(&workspace_id, &request_id)?.clone()),
            E2eeConvexEndpoint::E2eeMembersReject {
                workspace_id,
                request_id,
                ..
            } => {
                self.request(&workspace_id, &request_id)?["state"] = json!("rejected");
                Ok(json!({ "state": "rejected" }))
            }
            E2eeConvexEndpoint::E2eeMembersRevoke { token, .. } => {
                if let Some(invitation) = self.invitations.get_mut(&token) {
                    invitation.2 = true;
                }
                Ok(json!({ "revoked": true }))
            }
            other => self.machines.call(other),
        }
    }
}

const OWNER: &str = "0123456789abcdefghjkmnpqrstvwxyz";
const BOB: &str = "1123456789abcdefghjkmnpqrstvwxyz";
const CAROL: &str = "2123456789abcdefghjkmnpqrstvwxyz";
const DAVE: &str = "3123456789abcdefghjkmnpqrstvwxyz";

struct Person {
    engine: Arc<LoroE2eeRuntimeEngine>,
    kek: Arc<TestKekPort>,
    backend: Arc<TestControlBackend>,
    account: &'static str,
    dir: PathBuf,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Person {
    fn drop(&mut self) {
        self.task.abort();
        drop(std::fs::remove_dir_all(&self.dir));
    }
}

struct Team {
    cloud: Arc<SharedPairingCloud>,
    clock: Arc<VirtualClock>,
    ws: WorkspaceId,
    owner: Person,
}

impl Team {
    async fn new() -> Self {
        let cloud = Arc::new(SharedPairingCloud::default());
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let ws = WorkspaceId("ws-members".to_string());
        let owner = person(OWNER, &cloud, &clock);
        create_encrypted_workspace_on_device(
            &owner.engine,
            &cloud,
            OWNER,
            &ws,
            "req_members_create_000001",
        )
        .await;
        Self {
            cloud,
            clock,
            ws,
            owner,
        }
    }

    fn person(&self, account: &'static str) -> Person {
        person(account, &self.cloud, &self.clock)
    }

    async fn run(&self, who: &Person, action: &str, payload: Value) -> PortResult<Value> {
        exec_json(&who.engine, &self.ws, action, payload).await
    }

    async fn ok(&self, who: &Person, action: &str, payload: Value) -> Value {
        self.run(who, action, payload)
            .await
            .unwrap_or_else(|err| panic!("{action}: {err}"))
    }

    async fn invite(&self) -> Value {
        self.ok(
            &self.owner,
            "desktop_create_member_invitation",
            json!({ "mode": "link" }),
        )
        .await
    }

    /// Invites and has `who` submit the join request; returns the request id.
    async fn request_join(&self, who: &Person) -> String {
        let offer = self.invite().await;
        let request = self
            .ok(
                who,
                "desktop_prepare_member_join",
                json!({ "offer": offer, "linkSecret": "AAAAAAAAAAAAAAAAAAAAAA" }),
            )
            .await;
        assert_eq!(request["state"], "pending");
        request["requestId"].as_str().unwrap().to_string()
    }

    /// The key package the owner reviews for `request_id` in the pending list.
    async fn listed_package(&self, request_id: &str) -> String {
        let listed = self
            .ok(&self.owner, "desktop_member_join_requests", json!({}))
            .await;
        listed["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["requestId"] == request_id)
            .and_then(|item| item["keyPackageHex"].as_str())
            .unwrap()
            .to_string()
    }

    async fn approve(&self, request_id: &str, key_package_hex: &str) -> Value {
        self.ok(
            &self.owner,
            "desktop_approve_member_join",
            json!({ "requestId": request_id, "mode": "explicit", "keyPackageHex": key_package_hex }),
        )
        .await
    }

    /// Full join; returns the membership id.
    async fn join(&self, who: &Person) -> String {
        let id = self.request_join(who).await;
        self.approve(&id, &self.listed_package(&id).await).await;
        let claim = self
            .ok(who, "desktop_claim_member_join", json!({ "requestId": id }))
            .await;
        assert_eq!(claim["ready"], true);
        self.open(who).await;
        id
    }

    async fn open(&self, who: &Person) -> Value {
        self.ok(
            who,
            "desktop_open",
            json!({ "expectedAccountId": who.account }),
        )
        .await
    }

    async fn role(&self, who: &Person) -> String {
        let status = self.ok(who, "desktop_refresh", json!({})).await;
        status["memberRole"].as_str().unwrap().to_string()
    }

    async fn seal(&self, who: &Person, text: &str) -> Value {
        self.ok(
            who,
            "desktop_seal",
            json!({
                "epoch": 0,
                "room": { "kind": "meta" },
                "context": content_context(),
                "plaintextB64": BASE64_STANDARD.encode(text),
                "additionalDataB64": BASE64_STANDARD.encode(b"aad"),
            }),
        )
        .await
    }

    async fn read(&self, who: &Person, sealed: &Value) -> PortResult<String> {
        let opened = self
            .run(
                who,
                "desktop_open_content",
                json!({
                    "room": { "kind": "meta" },
                    "context": content_context(),
                    "headerB64": sealed["headerB64"],
                    "sealedB64": sealed["sealedB64"],
                    "additionalDataB64": BASE64_STANDARD.encode(b"aad"),
                }),
            )
            .await?;
        let bytes = BASE64_STANDARD
            .decode(opened["plaintextB64"].as_str().unwrap())
            .unwrap();
        Ok(String::from_utf8(bytes).unwrap())
    }
}

fn content_context() -> Value {
    json!({
        "protocol": "loro-streams-crdt-payload-protection",
        "version": 2,
        "kind": "update_batch",
    })
}

fn person(
    account: &'static str,
    cloud: &Arc<SharedPairingCloud>,
    clock: &Arc<VirtualClock>,
) -> Person {
    let dir = make_temp_dir("member");
    let kek = Arc::new(TestKekPort::default());
    let (engine, backend, task) = build_device_engine_at(
        &dir,
        Arc::clone(&kek),
        account,
        Arc::clone(cloud),
        Arc::clone(clock),
    );
    Person {
        engine,
        kek,
        backend,
        account,
        dir,
        task,
    }
}

#[tokio::test]
async fn desktop_member_invite_join_approve_and_new_member_decrypts() {
    let team = Team::new().await;
    let bob = team.person(BOB);

    let offer = team.invite().await;
    assert_eq!(offer["mode"], "link");
    assert_eq!(offer["workspaceId"], team.ws.0.as_str());

    let request = team
        .ok(
            &bob,
            "desktop_prepare_member_join",
            json!({ "offer": offer, "linkSecret": "AAAAAAAAAAAAAAAAAAAAAA" }),
        )
        .await;
    let id = request["requestId"].as_str().unwrap().to_string();
    assert_eq!(request["accountId"], BOB);
    assert_eq!(request["workspaceId"], team.ws.0);
    assert_eq!(request["state"], "pending");
    assert_eq!(request.as_object().unwrap().len(), 4);
    let pending = team
        .ok(&bob, "desktop_pending_member_join", json!({}))
        .await;
    assert_eq!(pending["requestId"], id.as_str());

    let listed = team
        .ok(&team.owner, "desktop_member_join_requests", json!({}))
        .await;
    assert_eq!(listed["items"][0]["requestId"], id.as_str());
    assert_eq!(listed["items"][0]["accountId"], BOB);
    assert_eq!(listed["items"][0]["requestMac"].as_str().unwrap().len(), 64);
    let package = listed["items"][0]["keyPackageHex"].as_str().unwrap();
    // Both people compare this number before the owner allows the request.
    assert_eq!(
        pending["safetyNumber"],
        derive_invite_safety_number(package).as_str()
    );

    // A package other than the reviewed one is refused before anything is recorded.
    let carol = team.person(CAROL);
    let carol_id = team.request_join(&carol).await;
    let other = team.listed_package(&carol_id).await;
    let Err(error) = team
        .run(
            &team.owner,
            "desktop_approve_member_join",
            json!({ "requestId": id, "mode": "explicit", "keyPackageHex": other }),
        )
        .await
    else {
        panic!("approving another package must be refused");
    };
    assert_eq!(error.message, "e2ee_conflict");
    let deliveries = team
        .ok(&team.owner, "desktop_member_key_deliveries", json!({}))
        .await;
    assert_eq!(deliveries["items"], json!([]));
    assert_eq!(
        team.ok(&team.owner, "desktop_member_join_requests", json!({}))
            .await["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    let waiting = team
        .ok(
            &bob,
            "desktop_claim_member_join",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(waiting, json!({ "ready": false, "state": "pending" }));

    let approved = team.approve(&id, package).await;
    assert_eq!(
        approved,
        json!({ "admitted": true, "keyPending": true, "keyDelivery": "delivered" })
    );
    // A repeated click reconciles with the ledger instead of signing a second admission.
    assert_eq!(team.approve(&id, package).await["admitted"], true);

    let ready = team
        .ok(
            &bob,
            "desktop_claim_member_join",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(ready, json!({ "ready": true, "state": "committed" }));
    assert_eq!(team.open(&bob).await["memberRole"], "member");

    let sealed = team.seal(&team.owner, "history before reply").await;
    assert_eq!(
        team.read(&bob, &sealed).await.unwrap(),
        "history before reply"
    );
    let reply = team.seal(&bob, "reply").await;
    assert_eq!(team.read(&team.owner, &reply).await.unwrap(), "reply");
}

/// The TypeScript clients show the same digits for the same package.
#[test]
fn member_join_safety_number_matches_the_shared_vector() {
    assert_eq!(
        derive_invite_safety_number(r#"{"version":2,"evidenceHex":"00"}"#),
        "94841 64122 34751 73346 90101 44082"
    );
}

#[tokio::test]
async fn desktop_member_prepare_keeps_the_signing_account_across_submit_and_retry() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let payload = json!({ "offer": team.invite().await, "accountId": CAROL });
    let backend = Arc::clone(&bob.backend);
    team.cloud.members.lock().after_submit = Some(Box::new(move || {
        *backend.account_id.lock() = Some(CAROL.to_string());
    }));
    let prepare = || team.run(&bob, "desktop_prepare_member_join", payload.clone());
    let Err(error) = prepare().await else {
        panic!("a switch during submission must refuse the receipt");
    };
    assert_eq!(error.message, "e2ee_account_mismatch");
    assert!(
        team.ok(&bob, "desktop_pending_member_join", json!({}))
            .await
            .is_null()
    );

    *bob.backend.account_id.lock() = Some(BOB.to_string());
    let original = team.cloud.members.lock().requests[0]["requestId"].clone();
    team.cloud.members.lock().requests[0]["accountId"] = json!(CAROL);
    assert!(prepare().await.is_err());
    team.cloud.members.lock().requests[0]["accountId"] = json!(BOB);
    let retry = prepare().await.unwrap();
    assert_eq!(retry["accountId"], BOB);
    assert_eq!(retry["requestId"], original);
    assert_eq!(retry["state"], "pending");
    let original = original.as_str().unwrap();
    team.approve(original, &team.listed_package(original).await)
        .await;
    let committed = prepare().await.unwrap();
    assert_eq!(committed["accountId"], BOB);
    assert_eq!(committed["requestId"], original);
    assert_eq!(committed["state"], "committed");
}

#[tokio::test]
async fn desktop_member_prepare_refuses_another_applicants_email_receipt() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let carol = team.person(CAROL);
    let offer = team
        .ok(
            &team.owner,
            "desktop_create_member_invitation",
            json!({ "mode": "email", "email": "bob@example.test" }),
        )
        .await;
    let prepare = "desktop_prepare_member_join";
    let payload = json!({ "offer": offer });
    let receipt = team.ok(&bob, prepare, payload.clone()).await;
    assert_eq!(receipt["accountId"], BOB);
    // The relay replays Bob's request for this email token, even to a different device.
    let Err(error) = team.run(&carol, prepare, payload).await else {
        panic!("the same request id cannot bind a different applicant");
    };
    assert_eq!(error.message, "e2ee_conflict");
    let pending = team
        .ok(&carol, "desktop_pending_member_join", json!({}))
        .await;
    assert_eq!(pending["requestId"], receipt["requestId"]);
    assert_eq!(pending["submitted"], false);
}

#[tokio::test]
async fn desktop_member_requests_end_by_reject_revoke_and_cancel() {
    let team = Team::new().await;

    let bob = team.person(BOB);
    let id = team.request_join(&bob).await;
    let rejected = team
        .ok(
            &team.owner,
            "desktop_reject_member_join",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(rejected, json!({ "state": "rejected" }));
    let claim = team
        .ok(
            &bob,
            "desktop_claim_member_join",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(claim, json!({ "ready": false, "state": "rejected" }));
    assert_eq!(
        team.ok(&bob, "desktop_pending_member_join", json!({}))
            .await,
        Value::Null
    );

    let offer = team.invite().await;
    let revoked = team
        .ok(
            &team.owner,
            "desktop_revoke_member_invitation",
            json!({ "token": offer["token"] }),
        )
        .await;
    assert_eq!(revoked, json!({ "revoked": true }));
    let carol = team.person(CAROL);
    let refused = team
        .run(
            &carol,
            "desktop_prepare_member_join",
            json!({ "offer": offer }),
        )
        .await
        .expect_err("a revoked invitation takes no request");
    assert!(refused.message.contains("unavailable"), "{refused}");

    let id = team.request_join(&carol).await;
    // Another account on the same desktop never sees or cancels this request.
    *carol.backend.account_id.lock() = Some(BOB.to_string());
    assert_eq!(
        team.ok(&carol, "desktop_pending_member_join", json!({}))
            .await,
        Value::Null
    );
    *carol.backend.account_id.lock() = Some(CAROL.to_string());
    let cancelled = team
        .ok(
            &carol,
            "desktop_cancel_pending_member_join",
            json!({ "expectedRequestId": id }),
        )
        .await;
    assert_eq!(cancelled, json!({ "state": "cancelled" }));
    assert_eq!(team.cloud.members.lock().cancel_pending_retires, 1);
    assert_eq!(
        team.ok(&carol, "desktop_pending_member_join", json!({}))
            .await,
        Value::Null
    );
    let listed = team
        .ok(&team.owner, "desktop_member_join_requests", json!({}))
        .await;
    assert_eq!(listed["items"], json!([]));
}

#[tokio::test]
async fn desktop_member_list_leaves_out_an_entry_with_another_requests_package() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let carol = team.person(CAROL);
    let id = team.request_join(&bob).await;
    team.request_join(&carol).await;
    {
        let mut relay = team.cloud.members.lock();
        let package = relay.requests[0]["keyPackageHex"].clone();
        relay.requests[1]["keyPackageHex"] = package;
    }
    let listed = team
        .ok(&team.owner, "desktop_member_join_requests", json!({}))
        .await;
    let ids: Vec<&Value> = listed["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| &item["requestId"])
        .collect();
    assert_eq!(ids, [&json!(id)]);
}

#[tokio::test]
async fn desktop_member_refusal_waits_until_a_signed_admission_cannot_commit() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let carol = team.person(CAROL);
    let id = team.request_join(&bob).await;
    let package = team.listed_package(&id).await;
    let refuse = json!({ "requestId": id });

    team.cloud.members.lock().withhold_next_admission = true;
    team.run(
        &team.owner,
        "desktop_approve_member_join",
        json!({ "requestId": id, "mode": "explicit", "keyPackageHex": package }),
    )
    .await
    .expect_err("the relay withheld the admission");
    let refused = team
        .ok(&team.owner, "desktop_reject_member_join", refuse.clone())
        .await;
    assert_eq!(refused, json!({ "state": "allowed" }));
    // The relay may keep that admission and only say that the workspace is full.
    team.cloud.members.lock().member_limit_reached = true;
    let refused = team
        .ok(&team.owner, "desktop_reject_member_join", refuse.clone())
        .await;
    assert_eq!(refused, json!({ "state": "allowed" }));

    // A full workspace signs nothing, so the request can be refused.
    let dave = team.person(DAVE);
    let dave_id = team.request_join(&dave).await;
    let dave_package = team.listed_package(&dave_id).await;
    let full = team
        .run(
            &team.owner,
            "desktop_approve_member_join",
            json!({ "requestId": dave_id, "mode": "explicit", "keyPackageHex": dave_package }),
        )
        .await
        .expect_err("a full workspace admits nobody");
    assert_eq!(full.message, "e2ee_conflict");
    let refused = team
        .ok(
            &team.owner,
            "desktop_reject_member_join",
            json!({ "requestId": dave_id }),
        )
        .await;
    assert_eq!(refused, json!({ "state": "rejected" }));
    team.cloud.members.lock().member_limit_reached = false;

    // Carol's admission takes the place in the ledger that Bob's was signed for.
    team.join(&carol).await;
    let refused = team
        .ok(&team.owner, "desktop_reject_member_join", refuse)
        .await;
    assert_eq!(refused, json!({ "state": "rejected" }));
}

#[tokio::test]
async fn desktop_member_removal_rotates_keys_for_the_remaining_members() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let carol = team.person(CAROL);
    let bob_id = team.join(&bob).await;
    team.join(&carol).await;
    let before = team.open(&team.owner).await["epoch"].as_u64().unwrap();

    team.ok(
        &team.owner,
        "desktop_remove_member",
        json!({ "membershipId": bob_id }),
    )
    .await;
    let after = team.ok(&team.owner, "desktop_refresh", json!({})).await;
    assert!(after["epoch"].as_u64().unwrap() > before);
    assert_eq!(after["rotationRequired"], false);

    let sealed = team.seal(&team.owner, "after removal").await;
    team.ok(&carol, "desktop_refresh", json!({})).await;
    assert_eq!(team.read(&carol, &sealed).await.unwrap(), "after removal");
    drop(team.run(&bob, "desktop_refresh", json!({})).await);
    let lost = team
        .read(&bob, &sealed)
        .await
        .expect_err("a removed member cannot read new content");
    assert!(lost.message.contains("member_removed"), "{lost}");

    // A later invitation lets the same person back in on the same desktop.
    team.join(&bob).await;
    assert_eq!(team.read(&bob, &sealed).await.unwrap(), "after removal");
}

#[tokio::test]
async fn mobile_owner_recovers_committed_epochs_without_mailbox_across_restarts() {
    let team = Team::new().await;
    let publisher = team.person(OWNER);
    let gid = team.cloud.gid_for(&team.ws.0).unwrap();
    let hints =
        json!([{"workspaceId": team.ws.0, "name": "Vault", "genesisHash": hex::encode(gid)}]);
    let account = WorkspaceId("__account__".into());
    let request = exec_json(
        &publisher.engine,
        &account,
        "desktop_request_account_pairing",
        json!({"hints": hints}),
    )
    .await
    .unwrap();
    let code = &request["pairingString"];
    let preview = exec_json(
        &team.owner.engine,
        &account,
        "desktop_inspect_account_pairing",
        json!({"pairingString": code, "hints": hints}),
    )
    .await
    .unwrap();
    exec_json(&team.owner.engine, &account, "desktop_approve_account_pairing", json!({
        "pairingString": code, "requestId": preview["requestId"], "workspaceIds": [team.ws.0], "hints": hints,
    })).await.unwrap();
    let joined = exec_json(
        &publisher.engine,
        &account,
        "desktop_account_pairing_request",
        json!({"hints": hints}),
    )
    .await
    .unwrap();
    assert_eq!(joined["status"], "joined");
    team.open(&publisher).await;

    let bob = team.person(BOB);
    let carol = team.person(CAROL);
    let first = team.join(&bob).await;
    let second = team.join(&carol).await;
    team.ok(&publisher, "desktop_refresh", json!({})).await;
    let old = team.seal(&publisher, "original").await;
    let device = team
        .owner
        .engine
        .resolve_runtime_for_command(&team.ws, None)
        .await
        .unwrap()
        .device_id()
        .await
        .unwrap();
    let restart = || {
        build_device_engine_at(
            &team.owner.dir,
            Arc::clone(&team.owner.kek),
            OWNER,
            Arc::clone(&team.cloud),
            Arc::clone(&team.clock),
        )
    };
    team.ok(&team.owner, "lock", json!({})).await;
    for (epoch, member) in [(1, first), (2, second)] {
        team.ok(
            &publisher,
            "desktop_remove_member",
            json!({"membershipId":member}),
        )
        .await;
        team.cloud
            .sim
            .drop_envelopes_for_epoch(&gid, &device, epoch);
        let tip = team.cloud.sim.ledger_len(&gid);
        let (phone, _, task) = restart();
        exec_json(&phone, &team.ws, "unlock", json!({}))
            .await
            .unwrap();
        if epoch == 1 {
            let reply = exec_json(&phone, &team.ws, "sync_ledger", json!({}))
                .await
                .unwrap();
            assert_eq!(reply["state"]["phase"], "unlocked");
        } else {
            let group = team.cloud.staged.lock().take().unwrap();
            let waiting = exec_json(&phone, &team.ws, "sync_ledger", json!({}))
                .await
                .unwrap();
            assert_eq!(waiting["state"]["phase"], "awaiting_keys");
            let params = json!({"workspaceId":team.ws.0});
            let mut others_only = group.clone();
            others_only
                .envelopes
                .retain(|row| row.recipient != hex::encode(device));
            *team.cloud.staged.lock() = Some(others_only);
            let no_delivery = exec_json(&phone, &team.ws, "sync_envelopes", json!({}))
                .await
                .unwrap();
            assert_eq!(no_delivery["state"]["phase"], "awaiting_keys");
            assert_eq!(no_delivery["failedIds"], json!([]));

            // Even damage to a sibling's signature invalidates this whole staged group.
            let mut damaged = group.clone();
            let other = damaged
                .envelopes
                .iter_mut()
                .find(|row| row.recipient != hex::encode(device))
                .unwrap();
            let mut frame = hex::decode(&other.frame_hex).unwrap();
            *frame.last_mut().unwrap() ^= 1;
            other.frame_hex = hex::encode(frame);
            *team.cloud.staged.lock() = Some(damaged);
            let still_waiting = phone
                .execute_s5_rpc("e2eeRefresh", params.clone())
                .await
                .unwrap();
            assert_eq!(still_waiting["state"], "awaiting_keys");
            *team.cloud.staged.lock() = Some(group);
            let refreshed = phone.execute_s5_rpc("e2eeRefresh", params).await.unwrap();
            assert_eq!(refreshed["state"], "unlocked");
            assert_eq!(refreshed["epoch"], 2);
        }
        assert_eq!(team.cloud.sim.ledger_len(&gid), tip);
        exec_json(&phone, &team.ws, "lock", json!({}))
            .await
            .unwrap();
        task.abort();
    }
    let latest = team.seal(&publisher, "after two removals").await;
    let reopened = team.ok(&team.owner, "unlock", json!({})).await;
    assert_eq!(reopened["state"]["installedEpochs"], json!([0, 1, 2]));
    assert_eq!(reopened["state"]["deviceId"], hex::encode(device));
    assert_eq!(team.read(&team.owner, &old).await.unwrap(), "original");
    assert_eq!(
        team.read(&team.owner, &latest).await.unwrap(),
        "after two removals"
    );
}

#[tokio::test]
async fn mobile_activation_and_refresh_use_mailbox_when_staging_is_unsupported() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let phone = team.person(CAROL);
    let returning = team.person("3123456789abcdefghjkmnpqrstvwxyz");
    let removed = team.join(&bob).await;
    team.join(&phone).await;
    team.join(&returning).await;
    team.ok(&returning, "lock", json!({})).await;
    team.ok(
        &team.owner,
        "desktop_remove_member",
        json!({"membershipId": removed}),
    )
    .await;
    let latest = team.seal(&team.owner, "mailbox only").await;
    *team.cloud.staged.lock() = None;
    let refreshed = phone
        .engine
        .execute_s5_rpc("e2eeRefresh", json!({"workspaceId": team.ws.0}))
        .await
        .unwrap();
    assert_eq!(refreshed["state"], "unlocked");
    assert_eq!(refreshed["epoch"], 1);
    assert_eq!(team.read(&phone, &latest).await.unwrap(), "mailbox only");

    // iOS activates with unlock + syncLedger, without an explicit refresh.
    team.ok(&returning, "unlock", json!({})).await;
    let ready = team.ok(&returning, "sync_ledger", json!({})).await;
    assert_eq!(ready["state"]["phase"], "unlocked");
    assert_eq!(
        team.read(&returning, &latest).await.unwrap(),
        "mailbox only"
    );
}

#[tokio::test]
async fn desktop_member_role_change_and_ownership_transfer() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let bob_id = team.join(&bob).await;

    let forbidden = team
        .run(
            &bob,
            "desktop_set_member_role",
            json!({ "membershipId": bob_id, "role": "admin" }),
        )
        .await
        .expect_err("only the owner changes roles");
    assert_eq!(forbidden.message, "e2ee_member_management_forbidden");

    team.ok(
        &team.owner,
        "desktop_set_member_role",
        json!({ "membershipId": bob_id, "role": "admin" }),
    )
    .await;
    assert_eq!(team.role(&bob).await, "admin");

    // An admin removes a member without publishing an epoch, then rotates the keys.
    let carol = team.person(CAROL);
    let carol_id = team.join(&carol).await;
    team.ok(&bob, "desktop_refresh", json!({})).await;
    team.ok(
        &bob,
        "desktop_remove_member",
        json!({ "membershipId": carol_id }),
    )
    .await;
    let removed = team.ok(&bob, "desktop_refresh", json!({})).await;
    assert_eq!(removed["rotationRequired"], true);
    team.ok(&bob, "desktop_update_keys", json!({})).await;
    let rotated = team.ok(&team.owner, "desktop_refresh", json!({})).await;
    assert_eq!(rotated["rotationRequired"], false);
    let sealed = team.seal(&team.owner, "after admin removal").await;
    assert_eq!(
        team.read(&bob, &sealed).await.unwrap(),
        "after admin removal"
    );
    drop(team.run(&carol, "desktop_refresh", json!({})).await);
    team.read(&carol, &sealed)
        .await
        .expect_err("a removed member cannot read new content");

    team.ok(
        &team.owner,
        "desktop_transfer_ownership",
        json!({ "membershipId": bob_id }),
    )
    .await;
    assert_eq!(team.role(&bob).await, "owner");
    assert_eq!(team.role(&team.owner).await, "admin");
    // Repeating it after a lost acknowledgement succeeds.
    team.ok(
        &team.owner,
        "desktop_transfer_ownership",
        json!({ "membershipId": bob_id }),
    )
    .await;
}

#[tokio::test]
async fn desktop_member_key_delivery_survives_a_dropped_network_and_a_restart() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let carol = team.person(CAROL);

    let id = team.request_join(&bob).await;
    let package = team.listed_package(&id).await;
    team.cloud.members.lock().failing_mailbox_puts = 1;
    let approved = team.approve(&id, &package).await;
    assert_eq!(approved["admitted"], true);
    assert_eq!(approved["keyDelivery"], "failed");
    let claim = team
        .ok(
            &bob,
            "desktop_claim_member_join",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(claim, json!({ "ready": false, "state": "committed" }));
    let retried = team
        .ok(
            &team.owner,
            "desktop_retry_member_key_delivery",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(retried, json!({ "requestId": id, "state": "delivered" }));
    let claim = team
        .ok(
            &bob,
            "desktop_claim_member_join",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(claim["ready"], true);

    // The owner quits before delivery succeeds; the next list after reopening delivers.
    let id = team.request_join(&carol).await;
    let package = team.listed_package(&id).await;
    team.cloud.members.lock().failing_mailbox_puts = 1;
    assert_eq!(team.approve(&id, &package).await["keyDelivery"], "failed");
    let (reopened, _backend, task) = build_device_engine_at(
        &team.owner.dir,
        Arc::clone(&team.owner.kek),
        OWNER,
        Arc::clone(&team.cloud),
        Arc::clone(&team.clock),
    );
    drop(
        exec_json(
            &reopened,
            &team.ws,
            "desktop_open",
            json!({ "expectedAccountId": OWNER }),
        )
        .await
        .expect("reopen"),
    );
    let listed = exec_json(
        &reopened,
        &team.ws,
        "desktop_member_key_deliveries",
        json!({}),
    )
    .await
    .expect("deliveries");
    assert!(
        listed["items"]
            .as_array()
            .unwrap()
            .contains(&json!({ "requestId": id, "state": "delivered" })),
        "{listed}"
    );
    let claim = team
        .ok(
            &carol,
            "desktop_claim_member_join",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(claim["ready"], true);
    task.abort();
}

#[tokio::test]
async fn desktop_member_key_delivery_survives_a_lost_reply() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let id = team.request_join(&bob).await;
    let package = team.listed_package(&id).await;

    // The relay stores the envelope, but the owner never gets its answer.
    team.cloud.members.lock().machines.lose_next_mailbox_reply = true;
    assert_eq!(team.approve(&id, &package).await["keyDelivery"], "failed");
    let retried = team
        .ok(
            &team.owner,
            "desktop_retry_member_key_delivery",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(retried, json!({ "requestId": id, "state": "delivered" }));

    let claim = team
        .ok(
            &bob,
            "desktop_claim_member_join",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(claim["ready"], true);
    team.open(&bob).await;
    let sealed = team.seal(&team.owner, "after the retry").await;
    assert_eq!(team.read(&bob, &sealed).await.unwrap(), "after the retry");
}

#[tokio::test]
async fn desktop_member_key_delivery_survives_a_list_poll_during_approval() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let id = team.request_join(&bob).await;
    let package = team.listed_package(&id).await;

    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    team.cloud.members.lock().admission_gate = Some((Arc::clone(&entered), Arc::clone(&release)));
    // Team settings poll while the admission is still on its way to the ledger.
    let poll = async {
        entered.notified().await;
        team.ok(&team.owner, "desktop_member_join_requests", json!({}))
            .await;
        release.notify_one();
    };
    let (approved, ()) = tokio::join!(team.approve(&id, &package), poll);
    assert_eq!(approved["keyDelivery"], "delivered");
}

#[tokio::test]
async fn desktop_refresh_cold_restart_offline_kicked_fails_not_open_then_wipes_on_open_refresh() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let bob_id = team.join(&bob).await;
    let sealed_ep0 = team.seal(&team.owner, "before kick").await;
    assert_eq!(team.read(&bob, &sealed_ep0).await.unwrap(), "before kick");

    // Owner removes Bob while Bob is offline, then Bob cold-restarts on the same data dir.
    team.ok(
        &team.owner,
        "desktop_remove_member",
        json!({ "membershipId": bob_id }),
    )
    .await;
    let (restarted_bob, _backend, task) = build_device_engine_at(
        &bob.dir,
        Arc::clone(&bob.kek),
        BOB,
        Arc::clone(&team.cloud),
        Arc::clone(&team.clock),
    );

    // Calling desktop_refresh without desktop_open must fail closed with e2ee_not_open
    // rather than returning stale epoch 0 / hasCurrentKey: true.
    let not_open = exec_json(&restarted_bob, &team.ws, "desktop_refresh", json!({}))
        .await
        .expect_err("cold desktop_refresh without desktop_open must fail closed");
    assert_eq!(not_open.kind, PortErrorKind::Unavailable);
    assert_eq!(not_open.message, "e2ee_not_open");

    // Opening offline succeeds with cached state, then desktop_refresh detects removal
    // and wipes local custody.
    exec_json(
        &restarted_bob,
        &team.ws,
        "desktop_open",
        json!({ "expectedAccountId": BOB }),
    )
    .await
    .expect("offline desktop_open before sync");
    let removed = exec_json(&restarted_bob, &team.ws, "desktop_refresh", json!({}))
        .await
        .expect_err("desktop_refresh after removal must fail closed");
    assert_eq!(removed.kind, PortErrorKind::Forbidden);
    assert_eq!(removed.message, "e2ee_member_removed");

    let genesis_hex = match restarted_bob.pinned_mode(&team.ws) {
        Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => genesis_hash,
        other => panic!("expected encrypted pin, got {other:?}"),
    };
    let gid = decode_hex_32(&genesis_hex, "genesisHash").unwrap();
    let stored = restarted_bob
        .store
        .load(&restarted_bob.custody_scope(gid))
        .await
        .expect("load store state")
        .expect("stored tombstone row");
    assert!(
        stored.custody_blob.is_empty(),
        "removed member custody_blob must be wiped"
    );
    assert_eq!(
        stored.safety_flags.effective_wipe_reason(),
        Some(WipeReason::MemberRemoved)
    );

    // Subsequent refresh and status continue failing closed.
    let refresh_after = exec_json(&restarted_bob, &team.ws, "desktop_refresh", json!({}))
        .await
        .expect_err("post-wipe desktop_refresh must stay closed");
    assert_eq!(refresh_after.kind, PortErrorKind::Forbidden);
    assert_eq!(refresh_after.message, "e2ee_member_removed");

    let status_after = exec_json(&restarted_bob, &team.ws, "desktop_status", json!({}))
        .await
        .expect_err("post-wipe desktop_status must stay closed");
    assert!(
        matches!(
            (status_after.kind, status_after.message.as_str()),
            (PortErrorKind::Forbidden, "e2ee_member_removed")
                | (PortErrorKind::Unavailable, "e2ee_not_open")
        ),
        "unexpected post-wipe desktop_status error: {status_after:?}"
    );
    task.abort();
}

#[tokio::test]
async fn desktop_refresh_propagates_unauthorized_and_network_sync_failures() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    team.join(&bob).await;

    // 1. Ledger fetch Unauthorized must fail with PortErrorKind::Unauthorized (never stale Ok).
    *team.cloud.fail_next_fetch_ledger.lock() = Some(loro_e2ee::BackendError::Unauthorized(
        "e2ee_device_unauthorized".into(),
    ));
    let unauth_ledger = team
        .run(&bob, "desktop_refresh", json!({}))
        .await
        .expect_err("unauthorized ledger sync must propagate");
    assert_eq!(unauth_ledger.kind, PortErrorKind::Unauthorized);

    // 2. Ledger fetch Network (e.g. HTTP 503) must fail with retryable Unavailable (never stale Ok).
    *team.cloud.fail_next_fetch_ledger.lock() =
        Some(loro_e2ee::BackendError::Network("http 503".into()));
    let net_ledger = team
        .run(&bob, "desktop_refresh", json!({}))
        .await
        .expect_err("network ledger sync must propagate");
    assert_eq!(net_ledger.kind, PortErrorKind::Unavailable);
    assert!(net_ledger.disposition.is_retryable());

    // 3. Envelope fetch Unauthorized fails when keyMode is full, but keyMode: "none" skips it.
    *team.cloud.fail_next_fetch_envelopes.lock() = Some(loro_e2ee::BackendError::Unauthorized(
        "e2ee_device_unauthorized".into(),
    ));
    let unauth_env = team
        .run(&bob, "desktop_refresh", json!({ "keyMode": "full" }))
        .await
        .expect_err("unauthorized envelope sync must propagate");
    assert_eq!(unauth_env.kind, PortErrorKind::Unauthorized);

    *team.cloud.fail_next_fetch_envelopes.lock() = Some(loro_e2ee::BackendError::Unauthorized(
        "e2ee_device_unauthorized".into(),
    ));
    let none_ok = team
        .ok(&bob, "desktop_refresh", json!({ "keyMode": "none" }))
        .await;
    assert_eq!(none_ok["workspaceId"], team.ws.0.as_str());
    // Clear unused injected envelope fault before dropping.
    assert!(team.cloud.fail_next_fetch_envelopes.lock().take().is_some());
}

async fn submit_custom_pairing_rows(
    approver: &Person,
    account_id: &str,
    expires_at: u64,
    specs: &[(&WorkspaceId, [u8; 32], [u8; 16], bool)],
) -> (String, String) {
    use loro_e2ee::dto::{
        AccountPairingDirection, AccountPairingSubmitRequest, AccountPairingWorkspaceDto,
    };
    use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
    use loro_e2ee::loro_e2ee_core::protocol::ledger::evidence::{
        DeviceEvidenceFields, sign_device_evidence_with_rnd,
    };
    use loro_e2ee::loro_e2ee_core::protocol::ledger::{DeviceKind, KeyBundle};
    use loro_e2ee::loro_e2ee_core::protocol::pairing::{
        PairingDirection, PairingRequestRowV2, PairingRequestV2, derive_pairing_keys,
        encode_pairing_request, encode_pairing_secret, format_pairing_string, pairing_request_tag,
    };
    use sha2::{Digest, Sha256};

    let secret = random_bytes::<16>().unwrap();
    let pairing_string = format_pairing_string(&encode_pairing_secret(&secret));
    let keys = derive_pairing_keys(&secret);
    let lookup_id = hex::encode(keys.lookup_id);
    let profile = ProtocolProfile::LODY_V1;
    let mut rows = Vec::with_capacity(specs.len());
    let mut workspaces = Vec::with_capacity(specs.len());
    for &(ws, gid, member_id, tamper_evidence) in specs {
        let secrets = NodeDeviceSecrets {
            transport_seed: random_bytes::<32>().unwrap(),
            encryption_seed: random_bytes::<32>().unwrap(),
            signature_seed: random_bytes::<32>().unwrap(),
        };
        let ident = secrets.derive_identity(&profile).unwrap();
        let key_bundle = KeyBundle::from_parts(
            &ident.control_public_key,
            &ident.signing_public_key,
            &ident.encryption_public_key,
            &ident.transport_public_key,
        )
        .unwrap();
        let (mut evidence, _) = sign_device_evidence_with_rnd(
            &secrets.signature_seed,
            &DeviceEvidenceFields {
                genesis: gid,
                target_membership_id: member_id,
                kind: DeviceKind::Personal,
                key_bundle,
                machine_id: None,
            },
            &random_bytes::<32>().unwrap(),
            &profile,
        )
        .unwrap();
        if tamper_evidence {
            let last = evidence.last_mut().expect("non-empty evidence");
            *last ^= 0xFF;
        }
        let cred = random_bytes::<32>().unwrap();
        rows.push(PairingRequestRowV2 {
            genesis: gid,
            possession_evidence: evidence,
            credential_hash: Sha256::digest(cred).into(),
        });
        workspaces.push(AccountPairingWorkspaceDto {
            workspace_id: ws.0.clone(),
            genesis_hash: hex::encode(gid),
        });
    }
    let req = PairingRequestV2 {
        account: account_id.to_string(),
        lookup_id: keys.lookup_id,
        direction: PairingDirection::ApproverShows,
        device_name: "Test Phone".to_string(),
        expires_at,
        rows,
    };
    let req_bytes = encode_pairing_request(&req).unwrap();
    let req_tag = pairing_request_tag(&keys, &req).unwrap();
    let summary = approver
        .engine
        .control_adapter(specs[0].0)
        .pairing_submit(AccountPairingSubmitRequest {
            lookup_id,
            request_hex: hex::encode(&req_bytes),
            request_tag_hex: hex::encode(req_tag),
            direction: AccountPairingDirection::ApproverShows,
            device_name: "Test Phone".to_string(),
            expires_at,
            workspaces,
        })
        .await
        .expect("submit custom pairing request");
    (pairing_string, summary.request_id)
}

async fn submit_custom_pairing_request(
    approver: &Person,
    ws: &WorkspaceId,
    gid: [u8; 32],
    account_id: &str,
    member_id: [u8; 16],
    expires_at: u64,
    tamper_evidence: bool,
) -> (String, String) {
    submit_custom_pairing_rows(
        approver,
        account_id,
        expires_at,
        &[(ws, gid, member_id, tamper_evidence)],
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn pair_mobile_and_assert_unlocked(
    team: &Team,
    bob_desktop: &Person,
    bob_mobile: &Person,
    hints: &Value,
    scope: &CustodyScope,
    approver_shows: bool,
    device_label: &str,
    expected_epoch: u64,
    expected_member_hex: &str,
    previous_device_id: Option<&str>,
) -> String {
    let (start, pairing_string) = if approver_shows {
        let code = team
            .ok(bob_desktop, "desktop_account_pairing_code", json!({}))
            .await;
        let ps = code["pairingString"].as_str().unwrap().to_string();
        let st = bob_mobile
            .engine
            .handle_s5_rpc(
                "e2eePairStart",
                json!({
                    "mode": "requester",
                    "workspaceId": team.ws.0,
                    "pairingCode": ps,
                    "deviceLabel": device_label,
                }),
            )
            .await
            .expect("approver-shows e2eePairStart");
        (st, ps)
    } else {
        let st = bob_mobile
            .engine
            .handle_s5_rpc(
                "e2eePairStart",
                json!({
                    "mode": "requester",
                    "workspaceId": team.ws.0,
                    "deviceLabel": device_label,
                }),
            )
            .await
            .expect("requester-shows e2eePairStart");
        assert_eq!(st["status"], "pending");
        let ps = st["pairingCode"].as_str().unwrap().to_string();
        (st, ps)
    };
    if previous_device_id.is_some() {
        // A fresh membership allows requesting a replacement. The old device
        // must stay revoked until the replacement has been approved.
        let pending = bob_mobile
            .engine
            .handle_s5_rpc(
                "e2eePairPoll",
                json!({"workspaceId": team.ws.0, "pairingSessionId": start["pairingSessionId"]}),
            )
            .await
            .unwrap();
        assert_eq!(pending["status"], "pending");
        assert!(team.run(bob_mobile, "unlock", json!({})).await.is_err());
        let row = bob_mobile.engine.store.load(scope).await.unwrap().unwrap();
        assert_eq!(
            row.safety_flags.wiped_reason,
            Some(WipeReason::MemberRemoved)
        );
        assert!(row.custody_blob.is_empty());
    }
    let preview = team
        .ok(
            bob_desktop,
            "desktop_inspect_account_pairing",
            json!({ "pairingString": pairing_string, "hints": hints }),
        )
        .await;
    assert_eq!(preview["workspaces"].as_array().unwrap().len(), 1);
    assert_eq!(preview["unavailable"], json!([]));
    let approved = team
        .ok(
            bob_desktop,
            "desktop_approve_account_pairing",
            json!({
                "pairingString": pairing_string,
                "requestId": preview["requestId"],
                "workspaceIds": [team.ws.0],
                "hints": hints,
            }),
        )
        .await;
    assert_eq!(approved["workspaces"][0]["outcome"], "admitted");
    assert!(approved["workspaces"][0].get("errorCode").is_none());
    let poll = bob_mobile
        .engine
        .handle_s5_rpc(
            "e2eePairPoll",
            json!({
                "pairingSessionId": start["pairingSessionId"],
                "workspaceId": team.ws.0,
            }),
        )
        .await
        .expect("e2eePairPoll");
    assert_eq!(poll["status"], "completed");

    let status = bob_mobile
        .engine
        .handle_s5_rpc("e2eeStatus", json!({ "workspaceId": team.ws.0 }))
        .await
        .expect("mobile e2eeStatus");
    assert_eq!(status["state"], "unlocked");
    assert_eq!(status["epoch"], expected_epoch);
    assert!(status["reason"].is_null());
    let dev_id = status["deviceId"].as_str().unwrap().to_string();
    if let Some(prev) = previous_device_id {
        assert_ne!(dev_id, prev);
    }
    let row = bob_mobile
        .engine
        .store
        .load(scope)
        .await
        .expect("load custody row")
        .expect("custody row exists");
    assert_eq!(row.safety_flags.wiped_reason, None);
    assert!(!row.custody_blob.is_empty());
    let container = CustodyContainer::decode(&row.custody_blob).unwrap();
    assert_eq!(
        container.member_id,
        crate::util::decode_hex_16(expected_member_hex, "member_id").unwrap()
    );
    let refreshed = bob_mobile
        .engine
        .handle_s5_rpc("e2eeRefresh", json!({ "workspaceId": team.ws.0 }))
        .await
        .expect("mobile e2eeRefresh after pair");
    assert_eq!(refreshed["state"], "unlocked");
    dev_id
}

#[tokio::test]
async fn mobile_repair_after_kick_rotate_and_reinvite_on_same_data_dir() {
    let team = Team::new().await;
    let bob_desktop = team.person(BOB);
    let mut bob_mobile = team.person(BOB);

    let m_old = team.join(&bob_desktop).await;
    let owner_status = team.open(&team.owner).await;
    let genesis_hash = owner_status["genesisHash"].as_str().unwrap().to_string();
    let gid = decode_hex_32(&genesis_hash, "genesisHash").unwrap();
    let scope = bob_mobile.engine.custody_scope(gid);
    let hints = json!([{
        "workspaceId": team.ws.0,
        "name": "Vault",
        "genesisHash": genesis_hash,
    }]);

    let dev_mob_1 = Box::pin(pair_mobile_and_assert_unlocked(
        &team,
        &bob_desktop,
        &bob_mobile,
        &hints,
        &scope,
        true,
        "bob-mob-1",
        0,
        &m_old,
        None,
    ))
    .await;

    // Kick Bob (rotates epoch to 1) and seal a post-rotation message.
    team.ok(
        &team.owner,
        "desktop_remove_member",
        json!({ "membershipId": m_old }),
    )
    .await;
    drop(team.seal(&team.owner, "after kick ep1").await);

    let desk_err = team
        .run(&bob_desktop, "desktop_refresh", json!({}))
        .await
        .expect_err("kicked desktop must fail refresh");
    assert!(desk_err.message.contains("member_removed"), "{desk_err}");
    let mob_err = bob_mobile
        .engine
        .handle_s5_rpc("e2eeRefresh", json!({ "workspaceId": team.ws.0 }))
        .await
        .expect_err("kicked mobile must fail refresh");
    assert!(
        mob_err.message.contains("pending_wipe:member_removed"),
        "{mob_err}"
    );
    let wiped_status = bob_mobile
        .engine
        .handle_s5_rpc("e2eeStatus", json!({ "workspaceId": team.ws.0 }))
        .await
        .expect("wiped mobile status");
    assert_eq!(wiped_status["state"], "revoked");
    assert_eq!(wiped_status["reason"], "member_removed");
    let wiped_row = bob_mobile
        .engine
        .store
        .load(&scope)
        .await
        .expect("load wiped row")
        .expect("wiped row exists");
    assert_eq!(
        wiped_row.safety_flags.wiped_reason,
        Some(WipeReason::MemberRemoved)
    );
    assert!(wiped_row.custody_blob.is_empty());

    // Re-invite Bob; desktop joins with fresh membership M_new.
    let m_new = team.join(&bob_desktop).await;
    assert_ne!(m_new, m_old);

    // ApproverShows re-pair on the SAME bob_mobile dataDir.
    let dev_mob_2 = Box::pin(pair_mobile_and_assert_unlocked(
        &team,
        &bob_desktop,
        &bob_mobile,
        &hints,
        &scope,
        true,
        "bob-mob-2",
        1,
        &m_new,
        Some(&dev_mob_1),
    ))
    .await;

    // Second kick (rotates epoch to 2) + restart bob_mobile while wiped + RequesterShows re-pair.
    team.ok(
        &team.owner,
        "desktop_remove_member",
        json!({ "membershipId": m_new }),
    )
    .await;
    drop(
        bob_mobile
            .engine
            .handle_s5_rpc("e2eeRefresh", json!({ "workspaceId": team.ws.0 }))
            .await
            .expect_err("second kick mobile must fail refresh"),
    );

    bob_mobile.task.abort();
    let (reopened_engine, reopened_backend, reopened_task) = build_device_engine_at(
        &bob_mobile.dir,
        Arc::clone(&bob_mobile.kek),
        BOB,
        Arc::clone(&team.cloud),
        Arc::clone(&team.clock),
    );
    bob_mobile.engine = reopened_engine;
    bob_mobile.backend = reopened_backend;
    bob_mobile.task = reopened_task;

    let m_3 = team.join(&bob_desktop).await;
    assert_ne!(m_3, m_new);

    drop(
        Box::pin(pair_mobile_and_assert_unlocked(
            &team,
            &bob_desktop,
            &bob_mobile,
            &hints,
            &scope,
            false,
            "bob-mob-3",
            2,
            &m_3,
            Some(&dev_mob_2),
        ))
        .await,
    );
}

#[tokio::test]
async fn desktop_account_pairing_rejects_membership_mismatch_and_tampered_evidence_with_explicit_codes()
 {
    let team = Team::new().await;
    let bob_desktop = team.person(BOB);

    let m_old = team.join(&bob_desktop).await;
    let owner_status = team.open(&team.owner).await;
    let genesis_hash = owner_status["genesisHash"].as_str().unwrap().to_string();
    let gid = decode_hex_32(&genesis_hash, "genesisHash").unwrap();
    let hints = json!([{
        "workspaceId": team.ws.0,
        "name": "Vault",
        "genesisHash": genesis_hash,
    }]);

    team.ok(
        &team.owner,
        "desktop_remove_member",
        json!({ "membershipId": m_old }),
    )
    .await;
    let m_new = team.join(&bob_desktop).await;
    assert_ne!(m_new, m_old);

    let expires_at = lody_ports::ClockPort::now_epoch_ms(team.clock.as_ref()).as_u64() + 300_000;
    let (stale_code, stale_req_id) = submit_custom_pairing_request(
        &bob_desktop,
        &team.ws,
        gid,
        BOB,
        crate::util::decode_hex_16(&m_old, "m_old").unwrap(),
        expires_at,
        false,
    )
    .await;

    let preview = team
        .ok(
            &bob_desktop,
            "desktop_inspect_account_pairing",
            json!({ "pairingString": stale_code, "hints": hints }),
        )
        .await;
    assert_eq!(preview["workspaces"], json!([]));
    assert_eq!(
        preview["unavailable"],
        json!([{
            "workspaceId": team.ws.0,
            "name": "Vault",
            "errorCode": "e2ee_membership-mismatch",
        }])
    );

    let approved = team
        .ok(
            &bob_desktop,
            "desktop_approve_account_pairing",
            json!({
                "pairingString": stale_code,
                "requestId": stale_req_id,
                "workspaceIds": [team.ws.0],
                "hints": hints,
            }),
        )
        .await;
    assert_eq!(approved["workspaces"][0]["workspaceId"], team.ws.0);
    assert_eq!(approved["workspaces"][0]["outcome"], "not-admitted");
    assert_eq!(
        approved["workspaces"][0]["errorCode"],
        "e2ee_membership-mismatch"
    );

    let (tampered_code, tampered_req_id) = submit_custom_pairing_request(
        &bob_desktop,
        &team.ws,
        gid,
        BOB,
        crate::util::decode_hex_16(&m_new, "m_new").unwrap(),
        expires_at,
        true,
    )
    .await;
    let inspect_err = team
        .run(
            &bob_desktop,
            "desktop_inspect_account_pairing",
            json!({ "pairingString": tampered_code, "hints": hints }),
        )
        .await
        .expect_err("tampered evidence inspect must fail");
    assert!(
        inspect_err.message.contains("e2ee_pairing-tampered"),
        "{inspect_err}"
    );
    let approve_err = team
        .run(
            &bob_desktop,
            "desktop_approve_account_pairing",
            json!({
                "pairingString": tampered_code,
                "requestId": tampered_req_id,
                "workspaceIds": [team.ws.0],
                "hints": hints,
            }),
        )
        .await
        .expect_err("tampered evidence approve must fail");
    assert!(
        approve_err.message.contains("e2ee_pairing-tampered"),
        "{approve_err}"
    );

    // Multi-workspace request: first row valid, second row tampered. Approval must
    // reject before appending any admission record to the first workspace's ledger.
    let ws2 = WorkspaceId("ws-members-2".to_string());
    create_encrypted_workspace_on_device(
        &team.owner.engine,
        &team.cloud,
        OWNER,
        &ws2,
        "req_members_create_000002",
    )
    .await;
    let offer2 = exec_json(
        &team.owner.engine,
        &ws2,
        "desktop_create_member_invitation",
        json!({ "mode": "link" }),
    )
    .await
    .unwrap();
    let req2 = exec_json(
        &bob_desktop.engine,
        &ws2,
        "desktop_prepare_member_join",
        json!({ "offer": offer2, "linkSecret": "AAAAAAAAAAAAAAAAAAAAAA" }),
    )
    .await
    .unwrap();
    let m2 = req2["requestId"].as_str().unwrap().to_string();
    let listed2 = exec_json(
        &team.owner.engine,
        &ws2,
        "desktop_member_join_requests",
        json!({}),
    )
    .await
    .unwrap();
    exec_json(
        &team.owner.engine,
        &ws2,
        "desktop_approve_member_join",
        json!({ "requestId": m2, "mode": "explicit", "keyPackageHex": listed2["items"][0]["keyPackageHex"] }),
    )
    .await
    .unwrap();
    let claim2 = exec_json(
        &bob_desktop.engine,
        &ws2,
        "desktop_claim_member_join",
        json!({ "requestId": m2 }),
    )
    .await
    .unwrap();
    assert_eq!(claim2["ready"], true);
    let status2 = exec_json(
        &bob_desktop.engine,
        &ws2,
        "desktop_open",
        json!({ "expectedAccountId": BOB }),
    )
    .await
    .unwrap();
    let genesis_hash_2 = status2["genesisHash"].as_str().unwrap().to_string();
    let gid2 = decode_hex_32(&genesis_hash_2, "genesisHash").unwrap();

    let ws1_before = team.cloud.fetch_ledger_events(&gid, 0, 512).await.unwrap();
    let ws2_before = team.cloud.fetch_ledger_events(&gid2, 0, 512).await.unwrap();

    let (mixed_code, mixed_req_id) = submit_custom_pairing_rows(
        &bob_desktop,
        BOB,
        expires_at,
        &[
            (
                &team.ws,
                gid,
                crate::util::decode_hex_16(&m_new, "m_new").unwrap(),
                false,
            ),
            (
                &ws2,
                gid2,
                crate::util::decode_hex_16(&m2, "m2").unwrap(),
                true,
            ),
        ],
    )
    .await;
    let mixed_hints = json!([
        {
            "workspaceId": team.ws.0,
            "name": "Vault",
            "genesisHash": genesis_hash,
        },
        {
            "workspaceId": ws2.0,
            "name": "Vault 2",
            "genesisHash": genesis_hash_2,
        },
    ]);
    let mixed_err = team
        .run(
            &bob_desktop,
            "desktop_approve_account_pairing",
            json!({
                "pairingString": mixed_code,
                "requestId": mixed_req_id,
                "workspaceIds": [team.ws.0, ws2.0],
                "hints": mixed_hints,
            }),
        )
        .await
        .expect_err("multi-workspace approve with tampered second row must fail");
    assert!(
        mixed_err.message.contains("e2ee_pairing-tampered"),
        "{mixed_err}"
    );
    let ws1_after = team.cloud.fetch_ledger_events(&gid, 0, 512).await.unwrap();
    let ws2_after = team.cloud.fetch_ledger_events(&gid2, 0, 512).await.unwrap();
    assert_eq!(ws1_after.events.len(), ws1_before.events.len());
    assert_eq!(ws1_after.head_seq, ws1_before.head_seq);
    assert_eq!(ws2_after.events.len(), ws2_before.events.len());
    assert_eq!(ws2_after.head_seq, ws2_before.head_seq);
}

#[cfg(test)]
#[path = "desktop_machine_tests.rs"]
mod machine_tests;

#[tokio::test]
async fn mobile_revoked_reset_requires_new_membership_and_approved_device_across_restarts() {
    let team = Team::new().await;
    let mut phone = team.person(BOB);
    let old_member = team.join(&phone).await;
    let other = WorkspaceId("unaffected".into());
    let other_genesis = create_encrypted_workspace_on_device(
        &phone.engine,
        &team.cloud,
        BOB,
        &other,
        "req_mobile_other_000001",
    )
    .await;
    let plain = WorkspaceId("plain".into());
    phone
        .engine
        .verify_and_pin_mode(&plain, &WorkspaceSecurityMode::Plaintext)
        .unwrap();
    let original = team.ok(&phone, "get_state", json!({})).await;
    let genesis = &original["genesisHash"];
    let confirm = |state: &Value| {
        json!({
            "confirm": true, "genesisHash": genesis, "expectedRevision": state["persistedRevision"]
        })
    };
    assert!(
        team.run(&phone, "reset_revoked_identity", confirm(&original))
            .await
            .is_err()
    );
    assert_eq!(
        team.ok(&phone, "get_state", json!({})).await["phase"],
        "unlocked"
    );

    team.ok(
        &team.owner,
        "desktop_remove_member",
        json!({"membershipId":old_member}),
    )
    .await;
    let removed = team
        .run(&phone, "desktop_refresh", json!({}))
        .await
        .unwrap_err();
    assert_eq!(removed.message, "e2ee_member_removed");
    let revoked = team.ok(&phone, "lock", json!({})).await["state"].clone();
    assert_eq!(revoked["wipeReason"], "member_removed");
    let start = json!({"workspaceId": team.ws.0, "mode":"requester","deviceLabel":"Android"});
    let refused = phone
        .engine
        .s5_e2ee_pair_start(start.clone())
        .await
        .unwrap_err();
    assert_eq!(refused.kind, PortErrorKind::InvalidInput);
    assert_eq!(
        team.ok(&phone, "get_state", json!({})).await["wipeReason"],
        "member_removed"
    );
    let browser = team.person(BOB);
    let new_member = team.join(&browser).await;
    assert_ne!(new_member, old_member);
    assert!(
        team.run(&phone, "reset_revoked_identity", json!({}))
            .await
            .is_err()
    );
    assert!(
        team.run(&phone, "reset_revoked_identity", confirm(&original))
            .await
            .is_err()
    );
    let result = team
        .ok(&phone, "reset_revoked_identity", confirm(&revoked))
        .await;
    assert_eq!(result["state"]["phase"], "locked");
    assert_eq!(result["state"]["genesisHash"], *genesis);
    assert!(result["state"]["deviceId"].is_null());
    assert!(result["state"]["memberId"].is_null());
    assert!(!phone.engine.is_workspace_unlocked(&team.ws));
    let immediate = phone
        .engine
        .s5_e2ee_pair_start(start.clone())
        .await
        .unwrap();
    assert_eq!(immediate["status"], "pending");
    assert!(phone.engine.is_workspace_unlocked(&other));
    let restart = |phone: &mut Person| {
        phone.task.abort();
        (phone.engine, phone.backend, phone.task) = build_device_engine_at(
            &phone.dir,
            Arc::clone(&phone.kek),
            BOB,
            Arc::clone(&team.cloud),
            Arc::clone(&team.clock),
        );
    };
    restart(&mut phone);
    assert_eq!(
        team.ok(&phone, "get_state", json!({})).await["phase"],
        "locked"
    );
    assert!(team.run(&phone, "unlock", json!({})).await.is_err());
    team.cloud
        .fail_history
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(
        phone
            .engine
            .s5_e2ee_pair_start(start.clone())
            .await
            .is_err()
    );
    team.cloud
        .fail_history
        .store(false, std::sync::atomic::Ordering::SeqCst);
    let request = phone.engine.s5_e2ee_pair_start(start).await.unwrap();
    assert_eq!(request["status"], "pending");
    assert_ne!(request["pairingCode"], immediate["pairingCode"]);
    let poll = json!({"workspaceId": team.ws.0,"pairingSessionId": request["pairingSessionId"]});
    assert_eq!(
        phone.engine.s5_e2ee_pair_poll(poll.clone()).await.unwrap()["status"],
        "pending"
    );
    assert!(team.run(&phone, "unlock", json!({})).await.is_err());
    let hints = json!([{"workspaceId":team.ws.0,"name":"Team","genesisHash":genesis}]);
    let account = WorkspaceId("__account__".into());
    let preview = exec_json(
        &browser.engine,
        &account,
        "desktop_inspect_account_pairing",
        json!({"pairingString": request["pairingCode"],"hints":hints}),
    )
    .await
    .unwrap();
    let approved = exec_json(
        &browser.engine,
        &account,
        "desktop_approve_account_pairing",
        json!({"pairingString": request["pairingCode"], "requestId":preview["requestId"],
        "workspaceIds":[team.ws.0],"hints":hints}),
    )
    .await
    .unwrap();
    assert_eq!(approved["workspaces"][0]["outcome"], "admitted");
    assert_eq!(
        phone.engine.s5_e2ee_pair_poll(poll).await.unwrap()["status"],
        "completed"
    );
    restart(&mut phone);
    let opened = team.ok(&phone, "unlock", json!({})).await["state"].clone();
    assert_eq!(opened["memberId"], new_member);
    team.open(&phone).await;
    let received = team.seal(&team.owner, "after reset").await;
    assert_eq!(team.read(&phone, &received).await.unwrap(), "after reset");
    let sent = team.seal(&phone, "after restart").await;
    team.ok(&team.owner, "desktop_refresh", json!({})).await;
    assert_eq!(
        team.read(&team.owner, &sent).await.unwrap(),
        "after restart"
    );
    assert_ne!(opened["deviceId"], original["deviceId"]);
    assert_eq!(opened["canSealWrites"], true);
    assert!(
        team.run(&phone, "reset_revoked_identity", confirm(&revoked))
            .await
            .is_err()
    );
    assert_eq!(
        phone.engine.pinned_mode(&plain),
        Some(WorkspaceSecurityMode::Plaintext)
    );
    let sibling = exec_json(&phone.engine, &other, "unlock", json!({}))
        .await
        .unwrap();
    assert_eq!(sibling["state"]["genesisHash"], other_genesis);
    assert_eq!(sibling["state"]["canSealWrites"], true);
}

#[tokio::test]
async fn mobile_revoked_reset_preserves_pending_wipe_and_propagates_keyring_failure() {
    let team = Team::new().await;
    let mut phone = team.person(BOB);
    let (repo, task) = crate::e2ee_runtime::tests::spawn_test_repo_client(Some(team.ws.0.clone()));
    Arc::get_mut(&mut phone.engine).unwrap().keyring_sync =
        Arc::new(loro_e2ee::RepoClientKeyringSync::new(repo));
    let gid = team.cloud.gid_for(&team.ws.0).unwrap();
    let scope = phone.engine.custody_scope(gid);
    let genesis = hex::encode(gid);
    phone
        .engine
        .verify_and_pin_mode(
            &team.ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis.clone(),
            },
        )
        .unwrap();
    let mut row = GroupLocalState::default();
    row.safety_flags.pending_wipe = Some(loro_e2ee::PendingWipe {
        reason: WipeReason::DeviceRevoked,
        detected_at_ms: 1,
        ledger_position: 1,
        ledger_head: gid,
    });
    let rev = phone
        .engine
        .store
        .save_atomic(&scope, None, &row)
        .await
        .unwrap();
    let payload =
        |expected| json!({"confirm":true, "expectedRevision":expected, "genesisHash":genesis});
    let pending = team
        .run(&phone, "reset_revoked_identity", payload(rev))
        .await
        .unwrap_err();
    assert_eq!(pending.kind, PortErrorKind::Conflict);
    assert_eq!(
        team.ok(&phone, "get_state", json!({})).await["phase"],
        "pending_wipe"
    );

    row.scrub_for_wipe(WipeReason::DeviceRevoked);
    let next = phone
        .engine
        .store
        .save_atomic(&scope, Some(rev), &row)
        .await
        .unwrap();
    let err = team
        .run(&phone, "reset_revoked_identity", payload(next))
        .await
        .unwrap_err();
    assert!(
        err.message.contains("injected keyring clear failure"),
        "{err}"
    );
    let after = phone.engine.store.load(&scope).await.unwrap().unwrap();
    assert_eq!(after.rev, next);
    assert_eq!(
        after.safety_flags.wiped_reason,
        Some(WipeReason::DeviceRevoked)
    );
    task.abort();
}
