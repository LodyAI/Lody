#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![cfg(all(feature = "connected", feature = "dev-custody"))]
#![forbid(unsafe_code)]

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use lody::e2ee_wiring::{WiredE2eeBundle, rpc_resource_id};
use lody_app::{AppCommand, AppResponse, ApplicationService, RemoteE2eeRpcEnvelope};
use lody_backend::{
    E2eeRpcLiveMode, e2ee_rpc_req_stream_id, e2ee_rpc_res_stream_id, save_server_profile,
};
use lody_core::e2ee::LocalE2eePrepareResponseV2;
use lody_core::{ExecutionIntentSubject, IntentKind, ServerProfile, canonical_intent_digest};
use lody_env::HostEnv;
use lody_ports::{
    BackendNetworkPolicy, ClockPort, DataPlaneSyncPort, EnginePort, IdGeneratorPort, MachineId,
    MachineIdentityPort as _, PortErrorKind, SequentialIdGenerator, SessionId, SessionMetaSnapshot,
    SessionRunStatus, StorageLeaseMode, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_runtime::SystemClock;
use lody_runtime::e2ee_gateway::{HumanExecutionRoot, RealtimeJournalRequest, RealtimeRequestKey};
use lody_sqlite::{
    E2eeWipeFenceStore, RealtimeJournalClaimRequest, RealtimeJournalKey, SqliteRealtimeJournalStore,
};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::content::{
    CONTENT_NONCE_BYTES, ContentPurpose, derive_content_key_v1, open_content_v1,
    parse_p384_signing_key, seal_content_v1_with_nonce,
};
use loro_e2ee::loro_e2ee_core::pq_sig::derive_device_p384_key;
use loro_e2ee::loro_e2ee_core::protocol::epoch::commit_epoch_key;
use loro_e2ee::loro_e2ee_core::protocol::epoch::custody::NodeDeviceSecrets;
use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::{
    EpochEnvelopeContext, seal_epoch_envelope_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::ledger::{
    DeviceKind, KeyBundle as LedgerKeyBundle, Operation, sign_genesis_record_with_rnd,
    sign_ordinary_record_with_rng,
};
use loro_e2ee::loro_e2ee_core::protocol::pairing::decode_and_verify_device_evidence;
use loro_e2ee::{OsCryptoRng, from_hex, to_lower_hex};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct StreamSlot {
    content_type: String,
    items: Vec<(usize, usize, Vec<u8>)>,
    total_bytes: usize,
}

struct MockCloudState {
    expected_auth_token: String,
    streams_token: String,
    gateway_origin: String,
    server_time_ms: u64,
    account_id: String,
    workspace_id: String,
    genesis_hash: String,
    records: Vec<Vec<u8>>,
    record_hashes: Vec<String>,
    mailboxes: Vec<(u32, String, String, String)>,
    admitted_credential_hashes: Vec<[u8; 32]>,
    reject_cli_token: bool,
    well_known_hits: usize,
    pairing_complete_count: usize,
    pairing_sessions: BTreeMap<String, pair_start::MockPairingSession>,
    streams: BTreeMap<(String, String), StreamSlot>,
    notify: watch::Sender<u64>,
    request_poll: Option<(String, Arc<tokio::sync::Notify>)>,
}

impl MockCloudState {
    fn frame(&self, stream: &str, id: &str) -> Option<Vec<u8>> {
        let slot = self
            .streams
            .get(&("lody-ec".to_string(), stream.to_string()))?;
        slot.items.iter().find_map(|(_, _, payload)| {
            let envelope: Value = serde_json::from_slice(payload).ok()?;
            if envelope.get("id")?.as_str()? != id {
                return None;
            }
            hex::decode(envelope.get("frame")?.as_str()?).ok()
        })
    }
}

impl Default for MockCloudState {
    fn default() -> Self {
        let (notify, _rx) = watch::channel(0_u64);
        Self {
            expected_auth_token: String::new(),
            streams_token: String::new(),
            gateway_origin: String::new(),
            server_time_ms: 0,
            account_id: String::new(),
            workspace_id: String::new(),
            genesis_hash: String::new(),
            records: Vec::new(),
            record_hashes: Vec::new(),
            mailboxes: Vec::new(),
            admitted_credential_hashes: Vec::new(),
            reject_cli_token: false,
            well_known_hits: 0,
            pairing_complete_count: 0,
            pairing_sessions: BTreeMap::new(),
            streams: BTreeMap::new(),
            notify,
            request_poll: None,
        }
    }
}

struct OwnerGroupFixture {
    owner_secrets: NodeDeviceSecrets,
    owner_device_id: [u8; 32],
    membership_id: [u8; 16],
    genesis_hash: [u8; 32],
    records: Vec<Vec<u8>>,
    record_hashes: Vec<[u8; 32]>,
    epoch_keys: BTreeMap<u32, [u8; 32]>,
    epoch_commitments: BTreeMap<u32, [u8; 32]>,
}

fn random_bytes<const N: usize>() -> Result<[u8; N], getrandom::Error> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf)?;
    Ok(buf)
}

impl OwnerGroupFixture {
    fn new(account_id: &str) -> Self {
        let profile = ProtocolProfile::LODY_V1;
        let owner_secrets = NodeDeviceSecrets {
            transport_seed: random_bytes::<32>().expect("rng"),
            encryption_seed: random_bytes::<32>().expect("rng"),
            signature_seed: random_bytes::<32>().expect("rng"),
        };
        let identity = owner_secrets.derive_identity(&profile).expect("identity");
        let kb = LedgerKeyBundle::from_parts(
            &identity.control_public_key,
            &identity.signing_public_key,
            &identity.encryption_public_key,
            &identity.transport_public_key,
        )
        .expect("key bundle");
        let membership_id = random_bytes::<16>().expect("rng");
        let user_id: [u8; 32] = Sha256::digest(account_id.as_bytes()).into();
        let ep0_key = random_bytes::<32>().expect("rng");
        let comm0 = commit_epoch_key(&[0u8; 32], 0, &ep0_key);
        let rnd = random_bytes::<32>().expect("rng");
        let (gen_rec, genesis_hash) = sign_genesis_record_with_rnd(
            &owner_secrets.signature_seed,
            &kb,
            &user_id,
            &membership_id,
            &comm0,
            &rnd,
            &profile,
        )
        .expect("genesis");
        let mut rng = OsCryptoRng;
        let (caps_rec, caps_hash) = sign_ordinary_record_with_rng(
            &owner_secrets.signature_seed,
            &identity.device_id,
            &genesis_hash,
            &Operation::DeclareCapabilities {
                capabilities: vec![1, 2],
            },
            &mut rng,
            &profile,
        )
        .expect("caps");
        let mut epoch_keys = BTreeMap::new();
        epoch_keys.insert(0, ep0_key);
        let mut epoch_commitments = BTreeMap::new();
        epoch_commitments.insert(0, comm0);
        Self {
            owner_secrets,
            owner_device_id: identity.device_id,
            membership_id,
            genesis_hash,
            records: vec![gen_rec, caps_rec],
            record_hashes: vec![genesis_hash, caps_hash],
            epoch_keys,
            epoch_commitments,
        }
    }

    fn admit_prepared_machine(
        &mut self,
        prep: &LocalE2eePrepareResponseV2,
        replaces: Option<[u8; 32]>,
        cloud: &mut MockCloudState,
    ) {
        let (ev_fields, ev_digest) =
            decode_and_verify_device_evidence(&prep.possession_evidence).expect("evidence");
        let ledger_kb = LedgerKeyBundle::from_parts(
            &ev_fields.key_bundle.control_public_key,
            &ev_fields.key_bundle.signing_public_key,
            &ev_fields.key_bundle.encryption_public_key,
            &ev_fields.key_bundle.transport_public_key,
        )
        .expect("ledger kb");
        cloud.admitted_credential_hashes.push(prep.credential_hash);
        let mut rng = OsCryptoRng;
        let prev_hash = *self.record_hashes.last().expect("prev hash");
        let (rec, hash) = sign_ordinary_record_with_rng(
            &self.owner_secrets.signature_seed,
            &self.owner_device_id,
            &prev_hash,
            &Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: ledger_kb,
                possession_digest: ev_digest,
                machine_id: Some(prep.machine_id.clone()),
                replaces,
            },
            &mut rng,
            &ProtocolProfile::LODY_V1,
        )
        .expect("admit");
        self.records.push(rec);
        self.record_hashes.push(hash);
    }

    fn mail_epoch_to_machine(
        &self,
        epoch: u32,
        prep: &LocalE2eePrepareResponseV2,
    ) -> (u32, String, String, String) {
        let (ev_fields, _) =
            decode_and_verify_device_evidence(&prep.possession_evidence).expect("evidence");
        let mut rng = OsCryptoRng;
        let ctx = EpochEnvelopeContext {
            genesis: self.genesis_hash,
            epoch,
            sender_device_id: self.owner_device_id,
            recipient_device_id: prep.device_id,
        };
        let frame = seal_epoch_envelope_with_rng(
            &ctx,
            &ProtocolProfile::LODY_V1,
            &self.owner_secrets.signature_seed,
            &ev_fields.key_bundle.encryption_public_key,
            &self.epoch_keys[&epoch],
            Some(&self.epoch_commitments[&epoch]),
            &mut rng,
        )
        .expect("seal epoch envelope");
        (
            epoch,
            to_lower_hex(&prep.device_id),
            to_lower_hex(&self.owner_device_id),
            to_lower_hex(&frame),
        )
    }

    fn sync_into_cloud(&self, cloud: &mut MockCloudState) {
        cloud.records = self.records.clone();
        cloud.record_hashes = self.record_hashes.iter().map(|h| to_lower_hex(h)).collect();
    }

    fn owner_signing_pk_hex(&self) -> String {
        hex::encode(
            self.owner_secrets
                .derive_identity(&ProtocolProfile::LODY_V1)
                .expect("owner identity")
                .signing_public_key,
        )
    }
}

fn convex_ok(value: Value) -> (StatusCode, Json<Value>) {
    (
        StatusCode::OK,
        Json(json!({ "status": "success", "value": value })),
    )
}

fn convex_err(status: StatusCode, code: &str, msg: &str) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(json!({
            "status": "error",
            "errorMessage": msg,
            "errorData": { "code": code },
        })),
    )
}

fn check_bearer(headers: &HeaderMap, expected: &str) -> bool {
    !expected.is_empty()
        && headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|raw| raw == format!("Bearer {expected}"))
}

fn has_valid_credential(state: &MockCloudState, args: &Value) -> bool {
    let Some(cred) = args.get("credential").and_then(Value::as_str) else {
        return false;
    };
    let Ok(bytes) = from_hex(cred) else {
        return false;
    };
    if bytes.len() != 32 {
        return false;
    }
    let hash: [u8; 32] = Sha256::digest(&bytes).into();
    state.admitted_credential_hashes.contains(&hash)
}

