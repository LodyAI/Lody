//! Owner and reader operations. Only encrypted originals leave the personal host.
use super::*;
use loro_e2ee_core::{
    ProtocolProfile,
    content::{
        ContentError, ContentErrorKind, derive_content_key_v1, open_content_v1,
        parse_p384_signing_key, seal_content_v1_with_nonce,
    },
    pq_sig::{derive_device_p384_key, device_sign},
    xwing_hpke::{EKM_LEN, seal_key_with_ekm},
};
use sha2::{Digest, Sha256};
const SHARE: &[u8] = b"lody-private-session/workspace-share/v1\0";

pub struct Personal<'a> {
    pub view: &'a LedgerView,
    pub device: &'a [u8; 32],
    pub encryption: &'a [u8; 32],
    pub signature: &'a [u8; 32],
}
impl Personal<'_> {
    fn packet(
        &self,
        kind: u8,
        scope: PairScope,
        context: &[u8],
        peer: &[u8; 32],
        outgoing: bool,
    ) -> Result<Vec<u8>> {
        let (sender, recipient) = if outgoing {
            (self.device, peer)
        } else {
            (peer, self.device)
        };
        // A reading grant is bound to a verified owner policy and its exact cuts.
        // Removing its signer cannot invalidate previously released history.
        let from = self
            .view
            .historical_device(sender)
            .ok_or(PrivateError::Unauthorized)?;
        let to = self
            .view
            .active_device(recipient)
            .ok_or(PrivateError::Unauthorized)?;
        if scope.genesis != self.view.genesis()
            || from.kind != DeviceKind::Personal
            || from.membership_id != scope.member
            || ((outgoing || kind != 3) && !self.view.content_permissions(sender).0)
            || !match kind {
                1 => to.kind == DeviceKind::Personal && to.membership_id == scope.member,
                2 => to.kind == DeviceKind::Machine && recipient == &scope.machine,
                3 => to.kind == DeviceKind::Personal,
                _ => false,
            }
        {
            return Err(PrivateError::Unauthorized);
        }
        Ok([&[kind][..], sender, recipient, context].concat())
    }
    fn wrap(&self, mut aad: Vec<u8>, recipient: &[u8; 32], secret: &[u8; 32]) -> Result<Vec<u8>> {
        let to = self
            .view
            .active_device(recipient)
            .ok_or(PrivateError::Unauthorized)?;
        let mut random = Zeroizing::new([0; EKM_LEN]);
        getrandom::fill(&mut *random).map_err(|_| PrivateError::Unavailable)?;
        let sealed = seal_key_with_ekm(
            to.key_bundle.encryption_public_key(),
            &random,
            HPKE,
            &aad,
            secret,
        )
        .map_err(|_| PrivateError::Unavailable)?;
        aad.extend_from_slice(&sealed);
        let signature = device_sign(self.signature, &ProtocolProfile::LODY_V1, DELIVERY, &aad)
            .map_err(|_| PrivateError::Unavailable)?;
        aad.extend_from_slice(&signature);
        Ok(aad)
    }
    fn unwrap(&self, aad: &[u8], sender: &[u8; 32], frame: &[u8]) -> Result<Secret> {
        if frame.len() != aad.len() + ENC_LEN + FIXED_KEY_CT_LEN + SIGNATURE
            || !frame.starts_with(aad)
        {
            return Err(PrivateError::Context);
        }
        let (unsigned, sig) = frame.split_at(frame.len() - SIGNATURE);
        device_verify(
            self.view
                .historical_device_signing_key(sender)
                .ok_or(PrivateError::Unauthorized)?,
            DELIVERY,
            unsigned,
            sig,
        )
        .map_err(|_| PrivateError::Authentication)?;
        let (enc, ct) = unsigned[aad.len()..].split_at(ENC_LEN);
        open_key(self.encryption, enc, HPKE, aad, ct).map_err(|_| PrivateError::Authentication)
    }
    pub fn send_user(&self, scope: PairScope, to: &[u8; 32], key: &[u8; 32]) -> Result<Vec<u8>> {
        self.wrap(
            self.packet(1, scope, &scope.encode()[..64], to, true)?,
            to,
            key,
        )
    }
    pub fn receive_user(&self, scope: PairScope, from: &[u8; 32], frame: &[u8]) -> Result<Secret> {
        self.unwrap(
            &self.packet(1, scope, &scope.encode()[..64], from, false)?,
            from,
            frame,
        )
    }
    pub fn send_machine(&self, branch: &MachineBranch) -> Result<Vec<u8>> {
        let scope = branch.scope;
        self.wrap(
            self.packet(2, scope, &scope.encode(), &scope.machine, true)?,
            &scope.machine,
            &branch.key,
        )
    }
    pub fn send_reader(&self, key: &ReadingKey, to: &[u8; 32]) -> Result<Vec<u8>> {
        if key.control {
            return Err(PrivateError::Context);
        }
        self.wrap(
            self.packet(3, key.scope, &key.context, to, true)?,
            to,
            &key.key,
        )
    }
    pub fn receive_reader(
        &self,
        session: &str,
        cut: [u8; 16],
        sender: &[u8; 32],
        frame: &[u8],
    ) -> Result<ReadingKey> {
        let mut key = self.reader(session, cut)?;
        key.key = self.unwrap(
            &self.packet(3, key.scope, &key.context, sender, false)?,
            sender,
            frame,
        )?;
        Ok(key)
    }
    fn reader(&self, session: &str, cut: [u8; 16]) -> Result<ReadingKey> {
        let scope = PairScope::parse(self.view.genesis(), session)?;
        let mut context = scope.encode();
        context.push(session.len() as u8);
        context.extend_from_slice(session.as_bytes());
        context.extend_from_slice(&cut);
        Ok(ReadingKey {
            scope,
            context,
            control: false,
            key: Zeroizing::new([0; 32]),
            session: session.to_owned(),
            cut,
        })
    }
    pub fn publish(&self, key: &ReadingKey, epoch: u32, w: &[u8; 32]) -> Result<Vec<u8>> {
        let author = self
            .view
            .active_device(self.device)
            .ok_or(PrivateError::Unauthorized)?;
        if key.control
            || author.kind != DeviceKind::Personal
            || author.membership_id != key.scope.member
            || key.scope.genesis != self.view.genesis()
            || !self.view.content_permissions(self.device).0
        {
            return Err(PrivateError::Unauthorized);
        }
        let id = format!(
            "private-share:{}",
            hex::encode(Sha256::digest(&key.context))
        );
        let kind = ContentPurpose::DocUpdate;
        let doc = derive_content_key_v1(w, &key.scope.genesis, epoch, &id, kind)
            .map_err(|_| PrivateError::Unavailable)?;
        let scalar = derive_device_p384_key(self.signature, &ProtocolProfile::LODY_V1);
        let (signer, _) = parse_p384_signing_key(scalar.private_scalar())
            .map_err(|_| PrivateError::Unavailable)?;
        let mut nonce = [0; 24];
        getrandom::fill(&mut nonce).map_err(|_| PrivateError::Unavailable)?;
        seal_content_v1_with_nonce(
            &doc,
            &key.scope.genesis,
            epoch,
            &id,
            kind,
            None,
            self.device,
            &signer,
            SHARE,
            &key.key[..],
            &nonce,
        )
        .map_err(|_| PrivateError::Unavailable)
    }
    pub fn read_publication(
        &self,
        session: &str,
        cut: [u8; 16],
        frame: &[u8],
        epoch: impl FnOnce(u32) -> Option<Secret>,
    ) -> Result<ReadingKey> {
        let mut key = self.reader(session, cut)?;
        let id = format!(
            "private-share:{}",
            hex::encode(Sha256::digest(&key.context))
        );
        let kind = ContentPurpose::DocUpdate;
        let denied = || ContentError {
            kind: ContentErrorKind::Unauthorized,
            message: "private share unavailable".into(),
        };
        let (plain, _) = open_content_v1(
            frame,
            &key.scope.genesis,
            &id,
            kind,
            None,
            SHARE,
            |_, signer| {
                let author = self.view.historical_device(signer).ok_or_else(denied)?;
                if author.kind != DeviceKind::Personal || author.membership_id != key.scope.member {
                    return Err(denied());
                }
                self.view
                    .historical_device_signing_key(signer)
                    .ok_or_else(denied)?
                    .try_into()
                    .map_err(|_| denied())
            },
            |n| {
                let w = epoch(n).ok_or_else(denied)?;
                derive_content_key_v1(&w, &key.scope.genesis, n, &id, kind)
            },
        )
        .map_err(|_| PrivateError::Authentication)?;
        let bytes = Zeroizing::new(plain);
        if bytes.len() != 32 {
            return Err(PrivateError::Context);
        }
        key.key.copy_from_slice(&bytes);
        Ok(key)
    }
}
