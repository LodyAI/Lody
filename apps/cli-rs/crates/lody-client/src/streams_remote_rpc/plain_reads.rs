//! Ordinary mobile reads require a directory entry from the authenticated control
//! plane. Session and Machine Meta are routing hints, never proof of ownership.
use super::{
    B64, LODY_STREAMS_BUCKET_ID, OwnerCipher, RpcStreamsHttp, invalid, rejected, request_owner,
};
use crate::runtime::LodyClientRuntime;
use crate::util::{random_bytes, random_uuid_v4};
use aes_gcm::{Aes256Gcm, KeyInit};
use async_trait::async_trait;
use base64::Engine as _;
use ed25519_dalek::{Signer, SigningKey};
use hmac::{KeyInit as HmacKeyInit, Mac};
use lody_ports::{
    CODE_COLLAB_V3_MAX_MESSAGE_BYTES, CodeCollabV3StreamsContextSnapshot as Snapshot, PortError,
    PortErrorKind, PortResult, WorkspaceId, code_collab::is_valid_v3_id, encode_uri_component,
};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use zeroize::Zeroizing;

/// Mobile production implements the two authenticated reads with different
/// credentials. Only the identity endpoint receives the host session token.
#[async_trait]
pub trait PlainReadControl: Send + Sync {
    async fn session_access(&self, workspace: &WorkspaceId, user: &str) -> PortResult<Value>;
    async fn issue_identity(
        &self,
        login: &str,
        workspace: &WorkspaceId,
        device: &str,
        public_key: &str,
    ) -> PortResult<Zeroizing<Vec<u8>>>;
}

struct Identity {
    device: String,
    signing: SigningKey,
    generation: String,
    grant: Zeroizing<String>,
    root: Zeroizing<[u8; 32]>,
    expires: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Issued {
    grant_token: String,
    caller_device_id: String,
    auth_generation: String,
    expires_at: u64,
    reply_root_key: String,
}

impl Identity {
    fn parse(
        raw: &[u8],
        login: &str,
        signing: SigningKey,
        device: String,
        start: u64,
        now: u64,
    ) -> PortResult<Self> {
        let issued: Issued = serde_json::from_slice(raw).map_err(|_| rejected())?;
        let encoded = Zeroizing::new(issued.reply_root_key);
        let grant = Zeroizing::new(issued.grant_token);
        let mut root = Zeroizing::new([0; 32]);
        let expires = issued.expires_at.min(start.saturating_add(900_000));
        if issued.caller_device_id != device
            || !valid_id(&issued.auth_generation)
            || !grant.starts_with("rpc-identity-v1.")
            || grant.len() > 8192
            || grant.bytes().any(|b| b.is_ascii_control())
            || grant.as_str() == login
            || issued.auth_generation == login
            || encoded.as_str() == issued.auth_generation
            || issued.expires_at > now.saturating_add(905_000)
            || expires <= now.saturating_add(5_000)
            || B64.decode_slice(encoded.as_bytes(), &mut *root).ok() != Some(32)
        {
            return Err(rejected());
        }
        Ok(Self {
            device,
            signing,
            generation: issued.auth_generation,
            grant,
            root,
            expires,
        })
    }
}

fn valid_id(id: &str) -> bool {
    id.trim() == id && is_valid_v3_id(id)
}

struct SyncGrant {
    base: String,
    token: Zeroizing<String>,
    expires: u64,
}

#[derive(Default)]
struct DirectoryCache {
    entry: Option<(u64, Value)>,
    /// Machines that received an authenticated `context_mismatch` against `entry`
    /// and must refresh on their next lookup without disrupting unrelated machines.
    stale_machines: HashSet<String>,
}

struct Session {
    workspace: WorkspaceId,
    user: String,
    credential: [u8; 32],
    directory: tokio::sync::Mutex<DirectoryCache>,
    admitted_v3: Arc<Mutex<HashSet<String>>>,
    identity: tokio::sync::Mutex<Option<Arc<Identity>>>,
    sync: tokio::sync::Mutex<Option<Arc<SyncGrant>>>,
}

#[derive(Default)]
struct ActiveState {
    session: Option<Arc<Session>>,
    admitted_scope: Option<(WorkspaceId, String)>,
    admitted_v3: Arc<Mutex<HashSet<String>>>,
}

/// One active login. Dropping it also invalidates in-flight requests even
/// when switching back to the previous workspace or token.
pub(crate) struct PlainReads {
    generation: AtomicU64,
    epoch: AtomicU64,
    control: Arc<dyn PlainReadControl>,
    http: Arc<dyn RpcStreamsHttp>,
    active: Mutex<ActiveState>,
}

pub(crate) struct ReadTarget {
    session: Arc<Session>,
    machine: String,
    pub(crate) snapshot: Snapshot,
    identity: Arc<Identity>,
    deadline: u64,
    context_mismatched: Arc<AtomicBool>,
}

impl LodyClientRuntime {
    /// Called only by the online native composition. The general RPC bridge
    /// still refuses ordinary v3 calls, including calls from JSON extensions.
    pub fn with_plain_session_reads(
        self,
        control: Arc<dyn PlainReadControl>,
        http: Arc<dyn RpcStreamsHttp>,
    ) -> Self {
        *self.plain_reads.lock() = Some(Arc::new(PlainReads {
            generation: Default::default(),
            epoch: Default::default(),
            control,
            http,
            active: Mutex::new(ActiveState::default()),
        }));
        self
    }

