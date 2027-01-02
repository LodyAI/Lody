//! Personal-side private rooms. Local frame lookup never calls Convex.
//! Persist only authenticated encrypted originals and signed sharing snapshots.
use super::{
    LoroE2eeRuntimeEngine as Engine, custody::UnsealedWorkspaceCustody as Custody,
    desktop_lifecycle::validate_workspace_id,
};
use crate::{e2ee_endpoints::E2eeConvexEndpoint as Endpoint, util::random_bytes};
use lody_core::e2ee::private_session::{
    Keyring, MachineBranch, PairScope, Personal, Policy, decode_id,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult as Result, PrivateFrame, PrivateFrameError,
    PrivateRoomKeys, WorkspaceId,
};
use loro_e2ee_core::protocol::ledger::{DeviceKind, LedgerView};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap, fs, future::Future, path::PathBuf, pin::Pin, sync::atomic::Ordering,
};
use zeroize::Zeroizing;

#[derive(Deserialize, Serialize)]
struct Grant {
    sender: String,
    frames: Vec<String>,
}
#[derive(Deserialize, Serialize)]
struct State {
    policy: Policy,
    grant: Option<Grant>,
}
#[derive(Deserialize, Serialize)]
struct Original {
    version: String,
    frame: String,
}
/// Keys of private conversations in use, so the shared engine never waits for custody.
#[derive(Default)]
pub(super) struct LoadedRings {
    rings: BTreeMap<(WorkspaceId, String), LoadedRing>,
    ws_gens: BTreeMap<WorkspaceId, u64>,
}

struct LoadedRing {
    generation: u64,
    ws_generation: u64,
    device: [u8; 32],
    view: LedgerView,
    history: Keyring,
    /// Absent for a reader, who may not write either.
    control: Option<Keyring>,
}
impl LoadedRings {
    pub(super) fn clear(&mut self) {
        self.rings.clear();
    }

    pub(super) fn ws_gen(&self, ws: &WorkspaceId) -> u64 {
        self.ws_gens.get(ws).copied().unwrap_or(0)
    }

    pub(super) fn reset_workspace(&mut self, ws: &WorkspaceId) {
        let next = self.ws_gen(ws).saturating_add(1);
        self.ws_gens.insert(ws.clone(), next);
        self.rings.retain(|(ring_ws, _), _| ring_ws != ws);
    }
}

