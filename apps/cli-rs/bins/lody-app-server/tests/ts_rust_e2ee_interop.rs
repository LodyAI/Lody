#![allow(clippy::too_many_lines)]

#[cfg(feature = "connected")]
mod connected_interop {
    use async_trait::async_trait;
    use lody_backend::{ConvexControlBackend, ConvexE2eeBackend, DeviceCredentialResolver};
    use lody_client::{
        BlindE2eeBackendFactory, ClientCommand, ClientE2eeEngine, ClientHostBridge, ClientReply,
        ClientStartConfig, KekCustodyPort, LodyClientRuntime, LoroE2eeRuntimeEngine,
    };
    use lody_core::{
        BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId, ServerProfile,
        WellKnownDiscoveryDoc,
    };
    use lody_engine::LoroEngineHub;
    use lody_ports::{
        CapabilitySet, ClockPort, MachineId, PlatformCapability, PortResult, VirtualClock,
        WorkspaceDataPlanePort, WorkspaceId, WorkspaceSecurityMode,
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
        bucket_id: String,
        workspaces: BTreeMap<String, LoopbackWorkspace>,
        account_pairings: HashMap<String, LoopbackPairing>,
        mailbox: BTreeMap<String, Vec<LoopbackEnvelope>>,
        staged_groups: HashMap<String, Value>,
        content_token_calls: Vec<(String, String)>,
    }

