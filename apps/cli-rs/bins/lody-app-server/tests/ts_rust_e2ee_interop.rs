#![allow(clippy::too_many_lines)]

#[cfg(feature = "connected")]
#[path = "fixtures/streams_gateway.rs"]
mod streams_gateway;

#[cfg(feature = "connected")]
mod connected_interop {
    use super::streams_gateway::{
        StreamGatewayState, contains_subslice, read_stream_snapshot, start_streams_gateway_proxy,
        summarize_stream_appends,
    };
    use async_trait::async_trait;
    use lody_backend::{ConvexControlBackend, ConvexE2eeBackend, DeviceCredentialResolver};
    use lody_client::{
        BlindE2eeBackendFactory, ClientCommand, ClientE2eeEngine, ClientHostBridge, ClientReply,
        ClientStartConfig, E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED, KekCustodyPort,
        LodyClientPort, LodyClientRuntime, LoroE2eeRuntimeEngine,
    };
    use lody_core::{
        BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId, ServerProfile,
        WellKnownDiscoveryDoc,
    };
    use lody_engine::LoroEngineHub;
    use lody_env::E2eeInteropTestEnv;
    use lody_ports::{
        CapabilitySet, ClockPort, DataPlaneSyncPort, MachineId, PlatformCapability, PortErrorKind,
        PortResult, SessionId, TurnId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
    };
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing;
    use loro_e2ee::loro_e2ee_core::protocol::ledger::{decode_record, hash_record_bytes};
    use loro_e2ee::loro_e2ee_core::protocol::pairing::decode_pairing_request;
    use loro_e2ee::{E2eeBackend, E2eeStore, SqliteE2eeStore};
    use loro_repo_client::ClientOptions;
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::collections::{BTreeMap, BTreeSet, HashMap};
    use std::path::{Path, PathBuf};
    use std::process::Stdio;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::process::{Child, ChildStdin, ChildStdout, Command};
    use tokio::sync::Mutex as AsyncMutex;

    #[derive(Default)]
    struct TestKekPort {
        blobs: Mutex<HashMap<(String, String), Vec<u8>>>,
    }

    #[async_trait]
    impl KekCustodyPort for TestKekPort {
        async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
            Ok(self
                .blobs
                .lock()
                .get(&(namespace.to_string(), key_id.to_string()))
                .cloned())
        }

        async fn store_kek(
            &self,
            namespace: &str,
            key_id: &str,
            wrapped_kek: &[u8],
        ) -> PortResult<()> {
            self.blobs.lock().insert(
                (namespace.to_string(), key_id.to_string()),
                wrapped_kek.to_vec(),
            );
            Ok(())
        }