struct Host<'a> {
    engine: &'a Engine,
    ws: &'a WorkspaceId,
    generation: u64,
    ws_generation: u64,
    custody: &'a Custody,
    me: Personal<'a>,
    dir: PathBuf,
}
pub(super) fn pending() -> PortError {
    PortError::new(PortErrorKind::Conflict, "e2ee_private-key-pending")
}
fn bad<T>(_: T) -> PortError {
    pending()
}
fn field<'a>(row: &'a Value, name: &str) -> Result<&'a str> {
    row[name].as_str().ok_or_else(pending)
}
impl<'a> Host<'a> {
    fn new(
        engine: &'a Engine,
        ws: &'a WorkspaceId,
        c: &'a Custody,
        view: &'a LedgerView,
    ) -> Result<Self> {
        let own = view.active_device(&c.device_id).ok_or_else(pending)?;
        if own.kind != DeviceKind::Personal
            || own.membership_id != c.member_id
            || view.genesis() != c.scope.group_id
        {
            return Err(pending());
        }
        let me = Personal {
            view,
            device: &c.device_id,
            encryption: &c.secrets.encryption_seed,
            signature: &c.secrets.signature_seed,
        };
        let dir = engine
            .scoped_dir()
            .ok_or_else(pending)?
            .join("private-sessions")
            .join(hex::encode(
                Sha256::new()
                    .chain_update(view.genesis())
                    .chain_update(c.device_id)
                    .chain_update(c.member_id)
                    .finalize(),
            ));
        let generation = engine.logout_gen.load(Ordering::SeqCst);
        let ws_generation = engine.private_rings.lock().ws_gen(ws);
        Ok(Self {
            engine,
            ws,
            generation,
            ws_generation,
            custody: c,
            me,
            dir,
        })
    }
    fn fence_with_rings(&self, rings: &LoadedRings) -> Result<()> {
        if self.generation != self.engine.logout_gen.load(Ordering::SeqCst)
            || self.engine.logout_in_progress.load(Ordering::SeqCst) != 0
            || self.ws_generation != rings.ws_gen(self.ws)
        {
            return Err(pending());
        }
        Ok(())
    }
    fn fence(&self) -> Result<()> {
        let rings = self.engine.private_rings.lock();
        self.fence_with_rings(&rings)
    }
    fn load<T: serde::de::DeserializeOwned>(&self, name: &str) -> Result<Option<T>> {
        self.fence()?;
        let path = self.dir.join(name);
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Ok(m) if m.is_file() && m.len() <= 600000 => {
                serde_json::from_slice(&fs::read(path).map_err(bad)?)
                    .map(Some)
                    .map_err(bad)
            }
            _ => Err(pending()),
        }
    }
    fn save(&self, name: &str, value: &impl Serialize) -> Result<()> {
        self.fence()?;
        super::custody::write_atomic_0600(
            &self.dir.join(name),
            &serde_json::to_vec(value).map_err(bad)?,
        )
    }
    fn scope(&self, id: &str) -> Result<PairScope> {
        PairScope::parse(self.me.view.genesis(), id).map_err(bad)
    }
    fn installed(&self) -> Result<Option<Original>> {
        self.load("user")
    }
    fn user(&self, scope: PairScope) -> Result<Zeroizing<[u8; 32]>> {
        let row = self.installed()?.ok_or_else(pending)?;
        if scope.version != decode_id::<16>(&row.version).map_err(bad)?
            || scope.member != self.custody.member_id
        {
            return Err(pending());
        }
        self.me
            .receive_user(scope, self.me.device, &hex::decode(row.frame).map_err(bad)?)
            .map_err(bad)
    }
    fn branch(&self, scope: PairScope) -> Result<MachineBranch> {
        MachineBranch::derive_for_owner(scope, &*self.user(scope)?).map_err(bad)
    }
    fn pinned(&self, id: &str) -> Result<Option<State>> {
        self.scope(id)?;
        let state: Option<State> = self.load(id)?;
        if let Some(s) = &state {
            s.policy.verify(self.me.view, id, None).map_err(bad)?
        }
        Ok(state)
    }
    fn ring(&self, id: &str, control: bool, state: Option<&State>) -> Result<Keyring> {
        let scope = self.scope(id)?;
        if scope.member == self.custody.member_id {
            let branch = self.branch(scope)?;
            if control {
                return Ok(Keyring::new(branch.control(id).map_err(bad)?, 0));
            }
            return branch.history(id, state.map(|s| &s.policy)).map_err(bad);
        }
        if control {
            return Err(pending());
        }
        let s = state.ok_or_else(pending)?;
        let grant = s.grant.as_ref().ok_or_else(pending)?;
        let workspace = s.policy.audience.iter().any(|m| m == "workspace");
        if (!workspace
            && !s
                .policy
                .audience
                .contains(&hex::encode(self.custody.member_id)))
            || grant.frames.len() != s.policy.cuts.len()
        {
            return Err(pending());
        }
        let mut ring: Option<Keyring> = None;
        for (i, (cut, frame)) in s.policy.cuts.iter().zip(&grant.frames).enumerate() {
            if frame.len() > 4096 {
                return Err(pending());
            }
            let frame = hex::decode(frame).map_err(bad)?;
            let cut = decode_id(cut).map_err(bad)?;
            let key = if workspace {
                self.me.read_publication(id, cut, &frame, |n| {
                    self.custody.open_epoch_by_number(n).ok().flatten()
                })
            } else {
                self.me
                    .receive_reader(id, cut, &decode_id(&grant.sender).map_err(bad)?, &frame)
            }
            .map_err(bad)?;
            if let Some(r) = &mut ring {
                r.install(key, i as u64).map_err(bad)?
            } else {
                ring = Some(Keyring::new(key, 0))
            }
        }
        ring.ok_or_else(pending)
    }
    async fn call(&self, endpoint: Endpoint) -> Result<Value> {
        self.fence()?;
        let value = self
            .engine
            .require_cloud_rpc()?
            .call_e2ee_endpoint(endpoint)
            .await?;
        self.fence()?;
        Ok(value)
    }
    async fn fetch(&self, id: &str) -> Result<Option<State>> {
        let reply = self
            .call(Endpoint::PrivatePolicy {
                workspace_id: self.ws.0.clone(),
                credential: self.custody.credential_hex.clone(),
                args: json!({"session":id}),
            })
            .await?;
        let state: Option<State> = serde_json::from_value(reply).map_err(bad)?;
        if let Some(next) = &state {
            self.accept(id, next)?
        } else if self.pinned(id)?.is_some() {
            return Err(pending());
        }
        Ok(state)
    }
    fn accept(&self, id: &str, next: &State) -> Result<()> {
        let _lock = self.engine.private_install.lock();
        let prev = self.pinned(id)?;
        next.policy
            .verify(self.me.view, id, prev.as_ref().map(|s| &s.policy))
            .map_err(bad)?;
        self.ring(id, false, Some(next))?;
        self.save(id, next)?;
        if self.loaded(id) {
            self.load_ring(id)?;
        }
        Ok(())
    }
    fn loaded(&self, id: &str) -> bool {
        let key = (self.ws.clone(), id.to_owned());
        let rings = self.engine.private_rings.lock();
        let current = self.engine.logout_gen.load(Ordering::SeqCst);
        let ws_gen = rings.ws_gen(self.ws);
        rings
            .rings
            .get(&key)
            .is_some_and(|r| r.generation == current && r.ws_generation == ws_gen)
    }
    fn load_ring(&self, id: &str) -> Result<()> {
        let state = self.pinned(id)?;
        let owned = self.scope(id)?.member == self.custody.member_id;
        let ring = LoadedRing {
            generation: self.generation,
            ws_generation: self.ws_generation,
            device: *self.me.device,
            view: self.me.view.clone(),
            history: self.ring(id, false, state.as_ref())?,
            control: owned
                .then(|| self.ring(id, true, state.as_ref()))
                .transpose()?,
        };
        let key = (self.ws.clone(), id.to_owned());
        let mut rings = self.engine.private_rings.lock();
        self.fence_with_rings(&rings)?;
        rings.rings.insert(key, ring);
        Ok(())
    }
    async fn put(&self, to: &[u8; 32], version: &str, frame: String, init: bool) -> Result<()> {
        let mut args = json!({"recipient":hex::encode(to),"version":version,"frameHex":frame});
        if init {
            crate::util::json_set(&mut args, "expectedVersion", Value::Null)?;
        }
        let receipt = self
            .call(Endpoint::PrivatePut {
                workspace_id: self.ws.0.clone(),
                credential: self.custody.credential_hex.clone(),
                args,
            })
            .await?;
        if receipt.get("current").unwrap_or(&serde_json::Value::Null) != version
            || !matches!(
                receipt.get("status").and_then(serde_json::Value::as_str),
                Some("stored" | "replayed")
            )
        {
            return Err(pending());
        }
        Ok(())
    }
    async fn initialize(&self) -> Result<PairScope> {
        let member = self.custody.member_id;
        let mut scope = PairScope {
            member,
            genesis: self.me.view.genesis(),
            version: [0; 16],
            machine: [0; 32],
        };
        if let Some(row) = self.installed()? {
            scope.version = decode_id(&row.version).map_err(bad)?;
            self.user(scope)?;
            return Ok(scope);
        }
        let head = self
            .call(Endpoint::PrivateRead {
                workspace_id: self.ws.0.clone(),
                credential: self.custody.credential_hex.clone(),
                args: json!({"membershipId":hex::encode(member)}),
            })
            .await?;
        let key = if head.is_null() {
            scope.version = random_bytes()?;
            let key = Zeroizing::new(random_bytes::<32>()?);
            self.put(
                self.me.device,
                &hex::encode(scope.version),
                hex::encode(
                    self.me
                        .send_user(scope, self.me.device, &key)
                        .map_err(bad)?,
                ),
                true,
            )
            .await?;
            key
        } else {
            scope.version = decode_id(field(&head, "version")?).map_err(bad)?;
            let d = head.get("delivery").unwrap_or(&serde_json::Value::Null);
            self.me
                .receive_user(
                    scope,
                    &decode_id(field(d, "sender")?).map_err(bad)?,
                    &hex::decode(field(d, "frameHex")?).map_err(bad)?,
                )
                .map_err(bad)?
        };
        let _lock = self.engine.private_install.lock();
        if self.installed()?.is_none() {
            self.save(
                "user",
                &Original {
                    version: hex::encode(scope.version),
                    frame: hex::encode(
                        self.me
                            .send_user(scope, self.me.device, &key)
                            .map_err(bad)?,
                    ),
                },
            )?;
        }
        self.user(scope)?;
        Ok(scope)
    }
    // A restart may happen between reserving a route and the first delivery.
    // Only local selections, never remote directory hints, authorize machine delivery.
    async fn resume_deliveries(&self) -> Result<()> {
        let Some(row) = self.installed()? else {
            return Ok(());
        };
        let mut scope = PairScope {
            genesis: self.me.view.genesis(),
            member: self.custody.member_id,
            version: decode_id(&row.version).map_err(bad)?,
            machine: [0; 32],
        };
        let key = self.user(scope)?;
        let mut result = Ok(());
        for d in self.me.view.inspect_state().devices.values() {
            match d.kind {
                DeviceKind::Personal
                    if d.membership_id == scope.member && &d.device_id != self.me.device => {}
                DeviceKind::Machine
                    if self.load::<bool>(&format!(
                        "target-{}-{}",
                        row.version,
                        hex::encode(d.device_id)
                    ))? == Some(true) =>
                {
                    scope.machine = d.device_id;
                }
                _ => continue,
            }
            if let Err(err) = self
                .deliver_one(scope, &key, &row.version, d.device_id)
                .await
            {
                self.fence()?;
                result = Err(err);
            }
        }
        result
    }
    async fn deliver(&self, id: &str) -> Result<()> {
        let scope = self.scope(id)?;
        let key = self.user(scope)?;
        let version = hex::encode(scope.version);
        let devices = self.me.view.inspect_state().devices;
        // Another device may already have populated one immutable slot.
        // A missing receipt must not prevent unrelated recipients from syncing.
        let mut result = Ok(());
        for to in std::iter::once(scope.machine).chain(
            devices
                .values()
                .filter(|d| {
                    d.kind == DeviceKind::Personal
                        && d.membership_id == scope.member
                        && &d.device_id != self.me.device
                })
                .map(|d| d.device_id),
        ) {
            if let Err(err) = self.deliver_one(scope, &key, &version, to).await {
                self.fence()?;
                result = Err(err);
            }
        }
        result
    }
    async fn deliver_one(
        &self,
        scope: PairScope,
        key: &[u8; 32],
        version: &str,
        to: [u8; 32],
    ) -> Result<()> {
        let name = format!("{}-{}", version, hex::encode(to));
        let done = format!("ok-{name}");
        if self.load::<bool>(&done)? == Some(true) {
            return Ok(());
        }
        let frame = {
            let _lock = self.engine.private_install.lock();
            if let Some(frame) = self.load::<String>(&name)? {
                frame
            } else {
                let bytes = if to == scope.machine {
                    self.me.send_machine(&self.branch(scope)?)
                } else {
                    self.me.send_user(scope, &to, key)
                }
                .map_err(bad)?;
                let frame = hex::encode(bytes);
                self.save(&name, &frame)?;
                frame
            }
        };
        self.put(&to, version, frame, false).await?;
        self.save(&done, &true)
    }
}
impl Host<'_> {
    async fn directory(&self) -> Result<Value> {
        let member = hex::encode(self.custody.member_id);
        let mut ids = Vec::new();
        let mut after = String::new();
        loop {
            let page = self
                .call(Endpoint::PrivateDirectory {
                    workspace_id: self.ws.0.clone(),
                    credential: self.custody.credential_hex.clone(),
                    args: json!({"after":after}),
                })
                .await?;
            for h in page
                .get("heads")
                .and_then(serde_json::Value::as_array)
                .ok_or_else(pending)?
            {
                let id = field(h, "session")?;
                if let Ok(scope) = self.scope(id) {
                    ids.push(id.to_owned());
                    if let Ok(prev) = self.pinned(id)
                        && (scope.member == self.custody.member_id || prev.is_some())
                        && prev.as_ref().map(|s| s.policy.request.as_str())
                            != h.get("request").and_then(serde_json::Value::as_str)
                        && self.fetch(id).await.is_err()
                    {
                        lody_telemetry::tracing::debug!("private refresh pending");
                    }
                }
            }
            let Some(next) = page.get("next").and_then(serde_json::Value::as_str) else {
                break;
            };
            if next <= after.as_str() {
                return Err(pending());
            }
            after = next.to_owned();
        }
        // Unsharing drops a conversation from the server's list. What was synced stays readable.
        for entry in fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if self.scope(&name).is_ok() && !ids.contains(&name) {
                ids.push(name);
            }
        }
        Ok(json!({"member":member,"sessions":ids}))
    }
    async fn share(&self, id: &str, input: &Value) -> Result<Value> {
        let scope = self.scope(id)?;
        let branch = self.branch(scope)?;
        let state = self.fetch(id).await?;
        let old = state.as_ref().map(|s| &s.policy);
        let request = old.map_or_else(|| hex::encode([0; 16]), |p| p.request.clone());
        let view = self.me.view;
        let ledger = view.inspect_state();
        if input.get("op").unwrap_or(&serde_json::Value::Null) == "sharing" {
            let members: Vec<_> = ledger
                .members
                .iter()
                .filter(|(m, _)| **m != scope.member)
                .map(|(id, m)| {
                    json!({
                        "membershipId": hex::encode(id),
                        "cryptoUserId": hex::encode(m.user_id)
                    })
                })
                .collect();
            return Ok(
                json!({"members":members,"request":request,"audience":old.map_or(&[][..],|p|&p.audience)}),
            );
        }
        if field(input, "expected")? != request || !view.content_permissions(self.me.device).0 {
            return Err(pending());
        }
        let mut audience: Vec<String> = serde_json::from_value(
            input
                .get("audience")
                .cloned()
                .unwrap_or(serde_json::Value::Null),
        )
        .map_err(bad)?;
        audience.sort();
        // Reject stale selections before committing, including a same-list retry.
        for member in &audience {
            if member == "workspace" {
                if ledger.rotation_required {
                    return Err(pending());
                }
            } else if !ledger
                .members
                .contains_key(&decode_id::<16>(member).map_err(bad)?)
            {
                return Err(pending());
            }
        }
        let policy = if let Some(p) = old.filter(|p| p.audience == audience) {
            p.clone()
        } else {
            let p = Policy::prepare(view, id, old, audience, self.me.device, self.me.signature)
                .map_err(bad)?;
            if self
                .call(Endpoint::PrivateChange {
                    workspace_id: self.ws.0.clone(),
                    credential: self.custody.credential_hex.clone(),
                    args: json!({"session":id,"policy":p}),
                })
                .await?
                != true
            {
                return Err(pending());
            }
            p
        };
        self.accept(
            id,
            &State {
                policy: policy.clone(),
                grant: None,
            },
        )?;
        let mut failed = false;
        for member in &policy.audience {
            let recipients = if member == "workspace" {
                vec![None]
            } else {
                ledger
                    .devices
                    .values()
                    .filter(|d| {
                        d.kind == DeviceKind::Personal && hex::encode(d.membership_id) == *member
                    })
                    .map(|d| Some(d.device_id))
                    .collect::<Vec<_>>()
            };
            failed |= recipients.is_empty();
            for to in recipients {
                let released: Result<Value> = async {
                    let mut frames = Vec::new();
                    for cut in &policy.cuts {
                        let key = branch
                            .session(id, decode_id(cut).map_err(bad)?)
                            .map_err(bad)?;
                        let frame = if let Some(to) = to {
                            self.me.send_reader(&key, &to)
                        } else {
                            let w = self
                                .custody
                                .open_installed_epoch(ledger.epoch, &ledger.epoch_commitment)?
                                .ok_or_else(pending)?;
                            self.me.publish(&key, ledger.epoch, &w)
                        }
                        .map_err(bad)?;
                        frames.push(hex::encode(frame));
                    }
                    let recipient = to.map(hex::encode).unwrap_or_else(|| "workspace".into());
                    self.call(Endpoint::PrivateRelease {
                        workspace_id: self.ws.0.clone(),
                        credential: self.custody.credential_hex.clone(),
                        args: json!({
                            "session": id, "request": policy.request,
                            "recipient": recipient, "frames": frames
                        }),
                    })
                    .await
                }
                .await;
                // A failed recipient must not strand other readers of the new cut.
                failed |= !matches!(released, Ok(Value::Bool(true)));
            }
        }
        if failed {
            return Err(pending());
        }
        Ok(json!(policy.request))
    }
}
impl Engine {
    pub(super) fn private_ring(
        &self,
        ws: &WorkspaceId,
        c: &Custody,
        view: &LedgerView,
        id: &str,
        control: bool,
        write: bool,
    ) -> Result<Keyring> {
        let host = Host::new(self, ws, c, view)?;
        if write && host.scope(id)?.member != c.member_id {
            return Err(pending());
        }
        host.ring(id, control, host.pinned(id)?.as_ref())
    }
    pub(super) async fn refresh_private_ring(
        &self,
        ws: &WorkspaceId,
        c: &Custody,
        view: &LedgerView,
        id: &str,
    ) -> Result<Keyring> {
        let host = Host::new(self, ws, c, view)?;
        host.fetch(id).await?.ok_or_else(pending)?;
        host.ring(id, false, host.pinned(id)?.as_ref())
    }
    pub(super) async fn desktop_private(&self, ws: &WorkspaceId, input: &Value) -> Result<Value> {
        validate_workspace_id(&ws.0)?;
        self.require_open_desktop_reader(ws).await?;
        let c = self.unseal_workspace_custody(ws).await?;
        let view = self
            .load_verified_ledger_view_for_desktop(ws, c.scope.group_id)
            .await?;
        let host = Host::new(self, ws, &c, &view)?;
        let op = field(input, "op")?;
        if op == "resume" {
            host.resume_deliveries().await?;
            return Ok(json!(true));
        }
        if op == "directory" {
            return host.directory().await;
        }
        if op == "prepare" {
            if !view.content_permissions(&c.device_id).0 {
                return Err(pending());
            }
            let target = field(input, "machineId")?;
            let state = view.inspect_state();
            let mut machines = state.devices.values().filter(|d| {
                d.kind == DeviceKind::Machine && d.machine_id.as_deref() == Some(target)
            });
            let machine = machines.next().ok_or_else(pending)?.device_id;
            if machines.next().is_some() {
                return Err(pending());
            }
            let mut scope = host.initialize().await?;
            scope.machine = machine;
            host.save(
                &format!(
                    "target-{}-{}",
                    hex::encode(scope.version),
                    hex::encode(machine)
                ),
                &true,
            )?;
            return Ok(json!(scope.new_session().map_err(bad)?));
        }
        let id = field(input, "session")?;
        let scope = host.scope(id)?;
        if op == "role" {
            if scope.member == c.member_id {
                let installed = host.initialize().await?;
                if installed.version != scope.version {
                    return Err(pending());
                }
                return Ok(json!("owner"));
            }
            if host.ring(id, false, host.pinned(id)?.as_ref()).is_err() {
                host.fetch(id).await?.ok_or_else(pending)?;
            }
            return Ok(json!("reader"));
        }
        if scope.member != c.member_id {
            return Err(pending());
        }
        match op {
            "sharing" | "save" => host.share(id, input).await,
            "deliver" => {
                host.deliver(id).await?;
                Ok(json!(true))
            }
            _ => Err(pending()),
        }
    }
}