async fn handle_convex_rpc(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath(_kind): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args = body.get("args").cloned().unwrap_or(Value::Null);
    let mut guard = st.lock();

    if guard.reject_cli_token && args.get("cliToken").is_some() {
        return convex_err(
            StatusCode::UNAUTHORIZED,
            "e2ee_device_unauthorized",
            "cliToken is not a valid API key",
        );
    }

    match path.as_str() {
        "e2eeWorkspaces:history" => {
            if !check_bearer(&headers, &guard.expected_auth_token)
                && !has_valid_credential(&guard, &args)
            {
                return convex_err(
                    StatusCode::UNAUTHORIZED,
                    "e2ee_unauthorized",
                    "unauthorized",
                );
            }
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if ws_id != guard.workspace_id {
                return convex_err(StatusCode::NOT_FOUND, "NOT_FOUND", "unknown workspace");
            }
            let start = args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
            let total = guard.records.len();
            let head_hash = guard.record_hashes.last().cloned().unwrap_or_default();
            let records_hex: Vec<String> = if start >= total {
                Vec::new()
            } else {
                guard.records[start..]
                    .iter()
                    .map(|r| to_lower_hex(r))
                    .collect()
            };
            convex_ok(json!({
                "workspaceId": ws_id,
                "genesisHash": guard.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": total },
                "startIndex": start,
                "recordsHex": records_hex,
                "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                "nextCursor": null,
            }))
        }
        "e2eeMailbox:fetch" => {
            if !has_valid_credential(&guard, &args) {
                return convex_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "bad cred");
            }
            let epoch = args.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
            let items: Vec<Value> = guard
                .mailboxes
                .iter()
                .filter(|(ep, _, _, _)| *ep == epoch)
                .map(|(_, _, sender, frame_hex)| json!({ "sender": sender, "frameHex": frame_hex }))
                .collect();
            convex_ok(json!({ "items": items, "next": null }))
        }
        "e2eeContent:contentStreamsToken" => {
            if !has_valid_credential(&guard, &args) {
                return convex_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "bad cred");
            }
            convex_ok(json!({
                "token": guard.streams_token,
                "bucketId": "lody-ec",
                "gatewayBaseUrl": guard.gateway_origin,
                "expiresIn": 300,
                "expiresAt": guard.server_time_ms + 300_000,
                "attachmentToken": "att-tok-1",
                "attachmentExpiresIn": 300,
            }))
        }
        "e2eeMachinePairing:complete" => pair_start::handle_pairing_complete(&mut guard, &args),
        "e2eeMachinePairing:bootstrap" => pair_start::handle_pairing_bootstrap(&guard, &args),
        other => convex_err(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            &format!("unknown rpc {other}"),
        ),
    }
}

