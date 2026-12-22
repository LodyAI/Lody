//! Machine sharing and remote machine pairing on the desktop actions. The relay follows
//! `parity-e2e/mobile-selfhost-server.mts`; the remote machine is driven from the copied command.

use super::*;
use lody_core::e2ee::machine_pairing::{
    KeyBundle, LocalE2eePrepareResponseV2, MachineKeyProtection, RemoteMachineCommandV2,
    remote_machine_claim_mac_v1,
};
use loro_e2ee::loro_e2ee_core::pq_sig::SignatureSeed;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{envelope_routing, open_epoch_envelope};
use sha2::{Digest, Sha256};

#[derive(Default)]
pub(crate) struct MachineRelay {
    /// pairing session id -> the relay's status reply
    pairings: BTreeMap<String, Value>,
    /// The request's sharing scope -> committed originals
    sharing: BTreeMap<[String; 4], Vec<Value>>,
    lose_next_commit_reply: bool,
    lose_next_admission_reply: bool,
    pub(crate) lose_next_mailbox_reply: bool,
}

/// The contract's `E2eeMachineSharingScope`: the backend finds a policy by all of it.
fn sharing_scope(args: &Value) -> [String; 4] {
    [
        "genesisHash",
        "machineId",
        "ownerMembershipId",
        "generation",
    ]
    .map(|key| args[key].as_str().unwrap_or_default().to_string())
}

impl MachineRelay {
    pub(crate) fn admitted(&mut self, session: &str) {
        if let Some(pairing) = self.pairings.get_mut(session) {
            pairing["status"] = json!("admitted");
        }
    }

    /// `lody machine pair` completes as soon as it sees `admitted`, with or without the key.
    pub(crate) fn completed_by_machine(&mut self, session: &str) {
        self.pairings.get_mut(session).unwrap()["status"] = json!("ready");
    }

    /// The network drops after the admission record committed.
    pub(crate) fn take_admission_fault(&mut self) -> PortResult<()> {
        if std::mem::take(&mut self.lose_next_admission_reply) {
            return Err(PortError::new(PortErrorKind::Unavailable, "network down"));
        }
        Ok(())
    }

    pub(super) fn call(&mut self, endpoint: E2eeConvexEndpoint) -> PortResult<Value> {
        match endpoint {
            E2eeConvexEndpoint::E2eeMachinePairingBegin { offer, .. } => {
                let reply = json!({ "status": "pending", "expiresAt": offer.expires_at });
                self.pairings
                    .insert(hex::encode(offer.pairing_session_id), reply.clone());
                Ok(reply)
            }
            E2eeConvexEndpoint::E2eeMachinePairingInspect {
                pairing_session_id, ..
            } => Ok(self.pairings[&pairing_session_id].clone()),
            E2eeConvexEndpoint::E2eeMachinePairingAuthorizeExisting {
                pairing_session_id, ..
            } => {
                // The backend only moves a claimed session forward here.
                if self.pairings[&pairing_session_id]["status"] == "claimed" {
                    self.admitted(&pairing_session_id);
                }
                Ok(self.pairings[&pairing_session_id].clone())
            }
            E2eeConvexEndpoint::E2eeMachinePairingCancel {
                pairing_session_id, ..
            } => {
                self.pairings.get_mut(&pairing_session_id).unwrap()["status"] = json!("cancelled");
                Ok(self.pairings[&pairing_session_id].clone())
            }
            read @ E2eeConvexEndpoint::E2eeMachineSharingReadHead { .. } => Ok(self
                .sharing
                .get(&sharing_scope(&read.into_args()?))
                .and_then(|versions| versions.last())
                .map_or(Value::Null, |version| {
                    json!({
                        "status": "active",
                        "revision": version["revision"],
                        "digest": version["digest"],
                        "version": version,
                    })
                })),
            commit @ E2eeConvexEndpoint::E2eeMachineSharingCommit { .. } => {
                let args = commit.into_args()?;
                let versions = self.sharing.entry(sharing_scope(&args)).or_default();
                let revision = args["revision"].as_u64().unwrap_or_default();
                let frame_hex = args["frameHex"].as_str().unwrap_or_default();
                if revision != versions.len() as u64 + 1 {
                    return Ok(json!({ "status": "conflict", "head": null }));
                }
                let version = json!({
                    "revision": revision,
                    "digest": hex::encode(Sha256::digest(hex::decode(frame_hex).unwrap())),
                    "previousDigest": args["previousDigest"],
                    "requestId": args["requestId"],
                    "frameHex": frame_hex,
                });
                versions.push(version.clone());
                if std::mem::take(&mut self.lose_next_commit_reply) {
                    return Err(PortError::new(PortErrorKind::Unavailable, "network down"));
                }
                Ok(json!({ "status": "committed", "version": version }))
            }
            other => Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!("unexpected test cloud endpoint: {other:?}"),
            )),
        }
    }
}