    pub(crate) fn close_plain_reads(&self) {
        if let Some(reads) = self.plain_reads.lock().clone() {
            reads.invalidate();
        }
    }
}

fn parse_row_snapshot(row: &Value) -> PortResult<Option<Snapshot>> {
    match row.get("canManage").and_then(Value::as_bool) {
        Some(true) => {}
        // Non-owner workspace members never enter owner-only plain v3 reads; allow legacy fallback.
        Some(false) => return Ok(None),
        None => return Err(rejected()),
    }
    // An explicit owner row without an advertisement (or with explicit null) is an older Host.
    let Some(raw) = row
        .get("codeCollabV3StreamsContext")
        .filter(|v| !v.is_null())
    else {
        return Ok(None);
    };
    let mut context: Snapshot = serde_json::from_value(raw.clone()).map_err(|_| invalid())?;
    context.capabilities = context.capabilities.sanitize_plain_streams_read();
    if context.host_instance.len() != 32
        || !context
            .host_instance
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        || !(1..=9_007_199_254_740_991).contains(&context.capability_generation)
        || !context.capabilities.has_any_plain_streams_read()
    {
        return Err(invalid());
    }
    Ok(Some(context))
}

fn access_snapshot(rows: &Value, machine: &str) -> PortResult<Option<Snapshot>> {
    let mut matches = rows
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .filter(|r| r.get("machineId").unwrap_or(&serde_json::Value::Null) == machine);
    let row = matches.next().ok_or_else(rejected)?;
    if matches.next().is_some() {
        return Err(rejected());
    }
    parse_row_snapshot(row)
}

fn record_admitted_v3(rows: &Value, admitted_v3: &mut HashSet<String>) {
    let Some(arr) = rows.as_array() else {
        return;
    };
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for row in arr {
        if let Some(id) = row.get("machineId").and_then(Value::as_str) {
            *counts.entry(id).or_default() += 1;
        }
    }
    for row in arr {
        if let Some(id) = row.get("machineId").and_then(Value::as_str)
            && counts.get(id) == Some(&1)
            && matches!(parse_row_snapshot(row), Ok(Some(_)))
        {
            admitted_v3.insert(id.to_owned());
        }
    }
}

fn now(rt: &LodyClientRuntime) -> u64 {
    rt.clock().now_epoch_ms().as_u64()
}

fn is_active(rt: &LodyClientRuntime, ws: &WorkspaceId) -> bool {
    rt.active_workspace().as_ref() == Some(ws)
        && !rt.read_only_offline()
        && rt.verified_plain_workspace(ws)
}

async fn login(rt: &LodyClientRuntime) -> PortResult<Zeroizing<String>> {
    let Some(token) = rt
        .host_bridge_ref()
        .current_auth_token(&rt.control_backend().profile().server_id)
        .await?
        .filter(|v| !v.is_empty() && v.trim() == v)
    else {
        if let Some(reads) = rt.plain_reads.lock().clone() {
            reads.retire_session();
        }
        return Err(rejected());
    };
    Ok(Zeroizing::new(token))
}

fn timeout() -> PortError {
    PortError::new(PortErrorKind::Timeout, "rpc_timeout")
}

impl Session {
    async fn mark_machine_stale(&self, machine: &str, expected_deadline: u64) {
        let mut cache = self.directory.lock().await;
        if cache
            .entry
            .as_ref()
            .is_some_and(|(deadline, _)| *deadline == expected_deadline)
        {
            cache.stale_machines.insert(machine.to_owned());
        }
    }

    // The directory covers every machine. Serialize concurrent misses but
    // never extend the deadline on a cache hit or failed refresh.
    async fn lookup(
        &self,
        machine: &str,
        clock: impl Fn() -> u64,
        refresh: impl Future<Output = PortResult<Value>>,
    ) -> PortResult<(u64, Option<Snapshot>)> {
        let mut cache = self.directory.lock().await;
        let start = clock();
        let mut refreshed = false;
        if cache
            .entry
            .as_ref()
            .is_none_or(|(end, _)| *end <= start.saturating_add(5_000))
            || cache.stale_machines.contains(machine)
        {
            cache.entry = None;
            cache.stale_machines.clear();
            cache.entry = Some((start.saturating_add(120_000), refresh.await?));
            refreshed = true;
        }
        let (deadline, rows) = cache.entry.as_ref().ok_or_else(rejected)?;
        if *deadline <= clock() {
            return Err(rejected());
        }
        let snapshot = access_snapshot(rows, machine);
        let mut admitted = self.admitted_v3.lock();
        if refreshed {
            record_admitted_v3(rows, &mut admitted);
        }
        match snapshot? {
            Some(context) => {
                admitted.insert(machine.to_owned());
                Ok((*deadline, Some(context)))
            }
            // Once admitted to v3 in this auth scope, losing canManage or v3 context
            // must never silently downgrade back to legacy RPC.
            None if admitted.contains(machine) => Err(rejected()),
            None => Ok((*deadline, None)),
        }
    }
}

impl PlainReads {
    pub(crate) fn invalidate(&self) {
        let mut active = self.active.lock();
        self.epoch.fetch_add(1, Ordering::SeqCst);
        active.session = None;
        active.admitted_scope = None;
        active.admitted_v3 = Arc::default();
    }

    fn retire_session(&self) {
        let mut active = self.active.lock();
        self.epoch.fetch_add(1, Ordering::SeqCst);
        active.session = None;
    }

    pub(crate) fn set_generation(&self, generation: u64) {
        if self.generation.swap(generation, Ordering::SeqCst) != generation {
            self.invalidate();
        }
    }

    async fn check(&self, rt: &LodyClientRuntime, session: &Arc<Session>) -> PortResult<()> {
        let token = login(rt).await?;
        let valid = is_active(rt, &session.workspace)
            && Sha256::digest(token.as_bytes()).as_slice() == session.credential;
        let mut active = self.active.lock();
        if !active
            .session
            .as_ref()
            .is_some_and(|s| Arc::ptr_eq(s, session))
        {
            return Err(rejected());
        }
        if !valid {
            self.epoch.fetch_add(1, Ordering::SeqCst);
            active.session = None;
            return Err(rejected());
        }
        Ok(())
    }