async fn handle_streams_put(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath((bucket, stream_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    if !check_bearer(&headers, &guard.streams_token) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(axum::body::Body::empty())
            .expect("resp");
    }
    let ct = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_string();
    guard
        .streams
        .entry((bucket, stream_id))
        .or_insert_with(|| StreamSlot {
            content_type: ct,
            items: Vec::new(),
            total_bytes: 0,
        });
    Response::builder()
        .status(StatusCode::CREATED)
        .body(axum::body::Body::empty())
        .expect("resp")
}

async fn handle_streams_head(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath((bucket, stream_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response<axum::body::Body> {
    let guard = st.lock();
    if !check_bearer(&headers, &guard.streams_token) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(axum::body::Body::empty())
            .expect("resp");
    }
    let Some(slot) = guard.streams.get(&(bucket, stream_id)) else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(axum::body::Body::empty())
            .expect("resp");
    };
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", slot.content_type.clone())
        .body(axum::body::Body::empty())
        .expect("resp")
}

async fn handle_streams_post(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath((bucket, stream_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response<axum::body::Body> {
    let mut guard = st.lock();
    if !check_bearer(&headers, &guard.streams_token) {
        return Response::builder()
            .status(StatusCode::UNAUTHORIZED)
            .body(axum::body::Body::empty())
            .expect("resp");
    }
    let slot = guard
        .streams
        .entry((bucket, stream_id))
        .or_insert_with(|| StreamSlot {
            content_type: "application/json".to_string(),
            items: Vec::new(),
            total_bytes: 0,
        });
    let start = slot.total_bytes;
    let end = start + body.len();
    slot.total_bytes = end;
    slot.items.push((start, end, body.to_vec()));
    let next = format!("{end:020}");
    guard.notify.send_modify(|v| *v = v.wrapping_add(1));
    Response::builder()
        .status(StatusCode::OK)
        .header("Stream-Next-Offset", next)
        .body(axum::body::Body::empty())
        .expect("resp")
}

async fn handle_streams_get(
    State(st): State<Arc<Mutex<MockCloudState>>>,
    AxumPath((bucket, stream_id)): AxumPath<(String, String)>,
    Query(query): Query<BTreeMap<String, String>>,
    headers: HeaderMap,
) -> Response<axum::body::Body> {
    let offset_num: usize = query
        .get("offset")
        .and_then(|raw| raw.parse::<usize>().ok())
        .unwrap_or(0);
    let mut items: Vec<Vec<u8>> = Vec::new();
    let mut next_num: usize;
    let server_time_ms: u64;
    {
        let guard = st.lock();
        server_time_ms = guard.server_time_ms;
        if !check_bearer(&headers, &guard.streams_token) {
            return Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .body(axum::body::Body::empty())
                .expect("resp");
        }
        if let Some((expected, ready)) = &guard.request_poll
            && expected == &stream_id
        {
            ready.notify_one();
        }
        let Some(slot) = guard.streams.get(&(bucket.clone(), stream_id.clone())) else {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(axum::body::Body::empty())
                .expect("resp");
        };
        next_num = slot.total_bytes;
        for (start, _end, payload) in &slot.items {
            if *start >= offset_num {
                items.push(payload.clone());
            }
        }
    }
    if items.is_empty() && query.get("live").map(String::as_str) == Some("long-poll") {
        let mut rx = st.lock().notify.subscribe();
        drop(tokio::time::timeout(std::time::Duration::from_millis(80), rx.changed()).await);
        let guard = st.lock();
        if let Some(slot) = guard.streams.get(&(bucket, stream_id)) {
            next_num = slot.total_bytes;
            for (start, _end, payload) in &slot.items {
                if *start >= offset_num {
                    items.push(payload.clone());
                }
            }
        }
    }
    let mut body_bytes = Vec::new();
    body_bytes.push(b'[');
    for (idx, item) in items.iter().enumerate() {
        if idx > 0 {
            body_bytes.push(b',');
        }
        body_bytes.extend_from_slice(item);
    }
    body_bytes.push(b']');
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .header("Stream-Server-Time-Ms", server_time_ms.to_string())
        .header("Stream-Next-Offset", format!("{next_num:020}"))
        .header("Stream-Up-To-Date", "true")
        .body(axum::body::Body::from(body_bytes))
        .expect("resp")
}

async fn handle_well_known(State(st): State<Arc<Mutex<MockCloudState>>>) -> Json<Value> {
    let mut guard = st.lock();
    guard.well_known_hits += 1;
    let origin = guard.gateway_origin.clone();
    Json(json!({
        "schemaVersion": 1,
        "instanceId": "mock-selfhost-e2e",
        "controlApiUrl": origin,
        "authIssuerUrl": origin,
        "siteOrigin": origin,
        "streamsSyncUrl": origin,
        "blobServiceUrl": origin,
        "capabilities": { "features": { "capabilities": ["cloudSync"] } }
    }))
}

async fn spawn_mock_cloud(
    state: Arc<Mutex<MockCloudState>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(handle_well_known))
        .route("/api/{kind}", post(handle_convex_rpc))
        .route(
            "/api/e2ee/machine-pairing/claim",
            post(pair_start::handle_pairing_claim),
        )
        .route(
            "/ds/{bucket}/{stream_id}",
            get(handle_streams_get)
                .put(handle_streams_put)
                .head(handle_streams_head)
                .post(handle_streams_post),
        )
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let origin = format!("http://{addr}");
    let handle = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    (origin, handle)
}

fn build_host_env(base_dir: &Path, server_url: &str, home_dir: &Path) -> HostEnv {
    HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(base_dir.to_string_lossy().into_owned()),
        "HOME" => Some(home_dir.to_string_lossy().into_owned()),
        "USER" => Some("test-user".to_string()),
        "LODY_SERVER_URL" => Some(server_url.to_string()),
        "LODY_E2EE_DEV_CUSTODY" => Some("1".to_string()),
        _ => None,
    })
    .expect("host env")
}

struct RunningDaemon {
    effective_data_dir: PathBuf,
    machine_id: String,
    bundle: WiredE2eeBundle,
    runtime: Arc<lody_runtime::DaemonRuntime>,
    engine_hub: Arc<lody_engine::LoroEngineHub>,
    shutdown: CancellationToken,
    server_task: tokio::task::JoinHandle<()>,
    rpc_task: tokio::task::JoinHandle<()>,
}

impl RunningDaemon {
    async fn start(
        host_env: &HostEnv,
        effective_data_dir: &Path,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> Self {
        let identity_store = Arc::new(
            lody_sqlite::LocalMachineIdentityStore::new(lody_sqlite::MachineIdentityConfig {
                data_dir: effective_data_dir.to_path_buf(),
                is_default_data_dir: false,
                namespace: host_env.platform.namespace().to_string(),
                user_identity: host_env.user_identity.clone(),
                state_anchor_dir: host_env.state_anchor_dir.clone(),
                platform: HostEnv::os_platform_tag(),
            })
            .with_clock(Arc::clone(&clock)),
        );
        let resolved_machine_id = identity_store
            .get_or_create_machine_id()
            .expect("get_or_create_machine_id");
        let machine_id = resolved_machine_id.0.clone();

        let bundle = WiredE2eeBundle::prepare(
            host_env,
            effective_data_dir,
            &machine_id,
            Arc::clone(&clock),
        )
        .expect("prepare e2ee bundle");
        let mut cfg = lody_entry::DaemonHostConfig::new(
            effective_data_dir.to_path_buf(),
            Arc::clone(&clock),
            ids,
        );
        cfg.has_isolated_backend_profile = true;
        cfg.host_env = Some(host_env.clone());
        cfg.storage_lease_mode = StorageLeaseMode::OnlineHost;
        cfg.use_storage_lease = false;
        cfg.launch_mode = Some("daemon".to_string());

        let host = lody_entry::open_standard_daemon_host!(
            config: cfg,
            in_memory_hub: None,
            sorbet_control: None,
            e2ee_trust: Some(Arc::clone(&bundle.trust)),
            e2ee_remote_control_enabled: true,
        )
        .expect("open daemon host");
        let (_mid, runtime, _svc, engine_hub) = host.into_parts();
        drop(
            bundle
                .bind_and_restore(&runtime, Arc::clone(&engine_hub), None)
                .await
                .expect("bind_and_restore"),
        );

        let shutdown = CancellationToken::new();
        let rpc_task = bundle
            .start_streams_rpc_supervisor(
                Arc::clone(&runtime),
                E2eeRpcLiveMode::LongPoll,
                shutdown.child_token(),
            )
            .expect("start streams supervisor");

        let data_plane: Arc<dyn DataPlaneSyncPort> =
            Arc::clone(&engine_hub) as Arc<dyn DataPlaneSyncPort>;
        let svc = Arc::clone(&runtime) as Arc<dyn ApplicationService>;
        let data_dir_srv = effective_data_dir.to_path_buf();
        let home_srv = effective_data_dir.to_path_buf();
        let ext_shutdown = shutdown.child_token();
        let server_task = tokio::spawn(async move {
            if let Err(err) = lody_entry::serve_local_daemon(
                &data_dir_srv,
                &home_srv,
                "local",
                "0.121.0-test",
                false,
                svc,
                Some(data_plane),
                None,
                lody_entry::LocalDaemonOptions {
                    exit_on_stdin_eof: false,
                    shutdown_budget: None,
                    external_shutdown: Some(ext_shutdown),
                    ..Default::default()
                },
            )
            .await
            {
                lody_telemetry::tracing::debug!(error = %err.message, "test daemon server exited");
            }
        });

        let sock_path = effective_data_dir.join("run/daemon.sock");
        for _ in 0..200 {
            if sock_path.exists() && lody_entry::probe_live_daemon(effective_data_dir).is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }

        Self {
            effective_data_dir: effective_data_dir.to_path_buf(),
            machine_id,
            bundle,
            runtime,
            engine_hub,
            shutdown,
            server_task,
            rpc_task,
        }
    }

    async fn stop(self) {
        self.shutdown.cancel();
        drop(self.server_task.await);
        drop(self.rpc_task.await);
        self.runtime.shutdown().await;
        drop(self.engine_hub.suspend_storage().await);
    }

    async fn uds_call(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        let meta =
            lody_entry::probe_live_daemon(&self.effective_data_dir).expect("live daemon metadata");
        let sock = if path == "/state" || path == "/healthz" {
            PathBuf::from(meta.socket_path)
        } else {
            PathBuf::from(meta.control_socket_path)
        };
        let tok = meta.token;
        let m = method.to_string();
        let p = path.to_string();
        let (status, raw) = tokio::task::spawn_blocking(move || {
            lody_entry::send_unix_http(&sock, &m, &p, tok.as_deref(), body.as_ref())
        })
        .await
        .expect("join")
        .expect("uds http");
        let val = serde_json::from_str::<Value>(&raw).unwrap_or(Value::String(raw));
        (status, val)
    }
}

fn save_test_profile(base_dir: &Path, origin: &str, token: &str) -> PathBuf {
    let raw = json!({
        "schemaVersion": 1,
        "instanceId": "test-e2ee-daemon",
        "controlApiUrl": origin,
        "authIssuerUrl": origin
    })
    .to_string();
    let profile = ServerProfile::from_discovery_json(origin, &raw, BackendNetworkPolicy::default())
        .expect("server profile");
    save_server_profile(base_dir, &profile).expect("save profile");
    let scoped = profile.scoped_data_dir(base_dir);
    std::fs::create_dir_all(&scoped).expect("create scoped dir");
    std::fs::write(
        scoped.join("credentials.json"),
        json!({ "accessToken": token }).to_string(),
    )
    .expect("write credentials");
    scoped
}

fn prepare_json(
    machine_id: &str,
    account_id: &str,
    ws_id: &str,
    owner: &OwnerGroupFixture,
    psid: [u8; 16],
) -> Value {
    json!({
        "version": 2,
        "type": "prepare",
        "machineId": machine_id,
        "accountId": account_id,
        "workspaceId": ws_id,
        "genesisHash": to_lower_hex(&owner.genesis_hash),
        "approverDeviceId": to_lower_hex(&owner.owner_device_id),
        "approverSigningPublicKey": owner.owner_signing_pk_hex(),
        "checkpointPosition": 0,
        "checkpointHash": to_lower_hex(&owner.genesis_hash),
        "membershipId": hex::encode(owner.membership_id),
        "pairingSessionId": hex::encode(psid),
    })
}

fn activate_json(
    machine_id: &str,
    account_id: &str,
    ws_id: &str,
    owner: &OwnerGroupFixture,
    psid: [u8; 16],
    device_id: [u8; 32],
) -> Value {
    json!({
        "version": 2,
        "type": "activate",
        "machineId": machine_id,
        "accountId": account_id,
        "workspaceId": ws_id,
        "genesisHash": to_lower_hex(&owner.genesis_hash),
        "approverDeviceId": to_lower_hex(&owner.owner_device_id),
        "approverSigningPublicKey": owner.owner_signing_pk_hex(),
        "checkpointPosition": 0,
        "checkpointHash": to_lower_hex(&owner.genesis_hash),
        "pairingSessionId": hex::encode(psid),
        "machineDeviceId": to_lower_hex(&device_id),
    })
}

fn owner_execution_intent(
    owner: &OwnerGroupFixture,
    workspace_id: &str,
    machine_id: &str,
    request_id: &str,
    method: &str,
    params: &Value,
) -> String {
    let content_digest = canonical_intent_digest(&json!({
        "v": 1,
        "method": method,
        "params": params,
    }))
    .expect("intent digest");
    let scope = params
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or(machine_id)
        .to_string();
    let subject = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis: owner.genesis_hash,
        workspace_id: workspace_id.to_string(),
        target_machine_id: machine_id.to_string(),
        scope,
        message_id: request_id.to_string(),
        content_digest,
        ledger_position: u64::try_from(owner.records.len() - 1).expect("ledger position"),
        ledger_head: *owner.record_hashes.last().expect("ledger head"),
    };
    subject
        .sign_record_with_device_seed(
            &owner.owner_secrets.signature_seed,
            owner.owner_device_id,
            &ProtocolProfile::lody_v1(),
        )
        .expect("sign owner execution intent")
        .encode_base64url()
        .expect("encode owner execution intent")
}

struct EncryptedRpcTestContext<'a> {
    feature: bool,
    cloud: &'a Arc<Mutex<MockCloudState>>,
    owner: &'a OwnerGroupFixture,
    prep: &'a LocalE2eePrepareResponseV2,
    workspace_id: &'a str,
    machine_id: &'a str,
    base_ms: u64,
}

async fn encrypted_rpc_call(
    context: &EncryptedRpcTestContext<'_>,
    request_nonce_byte: u8,
    method: &str,
    params: Value,
    intent: Option<String>,
    wait_for_response: bool,
) -> (bool, Value) {
    let req_stream =
        e2ee_rpc_req_stream_id(context.workspace_id, context.machine_id).expect("req stream id");
    let res_stream = e2ee_rpc_res_stream_id(
        context.workspace_id,
        &hex::encode(context.owner.owner_device_id),
    )
    .expect("res stream id");
    let req_id_bytes = [request_nonce_byte; 16];
    let req_id_hex = hex::encode(req_id_bytes);
    let mut wire_params = params;
    if let Some(intent) = intent {
        wire_params
            .as_object_mut()
            .expect("RPC params object")
            .insert("e2eeIntent".to_string(), Value::String(intent));
    }
    let mut rpc_plain = Vec::new();
    rpc_plain.push(0_u8);
    rpc_plain.extend_from_slice(&req_id_bytes);
    rpc_plain.extend_from_slice(&(context.base_ms + 60_000).to_be_bytes());
    let method_bytes = method.as_bytes();
    rpc_plain.extend_from_slice(
        &u16::try_from(method_bytes.len())
            .expect("method length")
            .to_be_bytes(),
    );
    rpc_plain.extend_from_slice(method_bytes);
    let params_bytes = if context.feature {
        let mut page = vec![0, 0, 0, 0, 0, 0, 0, 1];
        page.extend(
            serde_json::to_vec(&json!({
                "requestId": req_id_hex,
                "request": {
                    "workspaceId": context.workspace_id, "machineId": context.machine_id,
                    "method": method, "params": wire_params,
                }
            }))
            .expect("encode feature request"),
        );
        page
    } else {
        wire_params.to_string().into_bytes()
    };
    rpc_plain.extend_from_slice(
        &u32::try_from(params_bytes.len())
            .expect("params length")
            .to_be_bytes(),
    );
    rpc_plain.extend_from_slice(&params_bytes);

    let owner_p384 = derive_device_p384_key(
        &context.owner.owner_secrets.signature_seed,
        &ProtocolProfile::lody_v1(),
    );
    let (owner_signing_key, _) =
        parse_p384_signing_key(owner_p384.private_scalar()).expect("owner p384 key");
    let req_nonce = [request_nonce_byte; CONTENT_NONCE_BYTES];
    let resource = rpc_resource_id(context.machine_id);
    let req_content_key = derive_content_key_v1(
        &context.owner.epoch_keys[&0],
        &context.owner.genesis_hash,
        0,
        &resource,
        ContentPurpose::RpcRequest,
    )
    .expect("derive rpc request content key");
    let sealed_req = seal_content_v1_with_nonce(
        &req_content_key,
        &context.owner.genesis_hash,
        0,
        &resource,
        ContentPurpose::RpcRequest,
        None,
        &context.owner.owner_device_id,
        &owner_signing_key,
        &[],
        &rpc_plain,
        &req_nonce,
    )
    .expect("seal request");

    let mut digest = Sha256::new();
    digest.update((sealed_req.len() as u32).to_be_bytes());
    digest.update(&sealed_req);
    let mut response_changes = context.cloud.lock().notify.subscribe();
    {
        let mut state = context.cloud.lock();
        let slot = state
            .streams
            .entry(("lody-ec".to_string(), req_stream))
            .or_insert_with(|| StreamSlot {
                content_type: "application/json".to_string(),
                items: Vec::new(),
                total_bytes: 0,
            });
        let env_bytes = serde_json::to_vec(&json!({
            "id": req_id_hex,
            "frame": hex::encode(sealed_req),
        }))
        .expect("request envelope json");
        let start = slot.total_bytes;
        let end = start + env_bytes.len();
        slot.total_bytes = end;
        slot.items.push((start, end, env_bytes));
        state
            .notify
            .send_modify(|value| *value = value.wrapping_add(1));
    }
    if !wait_for_response {
        return (false, Value::Null);
    }

    let response_frame = loop {
        let frame = context.cloud.lock().frame(&res_stream, &req_id_hex);
        if let Some(frame) = frame {
            break frame;
        }
        response_changes
            .changed()
            .await
            .expect("response stream notification");
    };
    let (res_plain, _meta) = open_content_v1(
        &response_frame,
        &context.owner.genesis_hash,
        &resource,
        ContentPurpose::RpcResponse,
        None,
        &[],
        |_epoch, _device_id| {
            let (evidence, _) = decode_and_verify_device_evidence(
                &context.prep.possession_evidence,
            )
            .map_err(|err| loro_e2ee::loro_e2ee_core::content::ContentError {
                kind: loro_e2ee::loro_e2ee_core::content::ContentErrorKind::CryptoAuthFailed,
                message: err.to_string(),
            })?;
            Ok(evidence.key_bundle.signing_public_key)
        },
        |epoch| {
            derive_content_key_v1(
                &context.owner.epoch_keys[&epoch],
                &context.owner.genesis_hash,
                epoch,
                &resource,
                ContentPurpose::RpcResponse,
            )
        },
    )
    .expect("open encrypted response");
    assert_eq!(res_plain[0], 0);
    assert_eq!(&res_plain[1..17], &req_id_bytes);
    if context.feature {
        assert_eq!(&res_plain[17..49], &digest.finalize()[..]);
        assert_eq!(res_plain[49], 1);
        assert_eq!(&res_plain[50..54], &0_u32.to_be_bytes());
        assert_eq!(
            &res_plain[54..58],
            &((res_plain.len() - 58) as u32).to_be_bytes()
        );
        assert_eq!(&res_plain[58..62], &1_u32.to_be_bytes());
        assert_eq!(
            &res_plain[62..66],
            &((res_plain.len() - 66) as u32).to_be_bytes()
        );
        let response: Value = serde_json::from_slice(&res_plain[66..]).expect("feature response");
        return (response["ok"] == true, response["result"].clone());
    }
    let response: Value = serde_json::from_slice(&res_plain[58..]).expect("response payload json");
    (res_plain[49] == 1, response)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn full_daemon_e2ee_wiring_uds_restart_reset_wipe_quota_and_journal_e2e() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let base_dir = tmp.path().join("d");
    let home_dir = tmp.path().join("h");
    std::fs::create_dir_all(&base_dir).expect("mkdir");
    std::fs::create_dir_all(&home_dir).expect("mkdir");

    let account_id = "acc-daemon-e2ee-1";
    let ws_id = "ws_daemon_e2ee_1";
    let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::default());

    let base_ms = clock.now_epoch_ms().as_u64();
    let mut owner = OwnerGroupFixture::new(account_id);
    let cloud = Arc::new(Mutex::new(MockCloudState {
        expected_auth_token: "clerk-tok-wiring".to_string(),
        streams_token: "ec-tok-wiring".to_string(),
        server_time_ms: base_ms,
        workspace_id: ws_id.to_string(),
        genesis_hash: to_lower_hex(&owner.genesis_hash),
        ..Default::default()
    }));
    owner.sync_into_cloud(&mut cloud.lock());
    let (origin, cloud_srv) = spawn_mock_cloud(Arc::clone(&cloud)).await;
    cloud.lock().gateway_origin = origin.clone();

    let effective_data_dir = save_test_profile(&base_dir, &origin, "clerk-tok-wiring");
    let host_env = build_host_env(&base_dir, &origin, &home_dir);

    // ------------------------------------------------------------------
    // 1. Real UDS POST /e2ee/pairing (prepare -> activate) + GET /state + doctor + Streams RPC
    // ------------------------------------------------------------------
    let daemon1 = RunningDaemon::start(
        &host_env,
        &effective_data_dir,
        Arc::clone(&clock),
        Arc::clone(&ids),
    )
    .await;
    let machine_id = daemon1.machine_id.clone();
    let machine_id = machine_id.as_str();

    let psid1 = [0x11u8; 16];
    let (prep_status, prep_val) = daemon1
        .uds_call(
            "POST",
            "/e2ee/pairing",
            Some(prepare_json(machine_id, account_id, ws_id, &owner, psid1)),
        )
        .await;
    assert_eq!(prep_status, 200, "prepare response: {prep_val}");
    assert_eq!(prep_val["type"], "prepare");
    let prep: LocalE2eePrepareResponseV2 =
        serde_json::from_value(prep_val.clone()).expect("decode prepare");

    {
        let mut g = cloud.lock();
        owner.admit_prepared_machine(&prep, None, &mut g);
        owner.sync_into_cloud(&mut g);
        g.mailboxes.push(owner.mail_epoch_to_machine(0, &prep));
    }

    let (act_status, act_val) = daemon1
        .uds_call(
            "POST",
            "/e2ee/pairing",
            Some(activate_json(
                machine_id,
                account_id,
                ws_id,
                &owner,
                psid1,
                prep.device_id,
            )),
        )
        .await;
    assert_eq!(act_status, 200, "activate response: {act_val}");
    assert_eq!(act_val["type"], "activate");

    let (state_status, state_val) = daemon1.uds_call("GET", "/state", None).await;
    assert_eq!(state_status, 200, "state response: {state_val}");
    assert_eq!(state_val["e2ee"]["enabled"], true);
    assert_eq!(state_val["e2ee"]["workspaces"][0]["workspaceId"], ws_id);
    assert_eq!(state_val["e2ee"]["workspaces"][0]["state"], "unlocked");
    assert_eq!(state_val["e2ee"]["workspaces"][0]["epoch"], 0);
    assert_eq!(state_val["e2ee"]["workspaces"][0]["sealingHeld"], false);
    assert_eq!(state_val["e2ee"]["workspaces"][0]["receivingHeld"], false);

    // Invoke real `lody doctor --daemon --json` CLI binary and verify zero secret material.
    let doc_out = Command::new(env!("CARGO_BIN_EXE_lody"))
        .args(["doctor", "--daemon", "--json"])
        .env("LODY_DATA_DIR", &base_dir)
        .env("HOME", &home_dir)
        .env_remove("LODY_SERVER_URL")
        .env_remove("LODY_AUTH_URL")
        .env_remove("LODY_AUTH_SITE_URL")
        .output()
        .expect("run lody doctor");
    assert!(
        doc_out.status.success(),
        "doctor exited non-zero: status={:?}, stdout={}, stderr={}",
        doc_out.status,
        String::from_utf8_lossy(&doc_out.stdout),
        String::from_utf8_lossy(&doc_out.stderr)
    );
    let doc_text = String::from_utf8(doc_out.stdout).expect("utf8 doctor output");
    assert!(!doc_text.contains("clerk-tok-wiring"));
    assert!(!doc_text.contains("ec-tok-wiring"));
    let doc_json: Value = serde_json::from_str(&doc_text).expect("doctor json");
    assert_eq!(doc_json["e2ee"]["enabled"], true);
    assert_eq!(doc_json["e2ee"]["workspaces"][0]["state"], "unlocked");

    // Seed a real local project and session so encrypted Code Collab requests resolve through
    // the daemon's normal project catalog and session metadata.
    let project_root = base_dir.join("e2ee-rpc-project");
    std::fs::create_dir_all(&project_root).expect("create E2EE RPC project");
    std::fs::write(
        project_root.join("real.txt"),
        "content read through encrypted RPC\n",
    )
    .expect("write E2EE RPC project file");
    std::fs::write(
        base_dir.join("outside.txt"),
        "must stay outside the project\n",
    )
    .expect("write traversal sentinel");
    let local_principal = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(account_id.to_string())),
    };
    daemon1
        .runtime
        .execute(
            &local_principal,
            AppCommand::AttachWorkspace {
                workspace_id: WorkspaceId(ws_id.to_string()),
                security_mode: Some(lody_ports::WorkspaceSecurityMode::Encrypted {
                    genesis_hash: to_lower_hex(&owner.genesis_hash),
                }),
            },
        )
        .expect("attach E2EE RPC workspace");
    let project = match daemon1
        .runtime
        .execute(
            &local_principal,
            AppCommand::RegisterWorkspaceProject {
                workspace_id: WorkspaceId(ws_id.to_string()),
                name: "E2EE RPC project".to_string(),
                root_path: project_root.clone(),
            },
        )
        .expect("register local project")
    {
        AppResponse::ProjectRegistered(project) => project,
        other => panic!("unexpected project registration response: {other:?}"),
    };
    let rpc_session_id = SessionId("session-e2ee-rpc".to_string());
    let repo_engine = lody_engine::RepoEngineClient::new(Arc::clone(&daemon1.engine_hub));
    repo_engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: WorkspaceId(ws_id.to_string()),
            session_id: rpc_session_id.clone(),
            root_session_id: rpc_session_id.clone(),
            owner_user_id: UserId(hex::encode(Sha256::digest(account_id.as_bytes()))),
            owner_machine_id: MachineId(machine_id.to_string()),
            deleted: false,
            local_project_id: Some(project.project_id),
            base_branch: None,
            title: Some("Encrypted RPC fixture".to_string()),
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .expect("seed E2EE RPC session metadata");

    // Verify encrypted RPC over lody-ec Streams loop (`machine/ping`).
    let req_stream = e2ee_rpc_req_stream_id(ws_id, machine_id).expect("req stream id");
    let res_stream =
        e2ee_rpc_res_stream_id(ws_id, &hex::encode(owner.owner_device_id)).expect("res stream id");
    let req_id_bytes = [0xAA_u8; 16];
    let req_id_hex = hex::encode(req_id_bytes);
    let mut rpc_plain = Vec::new();
    rpc_plain.push(0_u8);
    rpc_plain.extend_from_slice(&req_id_bytes);
    rpc_plain.extend_from_slice(&(base_ms + 60_000).to_be_bytes());
    let method_bytes = b"machine/ping";
    rpc_plain.extend_from_slice(&(method_bytes.len() as u16).to_be_bytes());
    rpc_plain.extend_from_slice(method_bytes);
    let params_bytes = json!({}).to_string().into_bytes();
    rpc_plain.extend_from_slice(&(params_bytes.len() as u32).to_be_bytes());
    rpc_plain.extend_from_slice(&params_bytes);
    let owner_p384 = derive_device_p384_key(
        &owner.owner_secrets.signature_seed,
        &ProtocolProfile::lody_v1(),
    );
    let (owner_signing_key, _) =
        parse_p384_signing_key(owner_p384.private_scalar()).expect("owner p384 key");
    let req_nonce = [0x33_u8; CONTENT_NONCE_BYTES];
    let resource = rpc_resource_id(machine_id);
    let req_content_key = derive_content_key_v1(
        &owner.epoch_keys[&0],
        &owner.genesis_hash,
        0,
        &resource,
        ContentPurpose::RpcRequest,
    )
    .expect("derive rpc request content key");
    let sealed_req = seal_content_v1_with_nonce(
        &req_content_key,
        &owner.genesis_hash,
        0,
        &resource,
        ContentPurpose::RpcRequest,
        None,
        &owner.owner_device_id,
        &owner_signing_key,
        &[],
        &rpc_plain,
        &req_nonce,
    )
    .expect("seal request");
    {
        let mut g = cloud.lock();
        let slot = g
            .streams
            .entry(("lody-ec".to_string(), req_stream.clone()))
            .or_insert_with(|| StreamSlot {
                content_type: "application/json".to_string(),
                items: Vec::new(),
                total_bytes: 0,
            });
        let env_bytes = serde_json::to_vec(&json!({
            "id": req_id_hex,
            "frame": hex::encode(&sealed_req),
        }))
        .expect("json");
        let start = slot.total_bytes;
        let end = start + env_bytes.len();
        slot.total_bytes = end;
        slot.items.push((start, end, env_bytes));
        g.notify.send_modify(|v| *v = v.wrapping_add(1));
    }
    let mut response_frame_bytes = None;
    for _ in 0..100 {
        {
            let g = cloud.lock();
            if let Some(slot) = g.streams.get(&("lody-ec".to_string(), res_stream.clone()))
                && let Some((_, _, payload)) = slot.items.first()
            {
                let v: Value = serde_json::from_slice(payload).expect("res json");
                response_frame_bytes =
                    Some(hex::decode(v["frame"].as_str().expect("frame")).expect("hex"));
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    }
    let res_raw = response_frame_bytes.expect("daemon must publish encrypted lody-ec response");
    let machine_p384 = owner
        .owner_secrets
        .derive_identity(&ProtocolProfile::LODY_V1);
    drop(machine_p384);
    let (res_plain, _meta) =
        open_content_v1(
            &res_raw,
            &owner.genesis_hash,
            &resource,
            ContentPurpose::RpcResponse,
            None,
            &[],
            |_ep, _dev_id| {
                let (ev, _) = decode_and_verify_device_evidence(&prep.possession_evidence)
                    .map_err(|e| loro_e2ee::loro_e2ee_core::content::ContentError {
                        kind:
                            loro_e2ee::loro_e2ee_core::content::ContentErrorKind::CryptoAuthFailed,
                        message: e.to_string(),
                    })?;
                Ok(ev.key_bundle.signing_public_key)
            },
            |ep| {
                derive_content_key_v1(
                    &owner.epoch_keys[&ep],
                    &owner.genesis_hash,
                    ep,
                    &resource,
                    ContentPurpose::RpcResponse,
                )
            },
        )
        .expect("open encrypted response");
    assert_eq!(res_plain[0], 0);
    assert_eq!(&res_plain[1..17], &req_id_bytes);
    assert_eq!(res_plain[49], 1); // success
    let res_json: Value = serde_json::from_slice(&res_plain[58..]).expect("res json payload");
    assert_eq!(res_json["type"], "machine/ping_response");
    assert_eq!(res_json["machineId"], machine_id);
    assert_eq!(res_json["requestId"], req_id_hex);
    assert_eq!(res_json["success"], true);
    assert_eq!(res_json["message"], "pong");

    // The same authenticated lody-ec stream now reaches real Code Collab and daemon methods.
    let rpc_context = EncryptedRpcTestContext {
        feature: false,
        cloud: &cloud,
        owner: &owner,
        prep: &prep,
        workspace_id: ws_id,
        machine_id,
        base_ms,
    };
    // A rejected unsigned feature write must not starve the next authenticated read.
    let mobile = EncryptedRpcTestContext {
        feature: true,
        ..rpc_context
    };
    encrypted_rpc_call(
        &mobile,
        0xB1,
        "local-project/control",
        json!({"request":{}}),
        None,
        false,
    )
    .await;
    let (ok, directory) = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        encrypted_rpc_call(
            &mobile,
            0xB2,
            "file/list-dir",
            json!({"v":3,"sessionId":rpc_session_id.0,"path":"","limit":2000}),
            None,
            true,
        ),
    )
    .await
    .expect("directory response after denied write");
    assert!(ok, "mobile request failed: {directory}");
    assert_eq!(directory["status"], "ok");
    assert!(
        directory["entries"]
            .as_array()
            .expect("mobile directory")
            .iter()
            .any(|entry| entry["name"] == "real.txt" && entry["type"] == "file")
    );

    let (list_ok, list_response) = encrypted_rpc_call(
        &rpc_context,
        0xA1,
        "code-collab/list-dir",
        json!({
            "sessionId": rpc_session_id.0,
            "rootId": "main",
            "path": "",
        }),
        None,
        true,
    )
    .await;
    assert!(list_ok, "list-dir RPC failed: {list_response}");
    assert_eq!(list_response["ok"], true);
    assert_eq!(list_response["result"]["status"], "ok");
    assert!(
        list_response["result"]["entries"]
            .as_array()
            .expect("list-dir entries")
            .iter()
            .any(|entry| entry["name"] == "real.txt")
    );

    let (read_ok, read_response) = encrypted_rpc_call(
        &rpc_context,
        0xA2,
        "code-collab/open-text",
        json!({
            "sessionId": rpc_session_id.0,
            "rootId": "main",
            "path": "real.txt",
        }),
        None,
        true,
    )
    .await;
    assert!(read_ok, "open-text RPC failed: {read_response}");
    assert_eq!(read_response["ok"], true);
    assert_eq!(read_response["result"]["status"], "ok");
    assert_eq!(
        read_response["result"]["text"]["text"],
        "content read through encrypted RPC\n"
    );

    let (traversal_ok, traversal_response) = encrypted_rpc_call(
        &rpc_context,
        0xA3,
        "code-collab/open-text",
        json!({
            "sessionId": rpc_session_id.0,
            "rootId": "main",
            "path": "../outside.txt",
        }),
        None,
        true,
    )
    .await;
    assert!(
        traversal_ok,
        "domain path rejection should be an RPC result"
    );
    assert_eq!(traversal_response["ok"], true);
    assert_eq!(traversal_response["result"]["status"], "error");
    assert_eq!(traversal_response["result"]["code"], "invalid_path");

    let (status_ok, status_response) = encrypted_rpc_call(
        &rpc_context,
        0xA4,
        "machine/status",
        json!({ "includeDisk": true }),
        None,
        true,
    )
    .await;
    assert!(status_ok, "machine/status RPC failed: {status_response}");
    assert_eq!(status_response["type"], "machine/status_response");
    assert_eq!(status_response["machineId"], machine_id);
    assert_eq!(status_response["success"], true);
    assert!(status_response["resources"].is_object());
    assert!(status_response["lifecycle"].is_object());

    let cancel_params = json!({
        "sessionId": rpc_session_id.0,
        "turnId": "turn-e2ee-rpc-cancel",
    });
    let cancel_request_id = hex::encode([0xA5_u8; 16]);
    let cancel_intent = owner_execution_intent(
        &owner,
        ws_id,
        machine_id,
        &cancel_request_id,
        "session/cancel",
        &cancel_params,
    );
    let (cancel_ok, cancel_response) = encrypted_rpc_call(
        &rpc_context,
        0xA5,
        "session/cancel",
        cancel_params,
        Some(cancel_intent),
        true,
    )
    .await;
    assert!(cancel_ok, "session/cancel RPC failed: {cancel_response}");
    assert_eq!(cancel_response["type"], "session/cancel_response");
    assert_eq!(cancel_response["sessionId"], rpc_session_id.0);
    assert_eq!(cancel_response["success"], true);

    let (local_only_ok, local_only_response) = encrypted_rpc_call(
        &rpc_context,
        0xA6,
        "session/call-tool",
        json!({ "sessionId": rpc_session_id.0 }),
        None,
        false,
    )
    .await;
    assert!(!local_only_ok);
    assert_eq!(local_only_response, Value::Null);
    let denied_local_only = daemon1
        .runtime
        .e2ee_gateway()
        .authorize_request_async(&RemoteE2eeRpcEnvelope {
            workspace_id: WorkspaceId(ws_id.to_string()),
            machine_id: MachineId(machine_id.to_string()),
            request_id: hex::encode([0xA6_u8; 16]),
            method: "session/call-tool".to_string(),
            params: json!({ "sessionId": rpc_session_id.0 }),
            requester_device_id_hex: hex::encode(owner.owner_device_id),
            e2ee_intent: None,
        })
        .await
        .expect_err("local-only encrypted RPC must be rejected before dispatch");
    assert_eq!(denied_local_only.kind, PortErrorKind::Forbidden);

    // ------------------------------------------------------------------
    // 2. Restart daemon assembly & verify restore_persisted_workspaces() auto-restores
    // ------------------------------------------------------------------
    daemon1.stop().await;

    let daemon2 = RunningDaemon::start(
        &host_env,
        &effective_data_dir,
        Arc::clone(&clock),
        Arc::clone(&ids),
    )
    .await;
    let (s2, val2) = daemon2.uds_call("GET", "/state", None).await;
    assert_eq!(s2, 200);
    assert_eq!(val2["e2ee"]["workspaces"][0]["workspaceId"], ws_id);
    assert_eq!(val2["e2ee"]["workspaces"][0]["state"], "unlocked");

    // ------------------------------------------------------------------
    // 3. UDS POST /e2ee/reset-identity cleans identity, then re-pair to Unlocked
    // ------------------------------------------------------------------
    let (reset_status, reset_val) = daemon2
        .uds_call(
            "POST",
            "/e2ee/reset-identity",
            Some(json!({
                "machineId": machine_id,
                "accountId": account_id,
                "workspaceId": ws_id,
                "resetId": "00000000-0000-4000-8000-000000000001",
            })),
        )
        .await;
    assert_eq!(reset_status, 200, "reset response: {reset_val}");
    assert_eq!(reset_val["ok"], true);

    let (_s_after_reset, v_after_reset) = daemon2.uds_call("GET", "/state", None).await;
    assert_eq!(v_after_reset["e2ee"]["workspaceCount"], 0);

    let psid2 = [0x22u8; 16];
    let (_p2_s, prep2_val) = daemon2
        .uds_call(
            "POST",
            "/e2ee/pairing",
            Some(prepare_json(machine_id, account_id, ws_id, &owner, psid2)),
        )
        .await;
    let prep2: LocalE2eePrepareResponseV2 = serde_json::from_value(prep2_val).expect("prep2");
    {
        let mut g = cloud.lock();
        owner.admit_prepared_machine(&prep2, Some(prep.device_id), &mut g);
        owner.sync_into_cloud(&mut g);
        g.mailboxes.push(owner.mail_epoch_to_machine(0, &prep2));
    }
    let (a2_s, a2_v) = daemon2
        .uds_call(
            "POST",
            "/e2ee/pairing",
            Some(activate_json(
                machine_id,
                account_id,
                ws_id,
                &owner,
                psid2,
                prep2.device_id,
            )),
        )
        .await;
    assert_eq!(a2_s, 200, "activate2 response: {a2_v}");
    assert_eq!(a2_v["type"], "activate");
    let (_s_after_repair, v_after_repair) = daemon2.uds_call("GET", "/state", None).await;
    assert_eq!(v_after_repair["e2ee"]["workspaces"][0]["state"], "unlocked");

    // ------------------------------------------------------------------
    // 5 (pre-wipe, while Unlocked): Verify SqliteMemberDerivationQuotaStore 20-cap & SqliteRealtimeJournalStore pending non-redispatch across restart
    // ------------------------------------------------------------------
    let quota_root = HumanExecutionRoot {
        workspace_id: WorkspaceId(ws_id.to_string()),
        genesis: owner.genesis_hash,
        session_id: "sess-quota-1".to_string(),
        turn_id: "turn-quota-1".to_string(),
        requester: lody_ports::UserId("member-1".to_string()),
        target_machine_id: MachineId(machine_id.to_string()),
        owner: false,
    };
    for i in 0..20 {
        daemon2
            .bundle
            .quota
            .reserve(
                &quota_root,
                format!("derived-{i}"),
                &MachineId(machine_id.to_string()),
            )
            .expect("reserve within 20 limit");
    }
    // Leave an unfinished `pending` journal row in SQLite to simulate crash mid-execution.
    let raw_journal =
        SqliteRealtimeJournalStore::open(effective_data_dir.join("e2ee-realtime-journal.db"))
            .expect("open journal db");
    let stuck_req_id = hex::encode([0xDD_u8; 16]);
    let stuck_frame = vec![0x55_u8; 64];
    let sql_key = RealtimeJournalKey::from_genesis_bytes(
        WorkspaceId(ws_id.to_string()),
        &owner.genesis_hash,
        machine_id,
        &stuck_req_id,
    );
    raw_journal
        .receive(&RealtimeJournalClaimRequest {
            key: sql_key.clone(),
            requester_device_id: hex::encode(owner.owner_device_id),
            sealed_request_bytes: stuck_frame.clone(),
            created_at_ms: base_ms,
            expires_at_ms: 0,
        })
        .expect("receive");
    raw_journal
        .claim_received(&sql_key, "crashed-claim", base_ms, None)
        .expect("claim_received");
    drop(raw_journal);

    daemon2.stop().await;

    let daemon3 = RunningDaemon::start(
        &host_env,
        &effective_data_dir,
        Arc::clone(&clock),
        Arc::clone(&ids),
    )
    .await;
    // 21st quota reservation MUST fail across restart!
    let cap_err = daemon3
        .bundle
        .quota
        .reserve(
            &quota_root,
            "derived-20",
            &MachineId(machine_id.to_string()),
        )
        .expect_err("21st reservation must fail across restart");
    assert_eq!(cap_err.kind, PortErrorKind::Forbidden);

    // Stuck `pending` row MUST refuse re-dispatch across restart (`e2ee_realtime_uncertain`)!
    let replayed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let replayed_flag = Arc::clone(&replayed);
    let journal_err = daemon3
        .bundle
        .realtime_journal
        .execute_async(
            RealtimeJournalRequest {
                key: RealtimeRequestKey {
                    genesis: owner.genesis_hash,
                    workspace_id: WorkspaceId(ws_id.to_string()),
                    target_machine_id: machine_id.to_string(),
                    request_id: stuck_req_id,
                },
                requester_device_id: owner.owner_device_id,
                expires_at_ms: 0,
                encrypted_frame: stuck_frame,
            },
            base_ms + 1_000,
            None,
            move || async move {
                replayed_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(Vec::new())
            },
        )
        .await
        .expect_err("pending journal must not re-dispatch across restart");
    assert_eq!(journal_err.kind, PortErrorKind::Conflict);
    assert!(!replayed.load(std::sync::atomic::Ordering::SeqCst));
    daemon3.stop().await;

    // ------------------------------------------------------------------
    // 4. Plant pending_wipe.json on disk & restart -> resume_pending_wipes() writes removed.json
    // ------------------------------------------------------------------
    let fence = E2eeWipeFenceStore::new(&effective_data_dir);
    fence
        .mark_pending_wipe_with_identity(
            account_id,
            &WorkspaceId(ws_id.to_string()),
            "device_revoked",
            Some(to_lower_hex(&owner.genesis_hash)),
            None,
            Some(hex::encode(owner.membership_id)),
            base_ms + 2_000,
        )
        .expect("mark pending wipe");

    let daemon4 = RunningDaemon::start(
        &host_env,
        &effective_data_dir,
        Arc::clone(&clock),
        Arc::clone(&ids),
    )
    .await;
    assert!(
        fence
            .is_removed(account_id, &WorkspaceId(ws_id.to_string()))
            .expect("is_removed"),
        "resume_pending_wipes must erase custody and write removed.json"
    );
    assert!(
        !fence
            .is_pending_wipe(account_id, &WorkspaceId(ws_id.to_string()))
            .expect("is_pending_wipe"),
        "pending_wipe.json must be cleaned after removed.json is finalized"
    );
    let (_s4, v4) = daemon4.uds_call("GET", "/state", None).await;
    assert_eq!(v4["e2ee"]["workspaceCount"], 0);
    daemon4.stop().await;

    cloud_srv.abort();
}

