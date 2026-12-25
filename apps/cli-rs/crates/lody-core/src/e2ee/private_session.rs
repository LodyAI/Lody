//! Private conversation keys. The caller supplies an independently verified route,
//! ledger, installed workspace key, and verified control revision. No network I/O.
//! LPS1 is carried *inside* normal signed LSCE content, never instead of it.
use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use loro_e2ee_core::{
    content::{ContentPurpose, MAX_CONTENT_BYTES},
    kdf::hkdf_sha256,
    pq_sig::device_verify,
    protocol::ledger::{DeviceKind, LedgerView},
    xwing_hpke::{ENC_LEN, FIXED_KEY_CT_LEN, derive_public_key, open_key},
};
use std::collections::BTreeMap;
use zeroize::Zeroizing;

#[path = "private_delivery.rs"]
mod delivery;
#[path = "private_frame.rs"]
mod frame;
#[path = "private_policy.rs"]
mod policy;
pub use delivery::Personal;
pub use policy::{Policy, decode_id, private_resource};
const SALT: &[u8] = b"lody-private-session/hkdf/v1\0";
const PAIR: &[u8] = b"lody-private-session/pair/v1\0";
const CONTROL: &[u8] = b"lody-private-session/control/v1\0";
const READ: &[u8] = b"lody-private-session/read/v1\0";
const CONTENT: &[u8] = b"lody-private-session/content/v1\0";
const DELIVERY: &[u8] = b"lody-private-session/delivery/v1\0";
const HPKE: &[u8] = b"lody-private-session/hpke/v1\0";
const HEADER: usize = 4 + 16 + 16;
const OVERHEAD: usize = HEADER + 24 + 16;
const SIGNATURE: usize = 96;
/// Signed X-Wing branch envelope, including its complete routing prefix.
pub const BRANCH_ENVELOPE_BYTES: usize = 1 + 2 * 32 + 96 + ENC_LEN + FIXED_KEY_CT_LEN + SIGNATURE;

/// No input, key or plaintext is included in diagnostics.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum PrivateError {
    #[error("invalid private conversation context")]
    Context,
    #[error("unauthorized private conversation author or recipient")]
    Unauthorized,
    #[error("private conversation authentication failed")]
    Authentication,
    #[error("private conversation key unavailable")]
    MissingKey,
    #[error("private conversation revision conflict")]
    Conflict,
    #[error("private conversation encryption unavailable")]
    Unavailable,
}

type Secret = Zeroizing<[u8; 32]>;
type Result<T> = std::result::Result<T, PrivateError>;

/// Frozen membership and machine device identity. Never use mutable SessionMeta for this.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct PairScope {
    pub genesis: [u8; 32],
    pub member: [u8; 16],
    pub version: [u8; 16],
    pub machine: [u8; 32],
}

impl PairScope {
    fn encode(&self) -> Vec<u8> {
        [
            &self.genesis[..],
            &self.member,
            &self.version,
            &self.machine,
        ]
        .concat()
    }
}

fn derive(input: &[u8], label: &[u8], context: &[u8]) -> Result<Secret> {
    hkdf_sha256(input, Some(SALT), &[label, context].concat())
        .map_err(|_| PrivateError::Unavailable)
}

/// One branch per verified machine fingerprint and user key version.
pub struct MachineBranch {
    scope: PairScope,
    key: Secret,
}

impl MachineBranch {
    /// Personal endpoints only. The user secret must never be sent to a machine.
    pub fn derive_for_owner(scope: PairScope, user: &[u8; 32]) -> Result<Self> {
        Ok(Self {
            scope,
            key: derive(user, PAIR, &scope.encode())?,
        })
    }

    /// Verify the signed original before borrowing the machine's private key for HPKE.
    /// The local device and sender are independently selected by the host.
    pub fn receive(
        view: &LedgerView,
        scope: PairScope,
        sender: &[u8; 32],
        local: &[u8; 32],
        encryption_seed: &[u8; 32],
        frame: &[u8],
    ) -> Result<Self> {
        if !view.content_permissions(sender).0 {
            return Err(PrivateError::Unauthorized);
        }
        Self::reopen(view, scope, sender, local, encryption_seed, frame)
    }