struct RemoteMachine {
    secrets: NodeDeviceSecrets,
    device_id: [u8; 32],
}

impl Team {
    async fn begin_pairing(&self) -> Value {
        self.ok(
            &self.owner,
            "desktop_begin_remote_machine_pairing",
            json!({
                "deploymentUrl": "https://deploy.example.test",
                "ingressUrl": "https://site.example.test",
            }),
        )
        .await
    }

    /// The machine runs the copied command: it claims the pairing with fresh keys.
    fn claim(&self, begun: &Value, machine_id: &str) -> RemoteMachine {
        self.claim_as(begun, machine_id, 0x11)
    }

    /// `claim` with the machine's keys derived from `seed`.
    fn claim_as(&self, begun: &Value, machine_id: &str, seed: u8) -> RemoteMachine {
        let command =
            RemoteMachineCommandV2::decode_payload(begun["payload"].as_str().unwrap()).unwrap();
        let secrets = NodeDeviceSecrets {
            transport_seed: [seed; 32],
            encryption_seed: [seed + 0x11; 32],
            signature_seed: [seed + 0x22; 32],
        };
        let profile = ProtocolProfile::LODY_V1;
        let identity = secrets.derive_identity(&profile).unwrap();
        let offer = &command.offer;
        let material = LocalE2eePrepareResponseV2::build_signed(
            machine_id.to_string(),
            offer.genesis_hash,
            offer.membership_id,
            offer.pairing_session_id,
            KeyBundle {
                control_public_key: identity.control_public_key,
                signing_public_key: identity.signing_public_key,
                encryption_public_key: identity.encryption_public_key,
                transport_public_key: identity.transport_public_key,
            },
            [0x42; 32],
            MachineKeyProtection::OsKeystore,
            &SignatureSeed::from_bytes(secrets.signature_seed),
            &profile,
        )
        .unwrap();
        let mac = remote_machine_claim_mac_v1(
            &command.claim_secret.unwrap(),
            &offer.pairing_session_id,
            &offer.genesis_hash,
            &material,
        )
        .unwrap();
        let device_id = material.device_id;
        self.cloud.members.lock().machines.pairings.insert(
            begun["pairingSessionId"].as_str().unwrap().to_string(),
            json!({
                "status": "claimed",
                "machineId": machine_id,
                "claimMac": hex::encode(mac),
                "material": material,
                "location": { "country": "NL", "city": null },
                "expiresAt": begun["expiresAt"],
            }),
        );
        RemoteMachine { secrets, device_id }
    }

    async fn inspect_pairing(&self, begun: &Value) -> Value {
        self.ok(
            &self.owner,
            "desktop_inspect_remote_machine_pairing",
            json!({ "pairingSessionId": begun["pairingSessionId"] }),
        )
        .await
    }