#[tokio::test]
async fn restore_fails_closed_on_legacy_ts_layout_and_binding_conflict_and_selects_custody_mode() {
    use lody::e2ee_wiring::resolve_custody_mode;
    use lody_backend::{ControllerCustodyMode, E2eeWorkspaceAccessProvider, WorkspaceStreamMode};
    use lody_core::e2ee::{RetainedBinding, write_retained_binding};

    let tmp = tempfile::tempdir().expect("tempdir");
    let base_dir = tmp.path().join("d");
    let home_dir = tmp.path().join("h");
    std::fs::create_dir_all(&base_dir).expect("mkdir");
    std::fs::create_dir_all(&home_dir).expect("mkdir");

    let dev_env = build_host_env(&base_dir, "http://127.0.0.1:1", &home_dir);
    assert_eq!(
        resolve_custody_mode(&dev_env),
        ControllerCustodyMode::DeterministicDev
    );
    let prod_env = HostEnv::from_lookup(|key| match key {
        "LODY_DATA_DIR" => Some(base_dir.to_string_lossy().into_owned()),
        "HOME" => Some(home_dir.to_string_lossy().into_owned()),
        "USER" => Some("test-user".to_string()),
        _ => None,
    })
    .expect("prod host env");
    assert_eq!(
        resolve_custody_mode(&prod_env),
        ControllerCustodyMode::OsOrFile
    );

    // Plant legacy TS `.machine.device` layout on disk alongside controller-index entry with binding mismatch.
    let account_id = "acc-legacy-1";
    let ws_legacy = "ws_legacy_ts_1";
    let acc_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
    let legacy_custody = base_dir
        .join("e2ee")
        .join(&acc_hash)
        .join(ws_legacy)
        .join("custody");
    std::fs::create_dir_all(&legacy_custody).expect("mkdir legacy");
    std::fs::write(legacy_custody.join("ab12.machine.device"), b"legacy").expect("write legacy");
    write_retained_binding(
        &base_dir,
        account_id,
        &RetainedBinding {
            workspace_id: ws_legacy.to_string(),
            genesis_hash: "aa".repeat(32),
            genesis_record_hex: None,
        },
    )
    .expect("write binding");

    // Plant activated controller-index entry whose binding.json genesis conflicts with index.
    let ws_conflict = "ws_binding_conflict_1";
    write_retained_binding(
        &base_dir,
        account_id,
        &RetainedBinding {
            workspace_id: ws_conflict.to_string(),
            genesis_hash: "bb".repeat(32),
            genesis_record_hex: None,
        },
    )
    .expect("write conflict binding");
    std::fs::write(
        base_dir.join("e2ee").join("controller-index.json"),
        json!({
            "workspaces": {
                ws_conflict: {
                    "accountId": account_id,
                    "workspaceId": ws_conflict,
                    "genesisHex": "cc".repeat(32),
                    "membershipHex": "11".repeat(16),
                    "userIdHex": acc_hash,
                    "deviceIdHex": "22".repeat(32),
                    "activePairingSessionHex": null,
                    "supersededSessionsHex": [],
                    "activated": true
                }
            }
        })
        .to_string(),
    )
    .expect("write index");

    let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
    let bundle = WiredE2eeBundle::prepare(&dev_env, &base_dir, "m-failclosed", clock)
        .expect("prepare bundle");
    let hub = lody_engine::LoroEngineHub::in_memory(MachineId("m-failclosed".to_string()));
    bundle.keyring_bridge.attach_hub(hub);
    let restored = bundle
        .controller
        .restore_persisted_workspaces()
        .await
        .expect("restore fail-closed without panic");
    assert!(restored.is_empty());

    assert_eq!(
        bundle.controller.workspace_stream_mode(ws_legacy),
        WorkspaceStreamMode::Encrypted
    );
    assert_eq!(
        bundle.controller.workspace_stream_mode(ws_conflict),
        WorkspaceStreamMode::Encrypted
    );
    assert!(
        !bundle
            .controller
            .allows_remote_pulls(ws_legacy)
            .expect("pulls")
    );
    assert!(
        !bundle
            .controller
            .allows_remote_pulls(ws_conflict)
            .expect("pulls")
    );

    let summary = bundle.controller.doctor_summary();
    assert!(
        summary["downgradeConflicts"]
            .as_array()
            .expect("conflicts array")
            .iter()
            .any(|v| v == ws_conflict)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn e2ee_code_collab_v3_production_streams_and_trusted_snapshot_e2e() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let base_dir = tmp.path().join("d");
    let home_dir = tmp.path().join("h");
    let repo_dir = tmp.path().join("project-repo");
    std::fs::create_dir_all(&base_dir).expect("mkdir");
    std::fs::create_dir_all(&home_dir).expect("mkdir");
    std::fs::create_dir_all(repo_dir.join("src")).expect("mkdir repo");
    std::fs::write(repo_dir.join("README.md"), "# e2ee v3\n").expect("write readme");
    std::fs::write(
        repo_dir.join("src/main.rs"),
        "fn main() { println!(\"v1\"); }\n",
    )
    .expect("write main.rs");
    for args in [
        &["init", "-b", "main"][..],
        &["add", "."][..],
        &["commit", "-m", "init"][..],
    ] {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo_dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .expect("git");
        assert!(out.status.success(), "git {args:?} failed");
    }
    std::fs::write(
        repo_dir.join("src/main.rs"),
        "fn main() { println!(\"v2\"); }\n",
    )
    .expect("modify main.rs");

    std::fs::write(repo_dir.join("wide.txt"), vec![b'A'; 131072]).unwrap();
    let account_id = "acc-e2ee-v3-1";
    let ws_id = "ws_e2ee_v3_prod";
    let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::default());
    let base_ms = clock.now_epoch_ms().as_u64();

    let mut owner = OwnerGroupFixture::new(account_id);
    let cloud = Arc::new(Mutex::new(MockCloudState {
        expected_auth_token: "clerk-tok-v3".to_string(),
        streams_token: "ec-tok-v3".to_string(),
        server_time_ms: base_ms,
        workspace_id: ws_id.to_string(),
        genesis_hash: to_lower_hex(&owner.genesis_hash),
        ..Default::default()
    }));
    owner.sync_into_cloud(&mut cloud.lock());
    let (origin, cloud_srv) = spawn_mock_cloud(Arc::clone(&cloud)).await;
    cloud.lock().gateway_origin = origin.clone();

    let effective_data_dir = save_test_profile(&base_dir, &origin, "clerk-tok-v3");
    let host_env = build_host_env(&base_dir, &origin, &home_dir);

    let daemon = RunningDaemon::start(
        &host_env,
        &effective_data_dir,
        Arc::clone(&clock),
        Arc::clone(&ids),
    )
    .await;
    let machine_id = daemon.machine_id.clone();

    let request_poll = Arc::new(tokio::sync::Notify::new());
    cloud.lock().request_poll = Some((
        e2ee_rpc_req_stream_id(ws_id, &machine_id).expect("req stream"),
        Arc::clone(&request_poll),
    ));

    // Pair & activate machine via real UDS flow.
    let psid = [0x44u8; 16];
    let (prep_status, prep_val) = daemon
        .uds_call(
            "POST",
            "/e2ee/pairing",
            Some(prepare_json(&machine_id, account_id, ws_id, &owner, psid)),
        )
        .await;
    assert_eq!(prep_status, 200, "prepare response: {prep_val}");
    let prep: LocalE2eePrepareResponseV2 =
        serde_json::from_value(prep_val).expect("decode prepare");
    {
        let mut g = cloud.lock();
        owner.admit_prepared_machine(&prep, None, &mut g);
        owner.sync_into_cloud(&mut g);
        g.mailboxes.push(owner.mail_epoch_to_machine(0, &prep));
    }
    let (act_status, act_val) = daemon
        .uds_call(
            "POST",
            "/e2ee/pairing",
            Some(activate_json(
                &machine_id,
                account_id,
                ws_id,
                &owner,
                psid,
                prep.device_id,
            )),
        )
        .await;
    assert_eq!(act_status, 200, "activate response: {act_val}");

    // Wait for streams supervisor to publish trusted E2EE v3 target snapshot into encrypted meta.
    let ws = lody_ports::WorkspaceId(ws_id.to_string());
    tokio::time::timeout(std::time::Duration::from_secs(15), request_poll.notified())
        .await
        .expect("RPC worker opened its request stream");
    let (published_snapshot, published_caps) = daemon
        .engine_hub
        .read_e2ee_code_collab_v3_context(&ws, &machine_id)
        .expect("read e2ee v3 context");
    let snapshot = published_snapshot.expect("supervisor must publish trusted E2EE v3 snapshot");
    assert_eq!(
        snapshot.host_instance,
        daemon.runtime.code_collab_v3_host_instance()
    );
    assert_eq!(snapshot.capability_generation, 1);
    assert_eq!(snapshot.capabilities.code_collab_v3_e2ee_browse, Some(1));
    assert_eq!(snapshot.capabilities.code_collab_v3_e2ee_diff_list, Some(1));
    assert_eq!(snapshot.capabilities.code_collab_v3_local_browse, None);
    let caps = published_caps.expect("protocolCapabilities present");
    assert_eq!(caps["codeCollabV3E2eeBrowse"], 1);
    assert_eq!(caps["codeCollabV3E2eeDiffList"], 1);
    assert_eq!(caps["codeCollabV3E2eeFiles"], 1);
    assert_eq!(caps["codeCollabV3E2eeDiff"], 1);
    assert_eq!(caps["codeCollabV3E2eeSave"], 1);

    // Register local project & session in the daemon's real Flock project store.
    use lody_ports::ProjectStorePort as _;
    let project_id =
        lody_engine::FlockProjectStore::new(Arc::clone(&daemon.engine_hub), ws.clone())
            .register_project("local-project-e2ee-v3", &repo_dir)
            .expect("register project")
            .project_id
            .0;
    let session_id = "sess-e2ee-v3-prod";
    daemon
        .engine_hub
        .create_loro_session_meta(
            &ws,
            session_id,
            &std::collections::BTreeMap::from([
                ("machineId".to_string(), json!(machine_id)),
                ("isArchived".to_string(), json!(false)),
                ("isDeleted".to_string(), json!(false)),
                (
                    "project".to_string(),
                    json!({
                        "kind": "local",
                        "localProjectId": project_id,
                        "useWorktree": false,
                    }),
                ),
            ]),
        )
        .expect("create session meta");

    let rpc_ctx = EncryptedRpcTestContext {
        cloud: &cloud,
        workspace_id: ws_id,
        machine_id: &machine_id,
        owner: &owner,
        prep: &prep,
        base_ms,
        feature: true,
    };

    // 1. Real HTTP Streams `code-collab/v3-query` (dir) & `code-collab/v3-diff` (current).
    let (ok_dir, dir_res) = encrypted_rpc_call(
        &rpc_ctx,
        0x51,
        "code-collab/v3-query",
        json!({
            "sessionId": session_id,
            "rootId": "main",
            "hostInstance": snapshot.host_instance,
            "capabilityGeneration": 1,
            "kind": "dir",
            "path": "",
        }),
        None,
        true,
    )
    .await;
    assert!(ok_dir, "v3-query dir failed: {dir_res}");
    assert_eq!(dir_res["status"], "ok");

    let (ok_diff, diff_res) = encrypted_rpc_call(
        &rpc_ctx,
        0x52,
        "code-collab/v3-diff",
        json!({
            "sessionId": session_id,
            "rootId": "main",
            "hostInstance": snapshot.host_instance,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
        }),
        None,
        true,
    )
    .await;
    assert!(ok_diff, "v3-diff failed: {diff_res}");
    assert_eq!(diff_res["status"], "ok");

    // Verify response envelopes on the wire are <= 262,144 bytes and RealtimeJournal has NO rows for v3 reads.
    let res_stream =
        e2ee_rpc_res_stream_id(ws_id, &hex::encode(owner.owner_device_id)).expect("res stream");
    let journal_db = lody_sqlite::SqliteRealtimeJournalStore::open(
        effective_data_dir.join("e2ee-realtime-journal.db"),
    )
    .expect("open journal db");
    for req_byte in [0x51_u8, 0x52_u8] {
        let key = lody_sqlite::RealtimeJournalKey::from_genesis_bytes(
            lody_ports::WorkspaceId(ws_id.to_string()),
            &owner.genesis_hash,
            machine_id.clone(),
            hex::encode([req_byte; 16]),
        );
        assert!(
            journal_db.load(&key).expect("journal load").is_none(),
            "v3 read request must not be persisted in RealtimeJournal"
        );
    }

    // Read the fixture and its Git change through handles issued by this daemon.
    let (ok_file, file_res) = encrypted_rpc_call(
        &rpc_ctx,
        0x53,
        "code-collab/v3-query",
        json!({
            "sessionId": session_id,
            "rootId": "main",
            "hostInstance": snapshot.host_instance,
            "capabilityGeneration": 1,
            "kind": "file",
            "path": "README.md",
            "requireDigest": true,
        }),
        None,
        true,
    )
    .await;
    assert!(ok_file, "v3-query(file) transport failed: {file_res}");
    assert_eq!(file_res["status"], "ok", "{file_res}");

    let (ok_read, read_res) = encrypted_rpc_call(
        &rpc_ctx,
        0x58,
        "code-collab/v3-read",
        json!({
            "sessionId": session_id,
            "rootId": "main",
            "hostInstance": snapshot.host_instance,
            "capabilityGeneration": 1,
            "handle": file_res["file"]["handle"],
            "offset": 0,
            "length": file_res["file"]["rawBytes"],
        }),
        None,
        true,
    )
    .await;
    assert!(ok_read, "v3-read transport failed: {read_res}");
    assert_eq!(read_res["status"], "ok", "{read_res}");

    let (ok_detail, detail_res) = encrypted_rpc_call(
        &rpc_ctx,
        0x59,
        "code-collab/v3-diff",
        json!({
            "sessionId": session_id,
            "rootId": "main",
            "hostInstance": snapshot.host_instance,
            "capabilityGeneration": 1,
            "source": { "kind": "current" },
            "path": "src/main.rs",
        }),
        None,
        true,
    )
    .await;
    assert!(ok_detail, "v3-diff(detail) transport failed: {detail_res}");
    assert_eq!(detail_res["status"], "ok", "{detail_res}");

    let (ok_diff_read, diff_read_res) = encrypted_rpc_call(
        &rpc_ctx,
        0x5A,
        "code-collab/v3-diff-read",
        json!({
            "sessionId": session_id,
            "rootId": "main",
            "hostInstance": snapshot.host_instance,
            "capabilityGeneration": 1,
            "comparisonId": detail_res["comparisonId"],
            "reads": [{ "handle": detail_res["details"][0]["head"]["handle"], "offset": 0, "length": detail_res["details"][0]["head"]["rawBytes"] }],
        }),
        None,
        true,
    )
    .await;
    assert!(
        ok_diff_read,
        "v3-diff-read transport failed: {diff_read_res}"
    );
    assert_eq!(diff_read_res["status"], "ok", "{diff_read_res}");

    assert_eq!(read_res["blocks"][0]["data"], "IyBlMmVlIHYzCg==");
    assert_eq!(
        diff_read_res["results"][0]["blocks"][0]["data"],
        "Zm4gbWFpbigpIHsgcHJpbnRsbiEoInYyIik7IH0K"
    );
    let (ok, wide) = encrypted_rpc_call(
        &rpc_ctx,
        0x5C,
        "code-collab/v3-query",
        json!({
            "sessionId":session_id,"rootId":"main","hostInstance":snapshot.host_instance,
            "capabilityGeneration":1,"kind":"file","path":"wide.txt"
        }),
        None,
        true,
    )
    .await;
    assert!(ok);
    assert_eq!(wide["status"], "ok");
    let mut offset = 0_u64;
    for id in [0x5D, 0x5E] {
        let (ok, page) = encrypted_rpc_call(
            &rpc_ctx,
            id,
            "code-collab/v3-read",
            json!({
                "sessionId":session_id,"rootId":"main","hostInstance":snapshot.host_instance,
                "capabilityGeneration":1,"handle":wide["file"]["handle"],
                "offset":offset,"length":131072-offset,"acceptEncodings":["raw"]
            }),
            None,
            true,
        )
        .await;
        assert!(ok);
        assert_eq!(page["status"], "ok", "{:?}", page["code"]);
        for block in page["blocks"].as_array().unwrap() {
            assert_eq!(block["offset"], offset);
            offset += block["rawLength"].as_u64().unwrap();
        }
        if id == 0x5D {
            assert!(offset > 0 && offset < 131072);
            assert_eq!(page["nextOffset"], offset);
        } else {
            assert_eq!(offset, 131072);
            assert!(page["nextOffset"].is_null());
        }
    }
    {
        let state = cloud.lock();
        let slot = state
            .streams
            .get(&("lody-ec".to_string(), res_stream.clone()))
            .expect("response stream present");
        for (_, _, payload) in &slot.items {
            assert!(
                payload.len() <= lody_core::E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES,
                "wire response envelope exceeded 262144 bytes: {}",
                payload.len()
            );
        }
    }
    for req_byte in [0x53_u8, 0x58_u8, 0x59_u8, 0x5A_u8, 0x5C, 0x5D, 0x5E] {
        let key = lody_sqlite::RealtimeJournalKey::from_genesis_bytes(
            lody_ports::WorkspaceId(ws_id.to_string()),
            &owner.genesis_hash,
            machine_id.clone(),
            hex::encode([req_byte; 16]),
        );
        assert!(
            journal_db.load(&key).expect("journal load").is_none(),
            "v3 body read request must not be persisted in RealtimeJournal"
        );
    }

    // 3. LocalOnly `code-collab/v3-context` is dropped
    // with no response on E2EE Streams.
    let v3_context_id = hex::encode([0x54_u8; 16]);
    let _ = encrypted_rpc_call(
        &rpc_ctx,
        0x54,
        "code-collab/v3-context",
        json!({ "sessionId": session_id }),
        None,
        false,
    )
    .await;
    let draft = b"saved\n";
    let digest = format!("sha256:{}", hex::encode(Sha256::digest(draft)));
    let (ok, saved) = encrypted_rpc_call(
        &rpc_ctx,
        0x5B,
        "code-collab/v3-save",
        json!({
            "sessionId": session_id,
            "rootId": "main",
            "hostInstance": snapshot.host_instance,
            "capabilityGeneration": 1,
            "op": "single",
            "path": "README.md",
            "baseVersion": file_res["file"]["version"],
            "baseDigest": file_res["file"]["digest"],
            "newDigest": digest,
            "rawBytes": draft.len(),
            "data": "c2F2ZWQK",
            "saveId": "0123456789abcdef0123456789abcdef",
        }),
        None,
        true,
    )
    .await;
    assert!(ok, "{saved}");
    assert_eq!(saved["status"], "ok", "{saved}");
    assert_eq!(saved["digest"], digest);
    assert_eq!(std::fs::read(repo_dir.join("README.md")).unwrap(), draft);
    let save_key = lody_sqlite::RealtimeJournalKey::from_genesis_bytes(
        ws.clone(),
        &owner.genesis_hash,
        machine_id.clone(),
        hex::encode([0x5B_u8; 16]),
    );
    let record = journal_db
        .load(&save_key)
        .unwrap()
        .expect("durable write claim");
    let req_stream = e2ee_rpc_req_stream_id(ws_id, &machine_id).expect("req stream");
    {
        let state = cloud.lock();
        let id = hex::encode([0x5B_u8; 16]);
        assert_eq!(
            record.sealed_request_bytes,
            state.frame(&req_stream, &id).unwrap()
        );
        assert_eq!(
            record.sealed_response_bytes.unwrap(),
            state.frame(&res_stream, &id).unwrap()
        );
    }

    // 4. Raw inbound envelope padded with whitespace > 262,144 bytes (compact < 1 KiB) AND
    // multi-chunk (`part_count = 2`) v3 request are both intercepted before execution.
    let resource = rpc_resource_id(&machine_id);
    let owner_p384 = derive_device_p384_key(
        &owner.owner_secrets.signature_seed,
        &ProtocolProfile::lody_v1(),
    );
    let (owner_signing_key, _) =
        parse_p384_signing_key(owner_p384.private_scalar()).expect("owner p384");
    let req_content_key = derive_content_key_v1(
        &owner.epoch_keys[&0],
        &owner.genesis_hash,
        0,
        &resource,
        ContentPurpose::RpcRequest,
    )
    .expect("req key");

    let build_v3_frame = |req_byte: u8, part_count: u32| -> (String, String) {
        let req_id_bytes = [req_byte; 16];
        let req_id_hex = hex::encode(req_id_bytes);
        let mut rpc_plain = Vec::new();
        rpc_plain.push(0_u8);
        rpc_plain.extend_from_slice(&req_id_bytes);
        rpc_plain.extend_from_slice(&(base_ms + 60_000).to_be_bytes());
        let method_bytes = b"code-collab/v3-query";
        rpc_plain.extend_from_slice(&(method_bytes.len() as u16).to_be_bytes());
        rpc_plain.extend_from_slice(method_bytes);
        let mut part = Vec::new();
        part.extend_from_slice(&0_u32.to_be_bytes());
        part.extend_from_slice(&part_count.to_be_bytes());
        part.extend(
            serde_json::to_vec(&json!({
                "requestId": req_id_hex,
                "request": {
                    "workspaceId": ws_id,
                    "machineId": machine_id,
                    "method": "code-collab/v3-query",
                    "params": {
                        "sessionId": session_id,
                        "rootId": "main",
                        "hostInstance": snapshot.host_instance,
                        "capabilityGeneration": 1,
                        "kind": "dir",
                        "path": "",
                    }
                }
            }))
            .expect("encode v3 input"),
        );
        rpc_plain.extend_from_slice(&(part.len() as u32).to_be_bytes());
        rpc_plain.extend_from_slice(&part);
        let sealed = seal_content_v1_with_nonce(
            &req_content_key,
            &owner.genesis_hash,
            0,
            &resource,
            ContentPurpose::RpcRequest,
            None,
            &owner.owner_device_id,
            &owner_signing_key,
            &[],
            &rpc_plain,
            &[req_byte; CONTENT_NONCE_BYTES],
        )
        .expect("seal v3 frame");
        (req_id_hex, hex::encode(sealed))
    };

    let (padded_id, padded_frame_hex) = build_v3_frame(0x55, 1);
    let padding = " ".repeat(262_200);
    let padded_wire = format!(r#"{{"id":"{padded_id}",{padding}"frame":"{padded_frame_hex}"}}"#);
    assert!(padded_wire.len() > lody_core::E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES);

    let (multipart_id, multipart_frame_hex) = build_v3_frame(0x56, 2);
    let multipart_wire = json!({ "id": multipart_id, "frame": multipart_frame_hex }).to_string();

    {
        let mut state = cloud.lock();
        let slot = state
            .streams
            .entry(("lody-ec".to_string(), req_stream.clone()))
            .or_insert_with(|| StreamSlot {
                content_type: "application/json".to_string(),
                items: Vec::new(),
                total_bytes: 0,
            });
        for wire in [padded_wire.into_bytes(), multipart_wire.into_bytes()] {
            let start = slot.total_bytes;
            let end = start + wire.len();
            slot.total_bytes = end;
            slot.items.push((start, end, wire));
        }
        state.notify.send_modify(|v| *v = v.wrapping_add(1));
    }

    // Send a subsequent valid v3-query probe; once it completes, the transport has processed
    // both invalid frames above and neither may have produced a response.
    let (ok_probe, probe_res) = encrypted_rpc_call(
        &rpc_ctx,
        0x57,
        "code-collab/v3-query",
        json!({
            "sessionId": session_id,
            "rootId": "main",
            "hostInstance": snapshot.host_instance,
            "capabilityGeneration": 1,
            "kind": "check",
            "paths": ["README.md"],
        }),
        None,
        true,
    )
    .await;
    assert!(ok_probe, "probe after rejected frames failed: {probe_res}");
    assert_eq!(probe_res["status"], "ok");

    {
        let state = cloud.lock();
        let slot = state
            .streams
            .get(&("lody-ec".to_string(), res_stream))
            .expect("response stream");
        for (_, _, payload) in &slot.items {
            let env: Value = serde_json::from_slice(payload).expect("response json");
            let id = env["id"].as_str().unwrap_or_default();
            assert_ne!(
                id, v3_context_id,
                "LocalOnly v3-context must be rejected with no response"
            );
            assert_ne!(
                id, padded_id,
                "oversized raw padded envelope must be rejected"
            );
            assert_ne!(id, multipart_id, "multi-part v3 frame must be rejected");
        }
    }

    daemon.stop().await;
    cloud_srv.abort();
}

async fn pair_and_activate(
    daemon: &RunningDaemon,
    cloud: &Arc<Mutex<MockCloudState>>,
    owner: &mut OwnerGroupFixture,
    account_id: &str,
    ws_id: &str,
    psid: [u8; 16],
) -> LocalE2eePrepareResponseV2 {
    let machine_id = daemon.machine_id.as_str();
    let (prep_status, prep_val) = daemon
        .uds_call(
            "POST",
            "/e2ee/pairing",
            Some(prepare_json(machine_id, account_id, ws_id, owner, psid)),
        )
        .await;
    assert_eq!(prep_status, 200, "prepare response: {prep_val}");
    let prep: LocalE2eePrepareResponseV2 =
        serde_json::from_value(prep_val).expect("decode prepare");
    {
        let mut g = cloud.lock();
        owner.admit_prepared_machine(&prep, None, &mut g);
        owner.sync_into_cloud(&mut g);
        g.mailboxes.push(owner.mail_epoch_to_machine(0, &prep));
    }
    let (act_status, act_val) = daemon
        .uds_call(
            "POST",
            "/e2ee/pairing",
            Some(activate_json(
                machine_id,
                account_id,
                ws_id,
                owner,
                psid,
                prep.device_id,
            )),
        )
        .await;
    assert_eq!(act_status, 200, "activate response: {act_val}");
    prep
}

#[path = "../../../crates/engine/tests/support/legacy_namespace.rs"]
mod legacy_namespace;

async fn legacy_device_key(
    data: &Path,
    account: &str,
    ws: &str,
    genesis: [u8; 32],
) -> loro_repo_engine::AtRestKey {
    use lody_core::e2ee::machine_custody::{
        DeterministicDevCustody, MachineKekCustody, WrappedKekBlob,
    };
    use lody_core::e2ee::retained_binding::identity_directory;
    use loro_e2ee::loro_e2ee_core::{kdf::hkdf_sha256, protocol::epoch::custody::NodeDeviceKind};
    use loro_e2ee::{CustodyContainer, CustodyScope, custody_kek_aad};

    let dir = identity_directory(data, account, ws).unwrap();
    let state: Value =
        serde_json::from_slice(&std::fs::read(dir.join("runtime-state.json")).unwrap()).unwrap();
    let scope = CustodyScope {
        server_id: state["serverId"].as_str().unwrap().into(),
        group_id: genesis,
    };
    let container =
        CustodyContainer::decode(&hex::decode(state["custodyHex"].as_str().unwrap()).unwrap())
            .unwrap();
    let aad = custody_kek_aad(&scope, &container.device_id).unwrap();
    let custody = DeterministicDevCustody::new(dir.join("custody"), ws);
    let dek = custody
        .unwrap_kek(
            &container.key_id,
            &aad,
            &WrappedKekBlob {
                provider_id: container.wrapped_dek.provider_id.clone(),
                ciphertext: container.wrapped_dek.ciphertext.clone(),
            },
        )
        .await
        .unwrap();
    let (secrets, identity) = loro_e2ee::custody::open_device_secrets(
        &dek,
        &scope.group_id,
        NodeDeviceKind::Personal,
        &ProtocolProfile::LODY_V1,
        &container.encrypted_device_blob,
    )
    .unwrap();
    let mut info = format!("lody/namespace-at-rest-key/v1\0{}\0", scope.server_id).into_bytes();
    info.extend_from_slice(&identity.device_id);
    loro_repo_engine::AtRestKey::from_zeroizing(
        hkdf_sha256::<32>(&secrets.encryption_seed, Some(&scope.group_id), &info).unwrap(),
    )
}

fn session_meta_fixture(
    ws_id: &str,
    session_id: &str,
    account_id: &str,
    machine_id: &str,
    title: &str,
) -> SessionMetaSnapshot {
    SessionMetaSnapshot {
        workspace_id: WorkspaceId(ws_id.to_string()),
        session_id: SessionId(session_id.to_string()),
        root_session_id: SessionId(session_id.to_string()),
        owner_user_id: UserId(hex::encode(Sha256::digest(account_id.as_bytes()))),
        owner_machine_id: MachineId(machine_id.to_string()),
        deleted: false,
        local_project_id: None,
        base_branch: None,
        title: Some(title.to_string()),
        status: SessionRunStatus::Idle,
        queue_paused: false,
        queued_count: 0,
        agent_config_id: None,
        agent_config_fingerprint: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        linked_pull_requests: Vec::new(),
    }
}

fn read_title(hub: &Arc<lody_engine::LoroEngineHub>, ws_id: &str, session_id: &str) -> String {
    lody_engine::RepoEngineClient::new(Arc::clone(hub))
        .read_session_meta(
            &WorkspaceId(ws_id.to_string()),
            &SessionId(session_id.to_string()),
        )
        .expect("read session meta")
        .and_then(|m| m.title)
        .expect("session title")
}

/// The doctor summary may carry the workspace genesis hash and device id, never other 32-byte
/// values such as the at-rest key.
fn assert_doctor_has_no_key_material(doctor: &Value) {
    let text = doctor.to_string();
    let allowed: Vec<String> = doctor["workspaces"]
        .as_array()
        .expect("workspaces")
        .iter()
        .flat_map(|w| [w["genesisHash"].clone(), w["deviceId"].clone()])
        .filter_map(|v| v.as_str().map(str::to_string))
        .collect();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let run = bytes[i..]
            .iter()
            .take_while(|b| b.is_ascii_hexdigit())
            .count();
        if run >= 64 {
            let token = &text[i..i + run];
            assert!(
                allowed.iter().any(|a| a == token),
                "doctor leaks a 32-byte hex value: {token}"
            );
        }
        i += run.max(1);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_restores_legacy_namespace_without_losing_unsynced_sessions_or_today() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let base_dir = tmp.path().join("d");
    let home_dir = tmp.path().join("h");
    std::fs::create_dir_all(&base_dir).expect("mkdir");
    std::fs::create_dir_all(&home_dir).expect("mkdir");

    let account_id = "acc-daemon-r19";
    let ws_id = "ws_daemon_r19_enc";
    let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::default());
    let base_ms = clock.now_epoch_ms().as_u64();
    let mut owner = OwnerGroupFixture::new(account_id);
    let cloud = Arc::new(Mutex::new(MockCloudState {
        expected_auth_token: "clerk-tok-r19".to_string(),
        streams_token: "ec-tok-r19".to_string(),
        server_time_ms: base_ms,
        workspace_id: ws_id.to_string(),
        genesis_hash: to_lower_hex(&owner.genesis_hash),
        ..Default::default()
    }));
    owner.sync_into_cloud(&mut cloud.lock());
    let (origin, cloud_srv) = spawn_mock_cloud(Arc::clone(&cloud)).await;
    cloud.lock().gateway_origin = origin.clone();
    let effective_data_dir = save_test_profile(&base_dir, &origin, "clerk-tok-r19");
    let env = build_host_env(&base_dir, &origin, &home_dir);
    let root = effective_data_dir.join("loro");
    let principal = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(account_id.to_string())),
    };
    let ws = WorkspaceId(ws_id.into());
    let daemon = RunningDaemon::start(&env, &effective_data_dir, clock.clone(), ids.clone()).await;
    let machine_id = daemon.machine_id.clone();
    let prep = pair_and_activate(&daemon, &cloud, &mut owner, account_id, ws_id, [0x19; 16]).await;
    daemon
        .runtime
        .execute(
            &principal,
            AppCommand::AttachWorkspace {
                workspace_id: ws.clone(),
                security_mode: Some(lody_ports::WorkspaceSecurityMode::Encrypted {
                    genesis_hash: to_lower_hex(&owner.genesis_hash),
                }),
            },
        )
        .unwrap();
    let sessions = [
        ("session-1", "First offline title"),
        ("session-2", "Second offline title"),
    ];
    let repo = lody_engine::RepoEngineClient::new(daemon.engine_hub.clone());
    for (id, title) in sessions {
        repo.upsert_session_meta(&session_meta_fixture(
            ws_id,
            id,
            account_id,
            &machine_id,
            title,
        ))
        .unwrap();
    }
    drop(repo);
    let date = "2026-12-17";
    let note = "Unpublished Today note";
    let today = daemon
        .runtime
        .today_edit(&principal, &ws, "add", json!({"text": note, "date": date}))
        .unwrap();
    assert!(today["createdIds"][0].is_string());
    let room = lody_ports::DataPlaneRoom::Doc {
        doc_id: format!("today-{account_id}-{date}"),
    };
    let before = daemon
        .engine_hub
        .export_room_delta(&ws, &room, None)
        .unwrap()
        .payload;
    assert!(before.is_some());
    assert_eq!(legacy_namespace::schema(&root, ws_id), 1);
    daemon.stop().await;

    let key = legacy_device_key(&effective_data_dir, account_id, ws_id, owner.genesis_hash).await;
    legacy_namespace::seal_legacy(&root, ws_id, key);
    let daemon = RunningDaemon::start(&env, &effective_data_dir, clock, ids).await;
    let doctor = daemon.bundle.controller.doctor_summary();
    assert_doctor_has_no_key_material(&doctor);
    assert_eq!(doctor["workspaces"][0]["state"], "unlocked");
    assert_eq!(
        doctor["workspaces"][0]["deviceId"],
        hex::encode(prep.device_id)
    );
    assert_eq!(daemon.machine_id, machine_id);
    assert_eq!(legacy_namespace::schema(&root, ws_id), 1);
    for (id, title) in sessions {
        assert_eq!(read_title(&daemon.engine_hub, ws_id, id), title);
    }
    let read = daemon
        .runtime
        .today_read(&principal, &ws, "read", json!({"date": date}))
        .unwrap();
    assert_eq!(read["nodes"][0]["text"], note);
    daemon.stop().await;
    let hub =
        lody_engine::LoroEngineHub::open_dir(&effective_data_dir, MachineId(machine_id)).unwrap();
    for (id, title) in sessions {
        assert_eq!(read_title(&hub, ws_id, id), title);
    }
    assert_eq!(
        hub.export_room_delta(&ws, &room, None).unwrap().payload,
        before
    );
    hub.suspend_storage().await.unwrap();
    cloud_srv.abort();
}

#[path = "e2ee_daemon_wiring_e2e/pair_start.rs"]
mod pair_start;