    /// Only for a locally retained branch accepted while its issuer was active.
    /// Recheck the original signature and the current recipient on every restart.
    pub fn reopen(
        view: &LedgerView,
        scope: PairScope,
        sender: &[u8; 32],
        local: &[u8; 32],
        encryption_seed: &[u8; 32],
        frame: &[u8],
    ) -> Result<Self> {
        let from = view
            .historical_device(sender)
            .ok_or(PrivateError::Unauthorized)?;
        let to = view
            .active_device(local)
            .ok_or(PrivateError::Unauthorized)?;
        if view.genesis() != scope.genesis
            || from.kind != DeviceKind::Personal
            || from.membership_id != scope.member
            || to.kind != DeviceKind::Machine
            || local != &scope.machine
        {
            return Err(PrivateError::Unauthorized);
        }
        let aad = [&[2u8][..], sender, local, &scope.encode()].concat();
        if frame.len() != BRANCH_ENVELOPE_BYTES || !frame.starts_with(&aad) {
            return Err(PrivateError::Context);
        }
        let (unsigned, signature) = frame.split_at(frame.len() - SIGNATURE);
        device_verify(
            view.historical_device_signing_key(sender)
                .ok_or(PrivateError::Unauthorized)?,
            DELIVERY,
            unsigned,
            signature,
        )
        .map_err(|_| PrivateError::Authentication)?;
        if derive_public_key(encryption_seed).map_err(|_| PrivateError::Unavailable)?
            != to.key_bundle.encryption_public_key()
        {
            return Err(PrivateError::Unauthorized);
        }
        let (enc, ct) = unsigned[aad.len()..].split_at(ENC_LEN);
        let key = open_key(encryption_seed, enc, HPKE, &aad, ct)
            .map_err(|_| PrivateError::Authentication)?;
        Ok(Self { scope, key })
    }

    /// The initial cut is all zeroes. A later cut is the accepted unique change identifier.
    pub fn session(&self, session: &str, cut: [u8; 16]) -> Result<ReadingKey> {
        self.derive_session(session, cut, false)
    }

    /// Queue and permission records are never part of a history grant.
    pub fn control(&self, session: &str) -> Result<ReadingKey> {
        self.derive_session(session, [0; 16], true)
    }

    fn derive_session(&self, session: &str, cut: [u8; 16], control: bool) -> Result<ReadingKey> {
        if !(1..=128).contains(&session.len()) || !session.bytes().all(|v| v.is_ascii_graphic()) {
            return Err(PrivateError::Context);
        }
        let mut context = self.scope.encode();
        context.push(session.len() as u8);
        context.extend_from_slice(session.as_bytes());
        context.extend_from_slice(&cut);
        let key = derive(
            &self.key[..],
            if control { CONTROL } else { READ },
            &context,
        )?;
        Ok(ReadingKey {
            control,
            scope: self.scope,
            session: session.to_owned(),
            cut,
            context,
            key,
        })
    }
}

/// A single private conversation generation. Reading is independent of execution.
pub struct ReadingKey {
    control: bool,
    scope: PairScope,
    session: String,
    cut: [u8; 16],
    context: Vec<u8>,
    key: Secret,
}

/// Context authenticated by the outer signed workspace frame.
#[derive(Clone, Copy)]
pub struct FrameScope<'a> {
    pub genesis: &'a [u8; 32],
    pub epoch: u32,
    pub resource: &'a str,
    pub purpose: ContentPurpose,
}

impl ReadingKey {
    fn leaf(&self, scope: FrameScope<'_>, w: &[u8; 32]) -> Result<(Secret, Vec<u8>)> {
        if scope.genesis != &self.scope.genesis
            || !(1..=1024).contains(&scope.resource.len())
            || !scope.resource.bytes().all(|b| b.is_ascii_graphic())
            || !matches!(
                scope.purpose,
                ContentPurpose::RoostUpdate
                    | ContentPurpose::DocUpdate
                    | ContentPurpose::DocSnapshot
                    | ContentPurpose::FlockUpdate
                    | ContentPurpose::FlockSnapshot
            )
        {
            return Err(PrivateError::Context);
        }
        let mut aad = self.context.clone();
        aad.extend_from_slice(scope.genesis);
        aad.extend_from_slice(&scope.epoch.to_be_bytes());
        aad.extend_from_slice(&0u16.to_be_bytes());
        aad.extend_from_slice(&(scope.resource.len() as u16).to_be_bytes());
        aad.extend_from_slice(scope.resource.as_bytes());
        aad.push(scope.purpose as u8);
        let mut combined = Zeroizing::new([0u8; 64]);
        combined[..32].copy_from_slice(self.key.as_ref());
        combined[32..].copy_from_slice(w);
        Ok((derive(combined.as_ref(), CONTENT, &aad)?, aad))
    }
}