    async fn pair_machine(&self, machine_id: &str) -> RemoteMachine {
        let begun = self.begin_pairing().await;
        let machine = self.claim(&begun, machine_id);
        let seen = self.inspect_pairing(&begun).await;
        let approved = self.approve_pairing(&begun, &seen).await.unwrap();
        assert_eq!(approved, json!({ "admitted": true, "ready": true }));
        machine
    }

    /// The user approves what `seen` showed.
    async fn approve_pairing(&self, begun: &Value, seen: &Value) -> PortResult<Value> {
        self.run(
            &self.owner,
            "desktop_approve_remote_machine_pairing",
            json!({
                "pairingSessionId": begun["pairingSessionId"],
                "summary": seen["summary"],
            }),
        )
        .await
    }

    /// Whether some mailbox envelope gives the machine the current epoch key.
    async fn holds_current_key(&self, machine: &RemoteMachine) -> bool {
        let gid = self
            .owner
            .engine
            .unseal_workspace_custody(&self.ws)
            .await
            .unwrap()
            .scope
            .group_id;
        let cloud: Arc<dyn E2eeCloudRpcPort> = self.cloud.clone();
        let (_records, ledger) = crate::e2ee_runtime::recovery::fetch_and_verify_ledger_from_cloud(
            &self.owner.engine,
            &cloud,
            &self.ws.0,
            gid,
        )
        .await
        .unwrap();
        let current = ledger.inspect_state().epoch;
        let frames: Vec<Vec<u8>> = self.cloud.mailbox.lock()[&self.ws.0]
            .iter()
            .map(|(_, frame)| hex::decode(frame).unwrap())
            .collect();
        frames.iter().any(|frame| {
            let routing = envelope_routing(frame).unwrap();
            routing.recipient_device_id == machine.device_id
                && routing.epoch == current
                && open_epoch_envelope(
                    &routing,
                    &ProtocolProfile::LODY_V1,
                    ledger
                        .historical_device_signing_key(&routing.sender_device_id)
                        .unwrap(),
                    &machine.secrets.encryption_seed,
                    &ledger
                        .epoch_history_packet(routing.epoch)
                        .unwrap()
                        .commitment,
                    frame,
                )
                .is_ok()
        })
    }

    async fn sharing(&self, who: &Person, machine_id: &str) -> Value {
        self.ok(
            who,
            "desktop_read_machine_sharing",
            json!({ "machineId": machine_id }),
        )
        .await
    }

    async fn share(
        &self,
        who: &Person,
        view: &Value,
        request: u8,
        change: Value,
    ) -> PortResult<Value> {
        self.run(
            who,
            "desktop_update_machine_sharing",
            json!({
                "machineId": view["machineId"],
                "generation": view["generation"],
                "requestId": hex::encode([request; 16]),
                "change": change,
            }),
        )
        .await
    }
}

#[tokio::test]
async fn desktop_remote_machine_pairing_lets_the_machine_decrypt() {
    let team = Team::new().await;

    let begun = team.begin_pairing().await;
    assert_eq!(begun["status"], "pending");
    assert_eq!(begun["material"], Value::Null);
    assert_eq!(
        begun["command"],
        format!(
            "lody machine pair --offer {}",
            begun["payload"].as_str().unwrap()
        )
    );
    assert_eq!(team.inspect_pairing(&begun).await["status"], "pending");

    let machine = team.claim(&begun, "m-remote");
    let seen = team.inspect_pairing(&begun).await;
    assert_eq!(seen["status"], "claimed");
    assert_eq!(seen["macVerified"], true);
    assert_eq!(seen["summary"].as_str().unwrap().split(' ').count(), 8);
    assert_eq!(seen["material"]["machineId"], "m-remote");
    assert_eq!(seen["location"], json!({ "country": "NL", "city": null }));
    assert_eq!(seen["expiresAt"], begun["expiresAt"]);

    let approved = team
        .ok(
            &team.owner,
            "desktop_approve_remote_machine_pairing",
            json!({
                "pairingSessionId": begun["pairingSessionId"],
                "summary": seen["summary"],
            }),
        )
        .await;
    assert_eq!(approved, json!({ "admitted": true, "ready": true }));
    // The UI reads once more after approving.
    assert_eq!(team.inspect_pairing(&begun).await["status"], "admitted");

    assert!(
        team.holds_current_key(&machine).await,
        "the machine holds the current epoch key"
    );
}