    pub(crate) async fn target(
        &self,
        rt: &LodyClientRuntime,
        ws: &WorkspaceId,
        machine: &str,
        user: &str,
    ) -> PortResult<Option<ReadTarget>> {
        tokio::time::timeout(
            Duration::from_secs(15),
            Box::pin(self.resolve(rt, ws, machine, user)),
        )
        .await
        .map_err(|_| timeout())?
    }

    async fn resolve(
        &self,
        rt: &LodyClientRuntime,
        ws: &WorkspaceId,
        machine: &str,
        user: &str,
    ) -> PortResult<Option<ReadTarget>> {
        let epoch = self.epoch.load(Ordering::SeqCst);
        if !valid_id(&ws.0)
            || !ws
                .0
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            || !valid_id(machine)
            || machine.contains(['/', ':'])
            || machine.contains("..")
            || !valid_id(user)
            || !is_active(rt, ws)
        {
            return Err(rejected());
        }
        let token = login(rt).await?;
        let credential = Sha256::digest(token.as_bytes()).into();
        if !is_active(rt, ws) {
            return Err(rejected());
        }
        let session =
            {
                let mut active = self.active.lock();
                if epoch != self.epoch.load(Ordering::SeqCst) {
                    return Err(rejected());
                }
                if active
                    .admitted_scope
                    .as_ref()
                    .is_none_or(|(scope_ws, scope_user)| scope_ws != ws || scope_user != user)
                {
                    active.admitted_scope = Some((ws.clone(), user.into()));
                    active.admitted_v3 = Arc::default();
                }
                if active.session.as_ref().is_some_and(|s| {
                    s.workspace != *ws || s.user != user || s.credential != credential
                }) {
                    self.epoch.fetch_add(1, Ordering::SeqCst);
                    active.session = None;
                }
                let admitted_v3 = Arc::clone(&active.admitted_v3);
                Arc::clone(active.session.get_or_insert_with(|| {
                    Arc::new(Session {
                        workspace: ws.clone(),
                        user: user.into(),
                        credential,
                        directory: Default::default(),
                        admitted_v3,
                        identity: Default::default(),
                        sync: Default::default(),
                    })
                }))
            };
        let (deadline, snapshot) = session
            .lookup(machine, || now(rt), async {
                self.check(rt, &session).await?;
                let rows = self.control.session_access(ws, user).await?;
                self.check(rt, &session).await?;
                Ok(rows)
            })
            .await?;
        self.check(rt, &session).await?;
        let Some(snapshot) = snapshot else {
            return Ok(None);
        };
        let identity = {
            let mut cache = session.identity.lock().await;
            let start = now(rt);
            if cache
                .as_ref()
                .is_none_or(|old| old.expires <= start.saturating_add(5000))
            {
                self.check(rt, &session).await?;
                let seed = Zeroizing::new(random_bytes::<32>()?);
                let signing = SigningKey::from_bytes(&seed);
                let device = random_uuid_v4()?;
                let key = B64.encode(signing.verifying_key().as_bytes());
                let raw = self
                    .control
                    .issue_identity(&token, ws, &device, &key)
                    .await?;
                self.check(rt, &session).await?;
                *cache = Some(Arc::new(Identity::parse(
                    &raw,
                    &token,
                    signing,
                    device,
                    start,
                    now(rt),
                )?));
            }
            cache.clone().ok_or_else(rejected)?
        };
        self.check(rt, &session).await?;
        Ok(Some(ReadTarget {
            session,
            machine: machine.into(),
            snapshot,
            identity,
            deadline,
            context_mismatched: Arc::new(AtomicBool::new(false)),
        }))
    }

    async fn sync_grant(
        &self,
        rt: &LodyClientRuntime,
        session: &Arc<Session>,
    ) -> PortResult<Arc<SyncGrant>> {
        let mut cache = session.sync.lock().await;
        self.check(rt, session).await?;
        if let Some(grant) = cache
            .as_ref()
            .filter(|g| g.expires > now(rt).saturating_add(5_000))
        {
            return Ok(grant.clone());
        }
        let grant = rt
            .control_backend()
            .streams_tokens()
            .mint_streams_sync_token(&session.workspace)
            .await?;
        self.check(rt, session).await?;
        let url = url::Url::parse(&grant.sync_url).map_err(|_| rejected())?;
        let token = Zeroizing::new(grant.token);
        if token.trim().is_empty()
            || Sha256::digest(token.as_bytes()).as_slice() == session.credential
            || grant.expires_at_epoch_ms <= now(rt)
            || url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(rejected());
        }
        let sync = Arc::new(SyncGrant {
            base: url.as_str().trim_end_matches('/').into(),
            token,
            expires: grant.expires_at_epoch_ms,
        });
        *cache = Some(sync.clone());
        Ok(sync)
    }
}

impl ReadTarget {
    pub(crate) fn binding(&self) -> (&str, &str) {
        (&self.identity.device, &self.identity.generation)
    }