type KeyRef = ([u8; 16], [u8; 16]);
/// In-memory projection of the caller's durable, verified control state. Do not
/// replace it with an empty ring on a network error, pending cut or missed hint.
pub struct Keyring {
    current: KeyRef,
    keys: BTreeMap<KeyRef, ReadingKey>,
    revisions: BTreeMap<u64, KeyRef>,
}

impl Keyring {
    /// Initialize with a verified, locally usable key.
    pub fn new(key: ReadingKey, revision: u64) -> Self {
        let current = (key.scope.version, key.cut);
        Self {
            current,
            keys: BTreeMap::from([(current, key)]),
            revisions: BTreeMap::from([(revision, current)]),
        }
    }

    /// Preserve old keys as read-only history. Reject ambiguous or reused cut identifiers.
    pub fn install(&mut self, key: ReadingKey, revision: u64) -> Result<()> {
        let active = &self.keys[&self.current];
        if key.control != active.control
            || key.session != active.session
            || key.scope.machine != active.scope.machine
            || key.scope.member != active.scope.member
            || key.scope.genesis != active.scope.genesis
        {
            return Err(PrivateError::Context);
        }
        let id = (key.scope.version, key.cut);
        if let Some(known) = self.revisions.get(&revision) {
            return if *known == id && self.keys[known].key == key.key {
                Ok(())
            } else {
                Err(PrivateError::Conflict)
            };
        }
        if self.keys.contains_key(&id) {
            return Err(PrivateError::Conflict);
        }
        if self
            .revisions
            .last_key_value()
            .is_some_and(|(&r, _)| revision > r)
        {
            self.current = id;
        }
        self.keys.insert(id, key);
        self.revisions.insert(revision, id);
        Ok(())
    }

    /// The immutable session id for matching a local room.
    pub fn is_control(&self) -> bool {
        self.keys[&self.current].control
    }

    pub fn session(&self) -> &str {
        &self.keys[&self.current].session
    }

    /// Only the target machine or the originating membership's personal devices
    /// may author content. Outer signature verification is independently required.
    pub fn authorize_author(&self, view: &LedgerView, author: &[u8; 32]) -> Result<()> {
        let scope = self.keys[&self.current].scope;
        let device = view
            .historical_device(author)
            .ok_or(PrivateError::Unauthorized)?;
        if view.genesis() == scope.genesis
            && ((device.kind == DeviceKind::Personal && device.membership_id == scope.member)
                || (device.kind == DeviceKind::Machine && author == &scope.machine))
        {
            Ok(())
        } else {
            Err(PrivateError::Unauthorized)
        }
    }