#[tokio::test]
async fn desktop_remote_machine_pairing_resumes_when_the_key_send_fails() {
    let team = Team::new().await;
    let begun = team.begin_pairing().await;
    let machine = team.claim(&begun, "m-flaky");
    let seen = team.inspect_pairing(&begun).await;

    team.cloud.members.lock().failing_mailbox_puts = 1;
    team.approve_pairing(&begun, &seen)
        .await
        .expect_err("the key did not reach the machine");
    let session = begun["pairingSessionId"].as_str().unwrap();
    team.cloud
        .members
        .lock()
        .machines
        .completed_by_machine(session);
    // The command runs out meanwhile; a machine already admitted still gets its key.
    team.clock
        .set_epoch_ms(begun["expiresAt"].as_u64().unwrap() + 1);
    let admitted = team.inspect_pairing(&begun).await;
    assert_eq!(admitted["status"], "admitted");
    assert_eq!(admitted["macVerified"], true);
    assert_eq!(admitted["material"]["machineId"], "m-flaky");
    assert_eq!(admitted["summary"], seen["summary"]);

    let approved = team.approve_pairing(&begun, &admitted).await.unwrap();
    assert_eq!(approved, json!({ "admitted": true, "ready": true }));
    assert!(team.holds_current_key(&machine).await);
    assert_eq!(team.inspect_pairing(&begun).await["status"], "ready");
}

#[tokio::test]
async fn desktop_remote_machine_pairing_resumes_when_the_key_send_reply_is_lost() {
    let team = Team::new().await;
    let begun = team.begin_pairing().await;
    let machine = team.claim(&begun, "m-unsure");
    let seen = team.inspect_pairing(&begun).await;

    team.cloud.members.lock().machines.lose_next_mailbox_reply = true;
    team.approve_pairing(&begun, &seen)
        .await
        .expect_err("the key send was not confirmed");
    let admitted = team.inspect_pairing(&begun).await;
    let approved = team.approve_pairing(&begun, &admitted).await.unwrap();
    assert_eq!(approved, json!({ "admitted": true, "ready": true }));
    assert!(team.holds_current_key(&machine).await);
}