    impl LoopbackCloudState {
        fn new(expected_bearer: String, account_id: String, bucket_id: String) -> Self {
            Self {
                expected_bearer,
                account_id,
                now_ms: 1_760_000_000_000,
                streams_base_url: None,
                bucket_id,
                workspaces: BTreeMap::new(),
                account_pairings: HashMap::new(),
                mailbox: BTreeMap::new(),
                staged_groups: HashMap::new(),
                content_token_calls: Vec::new(),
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
        if rec_hash != req_id {
            return Err(err_envelope("INVALID_INPUT", "requestId mismatch"));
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
                if !cred_hash.is_empty() {
                    valid_cred_hashes.insert(cred_hash);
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
                        ws.pending_pair_cred_hashes
                            .push(hex::encode(row.credential_hash));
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
                let genesis = args.get("genesis").and_then(Value::as_str).unwrap_or("");
                let epoch = args.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
                let recipient = args.get("recipient").and_then(Value::as_str).unwrap_or("");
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
                    "{}:{}:{}:{}",
                    ws_id,
                    group.get("genesis").and_then(Value::as_str).unwrap_or(""),
                    group.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                    group
                        .get("commitment")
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
                    "{}:{}:{}:{}",
                    ws_id,
                    key_obj.get("genesis").and_then(Value::as_str).unwrap_or(""),
                    key_obj.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                    key_obj
                        .get("commitment")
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
                    "{}:{}:{}:{}",
                    ws_id,
                    key_obj.get("genesis").and_then(Value::as_str).unwrap_or(""),
                    key_obj.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                    key_obj
                        .get("commitment")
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
                if !g.check_cred(&ws_id, Some(&cred)) {
                    return err_envelope("e2ee_invalid_credential", "bad content token credential");
                }
                let Some(gateway) = g.streams_base_url.clone() else {
                    return err_envelope(
                        "e2ee_content_configuration",
                        "streams gateway not configured yet",
                    );
                };
                g.content_token_calls.push((ws_id.clone(), cred));
                let idx = g.content_token_calls.len();
                let bucket_id = g.bucket_id.clone();
                let expires_in = 300u64;
                let expires_at = g.now_ms + expires_in * 1_000;
                ok_envelope(json!({
                    "token": format!("interop-stream-tok-{idx}"),
                    "bucketId": bucket_id,
                    "gatewayBaseUrl": gateway,
                    "expiresIn": expires_in,
                    "expiresAt": expires_at,
                }))
            }
            other => err_envelope("NOT_FOUND", &format!("unhandled loopback path: {other}")),
        }
    }

    struct TsPeerClient {
        child: Child,
        stdin: ChildStdin,
        stdout: BufReader<ChildStdout>,
        next_id: u64,
    }

    impl TsPeerClient {
        fn spawn(repo_root: &Path, ts_dir: &Path) -> Self {
            let ts_home = ts_dir.join("home");
            std::fs::create_dir_all(&ts_home).expect("create ts home");
            let hook_script = repo_root.join("apps/electron/scripts/node-test-ts-resolve.mjs");
            let peer_script =
                repo_root.join("apps/cli-rs/bins/lody-app-server/tests/fixtures/ts_e2ee_peer.mts");
            let node_bin =
                std::env::var("LODY_TEST_NODE_BIN").unwrap_or_else(|_| "node".to_string());

            let mut cmd = Command::new(node_bin);
            cmd.arg("--disable-warning=MODULE_TYPELESS_PACKAGE_JSON")
                .arg("--experimental-strip-types")
                .arg("--import")
                .arg(&hook_script)
                .arg(&peer_script)
                .current_dir(repo_root)
                .env("HOME", &ts_home)
                .env("USERPROFILE", &ts_home)
                .env("XDG_DATA_HOME", ts_dir.join("xdg-data"))
                .env("XDG_CONFIG_HOME", ts_dir.join("xdg-config"))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit());

            let mut child = cmd.spawn().expect("spawn node ts_e2ee_peer.mts");
            let stdin = child.stdin.take().expect("ts peer stdin");
            let stdout = BufReader::new(child.stdout.take().expect("ts peer stdout"));
            Self {
                child,
                stdin,
                stdout,
                next_id: 1,
            }
        }

        async fn call(&mut self, op: &str, params: Value) -> Value {
            let id = self.next_id;
            self.next_id += 1;
            let req = json!({
                "id": id,
                "op": op,
                "params": params,
            });
            let mut line = serde_json::to_string(&req).expect("serialize ts peer request");
            line.push('\n');
            self.stdin
                .write_all(line.as_bytes())
                .await
                .expect("write ts peer stdin");
            self.stdin.flush().await.expect("flush ts peer stdin");

            let mut resp_line = String::new();
            let n = self
                .stdout
                .read_line(&mut resp_line)
                .await
                .expect("read ts peer stdout");
            assert!(n > 0, "ts peer exited unexpectedly during op '{op}'");
            let reply: Value =
                serde_json::from_str(resp_line.trim()).expect("parse ts peer json reply");
            assert_eq!(
                reply.get("id").and_then(Value::as_u64),
                Some(id),
                "ts peer response id mismatch"
            );
            assert_eq!(
                reply.get("ok").and_then(Value::as_bool),
                Some(true),
                "ts peer op '{op}' failed: {}",
                reply
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown error")
            );
            reply.get("result").cloned().unwrap_or(Value::Null)
        }

        async fn shutdown(mut self) {
            let _res = self.call("shutdown", json!({})).await;
            let _wait = self.child.wait().await;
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
            .join("../../..")
            .canonicalize()
            .expect("resolve repository root")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ts_and_rust_personal_devices_pair_verify_ledger_and_read_encrypted_doc_via_loopback_cloud()
     {
        let repo_root = repo_root_from_manifest();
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
        let server_task = tokio::spawn(async move {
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
        });

        let mut ts_peer = TsPeerClient::spawn(&repo_root, ts_root.path());
        let ts_init = ts_peer
            .call(
                "init",
                json!({
                    "tempDir": ts_root.path().to_string_lossy(),
                    "convexOrigin": origin.clone(),
                    "bearerToken": bearer_token.clone(),
                    "accountId": account_id.clone(),
                    "workspaceId": workspace_id.clone(),
                    "workspaceName": "TS-Rust E2EE Interop",
                    "bucketId": bucket_id.clone(),
                }),
            )
            .await;

        let genesis_hash = ts_init["genesisHash"]
            .as_str()
            .expect("ts genesisHash")
            .to_string();
        let expected_member_id = ts_init["memberId"]
            .as_str()
            .expect("ts memberId")
            .to_string();
        let user_id_hex = ts_init["userIdHex"]
            .as_str()
            .expect("ts userIdHex")
            .to_string();
        let ts_device_id = ts_init["tsDeviceId"]
            .as_str()
            .expect("ts deviceId")
            .to_string();
        let streams_base_url = ts_init["streamsBaseUrl"]
            .as_str()
            .expect("streamsBaseUrl")
            .to_string();

        cloud_state.lock().await.streams_base_url = Some(streams_base_url);

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = ServerProfile {
            server_id: ServerId("test-ts-rust-interop".to_string()),
            server_origin: origin.clone(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "test-ts-rust-interop".to_string(),
                control_api_url: origin.clone(),
                auth_issuer_url: origin,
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

        let hub =
            LoroEngineHub::open_dir(&rust_data_dir, MachineId("m-rust-interop-1".to_string()))
                .expect("open rust LoroEngineHub");
        let repo_client = hub.engine().connect_in_process(ClientOptions::default());
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(TestHostBridge {
            token: bearer_token.clone(),
            kek: TestKekPort::default(),
        });
        let e2ee_store: Arc<dyn E2eeStore> = Arc::new(
            SqliteE2eeStore::open(&rust_data_dir.join("e2ee.sqlite3"))
                .expect("open rust e2ee store"),
        );
        let control_backend: Arc<dyn LodyControlBackend> = Arc::new(
            ConvexControlBackend::from_profile(
                profile.clone(),
                Some(bearer_token.clone()),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            )
            .expect("rust ConvexControlBackend"),
        );

        let engine: Arc<LoroE2eeRuntimeEngine> = Arc::new_cyclic(|weak_engine| {
            let resolver: Arc<dyn DeviceCredentialResolver> =
                Arc::new(RuntimeDeviceCredentialResolver {
                    engine: std::sync::Weak::clone(weak_engine),
                });
            let factory_profile = profile.clone();
            let factory_bearer = Some(bearer_token.clone());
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
                base_data_dir: rust_data_dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start rust LodyClientRuntime");

        let ws = WorkspaceId(workspace_id.clone());

        // 1. Pairing: Rust discovers workspace, initiates pairing without manual genesis/memberId,
        // TS approves via official @lody/e2ee-client workflow, and Rust completes pairing.
        let discovered = exec_e2ee(&rust_runtime, &ws, "pair_discover_workspaces", json!({}))
            .await
            .expect("pair_discover_workspaces");
        assert_eq!(discovered["conflicts"], json!([]));
        let discovered_list = discovered["workspaces"]
            .as_array()
            .expect("workspaces array");
        assert_eq!(discovered_list.len(), 1);
        assert_eq!(discovered_list[0]["workspaceId"], workspace_id);
        assert_eq!(discovered_list[0]["genesisHash"], genesis_hash);
        assert_eq!(discovered_list[0]["membershipId"], expected_member_id);
        assert_eq!(discovered_list[0]["trusted"], false);
        assert_eq!(discovered_list[0]["admitted"], false);
        assert_eq!(discovered_list[0]["readable"], false);

        assert_eq!(
            rust_runtime.e2ee_engine().workspace_security_mode(&ws),
            WorkspaceSecurityMode::Unknown
        );
        rust_runtime
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect_err("sync before pairing completion must fail closed");

        let pair_init = exec_e2ee(
            &rust_runtime,
            &ws,
            "pair_initiate",
            json!({ "deviceName": "Rust Interop Device" }),
        )
        .await
        .expect("pair_initiate via discovery auto-binding");
        assert_eq!(pair_init["genesisHash"], genesis_hash);
        assert_eq!(pair_init["memberId"], expected_member_id);
        assert_eq!(pair_init["account"], account_id);
        let pairing_code = pair_init["pairingCode"]
            .as_str()
            .expect("pairingCode")
            .to_string();
        let rust_device_id = pair_init["deviceId"]
            .as_str()
            .expect("rust deviceId")
            .to_string();
        assert_ne!(rust_device_id, ts_device_id);

        exec_e2ee(
            &rust_runtime,
            &ws,
            "pair_complete",
            json!({ "userIdHex": user_id_hex }),
        )
        .await
        .expect_err("pair_complete before TS approval must fail closed");

        let _ts_approved = ts_peer
            .call(
                "approve_pairing",
                json!({
                    "pairingCode": pairing_code,
                    "workspaceId": workspace_id,
                }),
            )
            .await;

        let completed = exec_e2ee(
            &rust_runtime,
            &ws,
            "pair_complete",
            json!({ "userIdHex": user_id_hex }),
        )
        .await
        .expect("pair_complete after TS approval");
        assert_eq!(completed["genesisHash"], genesis_hash);
        assert_eq!(completed["memberId"], expected_member_id);
        assert_eq!(completed["state"]["phase"], "unlocked");
        assert_eq!(
            rust_runtime.e2ee_engine().workspace_security_mode(&ws),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis_hash.clone(),
            }
        );

        let synced_envelopes = exec_e2ee(&rust_runtime, &ws, "sync_envelopes", json!({}))
            .await
            .expect("sync_envelopes after pair_complete");
        assert_eq!(synced_envelopes["installedEpochs"], json!([0]));

        // 2. Ledger: both TS and Rust independently verify the same active devices & genesis.
        let rust_ledger = exec_e2ee(&rust_runtime, &ws, "sync_ledger", json!({}))
            .await
            .expect("rust sync_ledger");
        assert_eq!(rust_ledger["genesisHash"], genesis_hash);
        let rust_devices_reply = exec_e2ee(&rust_runtime, &ws, "list_devices", json!({}))
            .await
            .expect("rust list_devices");
        let rust_devices = rust_devices_reply["devices"]
            .as_array()
            .expect("rust devices array");
        assert_eq!(rust_devices.len(), 2);
        assert!(
            rust_devices
                .iter()
                .any(|d| { d["deviceId"] == ts_device_id && d["membershipId"].as_str().is_some() })
        );
        assert!(
            rust_devices.iter().any(|d| {
                d["deviceId"] == rust_device_id && d["membershipId"].as_str().is_some()
            })
        );

        let ts_ledger = ts_peer
            .call(
                "verify_ledger",
                json!({
                    "workspaceId": workspace_id,
                    "expectedRustDeviceId": rust_device_id,
                }),
            )
            .await;
        assert!(
            ts_ledger["recordCount"].as_u64().unwrap_or(0) >= 2,
            "TS verified ledger must include genesis + admission records"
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
                    "workspaceId": workspace_id,
                    "sessionId": session_id,
                    "title": session_title,
                    "messageText": secret_message,
                }),
            )
            .await;

        rust_runtime
            .set_active(Some(ws.clone()))
            .await
            .expect("set active workspace on rust runtime");

        let sync_report_1 = rust_runtime
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("rust encrypted workspace meta sync");
        let ClientReply::Json {
            data: sync_json_1, ..
        } = sync_report_1
        else {
            panic!("expected json reply from workspace sync");
        };
        assert_eq!(sync_json_1["workspaceId"], workspace_id);
        assert_eq!(sync_json_1["blockedRooms"], 0);

        let catalog_reply = rust_runtime
            .execute(ClientCommand::Workspace {
                action: "list_catalog".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("list_catalog from decrypted meta flock");
        let ClientReply::Json { data: catalog, .. } = catalog_reply else {
            panic!("expected json reply from list_catalog");
        };
        let sessions = catalog["sessions"].as_array().expect("catalog sessions");
        assert!(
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
            .expect("subscribe updates on session doc");
        drop(
            rust_runtime
                .doc_bridge()
                .open_doc(&doc_id)
                .await
                .expect("open encrypted session doc"),
        );

        let sync_report_2 = rust_runtime
            .execute(ClientCommand::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("rust encrypted workspace doc sync");
        let ClientReply::Json {
            data: sync_json_2, ..
        } = sync_report_2
        else {
            panic!("expected json reply from workspace doc sync");
        };
        assert_eq!(sync_json_2["blockedRooms"], 0);
        assert!(
            sync_json_2["pulledFrames"].as_u64().unwrap_or(0) >= 1 || updates_rx.try_recv().is_ok(),
            "Rust encrypted sync must pull peer encrypted frames: {sync_json_2}"
        );

        let decrypted_snapshot = rust_runtime
            .doc_bridge()
            .open_doc(&doc_id)
            .await
            .expect("read decrypted session doc bytes via doc_bridge");
        assert!(
            !decrypted_snapshot.is_empty(),
            "decrypted doc snapshot via doc_bridge must be non-empty"
        );

        let doc_fields = hub
            .read_session_doc_snapshot_fields(&ws, session_id)
            .expect("decode decrypted LoroDoc snapshot")
            .expect("session doc snapshot must exist");
        let history_json = serde_json::to_string(&doc_fields.history).expect("history json");
        assert!(
            history_json.contains("u_ts_1") && history_json.contains(secret_message),
            "Rust must read TS-encrypted document plaintext '{secret_message}', got: {history_json}"
        );

        // Verify loopback content token calls used real distinct per-device credentials.
        let token_calls = cloud_state.lock().await.content_token_calls.clone();
        let unique_creds: BTreeSet<String> = token_calls.into_iter().map(|(_, c)| c).collect();
        assert!(
            unique_creds.len() >= 2,
            "TS and Rust devices must mint encrypted content tokens with distinct device credentials"
        );

        rust_runtime.stop().await.expect("stop rust runtime");
        ts_peer.shutdown().await;
        server_task.abort();
    }
}