    /// Wrap the encoded update batch before the existing workspace seal.
    pub fn seal(
        &self,
        scope: FrameScope<'_>,
        workspace: &[u8; 32],
        plain: &[u8],
    ) -> Result<Vec<u8>> {
        if plain.len() > MAX_CONTENT_BYTES - OVERHEAD {
            return Err(PrivateError::Context);
        }
        let mut nonce = [0u8; 24];
        getrandom::fill(&mut nonce).map_err(|_| PrivateError::Unavailable)?;
        self.seal_with_nonce(scope, workspace, plain, nonce)
    }
    fn seal_with_nonce(
        &self,
        scope: FrameScope<'_>,
        workspace: &[u8; 32],
        plain: &[u8],
        nonce: [u8; 24],
    ) -> Result<Vec<u8>> {
        let key = &self.keys[&self.current];
        let (leaf, aad) = key.leaf(scope, workspace)?;
        let ct = XChaCha20Poly1305::new((&*leaf).into())
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: plain,
                    aad: &aad,
                },
            )
            .map_err(|_| PrivateError::Unavailable)?;
        Ok([&b"LPS1"[..], &key.scope.version, &key.cut, &nonce, &ct].concat())
    }

    /// Open only after authenticating the outer workspace frame and author.
    pub fn open(
        &self,
        scope: FrameScope<'_>,
        workspace: &[u8; 32],
        frame: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>> {
        if !(OVERHEAD..=MAX_CONTENT_BYTES).contains(&frame.len()) || !frame.starts_with(b"LPS1") {
            return Err(PrivateError::Context);
        }
        let id = (
            frame[4..20].try_into().map_err(|_| PrivateError::Context)?,
            frame[20..HEADER]
                .try_into()
                .map_err(|_| PrivateError::Context)?,
        );
        let key = self.keys.get(&id).ok_or(PrivateError::MissingKey)?;
        let (leaf, aad) = key.leaf(scope, workspace)?;
        XChaCha20Poly1305::new((&*leaf).into())
            .decrypt(
                XNonce::from_slice(&frame[HEADER..HEADER + 24]),
                Payload {
                    msg: &frame[HEADER + 24..],
                    aad: &aad,
                },
            )
            .map(Zeroizing::new)
            .map_err(|_| PrivateError::Authentication)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::protocol::ledger::LedgerTip;
    use serde_json::Value;

    fn bytes(value: &Value) -> Vec<u8> {
        hex::decode(value.as_str().unwrap()).unwrap()
    }
    fn fixed<const N: usize>(value: &Value) -> [u8; N] {
        bytes(value).try_into().unwrap()
    }

    #[test]
    fn member_grants_follow_the_committed_history_but_never_grant_control_or_the_owner_branch() {
        let ledger: Value = serde_json::from_str(include_str!(
            "../../../../../../packages/e2ee-core/test/ledger-v2-vector.json"
        ))
        .unwrap();
        let records: Vec<_> = ledger["records"].as_array().unwrap()[..9]
            .iter()
            .map(bytes)
            .collect();
        let genesis = fixed(&ledger["genesis"]["recordHash"]);
        let view = LedgerView::verify_ledger(
            genesis,
            &records.iter().map(Vec::as_slice).collect::<Vec<_>>(),
            LedgerTip {
                length: 9,
                head: fixed(&ledger["recordHashes"][8]),
            },
            &ProtocolProfile::LODY_V1,
        )
        .unwrap();
        let device = |name: &str| {
            ledger["devices"]
                .as_array()
                .unwrap()
                .iter()
                .find(|d| d["name"] == name)
                .unwrap()
        };
        let alice = device("owner");
        let bob = device("bob");
        let owner = Personal {
            view: &view,
            device: &fixed(&alice["deviceId"]),
            signature: &fixed(&alice["signatureSeed"]),
            encryption: &fixed(&alice["encryptionSeed"]),
        };
        let reader = Personal {
            view: &view,
            device: &fixed(&bob["deviceId"]),
            signature: &fixed(&bob["signatureSeed"]),
            encryption: &fixed(&bob["encryptionSeed"]),
        };
        let scope = PairScope {
            genesis,
            member: view.active_device(owner.device).unwrap().membership_id,
            machine: fixed(&device("owner-machine-1")["deviceId"]),
            version: [2; 16],
        };
        let id = scope.new_session().unwrap();
        let audience = vec![hex::encode(
            view.active_device(reader.device).unwrap().membership_id,
        )];
        let share = Policy::prepare(
            &view,
            &id,
            None,
            audience.clone(),
            owner.device,
            owner.signature,
        )
        .unwrap();
        let revoked = Policy::prepare(
            &view,
            &id,
            Some(&share),
            vec![],
            owner.device,
            owner.signature,
        )
        .unwrap();
        let again = Policy::prepare(
            &view,
            &id,
            Some(&revoked),
            audience,
            owner.device,
            owner.signature,
        )
        .unwrap();
        assert_eq!(again.cuts.len(), 2);
        assert!(share.verify(&view, &id, Some(&revoked)).is_err());
        assert!(
            again
                .verify(&view, &scope.new_session().unwrap(), None)
                .is_err()
        );
        assert!(
            Policy::prepare(
                &view,
                &id,
                Some(&again),
                vec![],
                reader.device,
                reader.signature
            )
            .is_err()
        );
        let branch = MachineBranch::derive_for_owner(scope, &[1; 32]).unwrap();
        assert!(owner.send_user(scope, reader.device, &[1; 32]).is_err());
        assert!(
            owner
                .send_reader(&branch.control(&id).unwrap(), reader.device)
                .is_err()
        );
        let key = branch.session(&id, [0; 16]).unwrap();
        let packet = owner.send_reader(&key, reader.device).unwrap();
        let mut bob_ring = Keyring::new(
            reader
                .receive_reader(&id, [0; 16], owner.device, &packet)
                .unwrap(),
            0,
        );
        let frame = FrameScope {
            genesis: &genesis,
            epoch: 0,
            resource: &format!("roost:ws:sh:{id}"),
            purpose: ContentPurpose::RoostUpdate,
        };
        let first = branch
            .history(&id, None)
            .unwrap()
            .seal(frame, &[3; 32], b"before")
            .unwrap();
        let second = branch
            .history(&id, Some(&revoked))
            .unwrap()
            .seal(frame, &[3; 32], b"after")
            .unwrap();
        assert_eq!(&*bob_ring.open(frame, &[3; 32], &first).unwrap(), b"before");
        assert!(bob_ring.open(frame, &[3; 32], &second).is_err());
        let cut = decode_id(&again.cuts[1]).unwrap();
        let grant = owner
            .send_reader(&branch.session(&id, cut).unwrap(), reader.device)
            .unwrap();
        bob_ring
            .install(
                reader
                    .receive_reader(&id, cut, owner.device, &grant)
                    .unwrap(),
                1,
            )
            .unwrap();
        assert_eq!(&*bob_ring.open(frame, &[3; 32], &second).unwrap(), b"after");
        assert!(bob_ring.authorize_author(&view, reader.device).is_err());
    }

    #[test]
    fn issuer_retirement_preserves_machine_restart_and_grants_but_not_new_admission() {
        let ledger: Value = serde_json::from_str(include_str!(
            "../../../../../../packages/e2ee-core/test/ledger-v2-vector.json"
        ))
        .unwrap();
        let genesis = fixed(&ledger["genesis"]["recordHash"]);
        let prefix = |n: usize| {
            let records: Vec<_> = ledger["records"].as_array().unwrap()[..n]
                .iter()
                .map(bytes)
                .collect();
            LedgerView::verify_ledger(
                genesis,
                &records.iter().map(Vec::as_slice).collect::<Vec<_>>(),
                LedgerTip {
                    length: n as u64,
                    head: fixed(&ledger["recordHashes"][n - 1]),
                },
                &ProtocolProfile::LODY_V1,
            )
            .unwrap()
        };
        let view = prefix(10);
        let latest = prefix(11);
        let device = |name: &str| {
            ledger["devices"]
                .as_array()
                .unwrap()
                .iter()
                .find(|d| d["name"] == name)
                .unwrap()
        };
        let phone = device("owner-phone");
        let from = Personal {
            view: &view,
            device: &fixed(&phone["deviceId"]),
            signature: &fixed(&phone["signatureSeed"]),
            encryption: &fixed(&phone["encryptionSeed"]),
        };
        let machine = device("owner-machine-2-replace");
        let seed = fixed(&machine["encryptionSeed"]);
        let scope = PairScope {
            genesis,
            member: view.active_device(from.device).unwrap().membership_id,
            version: [2; 16],
            machine: fixed(&machine["deviceId"]),
        };
        let id = scope.new_session().unwrap();
        let branch = MachineBranch::derive_for_owner(scope, &[1; 32]).unwrap();
        let env = from.send_machine(&branch).unwrap();
        let bob = device("bob");
        let to = Personal {
            view: &latest,
            device: &fixed(&bob["deviceId"]),
            signature: &fixed(&bob["signatureSeed"]),
            encryption: &fixed(&bob["encryptionSeed"]),
        };
        let key = branch.session(&id, [0; 16]).unwrap();
        let grant = from.send_reader(&key, to.device).unwrap();
        assert!(
            MachineBranch::receive(&view, scope, from.device, &scope.machine, &seed, &env).is_ok()
        );
        assert!(
            MachineBranch::receive(&latest, scope, from.device, &scope.machine, &seed, &env)
                .is_err()
        );
        let restored =
            MachineBranch::reopen(&latest, scope, from.device, &scope.machine, &seed, &env)
                .unwrap();
        let reader = to
            .receive_reader(&id, [0; 16], from.device, &grant)
            .unwrap();
        let mut ring = Keyring::new(reader, 0);
        ring.install(restored.session(&id, [0; 16]).unwrap(), 0)
            .unwrap();
        assert!(
            MachineBranch::reopen(&prefix(14), scope, from.device, &scope.machine, &seed, &env)
                .is_err()
        );
    }

    #[test]
    fn machine_reads_ts_delivery_and_reproduces_cross_epoch_frames_without_releasing_the_user_key()
    {
        let v: Value = serde_json::from_str(include_str!(
            "../../../../../../packages/e2ee-core/test/private-session-vector.json"
        ))
        .unwrap();
        let ledger: Value = serde_json::from_str(include_str!(
            "../../../../../../packages/e2ee-core/test/ledger-v2-vector.json"
        ))
        .unwrap();
        let scope = PairScope {
            genesis: fixed(&v["scope"]["genesis"]),
            member: fixed(&v["scope"]["member"]),
            version: fixed(&v["scope"]["version"]),
            machine: fixed(&v["scope"]["machine"]),
        };
        let sender = fixed(&v["sender"]);
        let machine = ledger["devices"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["name"] == "owner-machine-1")
            .unwrap();
        let seed = fixed(&machine["encryptionSeed"]);
        let prefix = |n: usize| {
            let records: Vec<_> = ledger["records"].as_array().unwrap()[..n]
                .iter()
                .map(bytes)
                .collect();
            LedgerView::verify_ledger(
                scope.genesis,
                &records.iter().map(Vec::as_slice).collect::<Vec<_>>(),
                LedgerTip {
                    length: n as u64,
                    head: fixed(&ledger["recordHashes"][n - 1]),
                },
                &ProtocolProfile::lody_v1(),
            )
            .unwrap()
        };
        let view = prefix(9);
        let mut envelope = bytes(&v["envelope"]);
        let accepted =
            MachineBranch::receive(&view, scope, &sender, &scope.machine, &seed, &envelope)
                .unwrap();
        let personal = MachineBranch::derive_for_owner(scope, &fixed(&v["user"])).unwrap();
        let ring = |p: &MachineBranch| Keyring::new(p.session("A", [0; 16]).unwrap(), 0);
        let mut cli = ring(&accepted);
        let mut owner = ring(&personal);
        let previous_reader = ring(&personal);
        let sibling = Keyring::new(personal.session("B", [0; 16]).unwrap(), 0);
        let rotated = [0x55; 16];
        cli.install(accepted.session("A", rotated).unwrap(), 1)
            .unwrap();
        owner
            .install(personal.session("A", rotated).unwrap(), 1)
            .unwrap();
        assert_eq!(
            cli.install(accepted.session("A", [1; 16]).unwrap(), 1),
            Err(PrivateError::Conflict)
        );
        cli.install(accepted.session("A", [0; 16]).unwrap(), 0)
            .unwrap();
        cli.authorize_author(&view, &sender).unwrap();
        cli.authorize_author(&view, &scope.machine).unwrap();
        assert!(
            cli.authorize_author(&view, &fixed(&ledger["devices"][1]["deviceId"]))
                .is_err()
        );
        for row in v["contents"].as_array().unwrap() {
            let target = FrameScope {
                genesis: &scope.genesis,
                epoch: row["epoch"].as_u64().unwrap() as u32,
                resource: row["resource"].as_str().unwrap(),
                purpose: ContentPurpose::RoostUpdate,
            };
            let w = fixed(&row["workspace"]);
            let frame = bytes(&row["frame"]);
            let plain = bytes(&row["plain"]);
            assert_eq!(*cli.open(target, &w, &frame).unwrap(), plain);
            assert!(sibling.open(target, &w, &frame).is_err());
            assert!(cli.open(target, &[0; 32], &frame).is_err());
            assert!(
                cli.open(
                    FrameScope {
                        purpose: ContentPurpose::DocUpdate,
                        ..target
                    },
                    &w,
                    &frame
                )
                .is_err()
            );
            let author = if target.epoch == 9 {
                &cli
            } else {
                &previous_reader
            };
            assert_eq!(
                previous_reader.open(target, &w, &frame).is_ok(),
                target.epoch != 9
            );
            let nonce = frame[HEADER..HEADER + 24].try_into().unwrap();
            // Recreate the exact TS fixture, including its public nonce, only in this test.
            assert_eq!(
                author.seal_with_nonce(target, &w, &plain, nonce).unwrap(),
                frame
            );
            let reply = cli.seal(target, &w, &plain).unwrap();
            assert_eq!(*owner.open(target, &w, &reply).unwrap(), plain);
            assert!(previous_reader.open(target, &w, &reply).is_err());
        }
        // The same physical machine is replaced at position 9. The old fingerprint is terminal.
        assert!(
            MachineBranch::receive(
                &prefix(10),
                scope,
                &sender,
                &scope.machine,
                &seed,
                &envelope
            )
            .is_err()
        );
        envelope[180] ^= 1;
        assert!(
            MachineBranch::receive(&view, scope, &sender, &scope.machine, &seed, &envelope)
                .is_err()
        );
    }
}