#[test]
fn desktop_remote_machine_pairing_resumes_when_the_append_reply_is_lost() {
    // Replacing a machine rotates keys from deep inside the dispatch. A debug build's
    // frames outgrow a test thread's 2 MiB there; an optimized build needs under 512 KiB.
    std::thread::Builder::new()
        .stack_size(8 << 20)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(resume_after_a_lost_append_reply());
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn resume_after_a_lost_append_reply() {
    let team = Team::new().await;
    team.pair_machine("m-again").await;
    // The same machine pairs again with new keys, so the ledger also has to rotate.
    let begun = team.begin_pairing().await;
    let machine = team.claim_as(&begun, "m-again", 0x44);
    let seen = team.inspect_pairing(&begun).await;

    team.cloud.members.lock().machines.lose_next_admission_reply = true;
    team.approve_pairing(&begun, &seen)
        .await
        .expect_err("the append reply was lost");
    let admitted = team.inspect_pairing(&begun).await;
    assert_eq!(admitted["status"], "admitted");
    assert_eq!(admitted["summary"], seen["summary"]);

    let approved = team.approve_pairing(&begun, &admitted).await.unwrap();
    assert_eq!(approved, json!({ "admitted": true, "ready": true }));
    assert!(team.holds_current_key(&machine).await);
}

#[tokio::test]
async fn desktop_remote_machine_pairing_does_not_approve_an_expired_claim() {
    let team = Team::new().await;
    let begun = team.begin_pairing().await;
    team.claim(&begun, "m-late");
    let seen = team.inspect_pairing(&begun).await;

    team.clock
        .set_epoch_ms(begun["expiresAt"].as_u64().unwrap() + 1);
    let refused = team
        .approve_pairing(&begun, &seen)
        .await
        .expect_err("the command ran out before approval");
    assert!(refused.message.contains("expired"), "{refused}");
}

#[tokio::test]
async fn desktop_remote_machine_pairing_can_be_cancelled() {
    let team = Team::new().await;
    let begun = team.begin_pairing().await;

    let cancelled = team
        .ok(
            &team.owner,
            "desktop_cancel_remote_machine_pairing",
            json!({ "pairingSessionId": begun["pairingSessionId"] }),
        )
        .await;
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(team.inspect_pairing(&begun).await["status"], "cancelled");
}

#[tokio::test]
async fn desktop_machine_share_and_unshare_reach_other_members() {
    let team = Team::new().await;
    let bob = team.person(BOB);
    team.join(&bob).await;
    team.pair_machine("m-shared").await;

    let view = team.sharing(&team.owner, "m-shared").await;
    assert_eq!(view["canManage"], true);
    assert_eq!(view["sharedWithTeam"], false);
    assert_eq!(view["head"], Value::Null);
    assert_eq!(view["deniedReason"], Value::Null);
    let hidden = team.sharing(&bob, "m-shared").await;
    assert_eq!(hidden["canManage"], false);
    assert_eq!(hidden["deniedReason"], "e2ee_machine_not_shared");

    let session = json!({ "kind": "session", "sessionId": "s1", "level": "read",
        "audience": { "userId": BOB } });
    let project = json!({ "kind": "project", "localProjectId": "p1", "sharedWithTeam": true });
    for (request, change) in [(1, session), (2, project)] {
        let saved = team
            .share(&team.owner, &view, request, change)
            .await
            .unwrap();
        assert_eq!(saved["status"], "saved");
    }
    let shared = team.sharing(&bob, "m-shared").await;
    assert_eq!(shared["sharedWithTeam"], true);
    assert_eq!(shared["projects"], json!(["p1"]));
    assert_eq!(shared["deniedReason"], Value::Null);
    assert_eq!(shared["head"]["revision"], 2);

    let unshare = json!({ "kind": "machine", "sharedWithTeam": false });
    let refused = team
        .share(&bob, &view, 3, unshare.clone())
        .await
        .expect_err("only the machine owner shares it");
    assert!(
        refused.message.contains("e2ee_machine_not_owned"),
        "{refused}"
    );
    team.share(&team.owner, &view, 4, unshare).await.unwrap();
    let after = team.sharing(&bob, "m-shared").await;
    assert_eq!(after["deniedReason"], "e2ee_machine_not_shared");
    // Turning the machine off keeps the listed projects and conversation grants.
    assert_eq!(after["projects"], json!(["p1"]));
    assert_eq!(
        after["sessions"],
        json!([{ "sessionId": "s1", "audience": { "userId": BOB }, "level": "read" }])
    );
}

#[tokio::test]
async fn desktop_machine_share_retried_after_a_lost_reply_is_saved_once() {
    let team = Team::new().await;
    team.pair_machine("m-retry").await;
    let view = team.sharing(&team.owner, "m-retry").await;
    let change = json!({ "kind": "machine", "sharedWithTeam": true });

    team.cloud.members.lock().machines.lose_next_commit_reply = true;
    let lost = team
        .share(&team.owner, &view, 1, change.clone())
        .await
        .unwrap();
    assert_eq!(lost["status"], "pending");
    let retried = team.share(&team.owner, &view, 1, change).await.unwrap();
    assert_eq!(retried["status"], "saved");
    assert_eq!(
        team.sharing(&team.owner, "m-retry").await["head"]["revision"],
        1
    );
}