impl Engine {
    fn with_loaded_ring(
        &self,
        frame: &PrivateFrame<'_>,
        use_ring: impl FnOnce(&LoadedRing) -> std::result::Result<Vec<u8>, PrivateFrameError>,
    ) -> std::result::Result<Vec<u8>, PrivateFrameError> {
        let key = (frame.workspace_id.clone(), frame.session_id.to_owned());
        let rings = self.private_rings.lock();
        let current = self.logout_gen.load(Ordering::SeqCst);
        let ws_gen = rings.ws_gen(frame.workspace_id);
        let ring = rings
            .rings
            .get(&key)
            .filter(|r| r.generation == current && r.ws_generation == ws_gen);
        use_ring(ring.ok_or(PrivateFrameError::MissingKey)?)
    }
}

/// The page's rooms sync through the shared engine, which borrows this device's keys here.
impl PrivateRoomKeys for Engine {
    fn seal(
        &self,
        frame: &PrivateFrame<'_>,
        plaintext: &[u8],
    ) -> std::result::Result<Vec<u8>, PrivateFrameError> {
        self.with_loaded_ring(frame, |loaded| {
            let control = loaded.control.as_ref().ok_or(PrivateFrameError::Rejected)?;
            let ring = if frame.resource.starts_with("doc:") {
                control
            } else {
                &loaded.history
            };
            ring.seal_frame(&loaded.view, &loaded.device, frame, plaintext)
        })
    }
    fn open(
        &self,
        frame: &PrivateFrame<'_>,
        author: &[u8; 32],
        sealed: &[u8],
    ) -> std::result::Result<Vec<u8>, PrivateFrameError> {
        self.with_loaded_ring(frame, |loaded| {
            let ring = if frame.resource.starts_with("doc:") {
                loaded.control.as_ref().ok_or(PrivateFrameError::Rejected)?
            } else {
                &loaded.history
            };
            ring.open_frame(&loaded.view, author, frame, sealed)
        })
    }
    fn load<'a>(
        &'a self,
        ws: &'a WorkspaceId,
        id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            self.require_open_desktop_reader(ws).await?;
            let c = self.unseal_workspace_custody(ws).await?;
            let view = self
                .load_verified_ledger_view_for_desktop(ws, c.scope.group_id)
                .await?;
            let host = Host::new(self, ws, &c, &view)?;
            if host.scope(id)?.member == c.member_id {
                host.initialize().await?;
            }
            if host.loaded(id) || host.load_ring(id).is_err() {
                host.fetch(id).await?;
            }
            host.load_ring(id)
        })
    }
}
