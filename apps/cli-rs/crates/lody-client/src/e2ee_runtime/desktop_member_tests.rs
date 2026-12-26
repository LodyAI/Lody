//! Member management on the desktop actions, against an in-memory member relay that follows
//! `parity-e2e/mobile-selfhost-server.mts`.

use super::*;
use crate::e2ee_runtime::ops::decode_v2_member_key_package;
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

    async fn approve(&self, request_id: &str) -> Value {
        self.ok(
            &self.owner,
            "desktop_approve_member_join",
            json!({ "requestId": request_id, "mode": "explicit" }),
        )
        .await
    }

    /// Full join; returns the membership id.
    async fn join(&self, who: &Person) -> String {
        let id = self.request_join(who).await;
        self.approve(&id).await;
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

    let waiting = team
        .ok(
            &bob,
            "desktop_claim_member_join",
            json!({ "requestId": id }),
        )
        .await;
    assert_eq!(waiting, json!({ "ready": false, "state": "pending" }));

    let approved = team.approve(&id).await;
    assert_eq!(
        approved,
        json!({ "admitted": true, "keyPending": true, "keyDelivery": "delivered" })
    );
    // A repeated click reconciles with the ledger instead of signing a second admission.
    assert_eq!(team.approve(&id).await["admitted"], true);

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
    team.approve(original.as_str().unwrap()).await;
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
async fn mobile_refresh_uses_mailbox_when_staging_is_unsupported() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    let phone = team.person(CAROL);
    let removed = team.join(&bob).await;
    team.join(&phone).await;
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
    team.cloud.members.lock().failing_mailbox_puts = 1;
    let approved = team.approve(&id).await;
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
    team.cloud.members.lock().failing_mailbox_puts = 1;
    assert_eq!(team.approve(&id).await["keyDelivery"], "failed");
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

    // The relay stores the envelope, but the owner never gets its answer.
    team.cloud.members.lock().machines.lose_next_mailbox_reply = true;
    assert_eq!(team.approve(&id).await["keyDelivery"], "failed");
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
    let (approved, ()) = tokio::join!(team.approve(&id), poll);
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
    let browser = team.person(BOB);
    let new_member = team.join(&browser).await;
    assert_ne!(new_member, old_member);
    let revoked = team.ok(&phone, "lock", json!({})).await["state"].clone();
    assert_eq!(revoked["wipeReason"], "member_removed");
    let start = json!({"workspaceId": team.ws.0, "mode":"requester","deviceLabel":"Android"});
    let refused = phone
        .engine
        .s5_e2ee_pair_start(start.clone())
        .await
        .unwrap_err();
    assert!(refused.message.contains("member_removed"), "{refused}");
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
