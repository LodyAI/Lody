//! Canonical routes and owner-signed sharing snapshots shared by both engines.
use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use loro_e2ee_core::{ProtocolProfile, pq_sig::device_sign};
use serde::{Deserialize, Serialize};
const POLICY: &[u8] = b"lody-private-session/policy/v1\0";

pub fn decode_id<const N: usize>(id: &str) -> Result<[u8; N]> {
    if id.len() != 2 * N || id.bytes().any(|b| b.is_ascii_uppercase()) {
        return Err(PrivateError::Context);
    }
    let mut bytes = [0; N];
    hex::decode_to_slice(id, &mut bytes).map_err(|_| PrivateError::Context)?;
    Ok(bytes)
}
pub fn private_resource(resource: &str) -> Option<(&str, bool)> {
    if let Some(id) = resource
        .strip_prefix("doc:session-")
        .filter(|id| id.starts_with("ps1_"))
    {
        return Some((id, true));
    }
    resource
        .strip_prefix("roost:")?
        .split_once(":sh:")
        .map(|(_, id)| (id, false))
        .filter(|(id, _)| id.starts_with("ps1_"))
}
impl PairScope {
    pub fn parse(genesis: [u8; 32], id: &str) -> Result<Self> {
        if !id.starts_with("ps1_") || id.len() != 122 || !id.is_ascii() {
            return Err(PrivateError::Context);
        }
        let member = decode_id(&id[4..36])?;
        let raw = URL_SAFE_NO_PAD
            .decode(&id[36..])
            .map_err(|_| PrivateError::Context)?;
        if raw.len() != 64 {
            return Err(PrivateError::Context);
        }
        Ok(Self {
            genesis,
            member,
            version: raw[..16].try_into().map_err(|_| PrivateError::Context)?,
            machine: raw[16..48].try_into().map_err(|_| PrivateError::Context)?,
        })
    }
    pub fn new_session(&self) -> Result<String> {
        let mut salt = [0; 16];
        getrandom::fill(&mut salt).map_err(|_| PrivateError::Unavailable)?;
        Ok(format!(
            "ps1_{}{}",
            hex::encode(self.member),
            URL_SAFE_NO_PAD.encode([&self.version[..], &self.machine, &salt].concat())
        ))
    }
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub revision: u64,
    pub previous: String,
    pub request: String,
    pub audience: Vec<String>,
    pub cuts: Vec<String>,
    pub sender: String,
    pub signature: String,
}
impl Policy {
    fn bytes(&self, genesis: [u8; 32], session: &str) -> Result<Vec<u8>> {
        serde_json::to_vec(&(
            hex::encode(genesis),
            session,
            self.revision,
            &self.previous,
            &self.request,
            &self.audience,
            &self.cuts,
            &self.sender,
        ))
        .map_err(|_| PrivateError::Context)
    }
    pub fn verify(&self, view: &LedgerView, session: &str, old: Option<&Self>) -> Result<()> {
        let pair = PairScope::parse(view.genesis(), session)?;
        if self.revision == 0
            || self.revision > 9_007_199_254_740_991
            || decode_id::<16>(&self.request)? == [0; 16]
            || self.cuts.is_empty()
            || self.cuts.len() > 128
            || self.cuts.len() as u64 > self.revision + 1
            || decode_id::<16>(&self.cuts[0])? != [0; 16]
            || self.audience.len() > 128
        {
            return Err(PrivateError::Context);
        }
        decode_id::<16>(&self.previous)?;
        for (i, c) in self.cuts.iter().enumerate() {
            decode_id::<16>(c)?;
            if self.cuts[..i].contains(c) {
                return Err(PrivateError::Conflict);
            }
        }
        for (i, id) in self.audience.iter().enumerate() {
            if id == "workspace" && self.audience.len() == 1 {
                continue;
            }
            if decode_id::<16>(id)? == pair.member || i > 0 && self.audience[i - 1] >= *id {
                return Err(PrivateError::Context);
            }
        }
        if let Some(prev) = old
            && (self.revision < prev.revision
                || self.revision == prev.revision && self.signature != prev.signature
                || self.revision == prev.revision + 1 && self.previous != prev.request
                || !self.cuts.starts_with(&prev.cuts))
        {
            return Err(PrivateError::Conflict);
        }
        let sender = decode_id(&self.sender)?;
        let author = view
            .historical_device(&sender)
            .ok_or(PrivateError::Unauthorized)?;
        if author.kind != DeviceKind::Personal || author.membership_id != pair.member {
            return Err(PrivateError::Unauthorized);
        }
        device_verify(
            view.historical_device_signing_key(&sender)
                .ok_or(PrivateError::Unauthorized)?,
            POLICY,
            &self.bytes(view.genesis(), session)?,
            &decode_id::<96>(&self.signature)?,
        )
        .map_err(|_| PrivateError::Authentication)
    }
    pub fn prepare(
        view: &LedgerView,
        session: &str,
        old: Option<&Self>,
        mut audience: Vec<String>,
        sender: &[u8; 32],
        seed: &[u8; 32],
    ) -> Result<Self> {
        if let Some(p) = old {
            p.verify(view, session, None)?
        }
        audience.sort();
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce).map_err(|_| PrivateError::Unavailable)?;
        let request = hex::encode(nonce);
        let mut cuts = old.map_or_else(|| vec![hex::encode([0; 16])], |p| p.cuts.clone());
        if !audience.iter().any(|id| id == "workspace")
            && old.is_some_and(|p| p.audience.iter().any(|id| !audience.contains(id)))
        {
            cuts.push(request.clone());
        }
        let mut p = Self {
            revision: old.map_or(1, |p| p.revision + 1),
            previous: old.map_or_else(|| hex::encode([0; 16]), |p| p.request.clone()),
            request,
            cuts,
            audience,
            sender: hex::encode(sender),
            signature: String::new(),
        };
        p.signature = hex::encode(
            device_sign(
                seed,
                &ProtocolProfile::LODY_V1,
                POLICY,
                &p.bytes(view.genesis(), session)?,
            )
            .map_err(|_| PrivateError::Unavailable)?,
        );
        p.verify(view, session, old)?;
        Ok(p)
    }
}
impl MachineBranch {
    pub fn history(&self, session: &str, policy: Option<&Policy>) -> Result<Keyring> {
        let mut ring = Keyring::new(self.session(session, [0; 16])?, 0);
        if let Some(p) = policy {
            for (i, id) in p.cuts.iter().enumerate().skip(1) {
                ring.install(self.session(session, decode_id(id)?)?, i as u64)?;
            }
        }
        Ok(ring)
    }
}