    pub(crate) fn context_mismatch_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.context_mismatched)
    }

    fn authorize(&self, method: &str, params: &Value) -> PortResult<()> {
        let caps = &self.snapshot.capabilities;
        let capability = match method {
            "code-collab/v3-query"
                if params.get("kind").unwrap_or(&serde_json::Value::Null) == "file" =>
            {
                caps.code_collab_v3_streams_files
            }
            "code-collab/v3-query" => caps.code_collab_v3_streams_browse,
            "code-collab/v3-read" => caps.code_collab_v3_streams_files,
            "code-collab/v3-diff" if params.get("path").is_some() => {
                caps.code_collab_v3_streams_diff
            }
            "code-collab/v3-diff" => caps.code_collab_v3_streams_diff_list,
            "code-collab/v3-diff-read" => caps.code_collab_v3_streams_diff,
            _ => None,
        };
        if capability != Some(1)
            || params
                .get("hostInstance")
                .unwrap_or(&serde_json::Value::Null)
                != &self.snapshot.host_instance
            || params
                .get("capabilityGeneration")
                .unwrap_or(&Value::Null)
                != self.snapshot.capability_generation
        {
            return Err(rejected());
        }
        Ok(())
    }

    fn sign<'a>(
        &self,
        method: &str,
        mut params: Value,
        owner: &'a str,
        id: &str,
        reply: &str,
        expires: u64,
    ) -> PortResult<(Value, OwnerCipher<'a>)> {
        self.authorize(method, &params)?;
        if request_owner(method, &mut params)?.as_deref() != Some(owner) || !valid_id(owner) {
            return Err(rejected());
        }
        let sid = params
            .get("sessionId")
            .unwrap_or(&serde_json::Value::Null)
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or_else(rejected)?
            .to_owned();
        params.sort_all_objects();
        let mut hash = Sha256::new();
        hash.update(b"lody.code-collab-v3.intent.v1\0");
        hash.update(serde_json::to_vec(&params).map_err(|_| invalid())?);
        let digest = format!("sha256:{}", hex::encode(hash.finalize()));
        let i = &self.identity;
        let input = format!(
            "lody.code-collab-v3.pop.v1\0session-read-pop-v1\0{}\0{}\0{}\0{sid}\0{owner}\0{}\0{id}\0{method}\0{reply}\0{expires}\0{digest}",
            i.device, self.session.workspace.0, self.machine, i.generation
        );
        let signature = B64.encode(i.signing.sign(input.as_bytes()).to_bytes());
        let mut cipher = OwnerCipher::new(owner)?;
        let message=cipher.seal(&json!({"v3Proof":{
            "version":1,"kind":"session-read-pop-v1","callerDeviceId":i.device,"authGeneration":i.generation,
            "requestId":id,"replyTo":reply,"expiresAt":expires,"intentDigest":digest,"grantToken":i.grant.as_str(),"popSignature":signature
        },"params":params}))?;
        let mut mac = <hmac::Hmac<Sha256> as HmacKeyInit>::new_from_slice(i.root.as_slice())
            .map_err(|_| rejected())?;
        mac.update(b"lody.rpc.machine.v1\0");
        mac.update(self.machine.as_bytes());
        let key = Zeroizing::new(<[u8; 32]>::from(mac.finalize().into_bytes()));
        cipher.cipher = Aes256Gcm::new_from_slice(key.as_slice()).map_err(|_| rejected())?;
        cipher.aad = format!("lody.rpc.reply.v1\0{signature}").into_bytes();
        Ok((message, cipher))
    }

    fn state_valid(
        &self,
        now_ms: u64,
        expires: u64,
        directory: &DirectoryCache,
        identity: Option<&Arc<Identity>>,
        allow_changed_context: bool,
    ) -> bool {
        if now_ms >= expires {
            return false;
        }
        if !allow_changed_context && directory.stale_machines.contains(&self.machine) {
            return false;
        }
        let Some((_, rows)) = directory.entry.as_ref() else {
            return false;
        };
        let Ok(Some(current)) = access_snapshot(rows, &self.machine) else {
            return false;
        };
        let snapshot_ok = allow_changed_context || current == self.snapshot;
        snapshot_ok && identity.is_some_and(|i| i.generation == self.identity.generation)
    }

    async fn check_inner(
        &self,
        rt: &LodyClientRuntime,
        reads: &PlainReads,
        expires: u64,
        allow_changed_context: bool,
    ) -> PortResult<()> {
        let directory = self.session.directory.lock().await;
        let identity = self.session.identity.lock().await;
        reads.check(rt, &self.session).await?;
        if !self.state_valid(
            now(rt),
            expires,
            &directory,
            identity.as_ref(),
            allow_changed_context,
        ) {
            return Err(rejected());
        }
        Ok(())
    }

    async fn check(
        &self,
        rt: &LodyClientRuntime,
        reads: &PlainReads,
        expires: u64,
    ) -> PortResult<()> {
        self.check_inner(rt, reads, expires, false).await
    }

    pub(crate) async fn send(
        &self,
        rt: &LodyClientRuntime,
        method: &str,
        params: Value,
        owner: &str,
    ) -> PortResult<Value> {
        tokio::time::timeout(
            Duration::from_secs(30),
            Box::pin(self.perform(rt, method, params, owner)),
        )
        .await
        .map_err(|_| timeout())?
    }

    async fn perform(
        &self,
        rt: &LodyClientRuntime,
        method: &str,
        params: Value,
        owner: &str,
    ) -> PortResult<Value> {
        let reads = rt.plain_reads.lock().clone().ok_or_else(rejected)?;
        let start = now(rt);
        let expires = start
            .saturating_add(30_000)
            .min(self.deadline)
            .min(self.identity.expires);
        self.check(rt, &reads, expires).await?;
        let id = random_uuid_v4()?;
        let ws = &self.session.workspace.0;
        let reply = format!("{ws}:rpc:res:{}", hex::encode(random_bytes::<16>()?));
        let (message, cipher) = self.sign(method, params, owner, &id, &reply, expires)?;
        let frame=serde_json::to_vec(&json!({"jsonrpc":"2.0","rpcVersion":"1","id":id,"method":method,"workspaceId":ws,
            "machineId":self.machine,"replyTo":reply,"params":message,"sentAt":start,"expiresAt":expires})).map_err(|_|invalid())?;
        if frame.len() > CODE_COLLAB_V3_MAX_MESSAGE_BYTES {
            return Err(invalid());
        }
        let grant = reads.sync_grant(rt, &self.session).await?;
        let token = &grant.token;
        let stream = |name: &str| {
            format!(
                "{}/ds/{LODY_STREAMS_BUCKET_ID}/{}",
                grant.base,
                encode_uri_component(name)
            )
        };
        let req = stream(&format!("{ws}:rpc:req:{}", self.machine));
        let res = stream(&reply);
        let expires = expires.min(grant.expires);
        self.check(rt, &reads, expires).await?;
        reads.http.ensure(&res, token).await?;
        self.check(rt, &reads, expires).await?;
        reads.http.ensure(&req, token).await?;
        self.check(rt, &reads, expires).await?;
        reads.http.append(&req, token, frame).await?;
        let mut offset = "-1".to_owned();
        loop {
            self.check(rt, &reads, expires).await?;
            let (next, body) = reads.http.read(&res, token, &offset).await?;
            if let Some(result) = open_reply(&body, &id, &self.machine, method, &cipher)? {
                if result.get("status").unwrap_or(&serde_json::Value::Null) == "error"
                    && result.get("code").unwrap_or(&serde_json::Value::Null) == "context_mismatch"
                {
                    self.check_inner(rt, &reads, expires, true).await?;
                    self.context_mismatched.store(true, Ordering::SeqCst);
                    self.session
                        .mark_machine_stale(&self.machine, self.deadline)
                        .await;
                    return Ok(result);
                }
                self.check(rt, &reads, expires).await?;
                return Ok(result);
            }
            if next.is_empty() {
                return Err(invalid());
            }
            offset = next;
        }
    }
}