        async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
            self.blobs
                .lock()
                .remove(&(namespace.to_string(), key_id.to_string()));
            Ok(())
        }
    }

    struct TestHostBridge {
        token: String,
        kek: TestKekPort,
    }

    #[async_trait]
    impl ClientHostBridge for TestHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some(self.token.clone()))
        }

        fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
            Some(&self.kek)
        }
    }

    struct RuntimeDeviceCredentialResolver {
        engine: std::sync::Weak<LoroE2eeRuntimeEngine>,
    }

    #[async_trait]
    impl DeviceCredentialResolver for RuntimeDeviceCredentialResolver {
        async fn resolve_device_credential(
            &self,
            workspace_id: &str,
            expected_genesis_hash: Option<&str>,
        ) -> Result<lody_backend::SecretString, loro_e2ee::BackendError> {
            let Some(engine) = self.engine.upgrade() else {
                return Err(loro_e2ee::BackendError::Unauthorized(
                    "e2ee runtime engine is dropped".to_string(),
                ));
            };
            let ws = WorkspaceId(workspace_id.to_string());
            match engine
                .resolve_active_device_credential_hex(&ws, expected_genesis_hash)
                .await
            {
                Ok(secret_hex) => Ok(lody_backend::SecretString::new(secret_hex.as_str())),
                Err(err)
                    if matches!(
                        err.kind,
                        lody_ports::PortErrorKind::NotFound
                            | lody_ports::PortErrorKind::Unavailable
                    ) =>
                {
                    Err(loro_e2ee::BackendError::NotFound)
                }
                Err(err) if err.kind == lody_ports::PortErrorKind::Unauthorized => {
                    Err(loro_e2ee::BackendError::Unauthorized(err.message))
                }
                Err(err) => Err(loro_e2ee::BackendError::Protocol(err.message)),
            }
        }
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum ContentTokenCaller {
        Ts,
        Rust,
        Unknown,
    }

    #[derive(Clone)]
    struct LoopbackWorkspace {
        id: String,
        name: String,
        slug: String,
        genesis_hash: String,
        membership_id: String,
        records: Vec<Vec<u8>>,
        record_hashes: Vec<String>,
        valid_cred_hashes: BTreeSet<String>,
        ts_cred_hashes: BTreeSet<String>,
        rust_cred_hashes: BTreeSet<String>,
        pending_pair_cred_hashes: Vec<String>,
        seen_append_requests: HashMap<(String, String), (Vec<u8>, String)>,
    }

    #[derive(Clone)]
    struct LoopbackPairing {
        request_id: String,
        lookup_id: String,
        status: String,
        device_name: String,
        requested_at: u64,
        expires_at: u64,
        request_hex: String,
        request_tag_hex: String,
        workspaces: Vec<Value>,
        approvals: Vec<Value>,
    }

    #[derive(Clone)]
    struct LoopbackEnvelope {
        id: String,
        epoch: u32,
        recipient_hex: String,
        sender_hex: String,
        frame_hex: String,
        reported: bool,
    }

    struct LoopbackCloudState {
        expected_bearer: String,
        account_id: String,
        now_ms: u64,
        streams_base_url: Option<String>,
        streams_gateway_url: Option<String>,
        bucket_id: String,
        workspaces: BTreeMap<String, LoopbackWorkspace>,
        account_pairings: HashMap<String, LoopbackPairing>,
        mailbox: BTreeMap<String, Vec<LoopbackEnvelope>>,
        staged_groups: HashMap<String, Value>,
        content_token_calls: Vec<(String, String)>,
        content_token_attempts: Vec<(String, ContentTokenCaller)>,
        stream_gateway: Arc<Mutex<StreamGatewayState>>,
    }

    impl LoopbackCloudState {
        fn new(expected_bearer: String, account_id: String, bucket_id: String) -> Self {
            Self {
                expected_bearer,
                account_id,
                now_ms: 1_760_000_000_000,
                streams_base_url: None,
                streams_gateway_url: None,
                bucket_id,
                workspaces: BTreeMap::new(),
                account_pairings: HashMap::new(),
                mailbox: BTreeMap::new(),
                staged_groups: HashMap::new(),
                content_token_calls: Vec::new(),
                content_token_attempts: Vec::new(),
                stream_gateway: Arc::new(Mutex::new(StreamGatewayState::default())),
            }
        }

        fn check_cred(&self, ws_id: &str, supplied: Option<&str>) -> bool {
            let Some(ws) = self.workspaces.get(ws_id) else {
                return false;
            };
            let Some(raw_hex) = supplied else {
                return false;
            };
            let Ok(raw_bytes) = hex::decode(raw_hex) else {
                return false;
            };
            let digest = hex::encode(Sha256::digest(&raw_bytes));
            ws.valid_cred_hashes.contains(&digest)
        }

        fn count_token_attempts(&self, ws_id: &str) -> (usize, usize) {
            let rust_attempts = self
                .content_token_attempts
                .iter()
                .filter(|(w, caller)| w == ws_id && *caller == ContentTokenCaller::Rust)
                .count();
            let unknown_attempts = self
                .content_token_attempts
                .iter()
                .filter(|(w, caller)| w == ws_id && *caller == ContentTokenCaller::Unknown)
                .count();
            (rust_attempts, unknown_attempts)
        }
    }

    fn check_bearer(headers: &HashMap<String, String>, expected: &str) -> bool {
        headers
            .get("authorization")
            .and_then(|v| v.strip_prefix("Bearer "))
            .is_some_and(|tok| tok == expected)
    }

    fn err_envelope(code: &str, message: &str) -> Value {
        json!({
            "status": "error",
            "errorMessage": message,
            "errorCode": code,
            "errorData": { "code": code },
        })
    }

    fn ok_envelope(value: Value) -> Value {
        json!({
            "status": "success",
            "value": value,
        })
    }

    async fn read_http_request(stream: &mut TcpStream) -> Option<(HashMap<String, String>, Value)> {
        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut buf).await.ok()?;
            if n == 0 {
                return None;
            }
            raw.extend_from_slice(&buf[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let header_str = std::str::from_utf8(&raw[..header_end]).ok()?;
        let mut headers = HashMap::new();
        for line in header_str.lines().skip(1) {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        let content_len = headers
            .get("content-length")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        while raw.len() < header_end + content_len {
            let n = stream.read(&mut buf).await.ok()?;
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&buf[..n]);
        }
        let body: Value =
            serde_json::from_slice(&raw[header_end..header_end + content_len]).ok()?;
        Some((headers, body))
    }

    fn history_page_for(ws: &LoopbackWorkspace, from_idx: usize, limit: usize) -> Value {
        let total = ws.records.len();
        let start = from_idx.min(total);
        let end = total.min(start + limit);
        let records_hex: Vec<String> = ws.records[start..end].iter().map(hex::encode).collect();
        let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
        let next_cursor = (end < total).then(|| format!("cur:{end}"));
        json!({
            "workspaceId": ws.id,
            "genesisHash": ws.genesis_hash,
            "checkpoint": { "headHash": head_hash, "length": total },
            "startIndex": start,
            "recordsHex": records_hex,
            "position": format!("p1:{}:{}:{}", ws.id, end, head_hash),
            "nextCursor": next_cursor,
        })
    }

    fn append_record_to_ws(
        ws: &mut LoopbackWorkspace,
        req_id: &str,
        rec_hex: &str,
        extra_cred_hash: Option<&str>,
    ) -> Result<Value, Value> {
        let rec_bytes =
            hex::decode(rec_hex).map_err(|_| err_envelope("INVALID_INPUT", "bad recordHex"))?;
        let profile = ProtocolProfile::LODY_V1;
        decode_record(&rec_bytes, &profile)
            .map_err(|e| err_envelope("INVALID_INPUT", &format!("invalid record: {e}")))?;
        let rec_hash_bytes = hash_record_bytes(&rec_bytes, &profile)
            .map_err(|e| err_envelope("INVALID_INPUT", &format!("bad record hash: {e}")))?;
        let rec_hash = hex::encode(rec_hash_bytes);
        if req_id.trim().is_empty() {
            return Err(err_envelope("INVALID_INPUT", "missing requestId"));
        }
        if let Some((prev_bytes, prev_hash)) = ws
            .seen_append_requests
            .get(&(ws.id.clone(), req_id.to_string()))
        {
            if prev_bytes == &rec_bytes {
                let page = json!({
                    "workspaceId": ws.id,
                    "genesisHash": ws.genesis_hash,
                    "checkpoint": { "headHash": ws.record_hashes.last().cloned().unwrap_or_default(), "length": ws.records.len() },
                    "startIndex": ws.records.len().saturating_sub(1),
                    "recordsHex": [rec_hex],
                    "position": format!("p1:{}:{}:{}", ws.id, ws.records.len(), ws.record_hashes.last().cloned().unwrap_or_default()),
                    "nextCursor": null,
                });
                return Ok(json!({
                    "status": "committed",
                    "recordHash": prev_hash,
                    "historyPage": page,
                }));
            }
            return Err(err_envelope("e2ee_ledger_conflict", "idempotency conflict"));
        }
        ws.records.push(rec_bytes.clone());
        ws.record_hashes.push(rec_hash.clone());
        ws.seen_append_requests.insert(
            (ws.id.clone(), req_id.to_string()),
            (rec_bytes, rec_hash.clone()),
        );
        if let Some(ch) = extra_cred_hash {
            ws.valid_cred_hashes.insert(ch.to_string());
        }
        for pending_ch in ws.pending_pair_cred_hashes.drain(..) {
            ws.valid_cred_hashes.insert(pending_ch);
        }
        let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
        Ok(json!({
            "status": "committed",
            "recordHash": rec_hash,
            "historyPage": {
                "workspaceId": ws.id,
                "genesisHash": ws.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": ws.records.len() },
                "startIndex": ws.records.len().saturating_sub(1),
                "recordsHex": [rec_hex],
                "position": format!("p1:{}:{}:{}", ws.id, ws.records.len(), head_hash),
                "nextCursor": null,
            }
        }))
    }

    async fn handle_convex_rpc(
        state: &Arc<AsyncMutex<LoopbackCloudState>>,
        headers: HashMap<String, String>,
        body: Value,
    ) -> Value {
        let path = body
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let args = body.get("args").cloned().unwrap_or(Value::Null);
        let mut g = state.lock().await;

        match path.as_str() {
            "deviceAuth:listMyWorkspacesForCliToken" => {
                let tok = args
                    .get("token")
                    .or_else(|| args.get("cliToken"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if tok != g.expected_bearer && !check_bearer(&headers, &g.expected_bearer) {
                    return ok_envelope(
                        json!({ "valid": false, "userId": null, "workspaces": [] }),
                    );
                }
                let list: Vec<Value> = g
                    .workspaces
                    .values()
                    .map(|ws| {
                        json!({
                            "id": ws.id,
                            "name": ws.name,
                            "slug": ws.slug,
                            "role": "owner",
                        })
                    })
                    .collect();
                ok_envelope(json!({
                    "valid": true,
                    "userId": g.account_id,
                    "workspaces": list,
                }))
            }
            "e2eeWorkspaces:create" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("ws-interop-1")
                    .to_string();
                let name = args
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&ws_id)
                    .to_string();
                let slug = args
                    .get("slug")
                    .and_then(Value::as_str)
                    .unwrap_or(&ws_id)
                    .to_string();
                let genesis_hex = args
                    .get("genesisRecordHex")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let Ok(genesis_bytes) = hex::decode(genesis_hex) else {
                    return err_envelope("INVALID_INPUT", "bad genesisRecordHex");
                };
                let Ok(hash_bytes) = hash_record_bytes(&genesis_bytes, &ProtocolProfile::LODY_V1)
                else {
                    return err_envelope("INVALID_INPUT", "bad genesis record");
                };
                let genesis_hash = hex::encode(hash_bytes);
                let membership_id = args
                    .get("membershipId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let cred_hash = args
                    .get("credentialHash")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let mut valid_cred_hashes = BTreeSet::new();
                let mut ts_cred_hashes = BTreeSet::new();
                if !cred_hash.is_empty() {
                    valid_cred_hashes.insert(cred_hash.clone());
                    ts_cred_hashes.insert(cred_hash);
                }
                g.workspaces.insert(
                    ws_id.clone(),
                    LoopbackWorkspace {
                        id: ws_id.clone(),
                        name: name.clone(),
                        slug: slug.clone(),
                        genesis_hash: genesis_hash.clone(),
                        membership_id,
                        records: vec![genesis_bytes],
                        record_hashes: vec![genesis_hash.clone()],
                        valid_cred_hashes,
                        ts_cred_hashes,
                        rust_cred_hashes: BTreeSet::new(),
                        pending_pair_cred_hashes: Vec::new(),
                        seen_append_requests: HashMap::new(),
                    },
                );
                ok_envelope(json!({
                    "workspaceId": ws_id,
                    "contentMode": "e2ee",
                    "contentModeVersion": 1,
                    "cryptoOrgId": genesis_hash,
                    "genesisHash": genesis_hash,
                    "activation": "control-only",
                    "name": name,
                    "slug": slug,
                }))
            }
            "e2eeMembers:workspaces" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let arr: Vec<Value> = g
                    .workspaces
                    .values()
                    .map(|ws| {
                        json!({
                            "id": ws.id,
                            "name": ws.name,
                            "slug": ws.slug,
                            "contentMode": "e2ee",
                            "contentModeVersion": 1,
                            "cryptoOrgId": ws.genesis_hash,
                            "genesisHash": ws.genesis_hash,
                            "membershipId": ws.membership_id,
                            "role": "owner",
                        })
                    })
                    .collect();
                ok_envelope(Value::Array(arr))
            }
            "e2eeWorkspaces:describe" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let Some(ws) = g.workspaces.get(ws_id) else {
                    return err_envelope("NOT_FOUND", "missing workspace");
                };
                ok_envelope(json!({
                    "workspaceId": ws.id,
                    "contentMode": "e2ee",
                    "contentModeVersion": 1,
                    "cryptoOrgId": ws.genesis_hash,
                    "genesisHash": ws.genesis_hash,
                    "activation": "control-only",
                }))
            }
            "e2eeWorkspaces:ledgerHead" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let Some(ws) = g.workspaces.get(ws_id) else {
                    return err_envelope("NOT_FOUND", "missing workspace");
                };
                let head = ws.record_hashes.last().cloned().unwrap_or_default();
                let len = ws.records.len();
                ok_envelope(json!({
                    "workspaceId": ws.id,
                    "genesisHash": ws.genesis_hash,
                    "checkpoint": { "headHash": head, "length": len },
                    "position": format!("p1:{}:{}:{}", ws.id, len, head),
                }))
            }
            "e2eeWorkspaces:history" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(128) as usize;
                let from_idx = if let Some(cur) = args.get("cursor").and_then(Value::as_str) {
                    cur.strip_prefix("cur:")
                        .and_then(|n| n.parse::<usize>().ok())
                        .unwrap_or(0)
                } else if let Some(after) = args.get("after").and_then(Value::as_str) {
                    after
                        .split(':')
                        .nth(2)
                        .and_then(|n| n.parse::<usize>().ok())
                        .unwrap_or(0)
                } else {
                    args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0) as usize
                };
                let Some(ws) = g.workspaces.get(ws_id) else {
                    return err_envelope("NOT_FOUND", "missing workspace");
                };
                ok_envelope(history_page_for(ws, from_idx, limit))
            }
            "e2eeWorkspaces:historyBatch" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let items = args
                    .get("items")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    let ws_id = item
                        .get("workspaceId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let limit = item.get("limit").and_then(Value::as_u64).unwrap_or(128) as usize;
                    let from_idx = item
                        .get("after")
                        .and_then(Value::as_str)
                        .and_then(|after| after.split(':').nth(2))
                        .and_then(|n| n.parse::<usize>().ok())
                        .unwrap_or_else(|| {
                            item.get("fromIndex").and_then(Value::as_u64).unwrap_or(0) as usize
                        });
                    if let Some(ws) = g.workspaces.get(&ws_id) {
                        out.push(json!({
                            "workspaceId": ws_id,
                            "status": "ok",
                            "result": history_page_for(ws, from_idx, limit),
                        }));
                    } else {
                        out.push(json!({
                            "workspaceId": ws_id,
                            "status": "error",
                            "code": "NOT_FOUND",
                        }));
                    }
                }
                ok_envelope(json!({ "items": out }))
            }
            "e2eeWorkspaces:appendRecord" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let req_id = args.get("requestId").and_then(Value::as_str).unwrap_or("");
                let rec_hex = args.get("recordHex").and_then(Value::as_str).unwrap_or("");
                let cred_hash = args.get("credentialHash").and_then(Value::as_str);
                let Some(ws) = g.workspaces.get_mut(ws_id) else {
                    return err_envelope("NOT_FOUND", "missing workspace");
                };
                match append_record_to_ws(ws, req_id, rec_hex, cred_hash) {
                    Ok(val) => ok_envelope(val),
                    Err(e) => e,
                }
            }
            "e2eeWorkspaces:appendRecordsBatch" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let items = args
                    .get("items")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    let ws_id = item
                        .get("workspaceId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let req_id = item.get("requestId").and_then(Value::as_str).unwrap_or("");
                    let rec_hex = item.get("recordHex").and_then(Value::as_str).unwrap_or("");
                    let cred_hash = item.get("credentialHash").and_then(Value::as_str);
                    if let Some(ws) = g.workspaces.get_mut(&ws_id) {
                        match append_record_to_ws(ws, req_id, rec_hex, cred_hash) {
                            Ok(res) => out.push(json!({
                                "workspaceId": ws_id,
                                "status": "ok",
                                "result": res,
                            })),
                            Err(_) => out.push(json!({
                                "workspaceId": ws_id,
                                "status": "error",
                                "code": "conflict",
                            })),
                        }
                    } else {
                        out.push(json!({
                            "workspaceId": ws_id,
                            "status": "error",
                            "code": "NOT_FOUND",
                        }));
                    }
                }
                ok_envelope(json!({ "items": out }))
            }
            "e2eeAccountPairing:submit" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let lookup_id = args
                    .get("lookupId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let request_hex = args
                    .get("requestHex")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let raw_req = hex::decode(&request_hex).expect("pairing submit requestHex");
                let decoded = decode_pairing_request(&raw_req).expect("decode pairing request");
                for row in &decoded.rows {
                    let row_genesis = hex::encode(row.genesis);
                    if let Some(ws) = g
                        .workspaces
                        .values_mut()
                        .find(|w| w.genesis_hash == row_genesis)
                    {
                        let paired_cred_hash = hex::encode(row.credential_hash);
                        ws.rust_cred_hashes.insert(paired_cred_hash.clone());
                        ws.pending_pair_cred_hashes.push(paired_cred_hash);
                    }
                }
                let req_workspaces: Vec<Value> = args
                    .get("workspaces")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|mut item| {
                        let ws_id = item
                            .get("workspaceId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        if let Some(ws) = g.workspaces.get(&ws_id)
                            && let Some(obj) = item.as_object_mut()
                        {
                            let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
                            obj.insert(
                                "checkpoint".to_string(),
                                json!({ "headHash": head_hash, "length": ws.records.len() }),
                            );
                        }
                        item
                    })
                    .collect();
                let entry = LoopbackPairing {
                    request_id: lookup_id.clone(),
                    lookup_id: lookup_id.clone(),
                    status: "pending".to_string(),
                    device_name: args
                        .get("deviceName")
                        .and_then(Value::as_str)
                        .unwrap_or("device")
                        .to_string(),
                    requested_at: g.now_ms,
                    expires_at: args
                        .get("expiresAt")
                        .and_then(Value::as_u64)
                        .unwrap_or(g.now_ms + 300_000),
                    request_hex,
                    request_tag_hex: args
                        .get("requestTagHex")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    workspaces: req_workspaces,
                    approvals: Vec::new(),
                };
                let reply = json!({
                    "requestId": entry.request_id,
                    "status": entry.status,
                    "deviceName": entry.device_name,
                    "approximateLocation": null,
                    "requestedAt": entry.requested_at,
                    "expiresAt": entry.expires_at,
                });
                g.account_pairings.insert(lookup_id, entry);
                ok_envelope(reply)
            }
            "e2eeAccountPairing:read" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
                let Some(p) = g.account_pairings.get(lookup_id) else {
                    return ok_envelope(Value::Null);
                };
                ok_envelope(json!({
                    "requestId": p.request_id,
                    "status": p.status,
                    "deviceName": p.device_name,
                    "approximateLocation": null,
                    "requestedAt": p.requested_at,
                    "expiresAt": p.expires_at,
                    "lookupId": p.lookup_id,
                    "requestHex": p.request_hex,
                    "requestTagHex": p.request_tag_hex,
                    "workspaces": p.workspaces,
                }))
            }
            "e2eeAccountPairing:publish" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
                let invs = args
                    .get("invitations")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for inv in &invs {
                    let ws_id = inv.get("workspaceId").and_then(Value::as_str).unwrap_or("");
                    let cred = inv.get("credential").and_then(Value::as_str);
                    if !g.check_cred(ws_id, cred) {
                        return err_envelope(
                            "e2ee_invalid_credential",
                            "bad invitation credential",
                        );
                    }
                }
                let published_at = g.now_ms;
                let mut delivered_ws = Vec::new();
                let mut staged_mailbox: Vec<(String, LoopbackEnvelope)> = Vec::new();
                let mut approval_invs = Vec::with_capacity(invs.len());
                for inv in &invs {
                    let ws_id = inv
                        .get("workspaceId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let genesis = inv
                        .get("genesisHash")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let mailbox_preview = inv.get("delivery").map(|d| {
                        delivered_ws.push(ws_id.clone());
                        let delivery_id = d
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let frame_hex = d
                            .get("frameHex")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let raw = hex::decode(&frame_hex).expect("delivery frameHex");
                        let routing = envelope_routing(&raw).expect("envelope_routing");
                        let sender_hex = hex::encode(routing.sender_device_id);
                        let recipient_hex = hex::encode(routing.recipient_device_id);
                        staged_mailbox.push((
                            ws_id.clone(),
                            LoopbackEnvelope {
                                id: delivery_id,
                                epoch: routing.epoch,
                                recipient_hex: recipient_hex.clone(),
                                sender_hex: sender_hex.clone(),
                                frame_hex: frame_hex.clone(),
                                reported: false,
                            },
                        ));
                        json!({
                            "epoch": routing.epoch,
                            "items": [{ "sender": sender_hex, "frameHex": frame_hex }],
                            "next": null,
                            "slot": {
                                "genesis": genesis,
                                "epoch": routing.epoch,
                                "recipient": recipient_hex,
                                "revision": 1,
                                "status": "EnvelopeStored",
                            },
                        })
                    });
                    approval_invs.push(json!({
                        "workspaceId": ws_id,
                        "genesisHash": genesis,
                        "admissionRecordHex": inv.get("admissionRecordHex"),
                        "mailboxPreview": mailbox_preview,
                    }));
                }
                for (ws_id, env) in staged_mailbox {
                    let entry = g.mailbox.entry(ws_id).or_default();
                    if !entry.iter().any(|existing| existing.id == env.id) {
                        entry.push(env);
                    }
                }
                let Some(p) = g.account_pairings.get_mut(lookup_id) else {
                    return err_envelope("NOT_FOUND", "missing pairing");
                };
                p.status = "approved".to_string();
                p.approvals.push(json!({
                    "approvalHex": args.get("approvalHex"),
                    "approvalTagHex": args.get("approvalTagHex"),
                    "invitations": approval_invs,
                    "publishedAt": published_at,
                }));
                ok_envelope(json!({
                    "status": "published",
                    "deliveredWorkspaces": delivered_ws,
                }))
            }
            "e2eeAccountPairing:claim" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
                let Some(p) = g.account_pairings.get(lookup_id) else {
                    return ok_envelope(Value::Null);
                };
                ok_envelope(json!({
                    "status": p.status,
                    "approvals": p.approvals,
                }))
            }
            "e2eeMailbox:put" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !g.check_cred(ws_id, args.get("credential").and_then(Value::as_str)) {
                    return err_envelope("e2ee_invalid_credential", "bad credential");
                }
                let id = args
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let frame_hex = args
                    .get("frameHex")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let raw = hex::decode(&frame_hex).expect("mailbox frameHex");
                let routing = envelope_routing(&raw).expect("envelope routing");
                let genesis_hex = hex::encode(routing.genesis);
                let recipient_hex = hex::encode(routing.recipient_device_id);
                let sender_hex = hex::encode(routing.sender_device_id);
                let include_receipt = args
                    .get("includeReceipt")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let env = LoopbackEnvelope {
                    id: id.clone(),
                    epoch: routing.epoch,
                    recipient_hex: recipient_hex.clone(),
                    sender_hex,
                    frame_hex: frame_hex.clone(),
                    reported: false,
                };
                let list = g.mailbox.entry(ws_id.to_string()).or_default();
                if !list.iter().any(|existing| existing.id == id) {
                    list.push(env);
                }
                if include_receipt {
                    ok_envelope(json!({
                        "frameHex": frame_hex,
                        "slot": {
                            "genesis": genesis_hex,
                            "epoch": routing.epoch,
                            "recipient": recipient_hex,
                            "revision": 1,
                            "status": "EnvelopeStored",
                        }
                    }))
                } else {
                    ok_envelope(Value::Null)
                }
            }
            "e2eeMailbox:read" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !g.check_cred(ws_id, args.get("credential").and_then(Value::as_str)) {
                    return err_envelope("e2ee_invalid_credential", "bad credential");
                }
                let id = args.get("id").and_then(Value::as_str).unwrap_or("");
                let found = g
                    .mailbox
                    .get(ws_id)
                    .and_then(|list| list.iter().find(|e| e.id == id))
                    .map(|e| Value::String(e.frame_hex.clone()))
                    .unwrap_or(Value::Null);
                ok_envelope(found)
            }
            "e2eeMailbox:fetch" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !g.check_cred(ws_id, args.get("credential").and_then(Value::as_str)) {
                    return err_envelope("e2ee_invalid_credential", "bad credential");
                }
                let epoch = args.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
                let items: Vec<Value> = g
                    .mailbox
                    .get(ws_id)
                    .into_iter()
                    .flatten()
                    .filter(|e| e.epoch == epoch)
                    .map(|e| {
                        json!({
                            "sender": e.sender_hex,
                            "frameHex": e.frame_hex,
                        })
                    })
                    .collect();
                ok_envelope(json!({
                    "items": items,
                    "next": null,
                }))
            }
            "e2eeMailbox:status" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !g.check_cred(ws_id, args.get("credential").and_then(Value::as_str)) {
                    return err_envelope("e2ee_invalid_credential", "bad credential");
                }
                let slot = args.get("slot").unwrap_or(&Value::Null);
                let genesis = slot.get("genesis").and_then(Value::as_str).unwrap_or("");
                let epoch = slot.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
                let recipient = slot.get("recipient").and_then(Value::as_str).unwrap_or("");
                let list = g.mailbox.get(ws_id);
                let matching: Vec<&LoopbackEnvelope> = list
                    .into_iter()
                    .flatten()
                    .filter(|e| e.epoch == epoch && e.recipient_hex == recipient)
                    .collect();
                let status = if matching.iter().any(|e| e.reported) {
                    "InstallationReported"
                } else if !matching.is_empty() {
                    "EnvelopeStored"
                } else {
                    "NeedsEnvelope"
                };
                ok_envelope(json!({
                    "genesis": genesis,
                    "epoch": epoch,
                    "recipient": recipient,
                    "revision": 1,
                    "status": status,
                }))
            }
            "e2eeMailbox:batchStatus" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !g.check_cred(ws_id, args.get("credential").and_then(Value::as_str)) {
                    return err_envelope("e2ee_invalid_credential", "bad credential");
                }
                let slots = args
                    .get("slots")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let list = g.mailbox.get(ws_id).cloned().unwrap_or_default();
                let out: Vec<Value> = slots
                    .into_iter()
                    .map(|slot| {
                        let genesis = slot.get("genesis").and_then(Value::as_str).unwrap_or("");
                        let epoch = slot.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
                        let recipient = slot.get("recipient").and_then(Value::as_str).unwrap_or("");
                        let matching: Vec<&LoopbackEnvelope> = list
                            .iter()
                            .filter(|e| e.epoch == epoch && e.recipient_hex == recipient)
                            .collect();
                        let status = if matching.iter().any(|e| e.reported) {
                            "InstallationReported"
                        } else if !matching.is_empty() {
                            "EnvelopeStored"
                        } else {
                            "NeedsEnvelope"
                        };
                        json!({
                            "genesis": genesis,
                            "epoch": epoch,
                            "recipient": recipient,
                            "revision": 1,
                            "status": status,
                        })
                    })
                    .collect();
                ok_envelope(Value::Array(out))
            }
            "e2eeMailbox:report" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !g.check_cred(ws_id, args.get("credential").and_then(Value::as_str)) {
                    return err_envelope("e2ee_invalid_credential", "bad credential");
                }
                if let Some(list) = g.mailbox.get_mut(ws_id) {
                    for env in list.iter_mut() {
                        env.reported = true;
                    }
                }
                ok_envelope(Value::Null)
            }
            "e2eeEpochStaging:stageGroup" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !g.check_cred(ws_id, args.get("credential").and_then(Value::as_str)) {
                    return err_envelope("e2ee_invalid_credential", "bad credential");
                }
                let group = args.get("group").cloned().unwrap_or(Value::Null);
                let key = format!(
                    "{}:{}:{}:{}:{}",
                    ws_id,
                    group.get("genesis").and_then(Value::as_str).unwrap_or(""),
                    group.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                    group
                        .get("commitment")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                    group
                        .get("recordHash")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                );
                g.staged_groups.insert(key, group.clone());
                ok_envelope(json!({ "ok": true, "group": group }))
            }
            "e2eeEpochStaging:readGroup" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !g.check_cred(ws_id, args.get("credential").and_then(Value::as_str)) {
                    return err_envelope("e2ee_invalid_credential", "bad credential");
                }
                let key_obj = args.get("key").unwrap_or(&Value::Null);
                let key = format!(
                    "{}:{}:{}:{}:{}",
                    ws_id,
                    key_obj.get("genesis").and_then(Value::as_str).unwrap_or(""),
                    key_obj.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                    key_obj
                        .get("commitment")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                    key_obj
                        .get("recordHash")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                );
                ok_envelope(g.staged_groups.get(&key).cloned().unwrap_or(Value::Null))
            }
            "e2eeEpochStaging:deleteGroup" => {
                if !check_bearer(&headers, &g.expected_bearer) {
                    return err_envelope("e2ee_unauthorized", "unauthorized");
                }
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !g.check_cred(ws_id, args.get("credential").and_then(Value::as_str)) {
                    return err_envelope("e2ee_invalid_credential", "bad credential");
                }
                let key_obj = args.get("key").unwrap_or(&Value::Null);
                let key = format!(
                    "{}:{}:{}:{}:{}",
                    ws_id,
                    key_obj.get("genesis").and_then(Value::as_str).unwrap_or(""),
                    key_obj.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                    key_obj
                        .get("commitment")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                    key_obj
                        .get("recordHash")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                );
                g.staged_groups.remove(&key);
                ok_envelope(json!({ "ok": true, "done": true }))
            }
            "e2eeContent:contentStreamsToken" => {
                let ws_id = args
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let cred = args
                    .get("credential")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let cred_digest = match hex::decode(&cred) {
                    Ok(raw_bytes) => Some(hex::encode(Sha256::digest(&raw_bytes))),
                    Err(_) => None,
                };
                // Count synthetic caller attempts before credential validation so rejected
                // requests are never hidden and TS renewals cannot be misattributed to Rust.
                let caller = if let Some(ws) = g.workspaces.get(&ws_id) {
                    match cred_digest.as_deref() {
                        Some(d) if ws.rust_cred_hashes.contains(d) => ContentTokenCaller::Rust,
                        Some(d) if ws.ts_cred_hashes.contains(d) => ContentTokenCaller::Ts,
                        _ if args.get("cliToken").and_then(Value::as_str).is_some() => {
                            ContentTokenCaller::Rust
                        }
                        _ => ContentTokenCaller::Unknown,
                    }
                } else if args.get("cliToken").and_then(Value::as_str).is_some() {
                    ContentTokenCaller::Rust
                } else {
                    ContentTokenCaller::Unknown
                };
                g.content_token_attempts.push((ws_id.clone(), caller));
                if !g.check_cred(&ws_id, Some(&cred)) {
                    return err_envelope("e2ee_invalid_credential", "bad content token credential");
                }
                let Some(gateway) = g
                    .streams_gateway_url
                    .clone()
                    .or_else(|| g.streams_base_url.clone())
                else {
                    return err_envelope(
                        "e2ee_content_configuration",
                        "streams gateway not configured yet",
                    );
                };
                let cred_role = match caller {
                    ContentTokenCaller::Ts => "ts",
                    ContentTokenCaller::Rust => "rust",
                    ContentTokenCaller::Unknown => "unknown",
                };
                g.content_token_calls.push((ws_id.clone(), cred));
                let idx = g.content_token_calls.len();
                let token = format!("interop-stream-tok-{idx}");
                g.stream_gateway
                    .lock()
                    .token_roles
                    .insert(token.clone(), cred_role);
                let bucket_id = g.bucket_id.clone();
                let expires_in = 300u64;
                let expires_at = g.now_ms + expires_in * 1_000;
                ok_envelope(json!({
                    "token": token,
                    "bucketId": bucket_id,
                    "gatewayBaseUrl": gateway,
                    "expiresIn": expires_in,
                    "expiresAt": expires_at,
                }))
            }
            other => err_envelope("NOT_FOUND", &format!("unhandled loopback path: {other}")),
        }
    }

    const TS_BASELINE_COMMIT: &str = "3878436b569d637749037c9a0eaf06d582f6c6ea";
    const TS_PEER_CALL_TIMEOUT: Duration = Duration::from_secs(60);
    const TS_PEER_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

    macro_rules! ensure {
        ($cond:expr, $($arg:tt)+) => {
            if !$cond {
                return Err(format!($($arg)+));
            }
        };
    }

    struct AbortOnDrop(Option<tokio::task::JoinHandle<()>>);

    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            if let Some(handle) = self.0.take() {
                handle.abort();
            }
        }
    }

    struct TsPeerClient {
        child: Child,
        stdin: Option<ChildStdin>,
        stdout: BufReader<ChildStdout>,
        next_id: u64,
        exited: bool,
    }

    impl Drop for TsPeerClient {
        fn drop(&mut self) {
            drop(self.stdin.take());
            if !self.exited {
                drop(self.child.start_kill());
                drop(self.child.try_wait());
            }
        }
    }

    impl TsPeerClient {
        fn spawn(
            ts_worktree: &Path,
            rust_repo_root: &Path,
            ts_data_dir: &Path,
        ) -> Result<Self, String> {
            let ts_home = ts_data_dir.join("home");
            std::fs::create_dir_all(&ts_home).map_err(|e| format!("create ts home failed: {e}"))?;
            let hook_script = ts_worktree.join("apps/electron/scripts/node-test-ts-resolve.mjs");
            let peer_script = rust_repo_root
                .join("apps/cli-rs/bins/lody-app-server/tests/fixtures/ts_e2ee_peer.mts");
            ensure!(
                hook_script.exists(),
                "missing TS baseline hook script at {}",
                hook_script.display()
            );
            ensure!(
                peer_script.exists(),
                "missing peer fixture script at {}",
                peer_script.display()
            );
            let node_bin = E2eeInteropTestEnv::from_process()
                .node_bin
                .unwrap_or_else(|| std::ffi::OsString::from("node"));

            let mut cmd = Command::new(node_bin);
            cmd.arg("--disable-warning=MODULE_TYPELESS_PACKAGE_JSON")
                .arg("--experimental-strip-types")
                .arg("--experimental-import-meta-resolve")
                .arg("--import")
                .arg(&hook_script)
                .arg(&peer_script)
                .arg("--ts-root")
                .arg(ts_worktree)
                .current_dir(ts_worktree)
                .kill_on_drop(true)
                .env("E2EE_INTEROP_TS_WORKTREE", ts_worktree)
                .env("E2EE_INTEROP_RUST_REPO_ROOT", rust_repo_root)
                .env("HOME", &ts_home)
                .env("USERPROFILE", &ts_home)
                .env("XDG_DATA_HOME", ts_data_dir.join("xdg-data"))
                .env("XDG_CONFIG_HOME", ts_data_dir.join("xdg-config"))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit());

            let mut child = cmd
                .spawn()
                .map_err(|e| format!("spawn node ts_e2ee_peer.mts failed: {e}"))?;
            let stdin = child.stdin.take().ok_or("ts peer stdin missing")?;
            let stdout = BufReader::new(child.stdout.take().ok_or("ts peer stdout missing")?);
            Ok(Self {
                child,
                stdin: Some(stdin),
                stdout,
                next_id: 1,
                exited: false,
            })
        }

        async fn call(&mut self, op: &str, params: Value) -> Result<Value, String> {
            let id = self.next_id;
            self.next_id += 1;
            let req = json!({
                "id": id,
                "op": op,
                "params": params,
            });
            let mut line = serde_json::to_string(&req)
                .map_err(|e| format!("serialize ts peer request '{op}': {e}"))?;
            line.push('\n');

            {
                let stdin = self
                    .stdin
                    .as_mut()
                    .ok_or_else(|| format!("ts peer stdin already closed before op '{op}'"))?;
                tokio::time::timeout(TS_PEER_CALL_TIMEOUT, async {
                    stdin
                        .write_all(line.as_bytes())
                        .await
                        .map_err(|e| format!("write ts peer stdin during '{op}': {e}"))?;
                    stdin
                        .flush()
                        .await
                        .map_err(|e| format!("flush ts peer stdin during '{op}': {e}"))?;
                    Ok::<(), String>(())
                })
                .await
                .map_err(|_| {
                    format!(
                        "timed out after {}s sending ts peer op '{op}'",
                        TS_PEER_CALL_TIMEOUT.as_secs()
                    )
                })??;
            }

            let mut resp_line = String::new();
            let n =
                tokio::time::timeout(TS_PEER_CALL_TIMEOUT, self.stdout.read_line(&mut resp_line))
                    .await
                    .map_err(|_| {
                        format!(
                            "timed out after {}s waiting for ts peer reply to op '{op}'",
                            TS_PEER_CALL_TIMEOUT.as_secs()
                        )
                    })?
                    .map_err(|e| format!("read ts peer stdout during '{op}': {e}"))?;
            ensure!(n > 0, "ts peer exited unexpectedly (EOF) during op '{op}'");

            let reply: Value = serde_json::from_str(resp_line.trim())
                .map_err(|e| format!("parse ts peer json reply during '{op}': {e}"))?;
            ensure!(
                reply.get("id").and_then(Value::as_u64) == Some(id),
                "ts peer response id mismatch for op '{op}': expected {id}, got {:?}",
                reply.get("id")
            );
            if reply.get("ok").and_then(Value::as_bool) != Some(true) {
                return Err(format!(
                    "ts peer op '{op}' failed: {}",
                    reply
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown error")
                ));
            }
            Ok(reply.get("result").cloned().unwrap_or(Value::Null))
        }

        async fn shutdown_or_kill(&mut self, graceful: bool) -> Result<(), String> {
            if self.exited {
                return Ok(());
            }
            let mut graceful_err: Option<String> = None;
            if graceful {
                match tokio::time::timeout(
                    TS_PEER_SHUTDOWN_TIMEOUT,
                    self.call("shutdown", json!({})),
                )
                .await
                {
                    Ok(Ok(_)) => {}
                    Ok(Err(err)) => graceful_err = Some(err),
                    Err(_) => {
                        graceful_err = Some(format!(
                            "ts peer shutdown op timed out after {}s",
                            TS_PEER_SHUTDOWN_TIMEOUT.as_secs()
                        ));
                    }
                }
            }
            // Drop stdin immediately so EOF closes readline and runs closeAll even on error/hang.
            drop(self.stdin.take());
            match tokio::time::timeout(TS_PEER_SHUTDOWN_TIMEOUT, self.child.wait()).await {
                Ok(Ok(status)) => {
                    self.exited = true;
                    if graceful && !status.success() {
                        return Err(format!("ts peer exited with status {status}"));
                    }
                    if let Some(err) = graceful_err {
                        return Err(err);
                    }
                    Ok(())
                }
                Ok(Err(err)) => {
                    drop(self.child.kill().await);
                    drop(self.child.wait().await);
                    self.exited = true;
                    Err(format!("waiting for ts peer exit failed: {err}"))
                }
                Err(_) => {
                    drop(self.child.kill().await);
                    drop(self.child.wait().await);
                    self.exited = true;
                    Err(format!(
                        "ts peer did not exit within {}s on stdin EOF; sent SIGKILL",
                        TS_PEER_SHUTDOWN_TIMEOUT.as_secs()
                    ))
                }
            }
        }
    }

    async fn exec_e2ee(
        runtime: &LodyClientRuntime,
        workspace_id: &WorkspaceId,
        action: &str,
        payload: Value,
    ) -> PortResult<Value> {
        let ClientReply::Json { data, .. } = runtime
            .execute(ClientCommand::E2ee {
                workspace_id: workspace_id.clone(),
                action: action.to_string(),
                payload,
            })
            .await?
        else {
            panic!("expected json reply from e2ee '{action}'");
        };
        Ok(data)
    }

    fn repo_root_from_manifest() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../..")
            .canonicalize()
            .expect("resolve repository root")
    }

    fn verify_prepared_ts_worktree(rust_repo_root: &Path) -> Result<PathBuf, String> {
        let ts_worktree = E2eeInteropTestEnv::from_process()
            .ts_worktree
            .ok_or_else(|| {
                format!(
                    "Missing E2EE_INTEROP_TS_WORKTREE. Run explicitly with a frozen-installed {TS_BASELINE_COMMIT} TS checkout:\n  \
                     node apps/cli-rs/bins/lody-app-server/tests/fixtures/ts_e2ee_interop.mjs --ts-dir <path-to-3878436b5>"
                )
            })?
            .canonicalize()
            .map_err(|e| format!("canonicalize E2EE_INTEROP_TS_WORKTREE failed: {e}"))?;
        ensure!(
            ts_worktree != rust_repo_root,
            "E2EE_INTEROP_TS_WORKTREE must be a detached {TS_BASELINE_COMMIT} worktree, not the Rust checkout ({})",
            rust_repo_root.display()
        );
        ensure!(
            ts_worktree.join("node_modules/.pnpm/lock.yaml").exists(),
            "E2EE_INTEROP_TS_WORKTREE {} is missing node_modules/.pnpm/lock.yaml",
            ts_worktree.display()
        );
        ensure!(
            ts_worktree
                .join("apps/electron/scripts/node-test-ts-resolve.mjs")
                .exists(),
            "E2EE_INTEROP_TS_WORKTREE {} is missing apps/electron/scripts/node-test-ts-resolve.mjs",
            ts_worktree.display()
        );

        let head_out = std::process::Command::new("git")
            .args(["-C", &ts_worktree.to_string_lossy(), "rev-parse", "HEAD"])
            .output()
            .map_err(|e| format!("git rev-parse in E2EE_INTEROP_TS_WORKTREE failed: {e}"))?;
        ensure!(
            head_out.status.success(),
            "git rev-parse HEAD failed inside E2EE_INTEROP_TS_WORKTREE: {}",
            String::from_utf8_lossy(&head_out.stderr)
        );
        let actual_head = String::from_utf8_lossy(&head_out.stdout).trim().to_string();
        ensure!(
            actual_head == TS_BASELINE_COMMIT,
            "E2EE_INTEROP_TS_WORKTREE HEAD mismatch: got {actual_head}, expected {TS_BASELINE_COMMIT}"
        );

        let expected_lock_oid_out = std::process::Command::new("git")
            .args([
                "-C",
                &rust_repo_root.to_string_lossy(),
                "rev-parse",
                &format!("{TS_BASELINE_COMMIT}:pnpm-lock.yaml"),
            ])
            .output()
            .map_err(|e| format!("git rev-parse baseline pnpm-lock.yaml failed: {e}"))?;
        ensure!(
            expected_lock_oid_out.status.success(),
            "missing baseline commit {TS_BASELINE_COMMIT} locally; fetch origin {TS_BASELINE_COMMIT}"
        );
        let expected_lock_oid = String::from_utf8_lossy(&expected_lock_oid_out.stdout)
            .trim()
            .to_string();

        let actual_lock_oid_out = std::process::Command::new("git")
            .args([
                "hash-object",
                &ts_worktree.join("pnpm-lock.yaml").to_string_lossy(),
            ])
            .output()
            .map_err(|e| format!("git hash-object pnpm-lock.yaml failed: {e}"))?;
        ensure!(
            actual_lock_oid_out.status.success(),
            "git hash-object pnpm-lock.yaml failed: {}",
            String::from_utf8_lossy(&actual_lock_oid_out.stderr)
        );
        let actual_lock_oid = String::from_utf8_lossy(&actual_lock_oid_out.stdout)
            .trim()
            .to_string();
        ensure!(
            actual_lock_oid == expected_lock_oid,
            "TS baseline pnpm-lock.yaml mismatch: got {actual_lock_oid}, expected {expected_lock_oid} ({TS_BASELINE_COMMIT})"
        );

        Ok(ts_worktree)
    }

    #[derive(Clone, Copy)]
    struct InteropDirs<'a> {
        ts_worktree: &'a Path,
        rust_repo_root: &'a Path,
        ts_root_dir: &'a Path,
        rust_data_dir: &'a Path,
    }

    #[derive(Clone, Copy)]
    struct InteropCloudContext<'a> {
        cloud_state: &'a Arc<AsyncMutex<LoopbackCloudState>>,
        origin: &'a str,
        bearer_token: &'a str,
        account_id: &'a str,
        workspace_id: &'a str,
        bucket_id: &'a str,
    }

    #[derive(Clone, Copy)]
    struct InteropExpectedIdentity<'a> {
        genesis_hash: &'a str,
        member_id: &'a str,
        user_id_hex: &'a str,
        ts_device_id: &'a str,
    }

    async fn run_interop_protocol(
        ts_peer: &mut TsPeerClient,
        dirs: &InteropDirs<'_>,
        cloud: &InteropCloudContext<'_>,
    ) -> Result<(), String> {
        let ts_init = ts_peer
            .call(
                "init",
                json!({
                    "tempDir": dirs.ts_root_dir.to_string_lossy(),
                    "convexOrigin": cloud.origin,
                    "bearerToken": cloud.bearer_token,
                    "accountId": cloud.account_id,
                    "workspaceId": cloud.workspace_id,
                    "workspaceName": "TS-Rust E2EE Interop",
                    "bucketId": cloud.bucket_id,
                    "nowMs": 1_760_000_000_000u64,
                }),
            )
            .await?;

        let ts_worktree_str = dirs.ts_worktree.to_string_lossy().to_string();
        let rust_repo_str = dirs.rust_repo_root.to_string_lossy().to_string();
        let loaded_from = &ts_init["loadedFrom"];
        ensure!(
            loaded_from["tsRoot"] == ts_worktree_str,
            "TS peer did not load from prepared {TS_BASELINE_COMMIT} worktree: got {}, expected {ts_worktree_str}",
            loaded_from["tsRoot"]
        );
        ensure!(
            loaded_from["streamsClientVersion"] == "0.17.2",
            "TS peer @loro-dev/streams-client version mismatch: {:?}",
            loaded_from["streamsClientVersion"]
        );
        ensure!(
            loaded_from["sqliteRiverrunVersion"] == "0.5.0",
            "TS peer @loro-dev/sqlite-riverrun version mismatch: {:?}",
            loaded_from["sqliteRiverrunVersion"]
        );
        if let Some(mods) = loaded_from["workspaceModules"].as_object() {
            for (rel, resolved) in mods {
                let resolved_str = resolved.as_str().unwrap_or("");
                ensure!(
                    resolved_str.starts_with(&ts_worktree_str)
                        && !resolved_str.starts_with(&rust_repo_str),
                    "TS module '{rel}' resolved outside prepared {TS_BASELINE_COMMIT} worktree: {resolved_str}"
                );
            }
        } else {
            return Err("TS init missing loadedFrom.workspaceModules provenance".to_string());
        }

        let genesis_hash = ts_init["genesisHash"]
            .as_str()
            .ok_or("ts genesisHash missing")?
            .to_string();
        let expected_member_id = ts_init["memberId"]
            .as_str()
            .ok_or("ts memberId missing")?
            .to_string();
        let user_id_hex = ts_init["userIdHex"]
            .as_str()
            .ok_or("ts userIdHex missing")?
            .to_string();
        let ts_device_id = ts_init["tsDeviceId"]
            .as_str()
            .ok_or("ts deviceId missing")?
            .to_string();
        let streams_base_url = ts_init["streamsBaseUrl"]
            .as_str()
            .ok_or("streamsBaseUrl missing")?
            .to_string();

        let stream_gateway = Arc::clone(&cloud.cloud_state.lock().await.stream_gateway);
        let (streams_gateway_url, streams_gateway_guard) =
            start_streams_gateway_proxy(&streams_base_url, stream_gateway).await?;
        {
            let mut g = cloud.cloud_state.lock().await;
            g.streams_base_url = Some(streams_base_url);
            g.streams_gateway_url = Some(streams_gateway_url);
        }
        let _attached = ts_peer.call("attach_workspace", json!({})).await?;

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = ServerProfile {
            server_id: ServerId("test-ts-rust-interop".to_string()),
            server_origin: cloud.origin.to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "test-ts-rust-interop".to_string(),
                control_api_url: cloud.origin.to_string(),
                auth_issuer_url: cloud.origin.to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities {
                    features: CapabilitySet::new([PlatformCapability::CloudSync]),
                    rpc_secret_v2: false,
                },
            },
            network: BackendNetworkPolicy::default(),
        };

        let hub = LoroEngineHub::open_dir(
            dirs.rust_data_dir,
            MachineId("m-rust-interop-1".to_string()),
        )
        .map_err(|e| format!("open rust LoroEngineHub: {e}"))?;
        let repo_client = hub.engine().connect_in_process(ClientOptions::default());
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(TestHostBridge {
            token: cloud.bearer_token.to_string(),
            kek: TestKekPort::default(),
        });
        let e2ee_store: Arc<dyn E2eeStore> = Arc::new(
            SqliteE2eeStore::open(dirs.rust_data_dir.join("e2ee.sqlite3"))
                .map_err(|e| format!("open rust e2ee store: {e}"))?,
        );
        let control_backend: Arc<dyn LodyControlBackend> = Arc::new(
            ConvexControlBackend::from_profile(
                profile.clone(),
                Some(cloud.bearer_token.to_string()),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            )
            .map_err(|e| format!("rust ConvexControlBackend: {e}"))?,
        );

        let engine: Arc<LoroE2eeRuntimeEngine> = Arc::new_cyclic(|weak_engine| {
            let resolver: Arc<dyn DeviceCredentialResolver> =
                Arc::new(RuntimeDeviceCredentialResolver {
                    engine: std::sync::Weak::clone(weak_engine),
                });
            let factory_profile = profile.clone();
            let factory_bearer = Some(cloud.bearer_token.to_string());
            let factory_clock = Arc::clone(&clock) as Arc<dyn ClockPort>;
            let factory: BlindE2eeBackendFactory = Arc::new(move |ws_id: &WorkspaceId| {
                ConvexE2eeBackend::from_profile_with_resolver(
                    factory_profile.clone(),
                    ws_id.0.clone(),
                    factory_bearer.clone(),
                    Arc::clone(&resolver),
                    Arc::clone(&factory_clock),
                )
                .ok()
                .map(|b| Arc::new(b) as Arc<dyn E2eeBackend>)
            });
            LoroE2eeRuntimeEngine::new(
                Arc::clone(&repo_client),
                Arc::clone(&control_backend),
                Arc::clone(&host_bridge),
                Arc::clone(&e2ee_store),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            )
            .with_blind_backend_factory(factory)
        });

        let rust_runtime = Arc::new(LodyClientRuntime::new(
            repo_client,
            control_backend,
            host_bridge,
            Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        ));

        rust_runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dirs.rust_data_dir.to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .map_err(|e| format!("start rust LodyClientRuntime: {e}"))?;

        let expected = InteropExpectedIdentity {
            genesis_hash: &genesis_hash,
            member_id: &expected_member_id,
            user_id_hex: &user_id_hex,
            ts_device_id: &ts_device_id,
        };
        let outcome = Box::pin(run_interop_assertions(
            ts_peer,
            &hub,
            &rust_runtime,
            cloud,
            &expected,
        ))
        .await;

        let stop_res = rust_runtime.stop().await;
        drop(streams_gateway_guard);
        outcome?;
        stop_res.map_err(|e| format!("stop rust runtime: {e}"))?;
        Ok(())
    }

    async fn run_interop_assertions(
        ts_peer: &mut TsPeerClient,
        hub: &LoroEngineHub,
        rust_runtime: &Arc<LodyClientRuntime>,
        cloud: &InteropCloudContext<'_>,
        expected: &InteropExpectedIdentity<'_>,
    ) -> Result<(), String> {
        let ws = WorkspaceId(cloud.workspace_id.to_string());

        // 1. Pairing: Rust discovers workspace, initiates pairing without manual genesis/memberId,
        // TS approves via official @lody/e2ee-client workflow, and Rust completes pairing.
        let discovered = exec_e2ee(rust_runtime, &ws, "pair_discover_workspaces", json!({}))
            .await
            .map_err(|e| format!("pair_discover_workspaces: {e}"))?;
        ensure!(
            discovered["conflicts"] == json!([]),
            "unexpected discovery conflicts: {}",
            discovered["conflicts"]
        );
        let discovered_list = discovered["workspaces"]
            .as_array()
            .ok_or("workspaces array missing")?;
        ensure!(
            discovered_list.len() == 1,
            "expected 1 discovered workspace, got {}",
            discovered_list.len()
        );
        ensure!(
            discovered_list[0]["workspaceId"] == cloud.workspace_id
                && discovered_list[0]["genesisHash"] == expected.genesis_hash
                && discovered_list[0]["membershipId"] == expected.member_id
                && discovered_list[0]["trusted"] == false
                && discovered_list[0]["admitted"] == false
                && discovered_list[0]["readable"] == false,
            "unexpected discovery row (workspace_match={}, genesis_match={}, member_match={}, trusted={:?}, admitted={:?}, readable={:?})",
            discovered_list[0]["workspaceId"] == cloud.workspace_id,
            discovered_list[0]["genesisHash"] == expected.genesis_hash,
            discovered_list[0]["membershipId"] == expected.member_id,
            discovered_list[0]["trusted"].as_bool(),
            discovered_list[0]["admitted"].as_bool(),
            discovered_list[0]["readable"].as_bool()
        );

        ensure!(
            rust_runtime.e2ee_engine().workspace_security_mode(&ws)
                == WorkspaceSecurityMode::Unknown,
            "workspace security mode must be Unknown before pairing"
        );
        let pre_pair_sync = rust_runtime
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await;
        ensure!(
            pre_pair_sync.is_err(),
            "sync before pairing completion must fail closed"
        );

        let pair_init = exec_e2ee(
            rust_runtime,
            &ws,
            "pair_initiate",
            json!({ "deviceName": "Rust Interop Device" }),
        )
        .await
        .map_err(|e| format!("pair_initiate via discovery auto-binding: {e}"))?;
        ensure!(
            pair_init["genesisHash"] == expected.genesis_hash
                && pair_init["memberId"] == expected.member_id
                && pair_init["account"] == cloud.account_id,
            "pair_initiate returned unexpected binding (genesis_match={}, member_match={}, account_match={})",
            pair_init["genesisHash"] == expected.genesis_hash,
            pair_init["memberId"] == expected.member_id,
            pair_init["account"] == cloud.account_id
        );
        let pairing_code = pair_init["pairingCode"]
            .as_str()
            .ok_or("pairingCode missing")?
            .to_string();
        let rust_device_id = pair_init["deviceId"]
            .as_str()
            .ok_or("rust deviceId missing")?
            .to_string();
        ensure!(
            rust_device_id != expected.ts_device_id,
            "rust and ts device IDs must differ"
        );

        let pre_approval_complete = exec_e2ee(
            rust_runtime,
            &ws,
            "pair_complete",
            json!({ "userIdHex": expected.user_id_hex }),
        )
        .await;
        ensure!(
            pre_approval_complete.is_err(),
            "pair_complete before TS approval must fail closed"
        );

        let ts_approved = ts_peer
            .call(
                "approve_pairing",
                json!({
                    "pairingCode": pairing_code,
                    "workspaceId": cloud.workspace_id,
                }),
            )
            .await?;
        let approved_outcomes = ts_approved["approval"]["workspaces"]
            .as_array()
            .ok_or("TS approve_pairing returned missing workspaces array")?;
        ensure!(
            approved_outcomes.len() == 1 && approved_outcomes[0]["outcome"] == "admitted",
            "TS approve_pairing did not admit workspace (count={}, outcome_admitted={})",
            approved_outcomes.len(),
            approved_outcomes
                .first()
                .is_some_and(|w| w["outcome"] == "admitted")
        );

        let completed = match exec_e2ee(
            rust_runtime,
            &ws,
            "pair_complete",
            json!({ "userIdHex": expected.user_id_hex }),
        )
        .await
        {
            Ok(val) => val,
            Err(err) => {
                let lookup_id = pair_init["lookupId"].as_str().unwrap_or("");
                let g = cloud.cloud_state.lock().await;
                let pairing_diag = g.account_pairings.get(lookup_id).map(|p| {
                    let first = p.approvals.last();
                    let first_invs = first
                        .and_then(|a| a.get("invitations"))
                        .and_then(Value::as_array);
                    let first_inv = first_invs.and_then(|arr| arr.first());
                    let preview_items = first_inv
                        .and_then(|i| i.get("mailboxPreview"))
                        .and_then(|m| m.get("items"))
                        .and_then(Value::as_array)
                        .map_or(0, Vec::len);
                    (
                        p.status == "approved",
                        p.approvals.len(),
                        first_invs.map_or(0, Vec::len),
                        first_inv
                            .and_then(|i| i.get("mailboxPreview"))
                            .is_some_and(|m| !m.is_null()),
                        preview_items,
                    )
                });
                let mailbox_len = g.mailbox.get(cloud.workspace_id).map_or(0, Vec::len);
                let (approved, approvals, invs, has_preview, preview_items) =
                    pairing_diag.unwrap_or((false, 0, 0, false, 0));
                return Err(format!(
                    "pair_complete after TS approval: {err} [pairing_found={}, approved={}, approvals={}, invs={}, has_preview={}, preview_items={}, mailbox_len={}]",
                    pairing_diag.is_some(),
                    approved,
                    approvals,
                    invs,
                    has_preview,
                    preview_items,
                    mailbox_len
                ));
            }
        };
        ensure!(
            completed["genesisHash"] == expected.genesis_hash
                && completed["memberId"] == expected.member_id
                && completed["epoch"] == 0
                && completed["state"]["phase"] == "unlocked"
                && completed["state"]["installedEpochs"] == json!([0])
                && completed["state"]["canSealWrites"] == true
                && completed["state"]["sealEpoch"] == 0
                && completed["state"]["awaitingKeys"] == false
                && completed["state"]["revoked"] == false
                && completed["state"]["pendingWipe"] == false,
            "unexpected pair_complete state (genesis_match={}, member_match={}, epoch={:?}, phase={:?}, installed_epochs={}, can_seal={:?}, seal_epoch={:?}, awaiting_keys={:?}, revoked={:?}, pending_wipe={:?})",
            completed["genesisHash"] == expected.genesis_hash,
            completed["memberId"] == expected.member_id,
            completed["epoch"].as_u64(),
            completed["state"]["phase"].as_str(),
            completed["state"]["installedEpochs"],
            completed["state"]["canSealWrites"].as_bool(),
            completed["state"]["sealEpoch"].as_u64(),
            completed["state"]["awaitingKeys"].as_bool(),
            completed["state"]["revoked"].as_bool(),
            completed["state"]["pendingWipe"].as_bool()
        );
        ensure!(
            rust_runtime.e2ee_engine().workspace_security_mode(&ws)
                == WorkspaceSecurityMode::Encrypted {
                    genesis_hash: expected.genesis_hash.to_string(),
                },
            "workspace security mode must be Encrypted after pairing"
        );

        let pre_sync_status = exec_e2ee(rust_runtime, &ws, "status", json!({}))
            .await
            .map_err(|e| format!("status after pair_complete: {e}"))?;
        ensure!(
            pre_sync_status["phase"] == "unlocked"
                && pre_sync_status["installedEpochs"] == json!([0])
                && pre_sync_status["canSealWrites"] == true
                && pre_sync_status["sealEpoch"] == 0
                && pre_sync_status["awaitingKeys"] == false
                && pre_sync_status["revoked"] == false
                && pre_sync_status["pendingWipe"] == false,
            "epoch 0 must be installed and usable immediately after pair_complete (phase={:?}, installed_epochs={}, can_seal={:?}, seal_epoch={:?}, awaiting_keys={:?}, revoked={:?}, pending_wipe={:?})",
            pre_sync_status["phase"].as_str(),
            pre_sync_status["installedEpochs"],
            pre_sync_status["canSealWrites"].as_bool(),
            pre_sync_status["sealEpoch"].as_u64(),
            pre_sync_status["awaitingKeys"].as_bool(),
            pre_sync_status["revoked"].as_bool(),
            pre_sync_status["pendingWipe"].as_bool()
        );

        // `sync_envelopes["installedEpochs"]` reports epochs newly installed during that sync.
        // Because `pair_complete` already installed epoch 0, re-syncing reports `[]` newly
        // installed while snapshot `state["installedEpochs"]` and `status` still hold `[0]`.
        let synced_envelopes = exec_e2ee(rust_runtime, &ws, "sync_envelopes", json!({}))
            .await
            .map_err(|e| format!("sync_envelopes after pair_complete: {e}"))?;
        ensure!(
            synced_envelopes["installedEpochs"] == json!([])
                && synced_envelopes["failedIds"] == json!([])
                && synced_envelopes["state"]["installedEpochs"] == json!([0])
                && synced_envelopes["state"]["canSealWrites"] == true
                && synced_envelopes["state"]["sealEpoch"] == 0
                && synced_envelopes["state"]["revoked"] == false,
            "unexpected sync_envelopes reply after pair_complete (newly_installed={}, failed_count={}, state_installed={}, can_seal={:?}, seal_epoch={:?}, revoked={:?})",
            synced_envelopes["installedEpochs"],
            synced_envelopes["failedIds"].as_array().map_or(0, Vec::len),
            synced_envelopes["state"]["installedEpochs"],
            synced_envelopes["state"]["canSealWrites"].as_bool(),
            synced_envelopes["state"]["sealEpoch"].as_u64(),
            synced_envelopes["state"]["revoked"].as_bool()
        );
        let post_sync_status = exec_e2ee(rust_runtime, &ws, "status", json!({}))
            .await
            .map_err(|e| format!("status after sync_envelopes: {e}"))?;
        ensure!(
            post_sync_status["phase"] == "unlocked"
                && post_sync_status["installedEpochs"] == json!([0])
                && post_sync_status["canSealWrites"] == true
                && post_sync_status["sealEpoch"] == 0
                && post_sync_status["revoked"] == false
                && post_sync_status["pendingWipe"] == false,
            "epoch 0 must remain installed and usable after sync_envelopes (phase={:?}, installed_epochs={}, can_seal={:?}, seal_epoch={:?})",
            post_sync_status["phase"].as_str(),
            post_sync_status["installedEpochs"],
            post_sync_status["canSealWrites"].as_bool(),
            post_sync_status["sealEpoch"].as_u64()
        );

        // 2. Ledger: both TS and Rust independently verify the same active devices & genesis.
        let rust_ledger = exec_e2ee(rust_runtime, &ws, "sync_ledger", json!({}))
            .await
            .map_err(|e| format!("rust sync_ledger: {e}"))?;
        ensure!(
            rust_ledger["genesisHash"] == expected.genesis_hash
                && rust_ledger["epoch"] == 0
                && rust_ledger["memberCount"] == 1
                && rust_ledger["deviceCount"] == 2
                && rust_ledger["rotationRequired"] == false
                && rust_ledger["state"]["installedEpochs"] == json!([0])
                && rust_ledger["state"]["revoked"] == false
                && rust_ledger["state"]["pendingWipe"] == false,
            "unexpected rust sync_ledger reply (genesis_match={}, epoch={:?}, members={:?}, devices={:?}, rotation_required={:?}, revoked={:?})",
            rust_ledger["genesisHash"] == expected.genesis_hash,
            rust_ledger["epoch"].as_u64(),
            rust_ledger["memberCount"].as_u64(),
            rust_ledger["deviceCount"].as_u64(),
            rust_ledger["rotationRequired"].as_bool(),
            rust_ledger["state"]["revoked"].as_bool()
        );
        let rust_devices_reply = exec_e2ee(rust_runtime, &ws, "list_devices", json!({}))
            .await
            .map_err(|e| format!("rust list_devices: {e}"))?;
        ensure!(
            rust_devices_reply["state"]["revoked"] == false
                && rust_devices_reply["state"]["pendingWipe"] == false
                && rust_devices_reply["state"]["installedEpochs"] == json!([0]),
            "unexpected list_devices state (revoked={:?}, pending_wipe={:?}, installed_epochs={})",
            rust_devices_reply["state"]["revoked"].as_bool(),
            rust_devices_reply["state"]["pendingWipe"].as_bool(),
            rust_devices_reply["state"]["installedEpochs"]
        );
        let rust_devices = rust_devices_reply["devices"]
            .as_array()
            .ok_or("rust devices array missing")?;
        ensure!(
            rust_devices.len() == 2,
            "expected 2 active devices in Rust ledger, got {}",
            rust_devices.len()
        );
        let has_ts_device = rust_devices.iter().any(|d| {
            d["deviceId"] == expected.ts_device_id && d["membershipId"] == expected.member_id
        });
        let has_rust_device = rust_devices
            .iter()
            .any(|d| d["deviceId"] == rust_device_id && d["membershipId"] == expected.member_id);
        ensure!(
            has_ts_device && has_rust_device,
            "Rust list_devices missing expected active devices (device_count={}, has_ts_device={}, has_rust_device={})",
            rust_devices.len(),
            has_ts_device,
            has_rust_device
        );

        let ts_ledger = ts_peer
            .call(
                "verify_ledger",
                json!({
                    "workspaceId": cloud.workspace_id,
                    "expectedRustDeviceId": rust_device_id,
                }),
            )
            .await?;
        let ts_active_count = ts_ledger["activeDeviceIds"].as_array().map_or(0, Vec::len);
        ensure!(
            ts_ledger["recordCount"].as_u64().unwrap_or(0) >= 2 && ts_active_count == 2,
            "TS verified ledger must include genesis + admission records (record_count={:?}, active_device_count={})",
            ts_ledger["recordCount"].as_u64(),
            ts_active_count
        );

        // 3. Encrypted content: TS publishes an encrypted Meta + LoroDoc session via loopback
        // Durable Streams; Rust syncs over encrypted remote and decrypts the peer's document.
        let session_id = "e2ee-interop-1";
        let session_title = "TS-to-Rust Encrypted Interop Session";
        let secret_message = "encrypted-hello-from-ts-peer";
        let _published = ts_peer
            .call(
                "publish_doc",
                json!({
                    "workspaceId": cloud.workspace_id,
                    "sessionId": session_id,
                    "title": session_title,
                    "messageText": secret_message,
                }),
            )
            .await?;

        rust_runtime
            .set_active(Some(ws.clone()))
            .await
            .map_err(|e| format!("set active workspace on rust runtime: {e}"))?;

        let sync_report_1 = rust_runtime
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .map_err(|e| format!("rust encrypted workspace meta sync: {e}"))?;
        let ClientReply::Json {
            data: sync_json_1, ..
        } = sync_report_1
        else {
            return Err("expected json reply from workspace sync".to_string());
        };
        ensure!(
            sync_json_1["workspaceId"] == cloud.workspace_id && sync_json_1["blockedRooms"] == 0,
            "unexpected meta sync reply: {sync_json_1}"
        );

        let catalog_reply = rust_runtime
            .execute(ClientCommand::Workspace {
                action: "list_catalog".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .map_err(|e| format!("list_catalog from decrypted meta flock: {e}"))?;
        let ClientReply::Json { data: catalog, .. } = catalog_reply else {
            return Err("expected json reply from list_catalog".to_string());
        };
        let sessions = catalog["sessions"]
            .as_array()
            .ok_or("catalog sessions missing")?;
        ensure!(
            sessions
                .iter()
                .any(|s| s["sessionId"] == session_id && s["title"] == session_title),
            "Rust must decrypt TS-authored session metadata in Meta Flock: {catalog}"
        );

        // Open the doc room and sync again so remote encrypted LoroDoc updates pull into LoroEngineHub.
        let doc_id = format!("session-{session_id}");
        let mut updates_rx = rust_runtime
            .doc_bridge()
            .subscribe_updates(&doc_id)
            .await
            .map_err(|e| format!("subscribe updates on session doc: {e}"))?;
        drop(
            rust_runtime
                .doc_bridge()
                .open_doc(&doc_id)
                .await
                .map_err(|e| format!("open encrypted session doc: {e}"))?,
        );

        let sync_report_2 = rust_runtime
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .map_err(|e| format!("rust encrypted workspace doc sync: {e}"))?;
        let ClientReply::Json {
            data: sync_json_2, ..
        } = sync_report_2
        else {
            return Err("expected json reply from workspace doc sync".to_string());
        };
        ensure!(
            sync_json_2["blockedRooms"] == 0,
            "doc sync left blockedRooms: {sync_json_2}"
        );
        ensure!(
            sync_json_2["pulledFrames"].as_u64().unwrap_or(0) >= 1 || updates_rx.try_recv().is_ok(),
            "Rust encrypted sync must pull peer encrypted frames: {sync_json_2}"
        );

        let decrypted_snapshot = rust_runtime
            .doc_bridge()
            .open_doc(&doc_id)
            .await
            .map_err(|e| format!("read decrypted session doc bytes via doc_bridge: {e}"))?;
        ensure!(
            !decrypted_snapshot.is_empty(),
            "decrypted doc snapshot via doc_bridge must be non-empty"
        );

        let doc_fields = hub
            .read_session_doc_snapshot_fields(&ws, session_id)
            .map_err(|e| format!("decode decrypted LoroDoc snapshot: {e}"))?
            .ok_or("session doc snapshot must exist")?;
        let matching_turns: Vec<&Value> = doc_fields
            .history
            .iter()
            .filter(|entry| entry.get("id").and_then(Value::as_str) == Some("u_ts_1"))
            .collect();
        ensure!(
            matching_turns.len() == 1,
            "expected exactly 1 decrypted history record with id == 'u_ts_1', found {} (history_len={})",
            matching_turns.len(),
            doc_fields.history.len()
        );
        let turn = matching_turns[0];
        let role = turn.get("role").and_then(Value::as_str);
        ensure!(
            role == Some("user"),
            "decrypted record 'u_ts_1' role mismatch: expected 'user', got {role:?}"
        );
        let items = turn
            .get("items")
            .and_then(Value::as_array)
            .ok_or("decrypted record 'u_ts_1' missing 'items' array")?;
        ensure!(
            !items.is_empty(),
            "decrypted record 'u_ts_1' has empty 'items' array"
        );
        let has_matching_text = items.iter().any(|item| {
            item.get("type").and_then(Value::as_str) == Some("text")
                && item.get("text").and_then(Value::as_str) == Some(secret_message)
        });
        ensure!(
            has_matching_text,
            "decrypted record 'u_ts_1' missing item with type == 'text' and expected text (items_len={}, has_type_text={})",
            items.len(),
            items
                .iter()
                .any(|item| item.get("type").and_then(Value::as_str) == Some("text"))
        );

        // 4. Bidirectional encrypted write-back: Rust creates a session & message via
        // production ClientCommand APIs and pushes over encrypted Streams; TS pulls and decrypts.
        let rust_session_id = "e2ee-rust-writeback-1";
        let rust_title = "Rust-to-TS Encrypted Writeback Session";
        let rust_turn_id = "u_rs_1";
        let rust_marker = "encrypted-hello-from-rust-peer";

        let streams_base_url = cloud
            .cloud_state
            .lock()
            .await
            .streams_base_url
            .clone()
            .ok_or("streams_base_url missing before writeback")?;
        let meta_stream_id = format!("{}:meta", cloud.workspace_id);
        let doc_stream_id = format!("{}:s:{rust_session_id}", cloud.workspace_id);
        let meta_stream_path = format!("/ds/{}/{meta_stream_id}", cloud.bucket_id);
        let doc_stream_path = format!("/ds/{}/{doc_stream_id}", cloud.bucket_id);

        let meta_before =
            read_stream_snapshot(&streams_base_url, cloud.bucket_id, &meta_stream_id, "-1")
                .await
                .map_err(|e| format!("read meta stream before rust writeback: {e}"))?;
        ensure!(
            meta_before.status == 200 && !meta_before.next_offset.is_empty(),
            "meta stream must exist before rust writeback (status={}, has_offset={})",
            meta_before.status,
            !meta_before.next_offset.is_empty()
        );
        let doc_before =
            read_stream_snapshot(&streams_base_url, cloud.bucket_id, &doc_stream_id, "-1")
                .await
                .map_err(|e| format!("read doc stream before rust writeback: {e}"))?;
        ensure!(
            doc_before.status == 404,
            "writeback doc stream must not exist before rust create (status={})",
            doc_before.status
        );
        let stream_gateway = Arc::clone(&cloud.cloud_state.lock().await.stream_gateway);
        let gateway_write_cursor = stream_gateway.lock().events.len();

        rust_runtime
            .execute(ClientCommand::Session {
                action: "create".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId(rust_session_id.to_string())),
                turn_id: None,
                payload: json!({ "title": rust_title }),
            })
            .await
            .map_err(|e| format!("rust create session for writeback: {e}"))?;

        rust_runtime
            .execute(ClientCommand::Session {
                action: "send_message".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId(rust_session_id.to_string())),
                turn_id: Some(TurnId(rust_turn_id.to_string())),
                payload: json!({ "prompt": rust_marker }),
            })
            .await
            .map_err(|e| format!("rust send_message for writeback: {e}"))?;

        let writeback_sync = rust_runtime
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .map_err(|e| format!("rust sync writeback to encrypted streams: {e}"))?;
        let ClientReply::Json {
            data: writeback_sync_json,
            ..
        } = writeback_sync
        else {
            return Err("expected json reply from writeback workspace sync".to_string());
        };
        let sync_blocked = writeback_sync_json["blockedRooms"]
            .as_u64()
            .unwrap_or(u64::MAX);
        let sync_pushed = writeback_sync_json["pushedFrames"].as_u64().unwrap_or(0);
        ensure!(
            sync_blocked == 0,
            "writeback sync left blockedRooms={sync_blocked} (sync_pushed={sync_pushed})"
        );

        // Background live push (`loro-repo-engine` `wake_namespace`) may already drain
        // encrypted outbox frames during `Session::create` / `send_message`, so explicit
        // `Workspace::sync` can observe `pushedFrames=0`. Verify actual encrypted stream writes
        // and non-empty ciphertext increments on the loopback cloud gateway BEFORE TS pulls.
        let (
            rust_meta_appends,
            rust_meta_bytes,
            rust_doc_appends,
            rust_doc_bytes,
            non_rust_writes,
            ts_read_cursor,
        ) = {
            let gw = stream_gateway.lock();
            let events = &gw.events[gateway_write_cursor..];
            let (rust_meta_appends, rust_meta_bytes) =
                summarize_stream_appends(events, &meta_stream_path);
            let (rust_doc_appends, rust_doc_bytes) =
                summarize_stream_appends(events, &doc_stream_path);
            let non_rust_writes = events
                .iter()
                .filter(|e| (e.method == "POST" || e.method == "PUT") && e.cred_role != "rust")
                .count();
            (
                rust_meta_appends,
                rust_meta_bytes,
                rust_doc_appends,
                rust_doc_bytes,
                non_rust_writes,
                gw.events.len(),
            )
        };
        ensure!(
            rust_meta_appends >= 1 && rust_doc_appends >= 1 && non_rust_writes == 0,
            "writeback must upload encrypted frames to both meta and doc streams with rust credential (sync_pushed={sync_pushed}, blocked_rooms={sync_blocked}, rust_meta_appends={rust_meta_appends}, rust_meta_bytes={rust_meta_bytes}, rust_doc_appends={rust_doc_appends}, rust_doc_bytes={rust_doc_bytes}, non_rust_writes={non_rust_writes})"
        );

        let meta_after = read_stream_snapshot(
            &streams_base_url,
            cloud.bucket_id,
            &meta_stream_id,
            &meta_before.next_offset,
        )
        .await
        .map_err(|e| format!("read meta stream increment after rust writeback: {e}"))?;
        ensure!(
            meta_after.status == 200
                && meta_after.next_offset != meta_before.next_offset
                && !meta_after.body.is_empty(),
            "meta stream must record non-empty increment after rust writeback (status={}, offset_advanced={}, delta_bytes={})",
            meta_after.status,
            meta_after.next_offset != meta_before.next_offset,
            meta_after.body.len()
        );
        ensure!(
            !contains_subslice(&meta_after.body, rust_title.as_bytes()),
            "meta stream increment must contain ciphertext, not plaintext title"
        );

        let doc_after =
            read_stream_snapshot(&streams_base_url, cloud.bucket_id, &doc_stream_id, "-1")
                .await
                .map_err(|e| format!("read doc stream after rust writeback: {e}"))?;
        ensure!(
            doc_after.status == 200
                && !doc_after.next_offset.is_empty()
                && !doc_after.body.is_empty(),
            "writeback doc stream must exist with encrypted payload after rust writeback (status={}, has_offset={}, bytes={})",
            doc_after.status,
            !doc_after.next_offset.is_empty(),
            doc_after.body.len()
        );
        ensure!(
            !contains_subslice(&doc_after.body, rust_marker.as_bytes())
                && !contains_subslice(&doc_after.body, rust_turn_id.as_bytes()),
            "writeback doc stream must contain ciphertext, not plaintext turn/prompt"
        );

        let ts_verified_writeback = ts_peer
            .call(
                "verify_rust_writeback",
                json!({
                    "workspaceId": cloud.workspace_id,
                    "sessionId": rust_session_id,
                    "expectedTitle": rust_title,
                    "expectedTurnId": rust_turn_id,
                    "expectedPrompt": rust_marker,
                }),
            )
            .await?;
        ensure!(
            ts_verified_writeback["verified"] == true
                && ts_verified_writeback["roomId"] == format!("session-{rust_session_id}")
                && ts_verified_writeback["metaBlockedRooms"] == 0
                && ts_verified_writeback["title"] == rust_title
                && ts_verified_writeback["mqCount"] == 1
                && ts_verified_writeback["matchedTurn"]["turnId"] == rust_turn_id
                && ts_verified_writeback["matchedTurn"]["prompt"] == rust_marker,
            "TS verify_rust_writeback returned unexpected result (verified={:?}, meta_blocked={:?}, meta_pulled={:?}, title_match={}, mq_count={:?})",
            ts_verified_writeback["verified"].as_bool(),
            ts_verified_writeback["metaBlockedRooms"].as_u64(),
            ts_verified_writeback["metaPulledFrames"].as_u64(),
            ts_verified_writeback["title"] == rust_title,
            ts_verified_writeback["mqCount"].as_u64()
        );
        let doc_bootstrap_path = format!("{doc_stream_path}/bootstrap");
        let ts_doc_reads = {
            let gw = stream_gateway.lock();
            gw.events[ts_read_cursor..]
                .iter()
                .filter(|e| {
                    e.cred_role == "ts"
                        && e.method == "GET"
                        && (e.path == doc_stream_path || e.path == doc_bootstrap_path)
                        && e.status == 200
                })
                .count()
        };
        ensure!(
            ts_doc_reads >= 1,
            "TS must pull encrypted writeback session doc stream via independent TS credential (ts_doc_reads={ts_doc_reads})"
        );

        // Verify loopback content token calls used real distinct per-device credentials.
        let token_calls = cloud.cloud_state.lock().await.content_token_calls.clone();
        let unique_creds: BTreeSet<String> = token_calls.into_iter().map(|(_, c)| c).collect();
        ensure!(
            unique_creds.len() >= 2,
            "TS and Rust devices must mint encrypted content tokens with distinct device credentials"
        );

        // 5. Personal device revocation (TS revokes Rust): verify TS rotation and Rust fail-closed refusal.
        Box::pin(verify_ts_revokes_rust_device(
            ts_peer,
            rust_runtime,
            cloud,
            expected,
            &rust_device_id,
            rust_session_id,
        ))
        .await?;

        Ok(())
    }

    async fn verify_ts_revokes_rust_device(
        ts_peer: &mut TsPeerClient,
        rust_runtime: &Arc<LodyClientRuntime>,
        cloud: &InteropCloudContext<'_>,
        expected: &InteropExpectedIdentity<'_>,
        rust_device_id: &str,
        rust_session_id: &str,
    ) -> Result<(), String> {
        let ws = WorkspaceId(cloud.workspace_id.to_string());
        let pre_status = exec_e2ee(rust_runtime, &ws, "status", json!({}))
            .await
            .map_err(|e| format!("status before TS revocation: {e}"))?;
        ensure!(
            pre_status["phase"] == "unlocked"
                && pre_status["revoked"] == false
                && pre_status["pendingWipe"] == false
                && pre_status["canSealWrites"] == true
                && pre_status["sealEpoch"] == 0
                && pre_status["installedEpochs"] == json!([0]),
            "unexpected pre-revocation Rust status: {pre_status}"
        );
        let (pre_ledger_len, (pre_rust_token_attempts, pre_unknown_token_attempts)) = {
            let g = cloud.cloud_state.lock().await;
            let len = g
                .workspaces
                .get(cloud.workspace_id)
                .map_or(0, |w| w.records.len());
            (len, g.count_token_attempts(cloud.workspace_id))
        };
        ensure!(
            pre_ledger_len >= 2,
            "expected at least 2 ledger records before revocation, got {pre_ledger_len}"
        );
        ensure!(
            pre_rust_token_attempts >= 1 && pre_unknown_token_attempts == 0,
            "expected >=1 attributed Rust token attempt and 0 unattributed attempts before revocation (rust={pre_rust_token_attempts}, unknown={pre_unknown_token_attempts})"
        );

        let revoke_reply = ts_peer
            .call(
                "revoke_device",
                json!({
                    "workspaceId": cloud.workspace_id,
                    "targetDeviceId": rust_device_id,
                }),
            )
            .await?;
        let before_records = revoke_reply["beforeRecordCount"].as_u64().unwrap_or(0);
        let after_records = revoke_reply["afterRecordCount"].as_u64().unwrap_or(0);
        ensure!(
            revoke_reply["beforeEpoch"] == 0
                && revoke_reply["afterEpoch"] == 1
                && after_records > before_records
                && revoke_reply["afterDeviceIds"] == json!([expected.ts_device_id]),
            "TS revoke_device must advance epoch 0->1 and leave only TS device active: {revoke_reply}"
        );
        let post_revoke_ledger_len = {
            let g = cloud.cloud_state.lock().await;
            g.workspaces
                .get(cloud.workspace_id)
                .map_or(0, |w| w.records.len())
        };
        ensure!(
            post_revoke_ledger_len > pre_ledger_len,
            "loopback ledger must advance after TS revocation (before={pre_ledger_len}, after={post_revoke_ledger_len})"
        );

        // Simulated cloud only validates client-side revocation here (it does not invalidate
        // server-side credentials), so refusals below verify Rust client ledger replay & wipe.
        let sync_ledger_err = match exec_e2ee(rust_runtime, &ws, "sync_ledger", json!({})).await {
            Ok(unexpected) => {
                return Err(format!(
                    "revoked Rust sync_ledger must fail closed, got Ok({unexpected})"
                ));
            }
            Err(err) => err,
        };
        let expected_pending_wipe = format!("{E2EE_REASON_PENDING_WIPE}device_revoked");
        let expected_revoked = format!("{E2EE_REASON_REVOKED}device_revoked");
        ensure!(
            sync_ledger_err.kind == PortErrorKind::Forbidden
                && sync_ledger_err.message == expected_pending_wipe,
            "revoked Rust sync_ledger must fail with Forbidden('{expected_pending_wipe}'), got {:?}: {}",
            sync_ledger_err.kind,
            sync_ledger_err.message
        );

        let post_status = exec_e2ee(rust_runtime, &ws, "status", json!({}))
            .await
            .map_err(|e| format!("status after TS revocation: {e}"))?;
        let revoked_or_pending_wipe = (post_status["phase"] == "revoked"
            && post_status["pendingWipe"] == false)
            || (post_status["phase"] == "pending_wipe" && post_status["pendingWipe"] == true);
        ensure!(
            revoked_or_pending_wipe
                && post_status["revoked"] == true
                && post_status["wipeReason"] == "device_revoked"
                && post_status["canSealWrites"] == false
                && post_status["sealingHeld"] == true
                && post_status["receivingHeld"] == true
                && post_status["sealEpoch"].is_null()
                && post_status["installedEpochs"] == json!([]),
            "unexpected Rust status after revocation sync_ledger: {post_status}"
        );

        let (mid_rust_token_attempts, mid_unknown_token_attempts) = cloud
            .cloud_state
            .lock()
            .await
            .count_token_attempts(cloud.workspace_id);
        ensure!(
            mid_rust_token_attempts == pre_rust_token_attempts && mid_unknown_token_attempts == 0,
            "revocation sync_ledger/status stage must not trigger Rust or unattributed content token attempts (before={pre_rust_token_attempts}, mid={mid_rust_token_attempts}, unknown={mid_unknown_token_attempts})"
        );

        // Reuse previously succeeding Session.send_message & Workspace.sync paths and assert
        // exact revocation refusal codes rather than generic network/transport errors.
        let revoked_send_err = match rust_runtime
            .execute(ClientCommand::Session {
                action: "send_message".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId(rust_session_id.to_string())),
                turn_id: Some(TurnId("u_rs_revoked_after_1".to_string())),
                payload: json!({ "prompt": "encrypted-msg-after-revocation-must-fail" }),
            })
            .await
        {
            Ok(unexpected) => {
                return Err(format!(
                    "revoked Rust Session.send_message must fail closed, got {unexpected:?}"
                ));
            }
            Err(err) => err,
        };
        ensure!(
            revoked_send_err.kind == PortErrorKind::Forbidden
                && (revoked_send_err.message == expected_revoked
                    || revoked_send_err.message == expected_pending_wipe),
            "revoked Rust Session.send_message must fail with Forbidden revocation reason, got {:?}: {}",
            revoked_send_err.kind,
            revoked_send_err.message
        );

        let revoked_sync_err = match rust_runtime
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws),
                payload: json!({}),
            })
            .await
        {
            Ok(unexpected) => {
                return Err(format!(
                    "revoked Rust Workspace.sync must fail closed, got {unexpected:?}"
                ));
            }
            Err(err) => err,
        };
        ensure!(
            revoked_sync_err.kind == PortErrorKind::Forbidden
                && (revoked_sync_err.message == expected_revoked
                    || revoked_sync_err.message == expected_pending_wipe),
            "revoked Rust Workspace.sync must fail with Forbidden revocation reason, got {:?}: {}",
            revoked_sync_err.kind,
            revoked_sync_err.message
        );

        let (post_rust_token_attempts, post_unknown_token_attempts) = cloud
            .cloud_state
            .lock()
            .await
            .count_token_attempts(cloud.workspace_id);
        ensure!(
            post_rust_token_attempts == pre_rust_token_attempts && post_unknown_token_attempts == 0,
            "revoked Rust device must not attempt content token requests after revocation refusal (before={pre_rust_token_attempts}, after={post_rust_token_attempts}, unknown={post_unknown_token_attempts})"
        );

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "opt-in: run via node apps/cli-rs/bins/lody-app-server/tests/fixtures/ts_e2ee_interop.mjs --ts-dir <path-to-3878436b5>"]
    async fn ts_and_rust_personal_devices_pair_verify_ledger_and_read_encrypted_doc_via_loopback_cloud()
     {
        let rust_repo_root = repo_root_from_manifest();
        let ts_worktree = verify_prepared_ts_worktree(&rust_repo_root)
            .expect("verify prepared 3878436b5 TS baseline worktree");

        let ts_root = tempfile::tempdir().expect("ts temp dir");
        let rust_root = tempfile::tempdir().expect("rust temp dir");
        let rust_data_dir = rust_root.path().join("rust-data");
        std::fs::create_dir_all(&rust_data_dir).expect("create rust data dir");

        let bearer_token = "bearer-ts-rust-interop-1".to_string();
        let account_id = "testacc01".to_string();
        let workspace_id = "ws-interop-e2ee-1".to_string();
        let bucket_id = "bkt-interop-1".to_string();

        let cloud_state = Arc::new(AsyncMutex::new(LoopbackCloudState::new(
            bearer_token.clone(),
            account_id.clone(),
            bucket_id.clone(),
        )));

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback convex");
        let addr = listener.local_addr().expect("convex addr");
        let origin = format!("http://{addr}");

        let srv_state = Arc::clone(&cloud_state);
        let server_guard = AbortOnDrop(Some(tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let srv_state = Arc::clone(&srv_state);
                tokio::spawn(async move {
                    let Some((headers, body)) = read_http_request(&mut stream).await else {
                        return;
                    };
                    let envelope = handle_convex_rpc(&srv_state, headers, body).await;
                    let resp_body =
                        serde_json::to_string(&envelope).expect("serialize convex reply");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        })));

        let mut ts_peer = TsPeerClient::spawn(&ts_worktree, &rust_repo_root, ts_root.path())
            .expect("spawn TS peer client against prepared 3878436b5 worktree");

        let dirs = InteropDirs {
            ts_worktree: &ts_worktree,
            rust_repo_root: &rust_repo_root,
            ts_root_dir: ts_root.path(),
            rust_data_dir: &rust_data_dir,
        };
        let cloud = InteropCloudContext {
            cloud_state: &cloud_state,
            origin: &origin,
            bearer_token: &bearer_token,
            account_id: &account_id,
            workspace_id: &workspace_id,
            bucket_id: &bucket_id,
        };
        let result = Box::pin(run_interop_protocol(&mut ts_peer, &dirs, &cloud)).await;

        let teardown = ts_peer.shutdown_or_kill(result.is_ok()).await;
        drop(server_guard);

        match (result, teardown) {
            (Ok(()), Ok(())) => {}
            (Err(err), Ok(())) => panic!("{err}"),
            (Ok(()), Err(t_err)) => panic!("interop passed but TS peer teardown failed: {t_err}"),
            (Err(err), Err(t_err)) => {
                panic!("{err} (additionally TS peer teardown reported: {t_err})")
            }
        }
    }
}