fn open_reply(
    body: &[u8],
    id: &str,
    machine: &str,
    method: &str,
    cipher: &OwnerCipher<'_>,
) -> PortResult<Option<Value>> {
    if body.is_empty() {
        return Ok(None);
    }
    let messages: Vec<&serde_json::value::RawValue> =
        serde_json::from_slice(body).map_err(|_| invalid())?;
    for raw in messages {
        if raw.get().len() > CODE_COLLAB_V3_MAX_MESSAGE_BYTES {
            continue;
        }
        let response: Value = serde_json::from_str(raw.get()).map_err(|_| invalid())?;
        // Other workspace members can write here. Never trust an unsigned error
        // or let one fake reply hide the authenticated result later in a batch.
        if response.get("id").unwrap_or(&serde_json::Value::Null) == id
            && response.get("jsonrpc").unwrap_or(&serde_json::Value::Null) == "2.0"
            && response
                .get("rpcVersion")
                .unwrap_or(&serde_json::Value::Null)
                == "1"
            && response
                .get("machineId")
                .unwrap_or(&serde_json::Value::Null)
                == machine
            && response.get("method").unwrap_or(&serde_json::Value::Null) == method
            && response.get("error").is_none()
            && let Ok(result) =
                cipher.open(response.get("result").unwrap_or(&serde_json::Value::Null))
        {
            return Ok(Some(result));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directory() -> Value {
        json!([{"machineId":"m","canManage":true,"codeCollabV3StreamsContext":{
            "hostInstance":"ab".repeat(16),"capabilityGeneration":1,
            "capabilities":{"codeCollabV3StreamsFiles":1,"codeCollabV3StreamsDiffList":1,"codeCollabV3StreamsSave":1}
        }}])
    }

    #[test]
    fn ordinary_pages_allow_teammates_and_null_context_while_rejecting_missing_duplicate_or_malformed()
     {
        let mut rows = directory();
        let context = access_snapshot(&rows, "m").unwrap().unwrap();
        assert_eq!(context.capabilities.code_collab_v3_streams_browse, Some(1));
        assert_eq!(context.capabilities.code_collab_v3_streams_files, Some(1));
        assert_eq!(
            context.capabilities.code_collab_v3_streams_diff_list,
            Some(1)
        );
        assert_eq!(context.capabilities.code_collab_v3_streams_diff, None);
        assert_eq!(context.capabilities.code_collab_v3_streams_save, None);

        // Diff implies diffList, without implying browse/files.
        let diff_only = json!([{"machineId":"m","canManage":true,"codeCollabV3StreamsContext":{
            "hostInstance":"ab".repeat(16),"capabilityGeneration":2,
            "capabilities":{"codeCollabV3StreamsDiff":1}
        }}]);
        let diff_ctx = access_snapshot(&diff_only, "m").unwrap().unwrap();
        assert_eq!(diff_ctx.capabilities.code_collab_v3_streams_diff, Some(1));
        assert_eq!(
            diff_ctx.capabilities.code_collab_v3_streams_diff_list,
            Some(1)
        );
        assert_eq!(diff_ctx.capabilities.code_collab_v3_streams_browse, None);
        assert_eq!(diff_ctx.capabilities.code_collab_v3_streams_files, None);

        // Missing or duplicate machineId in the authenticated directory is rejected.
        assert_eq!(
            access_snapshot(&rows, "other").unwrap_err().kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            access_snapshot(&json!([rows[0], rows[0]]), "m")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );

        // Teammates (canManage: false) fall back to legacy RPC regardless of v3 context.
        rows[0]["canManage"] = json!(false);
        assert!(access_snapshot(&rows, "m").unwrap().is_none());
        assert!(
            access_snapshot(&json!([{"machineId":"m","canManage":false}]), "m")
                .unwrap()
                .is_none()
        );
        assert!(
            access_snapshot(
                &json!([{"machineId":"m","canManage":false,"codeCollabV3StreamsContext":null}]),
                "m"
            )
            .unwrap()
            .is_none()
        );

        // Missing or non-boolean canManage is rejected.
        assert_eq!(
            access_snapshot(&json!([{"machineId":"m"}]), "m")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            access_snapshot(&json!([{"machineId":"m","canManage":null}]), "m")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );

        // Owner with omitted or explicit null v3 context falls back to legacy RPC.
        assert!(
            access_snapshot(&json!([{"machineId":"m","canManage":true}]), "m")
                .unwrap()
                .is_none()
        );
        assert!(
            access_snapshot(
                &json!([{"machineId":"m","canManage":true,"codeCollabV3StreamsContext":null}]),
                "m"
            )
            .unwrap()
            .is_none()
        );

        // Non-null malformed or unsupported-only v3 context fails closed.
        rows[0]["canManage"] = json!(true);
        rows[0]["codeCollabV3StreamsContext"]["capabilities"] =
            json!({"codeCollabV3E2eeBrowse":1,"codeCollabV3StreamsSave":1});
        assert_eq!(
            access_snapshot(&rows, "m").unwrap_err().kind,
            PortErrorKind::Unavailable
        );
        for bad in [
            json!("malformed"),
            json!(123),
            json!({}),
            json!({"hostInstance":"short","capabilityGeneration":1,"capabilities":{"codeCollabV3StreamsBrowse":1}}),
            json!({"hostInstance":"ab".repeat(16),"capabilityGeneration":0,"capabilities":{"codeCollabV3StreamsBrowse":1}}),
        ] {
            let malformed =
                json!([{"machineId":"m","canManage":true,"codeCollabV3StreamsContext":bad}]);
            assert_eq!(
                access_snapshot(&malformed, "m").unwrap_err().kind,
                PortErrorKind::Unavailable
            );
        }
    }

    #[tokio::test]
    async fn admitted_v3_machine_cannot_silently_downgrade_while_teammates_retain_fallback() {
        let session = Session {
            workspace: WorkspaceId("ws".into()),
            user: "user".into(),
            credential: [9; 32],
            directory: Default::default(),
            admitted_v3: Default::default(),
            identity: Default::default(),
            sync: Default::default(),
        };
        let initial = json!([
            directory()[0],
            {"machineId":"teammate","canManage":false,"codeCollabV3StreamsContext":directory()[0]["codeCollabV3StreamsContext"]},
            {"machineId":"legacy_null","canManage":true,"codeCollabV3StreamsContext":null},
        ]);
        // First lookup admits "m" to v3; teammate and legacy_null remain on legacy fallback.
        assert_eq!(
            session
                .lookup("m", || 1_000, async { Ok(initial.clone()) })
                .await
                .unwrap()
                .1
                .unwrap()
                .capability_generation,
            1
        );
        assert!(
            session
                .lookup("teammate", || 1_001, async { Err(rejected()) })
                .await
                .unwrap()
                .1
                .is_none()
        );
        assert!(
            session
                .lookup("legacy_null", || 1_002, async { Err(rejected()) })
                .await
                .unwrap()
                .1
                .is_none()
        );

        // Subsequent refreshes revoking canManage, omitting context, or setting null must block downgrade for "m".
        for (idx, revoked) in [
            json!([
                {"machineId":"m","canManage":false,"codeCollabV3StreamsContext":directory()[0]["codeCollabV3StreamsContext"]},
                {"machineId":"teammate","canManage":false},
                {"machineId":"legacy_null","canManage":true,"codeCollabV3StreamsContext":null},
            ]),
            json!([
                {"machineId":"m","canManage":true},
                {"machineId":"teammate","canManage":false},
                {"machineId":"legacy_null","canManage":true},
            ]),
            json!([
                {"machineId":"m","canManage":true,"codeCollabV3StreamsContext":null},
                {"machineId":"teammate","canManage":false},
                {"machineId":"legacy_null","canManage":true,"codeCollabV3StreamsContext":null},
            ]),
        ]
        .into_iter()
        .enumerate()
        {
            let t = 120_000 * (idx as u64 + 1);
            assert_eq!(
                session
                    .lookup("m", || t, async { Ok(revoked) })
                    .await
                    .unwrap_err()
                    .kind,
                PortErrorKind::Forbidden
            );
            // Unadmitted teammate and legacy machines still fall back cleanly on the same directory snapshot.
            assert!(
                session
                    .lookup("teammate", || t + 1, async { Err(rejected()) })
                    .await
                    .unwrap()
                    .1
                    .is_none()
            );
            assert!(
                session
                    .lookup("legacy_null", || t + 2, async { Err(rejected()) })
                    .await
                    .unwrap()
                    .1
                    .is_none()
            );
        }

        // Restoring an authenticated owner v3 advertisement re-admits "m".
        let restored = session
            .lookup("m", || 500_000, async { Ok(directory()) })
            .await
            .unwrap()
            .1
            .unwrap();
        assert_eq!(restored.capability_generation, 1);
    }

    #[tokio::test]
    async fn directory_is_shared_across_machine_pages_until_refresh_then_denies_stale_reads() {
        let session = Session {
            workspace: WorkspaceId("ws".into()),
            user: "user".into(),
            credential: [9; 32],
            directory: Default::default(),
            admitted_v3: Default::default(),
            identity: Default::default(),
            sync: Default::default(),
        };
        let mut entries = directory();
        let mut other = entries[0].clone();
        other["machineId"] = json!("other");
        other["codeCollabV3StreamsContext"]["capabilityGeneration"] = json!(7);
        entries.as_array_mut().unwrap().push(other);
        let (first, second) = tokio::join!(biased;
            session.lookup("m",||1_000,async {tokio::task::yield_now().await;Ok(entries)}),
            session.lookup("other",||1_001,async {Err(rejected())}),
        );
        assert_eq!(first.unwrap().1.unwrap().capability_generation, 1);
        assert_eq!(second.unwrap().1.unwrap().capability_generation, 7);
        let page = session
            .lookup("m", || 115_999, async { Err(rejected()) })
            .await
            .unwrap();
        assert_eq!(page.0, 121_000);
        assert_eq!(page.1.unwrap().capability_generation, 1);
        assert!(
            session
                .lookup("m", || 116_000, async { Err(rejected()) })
                .await
                .is_err()
        );
        assert!(
            session
                .lookup("m", || 116_001, async { Ok(json!([])) })
                .await
                .is_err()
        );
        assert!(
            session
                .lookup("other", || 121_001, async { Ok(directory()) })
                .await
                .is_err()
        );
    }

    fn issued() -> Value {
        json!({"callerDeviceId":"device","authGeneration":"gen","expiresAt":1_000_000,
            "replyRootKey":B64.encode([11;32]),"grantToken":"rpc-identity-v1.synthetic.mac"})
    }
    fn identity(v: &Value) -> PortResult<Identity> {
        Identity::parse(
            &serde_json::to_vec(v).unwrap(),
            "login",
            SigningKey::from_bytes(&[7; 32]),
            "device".into(),
            100_000,
            100_100,
        )
    }

    #[test]
    fn mobile_identity_rejects_swapped_device_and_expired_or_invalid_secrets() {
        let mut v = issued();
        v["expiresAt"] = json!(1_001_000);
        assert_eq!(identity(&v).unwrap().expires, 1_000_000);
        for (key, bad) in [
            ("callerDeviceId", json!("other")),
            ("expiresAt", json!(100_100)),
            ("expiresAt", json!(1_006_000)),
            ("grantToken", json!("login")),
            ("authGeneration", json!("login")),
            ("replyRootKey", json!(B64.encode([1; 31]))),
        ] {
            let mut v = issued();
            v[key] = bad;
            assert!(identity(&v).is_err());
        }
    }

    #[test]
    fn signed_child_directory_page_matches_web_crypto_and_rejects_public_or_replayed_responses() {
        let target = ReadTarget {
            session: Arc::new(Session {
                workspace: WorkspaceId("ws".into()),
                user: "user".into(),
                credential: [8; 32],
                directory: Default::default(),
                admitted_v3: Default::default(),
                identity: Default::default(),
                sync: Default::default(),
            }),
            machine: "m".into(),
            snapshot: access_snapshot(&directory(), "m").unwrap().unwrap(),
            identity: Arc::new(identity(&issued()).unwrap()),
            deadline: 200_000,
            context_mismatched: Arc::new(AtomicBool::new(false)),
        };
        let params = json!({"sessionId":"child","ownerSessionId":"parent","hostInstance":"ab".repeat(16),
            "capabilityGeneration":1,"kind":"dir","path":"src/测试 目录","limit":1,"rootId":"main","cursor":"page_2"});
        let method = "code-collab/v3-query";
        let make = |id, method, owner| {
            target.sign(
                method,
                params.clone(),
                owner,
                id,
                "ws:rpc:res:nonce",
                130_000,
            )
        };
        assert!(make("req", "code-collab/v3-save", "parent").is_err());
        assert!(make("req", method, "other").is_err());
        let (request, cipher) = make("req", method, "parent").unwrap();
        let public = OwnerCipher::new("parent").unwrap();
        let inner = public.open(&request).unwrap();
        assert!(inner["params"].get("ownerSessionId").is_none());
        assert!(!inner.to_string().contains(&B64.encode([11; 32])));
        // Independent Node crypto vectors for seed 07*32 and reply root 0b*32.
        let signature = "9svQ1x3FMcDf_weNRQwL2dll4x-rknxHcZtiRKRbgxi-Kh3xs61Qwqh_IcFUoGGpXFttHP-bmmtdtjm1jHCuBA";
        assert_eq!(inner["v3Proof"]["popSignature"], signature);
        let mut host = OwnerCipher::new("parent").unwrap();
        host.cipher = Aes256Gcm::new_from_slice(
            &hex::decode("2b0873a68d634d30b9033cfb87e23b35a1bbf20890643771838fd070ec3450eb")
                .unwrap(),
        )
        .unwrap();
        host.aad = format!("lody.rpc.reply.v1\0{signature}").into_bytes();
        let result = json!({"status":"ok","entries":[{"name":"secret"}]});
        let frame = |sealed: Value| json!({"id":"req","jsonrpc":"2.0","rpcVersion":"1","machineId":"m","method":method,"result":sealed});
        let real = frame(host.seal(&result).unwrap());
        let fake = frame(public.seal(&result).unwrap());
        assert!(public.open(&real["result"]).is_err());
        let body = serde_json::to_vec(&json!([fake, real])).unwrap();
        assert_eq!(
            open_reply(&body, "req", "m", method, &cipher).unwrap(),
            Some(result)
        );
        let (_, other) = make("other", method, "parent").unwrap();
        assert!(
            open_reply(&body, "req", "m", method, &other)
                .unwrap()
                .is_none()
        );
        assert!(
            open_reply(&body, "req", "different", method, &cipher)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn authorize_enforces_partial_capability_subsets_and_rejects_legacy_methods() {
        let target = ReadTarget {
            session: Arc::new(Session {
                workspace: WorkspaceId("ws".into()),
                user: "user".into(),
                credential: [8; 32],
                directory: Default::default(),
                admitted_v3: Default::default(),
                identity: Default::default(),
                sync: Default::default(),
            }),
            machine: "m".into(),
            // directory() advertises Files (=> Browse) and DiffList, without Diff.
            snapshot: access_snapshot(&directory(), "m").unwrap().unwrap(),
            identity: Arc::new(identity(&issued()).unwrap()),
            deadline: 200_000,
            context_mismatched: Arc::new(AtomicBool::new(false)),
        };
        let host = "ab".repeat(16);
        assert!(
            target
                .authorize(
                    "code-collab/v3-query",
                    &json!({"kind":"dir","hostInstance":host,"capabilityGeneration":1})
                )
                .is_ok()
        );
        assert!(
            target
                .authorize(
                    "code-collab/v3-query",
                    &json!({"kind":"file","hostInstance":host,"capabilityGeneration":1})
                )
                .is_ok()
        );
        assert!(
            target
                .authorize(
                    "code-collab/v3-read",
                    &json!({"hostInstance":host,"capabilityGeneration":1})
                )
                .is_ok()
        );
        assert!(
            target
                .authorize(
                    "code-collab/v3-diff",
                    &json!({"hostInstance":host,"capabilityGeneration":1})
                )
                .is_ok()
        );
        // Diff body methods are not advertised in this partial capability snapshot.
        assert!(
            target
                .authorize(
                    "code-collab/v3-diff",
                    &json!({"path":"a.rs","hostInstance":host,"capabilityGeneration":1})
                )
                .is_err()
        );
        assert!(
            target
                .authorize(
                    "code-collab/v3-diff-read",
                    &json!({"hostInstance":host,"capabilityGeneration":1})
                )
                .is_err()
        );
        // Legacy fallback methods must never be dispatched over plain v3 ReadTarget.
        assert!(
            target
                .authorize(
                    "code-collab/open-diff-manifest",
                    &json!({"hostInstance":host,"capabilityGeneration":1})
                )
                .is_err()
        );
    }

    #[tokio::test]
    async fn context_mismatch_marks_only_target_machine_stale_for_immediate_refresh() {
        let session = Session {
            workspace: WorkspaceId("ws".into()),
            user: "user".into(),
            credential: [9; 32],
            directory: Default::default(),
            admitted_v3: Default::default(),
            identity: Default::default(),
            sync: Default::default(),
        };
        let mut initial = directory();
        let mut other = initial[0].clone();
        other["machineId"] = json!("other");
        other["codeCollabV3StreamsContext"]["capabilityGeneration"] = json!(5);
        initial.as_array_mut().unwrap().push(other);

        let (deadline, first) = session
            .lookup("m", || 1_000, async { Ok(initial.clone()) })
            .await
            .unwrap();
        assert_eq!(deadline, 121_000);
        assert_eq!(first.unwrap().capability_generation, 1);

        // Authenticated context_mismatch on "m" forces immediate refresh for "m"
        // while keeping "other" on the cached directory snapshot.
        session.mark_machine_stale("m", deadline).await;
        assert_eq!(
            session
                .lookup("other", || 2_000, async { Err(rejected()) })
                .await
                .unwrap()
                .1
                .unwrap()
                .capability_generation,
            5
        );

        let mut restarted = initial.clone();
        restarted[0]["codeCollabV3StreamsContext"]["hostInstance"] = json!("cd".repeat(16));
        restarted[0]["codeCollabV3StreamsContext"]["capabilityGeneration"] = json!(2);
        let (new_deadline, refreshed) = session
            .lookup("m", || 2_500, async { Ok(restarted) })
            .await
            .unwrap();
        assert_eq!(new_deadline, 122_500);
        let snap = refreshed.unwrap();
        assert_eq!(snap.host_instance, "cd".repeat(16));
        assert_eq!(snap.capability_generation, 2);

        // A late context_mismatch from the superseded deadline must not poison the fresh cache.
        session.mark_machine_stale("m", deadline).await;
        assert_eq!(
            session
                .lookup("m", || 3_000, async { Err(rejected()) })
                .await
                .unwrap()
                .1
                .unwrap()
                .capability_generation,
            2
        );
    }

    #[test]
    fn in_flight_check_survives_benign_directory_and_identity_refreshes_but_blocks_revocation() {
        let id1 = Arc::new(identity(&issued()).unwrap());
        let mut same_gen_raw = issued();
        same_gen_raw["expiresAt"] = json!(1_001_000);
        let id_same_gen = Arc::new(identity(&same_gen_raw).unwrap());
        let mut rotated_gen_raw = issued();
        rotated_gen_raw["authGeneration"] = json!("gen-2");
        let id_rotated_gen = Arc::new(identity(&rotated_gen_raw).unwrap());

        let target = ReadTarget {
            session: Arc::new(Session {
                workspace: WorkspaceId("ws".into()),
                user: "user".into(),
                credential: [8; 32],
                directory: Default::default(),
                admitted_v3: Default::default(),
                identity: Default::default(),
                sync: Default::default(),
            }),
            machine: "m".into(),
            snapshot: access_snapshot(&directory(), "m").unwrap().unwrap(),
            identity: Arc::clone(&id1),
            deadline: 121_000,
            context_mismatched: Arc::new(AtomicBool::new(false)),
        };

        // Benign concurrent directory refresh (newer deadline, same machine row) +
        // benign identity renewal (new Arc, same authGeneration) must not fail in-flight reads.
        let refreshed_dir = DirectoryCache {
            entry: Some((235_000, directory())),
            stale_machines: HashSet::from(["other".to_owned()]),
        };
        assert!(target.state_valid(115_600, 121_000, &refreshed_dir, Some(&id_same_gen), false));

        // Expired request fails closed.
        assert!(!target.state_valid(121_000, 121_000, &refreshed_dir, Some(&id_same_gen), false));

        // Rotated authGeneration rejects in-flight reads.
        assert!(!target.state_valid(
            115_600,
            121_000,
            &refreshed_dir,
            Some(&id_rotated_gen),
            false
        ));

        // Host restart (changed hostInstance) blocks stale data payloads, while still
        // permitting an authenticated context_mismatch reply to trigger a 1-shot retry.
        let mut restarted_rows = directory();
        restarted_rows[0]["codeCollabV3StreamsContext"]["hostInstance"] = json!("cd".repeat(16));
        let restarted_dir = DirectoryCache {
            entry: Some((235_000, restarted_rows)),
            stale_machines: HashSet::new(),
        };
        assert!(!target.state_valid(115_600, 121_000, &restarted_dir, Some(&id_same_gen), false));
        assert!(target.state_valid(115_600, 121_000, &restarted_dir, Some(&id_same_gen), true));

        // Revoked ownership or removed/null v3 context fails closed even for context_mismatch.
        for revoked_rows in [
            json!([{"machineId":"m","canManage":false,"codeCollabV3StreamsContext":directory()[0]["codeCollabV3StreamsContext"]}]),
            json!([{"machineId":"m","canManage":true,"codeCollabV3StreamsContext":null}]),
            json!([]),
        ] {
            let revoked_dir = DirectoryCache {
                entry: Some((235_000, revoked_rows)),
                stale_machines: HashSet::new(),
            };
            assert!(!target.state_valid(115_600, 121_000, &revoked_dir, Some(&id_same_gen), false));
            assert!(!target.state_valid(115_600, 121_000, &revoked_dir, Some(&id_same_gen), true));
        }
    }
}
