#[cfg(test)]
mod cases {
    use super::super::*;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use lody_ports::{SequentialIdGenerator, VirtualClock};

    #[cfg(feature = "connected")]
    #[tokio::test]
    async fn connected_assembly_wires_convex_e2ee_backend_factory_for_cloud_profile() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = format!("http://{addr}");
        let seen_paths: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_paths_srv = Arc::clone(&seen_paths);

        let server_task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let paths = Arc::clone(&seen_paths_srv);
                tokio::spawn(async move {
                    let Some((_method, _req_path, bearer, body, _raw)) =
                        read_test_http_req(&mut stream).await
                    else {
                        return;
                    };
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                    let args = body.get("args").cloned().unwrap_or(Value::Null);
                    let tok = bearer
                        .or_else(|| {
                            args["token"]
                                .as_str()
                                .or_else(|| args["cliToken"].as_str())
                                .map(ToOwned::to_owned)
                        })
                        .unwrap_or_default();
                    let (status, resp_body) = if tok != "bearer-connected-1" {
                        ("401 Unauthorized", "unauthorized".to_string())
                    } else {
                        paths.lock().push(path.to_string());
                        match path {
                            "deviceAuth:listMyWorkspacesForCliToken" => (
                                "200 OK",
                                serde_json::to_string(&json!({
                                    "status": "success",
                                    "value": {
                                        "valid": true,
                                        "userId": "user-connected-1",
                                        "workspaces": [],
                                    }
                                }))
                                .expect("resp json"),
                            ),
                            "e2eeAccountPairing:pending" => (
                                "200 OK",
                                serde_json::to_string(&json!({
                                    "status": "success",
                                    "value": []
                                }))
                                .expect("resp json"),
                            ),
                            other => (
                                "500 Internal Server Error",
                                format!("unexpected path: {other}"),
                            ),
                        }
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });

        let dir = tempfile::tempdir().expect("tempdir");
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids = Arc::new(SequentialIdGenerator::new(1));
        let profile = connected_test_profile("test-connected-e2ee", &origin);

        let mut cfg = AppServerAssemblyConfig::new(
            dir.path().to_path_buf(),
            "host-connected-test".to_string(),
            None,
            clock,
            ids,
        );
        let start_profile = profile.clone();
        cfg.server_profile = Some(profile);
        cfg.bearer_token = Some("bearer-connected-1".to_string());
        cfg.initial_agent_subsystem_enabled = false;
        cfg.daemon_config.use_storage_lease = false;

        let state = build_assembled_server_state(cfg)
            .await
            .expect("build connected assembled server state");
        state
            .ports
            .client_port
            .start(ClientStartConfig {
                server_profile: start_profile,
                base_data_dir: dir.path().to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start connected client runtime");
        let reply = state
            .ports
            .client_port
            .execute(ClientCommand::E2ee {
                action: "pair_list_pending".to_string(),
                workspace_id: WorkspaceId("ws-connected-1".to_string()),
                payload: json!({}),
            })
            .await
            .expect("connected pair_list_pending should reach loopback Convex server instead of Unsupported");
        match reply {
            ClientReply::Json { data, .. } => {
                assert_eq!(data["pending"], json!([]));
            }
            ClientReply::Accepted => panic!("expected json reply"),
        }
        let recorded = seen_paths.lock().clone();
        assert!(
            recorded
                .iter()
                .any(|p| p == "deviceAuth:listMyWorkspacesForCliToken")
                && recorded.iter().any(|p| p == "e2eeAccountPairing:pending"),
            "expected auth verify + pending pairing queries, got {recorded:?}"
        );

        server_task.abort();
    }

    #[cfg(feature = "connected")]
    pub(super) type SharedKekMap = HashMap<(String, String), Vec<u8>>;

    #[cfg(feature = "connected")]
    #[derive(Clone, Default)]
    pub(super) struct SharedKekPort(Arc<Mutex<SharedKekMap>>);

    #[cfg(feature = "connected")]
    #[async_trait]
    impl lody_client::KekCustodyPort for SharedKekPort {
        async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
            Ok(self
                .0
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
            self.0.lock().insert(
                (namespace.to_string(), key_id.to_string()),
                wrapped_kek.to_vec(),
            );
            Ok(())
        }

        async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
            self.0
                .lock()
                .remove(&(namespace.to_string(), key_id.to_string()));
            Ok(())
        }
    }

    #[cfg(feature = "connected")]
    struct LiveTestHostBridge {
        token: Arc<Mutex<Option<String>>>,
        kek: SharedKekPort,
    }

    #[cfg(feature = "connected")]
    #[async_trait]
    impl ClientHostBridge for LiveTestHostBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(self.token.lock().clone())
        }

        fn kek_custody(&self) -> Option<&dyn lody_client::KekCustodyPort> {
            Some(&self.kek)
        }
    }

    #[cfg(feature = "connected")]
    async fn read_test_http_req(
        stream: &mut tokio::net::TcpStream,
    ) -> Option<(String, String, Option<String>, Value, Vec<u8>)> {
        use tokio::io::AsyncReadExt;

        let mut raw = Vec::new();
        let mut tmp = [0u8; 2048];
        let header_end = loop {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            raw.extend_from_slice(&tmp[..n]);
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let header_text = std::str::from_utf8(&raw[..header_end]).ok()?;
        let mut first_parts = header_text.lines().next().unwrap_or("").split_whitespace();
        let method = first_parts.next().unwrap_or("").to_string();
        let req_path = first_parts.next().unwrap_or("").to_string();
        let header_val = |name: &str| {
            header_text.lines().find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case(name).then(|| v.trim())
            })
        };
        let bearer = header_val("authorization")
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(ToOwned::to_owned);
        let content_len = header_val("content-length")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        while raw.len() < header_end + content_len {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&tmp[..n]);
        }
        let raw_body = raw[header_end..header_end + content_len].to_vec();
        let body = if content_len == 0 || req_path.starts_with("/streams/") {
            Value::Null
        } else {
            serde_json::from_slice(&raw_body).ok()?
        };
        Some((method, req_path, bearer, body, raw_body))
    }

    #[cfg(feature = "connected")]
    pub(super) struct HubInflightWatch(tokio::sync::watch::Sender<usize>);

    #[cfg(feature = "connected")]
    impl Default for HubInflightWatch {
        fn default() -> Self {
            Self(tokio::sync::watch::channel(0).0)
        }
    }

    #[cfg(feature = "connected")]
    struct HubInflightGuard(Arc<HubInflightWatch>);

    #[cfg(feature = "connected")]
    impl HubInflightGuard {
        fn enter(watch: &Arc<HubInflightWatch>) -> Self {
            watch.0.send_modify(|n| *n += 1);
            Self(Arc::clone(watch))
        }
    }

    #[cfg(feature = "connected")]
    impl Drop for HubInflightGuard {
        fn drop(&mut self) {
            self.0.0.send_modify(|n| *n = n.saturating_sub(1));
        }
    }

    #[cfg(feature = "connected")]
    pub(super) async fn wait_hub_inflight_idle(hub_state: &AsyncMutex<ConnectedTestHub>) {
        let mut rx = hub_state.lock().await.inflight_watch.0.subscribe();
        tokio::time::timeout(std::time::Duration::from_secs(5), rx.wait_for(|&n| n == 0))
            .await
            .expect("timed out waiting for hub in-flight HTTP requests")
            .expect("hub inflight watch closed");
    }

    #[cfg(feature = "connected")]
    fn verify_workspace_device_cred(
        g: &ConnectedTestHub,
        ws: &str,
        caller_acct: &str,
        cred: &str,
    ) -> Option<([u8; 32], [u8; 32])> {
        use sha2::{Digest, Sha256};
        let &(gid, owner) = g.groups.get(ws)?;
        if caller_acct.is_empty() || owner != caller_acct {
            return None;
        }
        let raw = hex::decode(cred).ok()?;
        let ch = loro_e2ee::to_lower_hex(&Sha256::digest(&raw));
        let dev_id = g.cred_to_device.get(&(gid, ch)).copied()?;
        Some((gid, dev_id))
    }

    #[derive(Default)]
    pub(super) struct ConnectedTestHub {
        pub(super) groups: HashMap<String, ([u8; 32], &'static str)>,
        pub(super) token_accounts: HashMap<String, &'static str>,
        pub(super) member_id: [u8; 16],
        pub(super) plaintext_workspaces: Vec<&'static str>,
        pub(super) verify_fetch_cred_hash: bool,
        pub(super) cred_to_device: HashMap<([u8; 32], String), [u8; 32]>,
        pub(super) fetched_creds: Vec<(String, String)>,
        pub(super) published_creds: Vec<(String, String)>,
        pub(super) http_calls: Vec<(String, String)>,
        pub(super) streams_chunks: HashMap<String, Vec<Vec<u8>>>,
        pub(super) streams_appends: Vec<(String, Vec<u8>)>,
        pub(super) streams_fail_post_status: Option<u16>,
        pub(super) streams_failed_posts: Vec<(String, u16)>,
        pub(super) inflight_watch: Arc<HubInflightWatch>,
        pub(super) force_error_path: Option<&'static str>,
        pub(super) pause_skip: usize,
        pub(super) pause: Option<(
            &'static str,
            Arc<tokio::sync::Notify>,
            Arc<tokio::sync::Notify>,
        )>,
    }

    #[cfg(feature = "connected")]
    async fn handle_streams_test_http(
        srv_state: &AsyncMutex<ConnectedTestHub>,
        method: &str,
        req_path: &str,
        tok: String,
        raw_body: Vec<u8>,
    ) -> Vec<u8> {
        let (path_only, query) = req_path.split_once('?').unwrap_or((req_path, ""));
        let mut g = srv_state.lock().await;
        g.http_calls.push((req_path.to_string(), tok.clone()));
        if method == "PUT" {
            let len = g
                .streams_chunks
                .entry(path_only.to_string())
                .or_default()
                .len();
            return format!(
                "HTTP/1.1 201 Created\r\nContent-Type: application/octet-stream\r\nStream-Next-Offset: {len:020}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .into_bytes();
        }
        if method == "POST" {
            if let Some(code) = g.streams_fail_post_status {
                g.streams_failed_posts.push((tok, code));
                return format!(
                    "HTTP/1.1 {code} Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .into_bytes();
            }
            let Some(chunks) = g.streams_chunks.get_mut(path_only) else {
                return b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_vec();
            };
            chunks.push(raw_body.clone());
            let next = chunks.len();
            g.streams_appends.push((path_only.to_string(), raw_body));
            return format!(
                "HTTP/1.1 200 OK\r\nStream-Next-Offset: {next:020}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .into_bytes();
        }
        if method == "GET"
            && let Some(base) = path_only.strip_suffix("/bootstrap")
            && let Some(chunks) = g.streams_chunks.get(base)
        {
            let b = "lody-boot-b";
            let mut body =
                format!("--{b}\r\nContent-Type: application/octet-stream\r\n\r\n\r\n").into_bytes();
            for chunk in chunks {
                body.extend_from_slice(
                    format!("--{b}\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes(),
                );
                body.extend_from_slice(chunk);
                body.extend_from_slice(b"\r\n");
            }
            body.extend_from_slice(format!("--{b}--\r\n").as_bytes());
            let next = chunks.len();
            let mut resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: multipart/mixed; boundary={b}\r\nStream-Snapshot-Offset: -1\r\nStream-Next-Offset: {next:020}\r\nStream-Up-To-Date: true\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .into_bytes();
            resp.extend_from_slice(&body);
            return resp;
        }
        if method == "GET"
            && let Some(chunks) = g.streams_chunks.get(path_only)
        {
            let idx = query
                .split('&')
                .find_map(|p| p.strip_prefix("offset="))
                .filter(|v| *v != "-1")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(0);
            let total = chunks.len();
            if idx >= total {
                return format!(
                    "HTTP/1.1 204 No Content\r\nStream-Next-Offset: {total:020}\r\nStream-Up-To-Date: true\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .into_bytes();
            }
            let chunk = &chunks[idx];
            let next = idx + 1;
            let up_to_date = next >= total;
            let mut resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nStream-Next-Offset: {next:020}\r\nStream-Up-To-Date: {up_to_date}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                chunk.len()
            )
            .into_bytes();
            resp.extend_from_slice(chunk);
            return resp;
        }
        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
    }

    #[cfg(feature = "connected")]
    pub(super) fn connected_test_profile(server_id: &str, origin: &str) -> ServerProfile {
        use lody_core::{
            BackendCapabilities, BackendNetworkPolicy, ServerId, WellKnownDiscoveryDoc,
        };
        use lody_ports::CapabilitySet;

        ServerProfile {
            server_id: ServerId(server_id.to_string()),
            server_origin: origin.to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: server_id.to_string(),
                control_api_url: origin.to_string(),
                auth_issuer_url: origin.to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities {
                    features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                    rpc_secret_v2: false,
                },
            },
            network: BackendNetworkPolicy::default(),
        }
    }

    #[cfg(feature = "connected")]
    pub(super) async fn spawn_connected_test_hub(
        cloud_sim: Arc<loro_e2ee::SimControlCloud>,
        hub_state: Arc<AsyncMutex<ConnectedTestHub>>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use loro_e2ee::AccountPairingSubmitRequest;
        use loro_e2ee::E2eeBackend as _;
        use loro_e2ee::loro_e2ee_core::ProtocolProfile;
        use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing;
        use loro_e2ee::loro_e2ee_core::protocol::ledger::{
            decode_device_evidence_key_bundle, hash_record_bytes,
        };
        use loro_e2ee::loro_e2ee_core::protocol::pairing::decode_pairing_request;
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let origin = format!("http://{}", listener.local_addr().expect("addr"));
        let srv_origin = origin.clone();
        let hub_inflight = hub_state.lock().await.inflight_watch.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let srv_cloud = Arc::clone(&cloud_sim);
                let srv_state = Arc::clone(&hub_state);
                let srv_origin = srv_origin.clone();
                let inflight_guard = HubInflightGuard::enter(&hub_inflight);
                tokio::spawn(async move {
                    let _inflight_guard = inflight_guard;
                    let Some((method, req_path, bearer, body, raw_body)) =
                        read_test_http_req(&mut stream).await
                    else {
                        return;
                    };
                    if req_path.starts_with("/streams/") {
                        let tok = bearer.unwrap_or_default();
                        let resp =
                            handle_streams_test_http(&srv_state, &method, &req_path, tok, raw_body)
                                .await;
                        drop(stream.write_all(&resp).await);
                        return;
                    }
                    if req_path == "/api/loro-streams/token" {
                        let tok = bearer.unwrap_or_default();
                        let ws = body
                            .get("workspaceId")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let valid = {
                            let mut g = srv_state.lock().await;
                            g.http_calls.push((req_path, tok.clone()));
                            g.token_accounts.contains_key(&tok)
                        };
                        let (status, resp_body) = if valid {
                            (
                                "200 OK",
                                serde_json::to_string(&json!({
                                    "token": format!("plain-stream-{tok}-{ws}"),
                                    "gatewayBaseUrl": format!("{srv_origin}/streams"),
                                    "expiresIn": 300,
                                }))
                                .expect("streams json"),
                            )
                        } else {
                            ("401 Unauthorized", "unauthorized".to_string())
                        };
                        let resp = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            resp_body.len(),
                            resp_body
                        );
                        drop(stream.write_all(resp.as_bytes()).await);
                        return;
                    }
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                    let args = body.get("args").cloned().unwrap_or(Value::Null);
                    let tok = bearer
                        .or_else(|| {
                            args["token"]
                                .as_str()
                                .or_else(|| args["cliToken"].as_str())
                                .map(ToOwned::to_owned)
                        })
                        .unwrap_or_default();
                    let (caller_acct, pause_wait, forced_err) = {
                        let mut g = srv_state.lock().await;
                        g.http_calls.push((path.to_string(), tok.clone()));
                        let acct = g.token_accounts.get(&tok).copied().unwrap_or("");
                        let p = if g
                            .pause
                            .as_ref()
                            .is_some_and(|(target, _, _)| *target == path)
                        {
                            if g.pause_skip > 0 {
                                g.pause_skip -= 1;
                                None
                            } else {
                                g.pause.as_ref().map(|(_, entered, release)| {
                                    (Arc::clone(entered), Arc::clone(release))
                                })
                            }
                        } else {
                            None
                        };
                        let ferr = g.force_error_path.is_some_and(|target| target == path);
                        (acct, p, ferr)
                    };
                    if let Some((entered, release)) = pause_wait {
                        entered.notify_one();
                        release.notified().await;
                    }
                    if forced_err {
                        let msg = "forced test hub error";
                        let resp = format!(
                            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            msg.len(),
                            msg
                        );
                        drop(stream.write_all(resp.as_bytes()).await);
                        return;
                    }

                    let reply_res: Result<Value, (&'static str, String)> = match path {
                        "deviceAuth:listMyWorkspacesForCliToken" => Ok(json!({
                            "valid": !caller_acct.is_empty(),
                            "userId": caller_acct,
                            "workspaces": []
                        })),
                        "e2eeMembers:workspaces" => {
                            let g = srv_state.lock().await;
                            let items: Vec<Value> = g
                                .groups
                                .iter()
                                .filter(|(_, (_, owner))| *owner == caller_acct)
                                .map(|(ws, (gid, _))| {
                                    let h = loro_e2ee::to_lower_hex(gid);
                                    json!({
                                        "id": ws, "name": ws, "slug": ws,
                                        "contentMode": "e2ee", "contentModeVersion": 1,
                                        "cryptoOrgId": h, "genesisHash": h,
                                        "membershipId": loro_e2ee::to_lower_hex(&g.member_id),
                                        "role": "owner",
                                    })
                                })
                                .collect();
                            Ok(Value::Array(items))
                        }
                        "e2eeWorkspaces:describe" => {
                            let ws = args["workspaceId"].as_str().unwrap_or("");
                            let g = srv_state.lock().await;
                            if g.plaintext_workspaces.contains(&ws) {
                                Ok(
                                    json!({ "workspaceId": ws, "contentMode": "plaintext", "contentModeVersion": 1 }),
                                )
                            } else {
                                let h = loro_e2ee::to_lower_hex(&g.groups.get(ws).expect("ws").0);
                                Ok(
                                    json!({ "workspaceId": ws, "contentMode": "e2ee", "contentModeVersion": 1, "cryptoOrgId": h, "genesisHash": h, "activation": "control-only" }),
                                )
                            }
                        }
                        "e2eeAccountPairing:submit" => {
                            let req: AccountPairingSubmitRequest =
                                serde_json::from_value(args).expect("submit req");
                            let raw_req = loro_e2ee::from_hex(&req.request_hex).expect("req hex");
                            let decoded = decode_pairing_request(&raw_req).expect("decode req");
                            {
                                let mut g = srv_state.lock().await;
                                for row in &decoded.rows {
                                    let kb =
                                        decode_device_evidence_key_bundle(&row.possession_evidence)
                                            .expect("decode possession evidence");
                                    let dev_id = kb.device_id(&ProtocolProfile::LODY_V1);
                                    let ch = loro_e2ee::to_lower_hex(&row.credential_hash);
                                    g.cred_to_device.insert((row.genesis, ch), dev_id);
                                }
                            }
                            Ok(serde_json::to_value(
                                srv_cloud.pairing_submit(req).await.expect("submit"),
                            )
                            .expect("submit json"))
                        }
                        "e2eeAccountPairing:claim" => {
                            let lid = args["lookupId"].as_str().unwrap_or("");
                            Ok(serde_json::to_value(
                                srv_cloud.pairing_claim(lid).await.expect("claim"),
                            )
                            .expect("claim json"))
                        }
                        "e2eeWorkspaces:history" => {
                            let ws = args["workspaceId"].as_str().unwrap_or("");
                            let from = args["fromIndex"].as_u64().unwrap_or(0);
                            let gid = srv_state.lock().await.groups.get(ws).expect("ws").0;
                            let all = srv_cloud
                                .fetch_ledger_events(&gid, 0, 128)
                                .await
                                .expect("ledger");
                            let total = all.events.len() as u64;
                            let start = (from as usize).min(all.events.len());
                            let recs: Vec<String> = all.events[start..]
                                .iter()
                                .map(|ev| loro_e2ee::to_lower_hex(&ev.signed_event_cbor))
                                .collect();
                            let hh = all
                                .events
                                .last()
                                .map(|ev| {
                                    loro_e2ee::to_lower_hex(
                                        &hash_record_bytes(
                                            &ev.signed_event_cbor,
                                            &ProtocolProfile::LODY_V1,
                                        )
                                        .expect("hash"),
                                    )
                                })
                                .unwrap_or_default();
                            Ok(json!({
                                "workspaceId": ws,
                                "genesisHash": loro_e2ee::to_lower_hex(&gid),
                                "checkpoint": { "headHash": hh, "length": total },
                                "startIndex": start,
                                "recordsHex": recs,
                                "position": format!("p1:{ws}:{total}:{hh}"),
                                "nextCursor": null,
                            }))
                        }
                        "e2eeMailbox:fetch" => {
                            let ws = args["workspaceId"].as_str().unwrap_or("");
                            let epoch = args["epoch"].as_u64().unwrap_or(0) as u32;
                            let cred = args["credential"].as_str().unwrap_or("");
                            let (verified, verify) = {
                                let mut g = srv_state.lock().await;
                                g.fetched_creds.push((ws.to_string(), cred.to_string()));
                                (
                                    verify_workspace_device_cred(&g, ws, caller_acct, cred),
                                    g.verify_fetch_cred_hash,
                                )
                            };
                            if verify && verified.is_none() {
                                panic!("fetch credential hash mismatch or unregistered device");
                            }
                            if let Some((gid, dev_id)) = verified {
                                let page = srv_cloud
                                    .fetch_envelopes(&gid, &dev_id, None)
                                    .await
                                    .expect("fetch env");
                                let items: Vec<Value> = page
                                    .envelopes
                                    .into_iter()
                                    .filter(|e| e.epoch == epoch)
                                    .map(|e| {
                                        let r =
                                            envelope_routing(&e.envelope_cbor).expect("routing");
                                        json!({
                                            "sender": loro_e2ee::to_lower_hex(&r.sender_device_id),
                                            "frameHex": loro_e2ee::to_lower_hex(&e.envelope_cbor),
                                        })
                                    })
                                    .collect();
                                Ok(json!({ "items": items, "next": null }))
                            } else {
                                Err((
                                    "401 Unauthorized",
                                    "e2ee_invalid_credential: unknown or unauthorized device credential".into(),
                                ))
                            }
                        }
                        "e2eeAccountPairing:publish" => {
                            let invs = args
                                .get("invitations")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            let mut delivered = Vec::new();
                            let mut g = srv_state.lock().await;
                            for inv in invs {
                                let ws = inv
                                    .get("workspaceId")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                let cred = inv
                                    .get("credential")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                delivered.push(ws.clone());
                                g.published_creds.push((ws, cred));
                            }
                            Ok(json!({ "status": "published", "deliveredWorkspaces": delivered }))
                        }
                        "e2eeContent:contentStreamsToken" => {
                            let ws = args["workspaceId"].as_str().unwrap_or("");
                            let cred = args["credential"].as_str().unwrap_or("");
                            let verified = {
                                let g = srv_state.lock().await;
                                verify_workspace_device_cred(&g, ws, caller_acct, cred)
                            };
                            if verified.is_some() {
                                Ok(
                                    json!({ "token": format!("stream-{tok}-{ws}"), "bucketId": format!("bkt-{ws}"), "gatewayBaseUrl": format!("{srv_origin}/streams"), "expiresIn": 300, "expiresAt": 1_760_000_300_000u64 }),
                                )
                            } else {
                                Err((
                                    "401 Unauthorized",
                                    "e2ee_invalid_credential: unknown or unauthorized content token device credential".into(),
                                ))
                            }
                        }
                        other => panic!("unexpected path in loopback test: {other}"),
                    };
                    let (status_line, resp_body) = match reply_res {
                        Ok(reply_val) => (
                            "200 OK",
                            serde_json::to_string(
                                &json!({ "status": "success", "value": reply_val }),
                            )
                            .expect("resp json"),
                        ),
                        Err((status, msg)) => (
                            status,
                            serde_json::to_string(&json!({
                                "status": "error",
                                "errorMessage": msg,
                                "errorData": { "code": "e2ee_invalid_credential" },
                            }))
                            .expect("err json"),
                        ),
                    };
                    let resp = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });
        (origin, task)
    }

    #[cfg(feature = "connected")]
    pub(super) async fn setup_connected_test_peers(
        cloud_sim: &Arc<loro_e2ee::SimControlCloud>,
        server_id: &str,
        workspaces: &[(&str, [u8; 32])],
        member_id: [u8; 16],
    ) -> Vec<(String, loro_e2ee::E2eeRuntime, [u8; 32])> {
        use loro_e2ee::{
            DirectKeyringSync, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig, MemE2eeStore,
            MemKekCustody, MockE2eeClock,
        };
        let e2ee_clock = Arc::new(MockE2eeClock::new(1_760_000_000_000));
        let mut peers = Vec::new();
        for &(ws, uid) in workspaces {
            let mut cfg = E2eeRuntimeConfig::new(
                server_id,
                ws,
                Arc::clone(cloud_sim) as Arc<dyn E2eeBackend>,
                Arc::new(MemE2eeStore::new()),
                Arc::new(MemKekCustody::new(format!("kek-{ws}"))),
                Arc::new(DirectKeyringSync::new()),
            );
            cfg.clock = Arc::clone(&e2ee_clock) as Arc<dyn loro_e2ee::E2eeClock>;
            let rt = E2eeRuntime::new(cfg);
            let gid = Box::pin(rt.create_group(uid, member_id))
                .await
                .expect("create peer group");
            peers.push((ws.to_string(), rt, gid));
        }
        peers
    }

    pub(super) async fn start_connected_test_runtime(
        dir: &std::path::Path,
        machine_id: &str,
        profile: &ServerProfile,
        clock: &Arc<VirtualClock>,
        host_token: Arc<Mutex<Option<String>>>,
        kek: SharedKekPort,
        bearer: Option<&str>,
    ) -> (Arc<LodyClientRuntime>, Arc<LoroE2eeRuntimeEngine>) {
        let hub = LoroEngineHub::open_dir(dir, MachineId(machine_id.to_string())).expect("hub");
        let shared_bearer = lody_backend::shared_bearer_token(bearer.map(ToOwned::to_owned));
        let backend: Arc<dyn LodyControlBackend> = Arc::new(
            lody_backend::ConvexControlBackend::from_profile_with_shared_token(
                profile.clone(),
                Arc::clone(&shared_bearer),
                bearer.map(ToOwned::to_owned),
                Arc::clone(clock) as Arc<dyn ClockPort>,
            )
            .expect("control backend"),
        );
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(LiveTestHostBridge {
            token: host_token,
            kek,
        });
        let e2ee_store: Arc<dyn E2eeStore> =
            Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("sqlite"));
        let (rt, engine) =
            build_connected_client_runtime_with_engine(ConnectedClientRuntimeConfig {
                repo_client: hub.engine().connect_in_process(ClientOptions::default()),
                control_backend: backend,
                host_bridge,
                e2ee_store,
                e2ee_verifier: None,
                profile: profile.clone(),
                shared_bearer,
                clock: Arc::clone(clock) as Arc<dyn ClockPort>,
            });
        rt.start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start connected client runtime");
        (rt, engine)
    }

    async fn test_ws_attach_plain(rt: &LodyClientRuntime, ws: &WorkspaceId) -> PortResult<()> {
        drop(
            rt.execute(ClientCommand::Workspace {
                action: "attach".into(),
                workspace_id: Some(ws.clone()),
                payload: json!({ "securityMode": { "mode": "plaintext" } }),
            })
            .await?,
        );
        Ok(())
    }

    #[cfg(feature = "connected")]
    pub(super) async fn test_e2ee_json(
        rt: &LodyClientRuntime,
        ws: &WorkspaceId,
        action: &str,
        payload: Value,
    ) -> PortResult<Value> {
        match rt
            .execute(ClientCommand::E2ee {
                action: action.to_string(),
                workspace_id: ws.clone(),
                payload,
            })
            .await?
        {
            ClientReply::Json { data, .. } => Ok(data),
            ClientReply::Accepted => panic!("expected json"),
        }
    }

    #[cfg(feature = "connected")]
    pub(super) struct TestLoroDocAuthor {
        today: TodayManager,
        workspace_id: String,
        user_id: String,
        date: String,
    }

    #[cfg(feature = "connected")]
    impl TestLoroDocAuthor {
        pub(super) fn new(
            clock: &Arc<VirtualClock>,
            workspace_id: &str,
            user_id: &str,
            date: &str,
        ) -> Self {
            let today = TodayManager::new(Arc::clone(clock) as Arc<dyn ClockPort>);
            drop(
                today
                    .open_page(workspace_id, user_id, date, None)
                    .expect("open helper today page"),
            );
            Self {
                today,
                workspace_id: workspace_id.to_string(),
                user_id: user_id.to_string(),
                date: date.to_string(),
            }
        }

        pub(super) fn next_update(&self, text: &str) -> Vec<u8> {
            let res = self
                .today
                .run_command(
                    &self.workspace_id,
                    &self.user_id,
                    &self.date,
                    TodayCommand::InsertFirst {
                        text: Some(text.to_string()),
                        parent_id: None,
                    },
                )
                .expect("insert helper today node");
            assert!(res.changed, "helper TodayCommand must mutate LoroDoc");
            self.today
                .export_all_updates_bytes(&self.workspace_id, &self.user_id, &self.date)
                .expect("export helper loro updates")
        }
    }

    #[cfg(feature = "connected")]
    pub(super) fn decode_today_doc_texts(
        clock: &Arc<VirtualClock>,
        snapshot: &[u8],
    ) -> Vec<String> {
        assert!(
            !snapshot.is_empty(),
            "decoded LoroDoc snapshot bytes must be non-empty"
        );
        let b64 = BASE64_STANDARD.encode(snapshot);
        let reader = TodayManager::new(Arc::clone(clock) as Arc<dyn ClockPort>);
        let payload = reader
            .open_page("ws-verify", "user-verify", "2026-12-13", Some(&b64))
            .expect("open today page from snapshot");
        payload.visible.into_iter().map(|row| row.text).collect()
    }

    #[cfg(feature = "connected")]
    pub(super) fn summarize_http_calls(phase: &str, calls: &[(String, String)]) -> String {
        let mut streams_get = 0usize;
        let mut streams_write = 0usize;
        let mut content_auth = 0usize;
        let mut catalog = 0usize;
        let mut other = 0usize;
        for (path, _) in calls {
            let (base, query) = path.split_once('?').unwrap_or((path, ""));
            if base == "/api/loro-streams/token" || path.starts_with("e2eeContent:") {
                content_auth += 1;
            } else if base.starts_with("/streams/") {
                if !query.is_empty() || base.ends_with("/bootstrap") {
                    streams_get += 1;
                } else {
                    streams_write += 1;
                }
            } else if path.starts_with("deviceAuth:")
                || path.starts_with("e2eeMembers:")
                || path.starts_with("e2eeWorkspaces:")
            {
                catalog += 1;
            } else {
                other += 1;
            }
        }
        format!(
            "phase={phase} total={} streams_get={streams_get} streams_post_put={streams_write} content_auth={content_auth} catalog={catalog} other={other}",
            calls.len(),
        )
    }

    #[cfg(feature = "connected")]
    pub(super) fn assert_zero_http_since(phase: &str, calls: &[(String, String)], start: usize) {
        let slice = &calls[start..];
        assert!(
            slice.is_empty(),
            "{phase} must make 0 HTTP calls ({})",
            summarize_http_calls(phase, slice)
        );
    }

    #[cfg(feature = "connected")]
    pub(super) async fn test_ws_sync(rt: &LodyClientRuntime, ws: &WorkspaceId) -> PortResult<()> {
        drop(
            rt.execute(ClientCommand::Workspace {
                action: "sync".into(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await?,
        );
        Ok(())
    }

    #[cfg(feature = "connected")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_runtime_derives_per_workspace_credentials_syncs_envelopes_and_approves_two_workspaces()
     {
        use loro_e2ee::{
            AccountPairingInvitationDto, AccountPairingPublishRequest, BackendError, E2eeBackend,
            RotationKind, SimControlCloud,
        };

        let dir = tempfile::tempdir().expect("tempdir");
        let cloud_sim = Arc::new(SimControlCloud::default());
        let user_id = [0x11u8; 32];
        let member_id = [0x22u8; 16];
        let peer_groups = setup_connected_test_peers(
            &cloud_sim,
            "test-connected-multi",
            &[("ws-alpha", user_id), ("ws-beta", user_id)],
            member_id,
        )
        .await;

        let hub_state = Arc::new(AsyncMutex::new(ConnectedTestHub {
            groups: peer_groups
                .iter()
                .map(|(ws, _, gid)| (ws.clone(), (*gid, "user-connected-multi")))
                .collect(),
            token_accounts: HashMap::from([(
                "bearer-connected-multi".to_string(),
                "user-connected-multi",
            )]),
            member_id,
            verify_fetch_cred_hash: true,
            ..ConnectedTestHub::default()
        }));

        let (origin, server_task) =
            spawn_connected_test_hub(Arc::clone(&cloud_sim), Arc::clone(&hub_state)).await;
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = connected_test_profile("test-connected-multi", &origin);
        let (client_rt, engine) = start_connected_test_runtime(
            dir.path(),
            "m-connected-test",
            &profile,
            &clock,
            Arc::new(Mutex::new(Some("bearer-connected-multi".to_string()))),
            SharedKekPort::default(),
            Some("bearer-connected-multi"),
        )
        .await;

        for (ws_name, peer_rt, gid) in &peer_groups {
            let ws = WorkspaceId(ws_name.clone());
            let init = test_e2ee_json(
                &client_rt,
                &ws,
                "pair_initiate",
                json!({ "genesisHash": hex::encode(gid), "memberId": hex::encode(member_id) }),
            )
            .await
            .expect("pair_initiate");
            let code = init["pairingCode"].as_str().expect("pairingCode");
            peer_rt.approve_pairing(code).await.expect("peer approve");
            assert_eq!(
                Box::pin(peer_rt.rotate_epoch(RotationKind::PublishEpoch))
                    .await
                    .expect("peer rotate"),
                1
            );
            drop(
                test_e2ee_json(
                    &client_rt,
                    &ws,
                    "pair_complete",
                    json!({ "userId": hex::encode(user_id), "memberId": hex::encode(member_id) }),
                )
                .await
                .expect("pair_complete"),
            );
            let sync_data = test_e2ee_json(&client_rt, &ws, "sync_envelopes", json!({}))
                .await
                .expect("sync_envelopes through connected runtime");
            assert_eq!(sync_data["installedEpochs"], json!([1]));
            assert_eq!(sync_data["state"]["phase"], "unlocked");
        }

        let fetched = hub_state.lock().await.fetched_creds.clone();
        let cred_alpha = fetched
            .iter()
            .find(|(w, _)| w == "ws-alpha")
            .expect("alpha cred")
            .1
            .clone();
        let cred_beta = fetched
            .iter()
            .find(|(w, _)| w == "ws-beta")
            .expect("beta cred")
            .1
            .clone();
        assert_ne!(
            cred_alpha, cred_beta,
            "each workspace must derive distinct credential"
        );

        // Multi-workspace pairing_publish via connected RuntimeDeviceCredentialResolver sends per-workspace credentials.
        let resolver: Arc<dyn lody_backend::DeviceCredentialResolver> =
            Arc::new(RuntimeDeviceCredentialResolver {
                engine: Arc::downgrade(&engine),
            });
        let publish_backend = lody_backend::ConvexE2eeBackend::from_profile_with_resolver(
            profile,
            "ws-alpha",
            Some("bearer-connected-multi".to_string()),
            resolver,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("publish backend");

        let multi_req = AccountPairingPublishRequest {
            lookup_id: "lookup-multi-conn".to_string(),
            approval_hex: "aa".repeat(32),
            approval_tag_hex: "bb".repeat(32),
            invitations: vec![
                AccountPairingInvitationDto {
                    workspace_id: "ws-alpha".to_string(),
                    device_id: None,
                    epoch: None,
                    genesis_hash: hex::encode(peer_groups[0].2),
                    admission_record_hex: None,
                    delivery: None,
                },
                AccountPairingInvitationDto {
                    workspace_id: "ws-beta".to_string(),
                    device_id: None,
                    epoch: None,
                    genesis_hash: hex::encode(peer_groups[1].2),
                    admission_record_hex: None,
                    delivery: None,
                },
            ],
        };
        publish_backend
            .pairing_publish(multi_req.clone())
            .await
            .expect("multi-workspace publish");
        let published = hub_state.lock().await.published_creds.clone();
        assert_eq!(
            published,
            vec![
                ("ws-alpha".to_string(), cred_alpha),
                ("ws-beta".to_string(), cred_beta),
            ]
        );

        // Locking ws-beta fails closed instead of leaking or reusing ws-alpha's credential.
        drop(
            client_rt
                .execute(ClientCommand::E2ee {
                    action: "lock".to_string(),
                    workspace_id: WorkspaceId("ws-beta".to_string()),
                    payload: json!({}),
                })
                .await
                .expect("lock ws-beta"),
        );
        assert!(matches!(
            publish_backend.pairing_publish(multi_req).await,
            Err(BackendError::Unauthorized(_))
        ));

        server_task.abort();
    }

    #[cfg(feature = "connected")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_runtime_isolates_same_process_account_switch_logout_and_same_account_refresh()
     {
        use loro_e2ee::{RotationKind, SimControlCloud};

        let dir_a = tempfile::tempdir().expect("dir_a");
        let dir_b = tempfile::tempdir().expect("dir_b");
        let cloud = Arc::new(SimControlCloud::default());
        let mid = [0x22u8; 16];
        let peers = setup_connected_test_peers(
            &cloud,
            "test-connected-iso",
            &[("ws-alpha", [0x11u8; 32]), ("ws-beta", [0x33u8; 32])],
            mid,
        )
        .await;

        let hub_state = Arc::new(AsyncMutex::new(ConnectedTestHub {
            groups: HashMap::from([
                ("ws-alpha".to_string(), (peers[0].2, "acct-alpha")),
                ("ws-beta".to_string(), (peers[1].2, "acct-beta")),
            ]),
            token_accounts: HashMap::from([
                ("tok-alpha-1".to_string(), "acct-alpha"),
                ("tok-alpha-2".to_string(), "acct-alpha"),
                ("tok-beta-1".to_string(), "acct-beta"),
            ]),
            member_id: mid,
            plaintext_workspaces: vec!["ws-plain"],
            ..ConnectedTestHub::default()
        }));
        let (origin, server_task) =
            spawn_connected_test_hub(Arc::clone(&cloud), Arc::clone(&hub_state)).await;
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = connected_test_profile("test-connected-iso", &origin);
        let host_token = Arc::new(Mutex::new(Some("tok-alpha-1".to_string())));
        async fn e2ee(rt: &LodyClientRuntime, ws: &WorkspaceId, act: &str) -> PortResult<Value> {
            Box::pin(test_e2ee_json(rt, ws, act, json!({}))).await
        }
        async fn start_iso(
            dir: &std::path::Path,
            profile: &ServerProfile,
            clock: &Arc<VirtualClock>,
            host_token: &Arc<Mutex<Option<String>>>,
            kek: SharedKekPort,
            tok: Option<&str>,
        ) -> (Arc<LodyClientRuntime>, Arc<LoroE2eeRuntimeEngine>) {
            Box::pin(start_connected_test_runtime(
                dir,
                "m-iso",
                profile,
                clock,
                Arc::clone(host_token),
                kek,
                tok,
            ))
            .await
        }

        // 1. Account A starts via real connected assembly, pins ws-plain, pairs ws-alpha, opens & writes doc, and works offline.
        let kek_a = SharedKekPort::default();
        let (rt_a1, _) = start_iso(
            dir_a.path(),
            &profile,
            &clock,
            &host_token,
            kek_a.clone(),
            Some("tok-alpha-1"),
        )
        .await;
        let ws_a = WorkspaceId("ws-alpha".into());
        let ws_b = WorkspaceId("ws-beta".into());
        let ws_plain = WorkspaceId("ws-plain".into());
        let doc_a = "ws::ws-alpha::today-alpha-2026-12-13";
        let doc_plain = "ws::ws-plain::today-plain-2026-12-13";
        test_ws_attach_plain(&rt_a1, &ws_plain)
            .await
            .expect("attach plain");
        test_ws_sync(&rt_a1, &ws_plain).await.expect("sync plain");
        let init_a = e2ee(&rt_a1, &ws_a, "pair_initiate")
            .await
            .expect("pair_initiate A");
        assert_eq!(init_a["account"], "acct-alpha");
        let code = init_a["pairingCode"].as_str().expect("code");
        peers[0].1.approve_pairing(code).await.expect("approve A");
        assert_eq!(
            Box::pin(peers[0].1.rotate_epoch(RotationKind::PublishEpoch))
                .await
                .expect("rot A"),
            1
        );
        let comp_a = e2ee(&rt_a1, &ws_a, "pair_complete")
            .await
            .expect("complete A");
        let genesis_a = comp_a["genesisHash"]
            .as_str()
            .expect("genesisHash A")
            .to_string();
        drop(
            e2ee(&rt_a1, &ws_a, "sync_envelopes")
                .await
                .expect("sync_envelopes A"),
        );
        let author_a = TestLoroDocAuthor::new(&clock, "ws-alpha", "acct-alpha", "2026-12-13");
        let author_plain = TestLoroDocAuthor::new(&clock, "ws-plain", "acct-alpha", "2026-12-13");
        drop(
            rt_a1
                .doc_bridge()
                .open_doc(doc_a)
                .await
                .expect("open encrypted doc A"),
        );
        rt_a1
            .doc_bridge()
            .apply_local_update(doc_a, author_a.next_update("alpha-write-1"))
            .await
            .expect("local encrypted write A");
        let snap_a1 = rt_a1
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("read back encrypted doc A after write 1");
        assert_eq!(
            decode_today_doc_texts(&clock, &snap_a1),
            vec!["alpha-write-1".to_string()]
        );
        assert!(
            hub_state
                .lock()
                .await
                .http_calls
                .iter()
                .any(|(p, t)| p == "e2eeContent:contentStreamsToken" && t == "tok-alpha-1")
        );

        // 1b. Same-account host token refresh ("tok-alpha-1" -> "tok-alpha-2") continues seamlessly on the SAME runtime!
        *host_token.lock() = Some("tok-alpha-2".into());
        hub_state.lock().await.http_calls.clear();
        test_ws_sync(&rt_a1, &ws_a)
            .await
            .expect("same-account refresh sync continues");
        rt_a1
            .doc_bridge()
            .apply_local_update(doc_a, author_a.next_update("alpha-refresh-2"))
            .await
            .expect("same-account refresh write continues");
        let snap_a2 = rt_a1
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("read back encrypted doc A after write 2");
        let texts_a2 = decode_today_doc_texts(&clock, &snap_a2);
        assert!(
            texts_a2.iter().any(|t| t == "alpha-write-1")
                && texts_a2.iter().any(|t| t == "alpha-refresh-2"),
            "expected both encrypted updates in doc A, got {texts_a2:?}"
        );
        assert!(
            hub_state
                .lock()
                .await
                .http_calls
                .iter()
                .any(|(p, t)| p == "e2eeContent:contentStreamsToken" && t == "tok-alpha-2")
        );

        // 2. Cross-account host switch ("tok-beta-1") fences immediately with zero HTTP calls on acct-alpha, while plaintext read+write keep working.
        *host_token.lock() = Some("tok-beta-1".into());
        hub_state.lock().await.http_calls.clear();
        let rejected_a = TestLoroDocAuthor::new(&clock, "ws-alpha", "acct-beta", "2026-12-13");
        for err in [
            test_ws_sync(&rt_a1, &ws_a)
                .await
                .expect_err("sync rejected"),
            rt_a1
                .doc_bridge()
                .open_doc(doc_a)
                .await
                .map(|_| ())
                .expect_err("read rejected"),
            rt_a1
                .doc_bridge()
                .apply_local_update(doc_a, rejected_a.next_update("alpha-fenced-reject"))
                .await
                .map(|_| ())
                .expect_err("write rejected"),
            e2ee(&rt_a1, &ws_a, "pair_discover_workspaces")
                .await
                .map(|_| ())
                .expect_err("discover rejected"),
        ] {
            assert_eq!(err.kind, PortErrorKind::Unauthorized);
        }
        let fence_calls = hub_state.lock().await;
        assert!(
            !fence_calls
                .http_calls
                .iter()
                .any(|(p, _)| p != "deviceAuth:listMyWorkspacesForCliToken"),
            "fenced runtime must send zero workspace HTTP requests after cross-account verify ({})",
            summarize_http_calls("cross_account_fence", &fence_calls.http_calls)
        );
        drop(fence_calls);
        drop(
            rt_a1
                .doc_bridge()
                .open_doc(doc_plain)
                .await
                .expect("plaintext read unaffected when fenced"),
        );
        rt_a1
            .doc_bridge()
            .apply_local_update(doc_plain, author_plain.next_update("plain-write-1"))
            .await
            .expect("plaintext write unaffected when fenced");
        let snap_plain = rt_a1
            .doc_bridge()
            .open_doc(doc_plain)
            .await
            .expect("read back plaintext doc");
        assert_eq!(
            decode_today_doc_texts(&clock, &snap_plain),
            vec!["plain-write-1".to_string()]
        );
        rt_a1.stop().await.expect("stop a1");
        drop(rt_a1);

        // 3. Logout (None) also fences with zero HTTP calls; same-runtime stop()->start() resets and unlocks B.
        *host_token.lock() = Some("tok-alpha-1".into());
        let (rt_out, _) = start_iso(
            dir_a.path(),
            &profile,
            &clock,
            &host_token,
            kek_a.clone(),
            Some("tok-alpha-1"),
        )
        .await;
        assert_eq!(
            e2ee(&rt_out, &ws_a, "unlock")
                .await
                .expect_err("unpinned cold unlock fails closed without catalog pin or genesisHash")
                .kind,
            PortErrorKind::NotFound
        );
        drop(
            rt_out
                .execute(ClientCommand::Workspace {
                    action: "pin_security_mode".to_string(),
                    workspace_id: Some(ws_a.clone()),
                    payload: json!({
                        "mode": "encrypted",
                        "genesis_hash": genesis_a,
                    }),
                })
                .await
                .expect("re-seed persisted encrypted pin on cold reopen"),
        );
        drop(e2ee(&rt_out, &ws_a, "unlock").await.expect("unlock rt_out"));
        let snap_reopen = rt_out
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("returning account reads persisted encrypted doc after cold reopen");
        let texts_reopen = decode_today_doc_texts(&clock, &snap_reopen);
        assert!(
            texts_reopen.iter().any(|t| t == "alpha-write-1")
                && texts_reopen.iter().any(|t| t == "alpha-refresh-2")
                && !texts_reopen.iter().any(|t| t == "alpha-fenced-reject"),
            "unexpected persisted encrypted doc texts after cold reopen: {texts_reopen:?}"
        );
        *host_token.lock() = None;
        hub_state.lock().await.http_calls.clear();
        assert_eq!(
            test_ws_sync(&rt_out, &ws_a)
                .await
                .expect_err("logout sync")
                .kind,
            PortErrorKind::Unauthorized
        );
        assert_eq!(
            rt_out
                .doc_bridge()
                .open_doc(doc_a)
                .await
                .expect_err("logout read")
                .kind,
            PortErrorKind::Unauthorized
        );
        assert_zero_http_since("logout_offline", &hub_state.lock().await.http_calls, 0);

        // Same runtime stop()->start() restores lifecycle cleanliness after fence.
        rt_out.stop().await.expect("stop out");
        *host_token.lock() = Some("tok-alpha-2".into());
        rt_out
            .start(ClientStartConfig {
                server_profile: profile.clone(),
                base_data_dir: dir_a.path().to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("restart same runtime after stop");
        drop(
            e2ee(&rt_out, &ws_a, "unlock")
                .await
                .expect("unlock restarted same runtime"),
        );
        let snap_restarted = rt_out
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("open doc after stop->start refresh on same runtime");
        let texts_restarted = decode_today_doc_texts(&clock, &snap_restarted);
        assert!(
            texts_restarted.iter().any(|t| t == "alpha-write-1")
                && texts_restarted.iter().any(|t| t == "alpha-refresh-2")
                && !texts_restarted.iter().any(|t| t == "alpha-fenced-reject"),
            "unexpected persisted encrypted doc texts after restart: {texts_restarted:?}"
        );
        rt_out.stop().await.expect("stop restarted");
        drop(rt_out);

        // 4. Account B sequentially uses isolated store and tok-beta-1.
        *host_token.lock() = Some("tok-beta-1".into());
        let (rt_b, _) = start_iso(
            dir_b.path(),
            &profile,
            &clock,
            &host_token,
            SharedKekPort::default(),
            Some("tok-beta-1"),
        )
        .await;
        assert_eq!(
            e2ee(&rt_b, &ws_b, "pair_discover_workspaces")
                .await
                .expect("discover B")["workspaces"][0]["workspaceId"],
            "ws-beta"
        );
        assert_eq!(
            e2ee(&rt_b, &ws_b, "pair_initiate")
                .await
                .expect("initiate B")["account"],
            "acct-beta"
        );
        rt_b.stop().await.expect("stop b");
        server_task.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_desktop_host_profile_switch_and_stop_start_never_deadlock_and_align_identity()
     {
        use lody_app_protocol::{
            APP_PROTOCOL_VERSION, ClientCommandDto, ClientExecuteParams, ClientExecuteResult,
            ClientReplyDto, ClientRole, DaemonStartParams, DaemonStopParams, HostAuthTokenParams,
            InitializeParams, InitializedNotification, JsonRpcNotification, JsonRpcRequest,
            JsonRpcResponse, METHOD_CLIENT_EXECUTE, METHOD_DAEMON_START, METHOD_DAEMON_STOP,
            METHOD_HOST_AUTH_TOKEN, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_PROFILE_SWITCH,
            METHOD_UI_MINT_TOKEN, ProfileSwitchParams, RequestId, UiMintTokenParams,
            UiMintTokenResult,
        };
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let dir = tempfile::tempdir().expect("dir");
        let cloud = Arc::new(loro_e2ee::SimControlCloud::default());
        let mid = [0x22u8; 16];
        let _peers = setup_connected_test_peers(
            &cloud,
            "test-dh-ctrl",
            &[("ws-alpha", [0x11u8; 32]), ("ws-beta", [0x33u8; 32])],
            mid,
        )
        .await;
        let hub_state = Arc::new(AsyncMutex::new(ConnectedTestHub {
            groups: HashMap::from([
                ("ws-alpha".into(), (_peers[0].2, "acct-alpha")),
                ("ws-beta".into(), (_peers[1].2, "acct-beta")),
            ]),
            token_accounts: HashMap::from([
                ("tok-stale-A".into(), "acct-alpha"),
                ("tok-alpha-1".into(), "acct-alpha"),
                ("tok-alpha-2".into(), "acct-alpha"),
                ("tok-beta-1".into(), "acct-beta"),
            ]),
            member_id: mid,
            ..ConnectedTestHub::default()
        }));
        let (origin, http_task) =
            spawn_connected_test_hub(Arc::clone(&cloud), Arc::clone(&hub_state)).await;
        let profile = connected_test_profile("test-dh-ctrl", &origin);
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids = Arc::new(SequentialIdGenerator::new(1));

        let mut cfg = AppServerAssemblyConfig::new(
            dir.path().to_path_buf(),
            "dh-secret-1".into(),
            None,
            clock,
            ids,
        );
        // Deliberately keep 10s reverse RPC timeout and stale startup token "tok-stale-A" while host holds "tok-beta-1".
        cfg.reverse_rpc_timeout = Duration::from_secs(10);
        cfg.server_profile = Some(profile.clone());
        cfg.bearer_token = Some("tok-stale-A".into());
        cfg.initial_agent_subsystem_enabled = false;
        cfg.daemon_config.use_storage_lease = false;
        let state = build_assembled_server_state(cfg)
            .await
            .expect("build state");

        let (dh_client, dh_server) = tokio::io::duplex(65_536);
        let (ui_client, ui_server) = tokio::io::duplex(65_536);
        let s1 = Arc::clone(&state);
        let dh_srv_task = tokio::spawn(async move {
            let (r, w) = tokio::io::split(dh_server);
            drop(crate::transport::serve_ndjson_stream(r, w, s1, "dh-conn-1".into()).await);
        });
        let s2 = Arc::clone(&state);
        let ui_srv_task = tokio::spawn(async move {
            let (r, w) = tokio::io::split(ui_server);
            drop(crate::transport::serve_ndjson_stream(r, w, s2, "ui-conn-1".into()).await);
        });

        let (dh_r, mut dh_w) = tokio::io::split(dh_client);
        let mut dh_lines = BufReader::new(dh_r).lines();
        let host_token = Arc::new(Mutex::new(Some("tok-beta-1".to_string())));
        let host_auth_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        async fn send_ndjson<T: serde::Serialize>(
            w: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>,
            v: &T,
        ) {
            let line = format!("{}\n", serde_json::to_string(v).expect("ser"));
            w.write_all(line.as_bytes()).await.expect("write");
        }
        async fn dh_rpc(
            w: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>,
            lines: &mut tokio::io::Lines<BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>>,
            id: i64,
            method: &str,
            params: Value,
            htok: &Arc<Mutex<Option<String>>>,
            hcalls: &Arc<std::sync::atomic::AtomicUsize>,
        ) -> JsonRpcResponse {
            let req = JsonRpcRequest::new(RequestId::Number(id), method, Some(params));
            let raw = format!("{}\n", serde_json::to_string(&req).expect("ser"));
            w.write_all(raw.as_bytes()).await.expect("write");
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let line = lines.next_line().await.expect("read").expect("eof");
                    let v: Value = serde_json::from_str(&line).expect("json");
                    if v.get("method").and_then(Value::as_str) == Some(METHOD_HOST_AUTH_TOKEN) {
                        hcalls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let rreq: JsonRpcRequest = serde_json::from_value(v).expect("rreq");
                        let p: HostAuthTokenParams =
                            serde_json::from_value(rreq.params.unwrap_or_default()).expect("p");
                        assert!(!p.server_id.is_empty());
                        let tok = htok.lock().clone();
                        let resp = JsonRpcResponse::ok(rreq.id, json!({ "token": tok }));
                        let out = format!("{}\n", serde_json::to_string(&resp).expect("ser"));
                        w.write_all(out.as_bytes()).await.expect("write");
                        continue;
                    }
                    if v.get("id").is_some() {
                        return serde_json::from_value::<JsonRpcResponse>(v).expect("resp");
                    }
                }
            })
            .await
            .expect("desktop host RPC must not deadlock for 10s reverse timeout")
        }

        // Handshake DesktopHost & mint UI token.
        let init_r = dh_rpc(
            &mut dh_w,
            &mut dh_lines,
            1,
            METHOD_INITIALIZE,
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::DesktopHost,
                token: "dh-secret-1".into(),
                client_instance_id: "dh-1".into(),
                invocation_token: None,
                capabilities: vec![],
                client_name: None,
                client_version: None,
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("ser"),
            &host_token,
            &host_auth_calls,
        )
        .await;
        assert!(init_r.error.is_none());
        send_ndjson(
            &mut dh_w,
            &JsonRpcNotification::new(
                METHOD_INITIALIZED,
                Some(
                    serde_json::to_value(InitializedNotification::new(
                        APP_PROTOCOL_VERSION,
                        ClientRole::DesktopHost,
                    ))
                    .expect("ser"),
                ),
            ),
        )
        .await;

        let mint_r = dh_rpc(
            &mut dh_w,
            &mut dh_lines,
            2,
            METHOD_UI_MINT_TOKEN,
            serde_json::to_value(UiMintTokenParams {
                window_label: Some("w".into()),
                ttl_ms: Some(60_000),
            })
            .expect("ser"),
            &host_token,
            &host_auth_calls,
        )
        .await;
        let minted: UiMintTokenResult =
            serde_json::from_value(mint_r.result.expect("mint")).expect("dec");

        // Connect UiClient over second duplex stream.
        let (ui_r, mut ui_w) = tokio::io::split(ui_client);
        let mut ui_lines = BufReader::new(ui_r).lines();
        send_ndjson(
            &mut ui_w,
            &JsonRpcRequest::new(
                RequestId::Number(1),
                METHOD_INITIALIZE,
                Some(
                    serde_json::to_value(InitializeParams {
                        protocol_version: APP_PROTOCOL_VERSION,
                        role: ClientRole::UiClient,
                        token: minted.ui_token,
                        client_instance_id: "ui-1".into(),
                        invocation_token: None,
                        capabilities: vec![],
                        client_name: None,
                        client_version: None,
                        resume_connection_id: None,
                        last_ack_id: None,
                    })
                    .expect("ser"),
                ),
            ),
        )
        .await;
        drop(ui_lines.next_line().await.expect("ui init").expect("eof"));
        send_ndjson(
            &mut ui_w,
            &JsonRpcNotification::new(
                METHOD_INITIALIZED,
                Some(
                    serde_json::to_value(InitializedNotification::new(
                        APP_PROTOCOL_VERSION,
                        ClientRole::UiClient,
                    ))
                    .expect("ser"),
                ),
            ),
        )
        .await;

        // Spawn DesktopHost background responder ONLY when not calling dh_rpc, so daemon/start & profile/switch test proves zero self-deadlock!
        let start_r = dh_rpc(
            &mut dh_w,
            &mut dh_lines,
            3,
            METHOD_DAEMON_START,
            serde_json::to_value(DaemonStartParams {
                workspace_id: None,
                read_only_offline: false,
            })
            .expect("ser"),
            &host_token,
            &host_auth_calls,
        )
        .await;
        assert!(start_r.error.is_none());
        let disc_json = serde_json::to_string(&profile.discovery).expect("disc");
        let switch_r = dh_rpc(
            &mut dh_w,
            &mut dh_lines,
            4,
            METHOD_PROFILE_SWITCH,
            serde_json::to_value(ProfileSwitchParams {
                server_id: profile.server_id.0.clone(),
                server_origin: Some(profile.server_origin.clone()),
                discovery_json: Some(disc_json.clone()),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .expect("ser"),
            &host_token,
            &host_auth_calls,
        )
        .await;
        assert!(switch_r.error.is_none());
        assert_eq!(
            host_auth_calls.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "daemon/start and profile/switch must not callback host/auth-token during serial startup"
        );

        // Now run DesktopHost reverse-RPC listener concurrently while UiClient executes encrypted ops.
        let dh_stop = Arc::new(tokio::sync::Notify::new());
        let dh_stop_rx = Arc::clone(&dh_stop);
        let htok_bg = Arc::clone(&host_token);
        let dh_loop = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = dh_stop_rx.notified() => break (dh_w, dh_lines),
                    res = dh_lines.next_line() => {
                        let line = res.expect("read").expect("eof");
                        let v: Value = serde_json::from_str(&line).expect("json");
                        if v.get("method").and_then(Value::as_str) == Some(METHOD_HOST_AUTH_TOKEN) {
                            let rreq: JsonRpcRequest = serde_json::from_value(v).expect("rreq");
                            let tok = htok_bg.lock().clone();
                            let resp = JsonRpcResponse::ok(rreq.id, json!({ "token": tok }));
                            let out = format!("{}\n", serde_json::to_string(&resp).expect("ser"));
                            dh_w.write_all(out.as_bytes()).await.expect("write");
                        }
                    }
                }
            }
        });

        async fn ui_exec(
            w: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>,
            lines: &mut tokio::io::Lines<BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>>,
            id: i64,
            cmd: ClientCommandDto,
        ) -> JsonRpcResponse {
            let req = JsonRpcRequest::new(
                RequestId::Number(id),
                METHOD_CLIENT_EXECUTE,
                Some(serde_json::to_value(ClientExecuteParams { command: cmd }).expect("ser")),
            );
            let out = format!("{}\n", serde_json::to_string(&req).expect("ser"));
            w.write_all(out.as_bytes()).await.expect("write");
            loop {
                let line = lines.next_line().await.expect("read").expect("eof");
                let v: Value = serde_json::from_str(&line).expect("json");
                if v.get("id").is_some() {
                    return serde_json::from_value::<JsonRpcResponse>(v).expect("resp");
                }
            }
        }

        // Host holds "tok-beta-1" while startup config held stale "tok-stale-A": first E2EE op binds "acct-beta"!
        let init_beta = ui_exec(
            &mut ui_w,
            &mut ui_lines,
            2,
            ClientCommandDto::E2ee {
                action: "pair_initiate".into(),
                workspace_id: WorkspaceId("ws-beta".into()),
                payload: json!({}),
            },
        )
        .await;
        assert!(
            init_beta.error.is_none(),
            "expected Ok, got {:?}",
            init_beta.error
        );
        let ClientExecuteResult {
            reply: ClientReplyDto::Json { data: d_beta, .. },
        } = serde_json::from_value(init_beta.result.expect("res")).expect("dec")
        else {
            panic!("json");
        };
        assert_eq!(d_beta["account"], "acct-beta");

        // Switch host token to "tok-alpha-1" without profile/switch -> fenced immediately!
        *host_token.lock() = Some("tok-alpha-1".into());
        let fenced_r = ui_exec(
            &mut ui_w,
            &mut ui_lines,
            3,
            ClientCommandDto::E2ee {
                action: "pair_discover_workspaces".into(),
                workspace_id: WorkspaceId("ws-alpha".into()),
                payload: json!({}),
            },
        )
        .await;
        assert!(
            fenced_r.error.is_some(),
            "same-process account switch must fence"
        );

        // Stop bg loop, execute real daemon/stop + daemon/start (and profile/switch) on SAME AppServerState -> Account A pairs & succeeds!
        dh_stop.notify_one();
        let (mut dh_w, mut dh_lines) = dh_loop.await.expect("dh_loop");
        assert!(
            dh_rpc(
                &mut dh_w,
                &mut dh_lines,
                5,
                METHOD_DAEMON_STOP,
                serde_json::to_value(DaemonStopParams::default()).expect("ser"),
                &host_token,
                &host_auth_calls,
            )
            .await
            .error
            .is_none()
        );
        assert!(
            dh_rpc(
                &mut dh_w,
                &mut dh_lines,
                6,
                METHOD_PROFILE_SWITCH,
                serde_json::to_value(ProfileSwitchParams {
                    server_id: profile.server_id.0.clone(),
                    server_origin: Some(profile.server_origin.clone()),
                    discovery_json: Some(disc_json),
                    initial_workspace_id: None,
                    read_only_offline: false,
                })
                .expect("ser"),
                &host_token,
                &host_auth_calls,
            )
            .await
            .error
            .is_none()
        );
        let dh_loop2 = tokio::spawn(async move {
            while let Ok(Some(line)) = dh_lines.next_line().await {
                let v: Value = serde_json::from_str(&line).expect("json");
                if v.get("method").and_then(Value::as_str) == Some(METHOD_HOST_AUTH_TOKEN) {
                    let rreq: JsonRpcRequest = serde_json::from_value(v).expect("rreq");
                    let tok = host_token.lock().clone();
                    let resp = JsonRpcResponse::ok(rreq.id, json!({ "token": tok }));
                    let out = format!("{}\n", serde_json::to_string(&resp).expect("ser"));
                    if dh_w.write_all(out.as_bytes()).await.is_err() {
                        break;
                    }
                }
            }
        });
        let init_alpha = ui_exec(
            &mut ui_w,
            &mut ui_lines,
            4,
            ClientCommandDto::E2ee {
                action: "pair_initiate".into(),
                workspace_id: WorkspaceId("ws-alpha".into()),
                payload: json!({}),
            },
        )
        .await;
        assert!(init_alpha.error.is_none());
        let ClientExecuteResult {
            reply: ClientReplyDto::Json { data: d_alpha, .. },
        } = serde_json::from_value(init_alpha.result.expect("res")).expect("dec")
        else {
            panic!("json");
        };
        assert_eq!(d_alpha["account"], "acct-alpha");

        dh_srv_task.abort();
        ui_srv_task.abort();
        dh_loop2.abort();
        http_task.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_runtime_aborts_inflight_discovery_pairing_and_stream_mint_on_account_switch()
    {
        use loro_e2ee::{RotationKind, SimControlCloud};
        use tokio::sync::Notify;

        let dir = tempfile::tempdir().expect("dir");
        let cloud = Arc::new(SimControlCloud::default());
        let mid = [0x22u8; 16];
        let peers =
            setup_connected_test_peers(&cloud, "test-inflight", &[("ws-alpha", [0x11u8; 32])], mid)
                .await;
        let hub_state = Arc::new(AsyncMutex::new(ConnectedTestHub {
            groups: HashMap::from([("ws-alpha".into(), (peers[0].2, "acct-alpha"))]),
            token_accounts: HashMap::from([
                ("tok-alpha-1".into(), "acct-alpha"),
                ("tok-alpha-2".into(), "acct-alpha"),
                ("tok-beta-1".into(), "acct-beta"),
            ]),
            member_id: mid,
            ..ConnectedTestHub::default()
        }));
        let (origin, srv_task) =
            spawn_connected_test_hub(Arc::clone(&cloud), Arc::clone(&hub_state)).await;
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = connected_test_profile("test-inflight", &origin);
        let ws_a = WorkspaceId("ws-alpha".into());

        // 1. In-flight pair_initiate paused at e2eeAccountPairing:submit while host switches to B -> no PendingPairingEntry stored!
        let host_tok = Arc::new(Mutex::new(Some("tok-alpha-1".into())));
        let (rt, _) = start_connected_test_runtime(
            dir.path(),
            "m-inf",
            &profile,
            &clock,
            Arc::clone(&host_tok),
            SharedKekPort::default(),
            Some("tok-alpha-1"),
        )
        .await;
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        hub_state.lock().await.pause = Some((
            "e2eeAccountPairing:submit",
            Arc::clone(&entered),
            Arc::clone(&release),
        ));
        let rt_c = Arc::clone(&rt);
        let ws_c = ws_a.clone();
        let pending_init =
            tokio::spawn(
                async move { test_e2ee_json(&rt_c, &ws_c, "pair_initiate", json!({})).await },
            );
        entered.notified().await;
        *host_tok.lock() = Some("tok-beta-1".into());
        release.notify_one();
        assert_eq!(
            pending_init
                .await
                .expect("join")
                .expect_err("inflight pair_initiate must reject")
                .kind,
            PortErrorKind::Unauthorized
        );
        rt.stop().await.expect("stop");

        // 2. Restart cleanly under tok-alpha-1, complete pairing, then pause at e2eeContent:contentStreamsToken during sync while switching to B -> stream grant rejected!
        *host_tok.lock() = Some("tok-alpha-1".into());
        rt.start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("restart");
        hub_state.lock().await.pause = None;
        let init_ok = test_e2ee_json(&rt, &ws_a, "pair_initiate", json!({}))
            .await
            .expect("pair_initiate");
        peers[0]
            .1
            .approve_pairing(init_ok["pairingCode"].as_str().expect("code"))
            .await
            .expect("approve");
        assert_eq!(
            Box::pin(peers[0].1.rotate_epoch(RotationKind::PublishEpoch))
                .await
                .expect("rot"),
            1
        );
        drop(
            test_e2ee_json(&rt, &ws_a, "pair_complete", json!({}))
                .await
                .expect("complete"),
        );
        drop(
            test_e2ee_json(&rt, &ws_a, "sync_envelopes", json!({}))
                .await
                .expect("sync_env"),
        );

        let ent_m = Arc::new(Notify::new());
        let rel_m = Arc::new(Notify::new());
        hub_state.lock().await.pause = Some((
            "e2eeContent:contentStreamsToken",
            Arc::clone(&ent_m),
            Arc::clone(&rel_m),
        ));
        let rt_s = Arc::clone(&rt);
        let ws_s = ws_a.clone();
        let pending_sync = tokio::spawn(async move { test_ws_sync(&rt_s, &ws_s).await });
        ent_m.notified().await;
        *host_tok.lock() = Some("tok-beta-1".into());
        rel_m.notify_one();
        assert_eq!(
            pending_sync
                .await
                .expect("join")
                .expect_err("inflight stream mint must reject")
                .kind,
            PortErrorKind::Unauthorized
        );
        rt.stop().await.expect("stop");

        // 3. Restart under tok-alpha-1 and pause pair_discover_workspaces at e2eeMembers:workspaces while switching to B -> rejected!
        *host_tok.lock() = Some("tok-alpha-1".into());
        rt.start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("restart 2");
        let ent_d = Arc::new(Notify::new());
        let rel_d = Arc::new(Notify::new());
        hub_state.lock().await.pause = Some((
            "e2eeMembers:workspaces",
            Arc::clone(&ent_d),
            Arc::clone(&rel_d),
        ));
        let rt_d = Arc::clone(&rt);
        let ws_d = ws_a.clone();
        let pending_disc = tokio::spawn(async move {
            test_e2ee_json(&rt_d, &ws_d, "pair_discover_workspaces", json!({})).await
        });
        ent_d.notified().await;
        *host_tok.lock() = Some("tok-beta-1".into());
        rel_d.notify_one();
        assert_eq!(
            pending_disc
                .await
                .expect("join")
                .expect_err("inflight discover must reject")
                .kind,
            PortErrorKind::Unauthorized
        );
        rt.stop().await.expect("stop");

        srv_task.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_offline_profile_switch_preserves_same_account_and_blocks_switched_or_signed_out_account()
     {
        use crate::ports::HostControlPort;
        use lody_app_protocol::ProfileSwitchParams;
        use loro_e2ee::{RotationKind, SimControlCloud};

        let dir = tempfile::tempdir().expect("dir");
        let cloud = Arc::new(SimControlCloud::default());
        let mid = [0x22u8; 16];
        let peers = setup_connected_test_peers(
            &cloud,
            "test-offline-switch",
            &[("ws-alpha", [0x11u8; 32])],
            mid,
        )
        .await;
        let hub_state = Arc::new(AsyncMutex::new(ConnectedTestHub {
            groups: HashMap::from([("ws-alpha".into(), (peers[0].2, "acct-alpha"))]),
            token_accounts: HashMap::from([
                ("tok-alpha-1".into(), "acct-alpha"),
                ("tok-alpha-2".into(), "acct-alpha"),
                ("tok-beta-1".into(), "acct-beta"),
            ]),
            member_id: mid,
            plaintext_workspaces: vec!["ws-plain"],
            ..ConnectedTestHub::default()
        }));
        let (origin, srv_task) =
            spawn_connected_test_hub(Arc::clone(&cloud), Arc::clone(&hub_state)).await;
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = connected_test_profile("test-offline-switch", &origin);
        let disc_json = serde_json::to_string(&profile.discovery).expect("disc");
        let ws_a = WorkspaceId("ws-alpha".into());
        let ws_plain = WorkspaceId("ws-plain".into());
        let doc_a = "ws::ws-alpha::today-alpha-offline";
        let doc_plain = "ws::ws-plain::today-plain-offline";

        let host_tok = Arc::new(Mutex::new(Some("tok-alpha-1".into())));
        let (rt, _) = start_connected_test_runtime(
            dir.path(),
            "m-off-sw",
            &profile,
            &clock,
            Arc::clone(&host_tok),
            SharedKekPort::default(),
            Some("tok-alpha-1"),
        )
        .await;
        let host_ctrl = DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            Arc::clone(&rt) as Arc<dyn LodyClientPort>,
        );
        let switch_params = |offline: bool| ProfileSwitchParams {
            server_id: profile.server_id.0.clone(),
            server_origin: Some(profile.server_origin.clone()),
            discovery_json: Some(disc_json.clone()),
            initial_workspace_id: None,
            read_only_offline: offline,
        };

        // 1. Account A pairs, unlocks, and writes ws-alpha + attaches ws-plain online.
        test_ws_attach_plain(&rt, &ws_plain)
            .await
            .expect("attach plain");
        drop(
            rt.doc_bridge()
                .open_doc(doc_plain)
                .await
                .expect("open plain"),
        );
        let init_a = test_e2ee_json(&rt, &ws_a, "pair_initiate", json!({}))
            .await
            .expect("pair_initiate A");
        peers[0]
            .1
            .approve_pairing(init_a["pairingCode"].as_str().expect("code"))
            .await
            .expect("approve A");
        assert_eq!(
            Box::pin(peers[0].1.rotate_epoch(RotationKind::PublishEpoch))
                .await
                .expect("rotate A"),
            1
        );
        drop(
            test_e2ee_json(&rt, &ws_a, "pair_complete", json!({}))
                .await
                .expect("complete A"),
        );
        drop(
            test_e2ee_json(&rt, &ws_a, "sync_envelopes", json!({}))
                .await
                .expect("sync A"),
        );
        let author_off = TestLoroDocAuthor::new(&clock, "ws-alpha", "acct-alpha", "2026-12-13");
        drop(rt.doc_bridge().open_doc(doc_a).await.expect("open E2EE A"));
        rt.doc_bridge()
            .apply_local_update(doc_a, author_off.next_update("offline-write-1"))
            .await
            .expect("write E2EE A");
        let snap_off_1 = rt
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("read back E2EE A before offline switch");
        assert_eq!(
            decode_today_doc_texts(&clock, &snap_off_1),
            vec!["offline-write-1".to_string()]
        );

        // 2. Same-account profile/switch(readOnlyOffline=true) preserves offline unlock, doc read/write, and plaintext access with 0 HTTP calls across transition and offline ops.
        let pre_offline_http = hub_state.lock().await.http_calls.len();
        assert!(pre_offline_http > 0, "expected pre-switch HTTP calls");
        drop(
            Box::pin(host_ctrl.switch_profile(switch_params(true)))
                .await
                .expect("same-account offline switch"),
        );
        assert_zero_http_since(
            "same_account_switch_offline",
            &hub_state.lock().await.http_calls,
            pre_offline_http,
        );
        let unlocked = test_e2ee_json(&rt, &ws_a, "unlock", json!({}))
            .await
            .expect("same-account offline unlock");
        assert_eq!(unlocked["locked"], false);
        assert_eq!(
            test_e2ee_json(&rt, &ws_a, "pair_discover_workspaces", json!({}))
                .await
                .expect_err("offline pair_discover_workspaces unavailable")
                .kind,
            PortErrorKind::Unavailable
        );
        let snap_off_read = rt
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("same-account offline open");
        assert_eq!(
            decode_today_doc_texts(&clock, &snap_off_read),
            vec!["offline-write-1".to_string()]
        );
        rt.doc_bridge()
            .apply_local_update(doc_a, author_off.next_update("offline-write-2"))
            .await
            .expect("same-account offline write");
        let snap_off_2 = rt
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("read back same-account offline write");
        let texts_off_2 = decode_today_doc_texts(&clock, &snap_off_2);
        let has_off_1 = texts_off_2.iter().any(|t| t == "offline-write-1");
        let has_off_2 = texts_off_2.iter().any(|t| t == "offline-write-2");
        assert!(
            has_off_1 && has_off_2,
            "expected both offline writes in doc A (count={} has_write_1={has_off_1} has_write_2={has_off_2})",
            texts_off_2.len()
        );
        drop(
            rt.doc_bridge()
                .open_doc(doc_plain)
                .await
                .expect("offline plain open"),
        );
        assert_zero_http_since(
            "same_account_offline_ops",
            &hub_state.lock().await.http_calls,
            pre_offline_http,
        );

        // 3. Switched host account B + profile/switch(readOnlyOffline=true) must reject pair_discover_workspaces & unlock without HTTP calls or rebinding.
        *host_tok.lock() = Some("tok-beta-1".into());
        drop(
            Box::pin(host_ctrl.switch_profile(switch_params(true)))
                .await
                .expect("switched-account offline switch"),
        );
        let rejected_off = TestLoroDocAuthor::new(&clock, "ws-alpha", "acct-beta", "2026-12-13");
        for err in [
            test_e2ee_json(&rt, &ws_a, "pair_discover_workspaces", json!({}))
                .await
                .map(|_| ())
                .expect_err("switched offline discover rejected"),
            test_e2ee_json(&rt, &ws_a, "unlock", json!({}))
                .await
                .map(|_| ())
                .expect_err("switched unlock rejected"),
            rt.doc_bridge()
                .open_doc(doc_a)
                .await
                .map(|_| ())
                .expect_err("switched open rejected"),
            rt.doc_bridge()
                .apply_local_update(doc_a, rejected_off.next_update("switched-offline-reject"))
                .await
                .map(|_| ())
                .expect_err("switched write rejected"),
            test_ws_sync(&rt, &ws_a)
                .await
                .expect_err("switched ws sync rejected"),
        ] {
            assert_eq!(err.kind, PortErrorKind::Unauthorized);
        }
        assert_zero_http_since(
            "switched_account_offline_ops",
            &hub_state.lock().await.http_calls,
            pre_offline_http,
        );

        // 4. Signed-out host (None) + profile/switch(readOnlyOffline=true) must also reject all cached E2EE access offline with 0 HTTP calls.
        *host_tok.lock() = None;
        drop(
            Box::pin(host_ctrl.switch_profile(switch_params(true)))
                .await
                .expect("signed-out offline switch"),
        );
        for err in [
            test_e2ee_json(&rt, &ws_a, "unlock", json!({}))
                .await
                .map(|_| ())
                .expect_err("signed-out unlock rejected"),
            rt.doc_bridge()
                .open_doc(doc_a)
                .await
                .map(|_| ())
                .expect_err("signed-out open rejected"),
            rt.doc_bridge()
                .apply_local_update(doc_a, rejected_off.next_update("signed-out-offline-reject"))
                .await
                .map(|_| ())
                .expect_err("signed-out write rejected"),
            test_ws_sync(&rt, &ws_a)
                .await
                .expect_err("signed-out ws sync rejected"),
        ] {
            assert_eq!(err.kind, PortErrorKind::Unauthorized);
        }
        assert_zero_http_since(
            "signed_out_offline_ops",
            &hub_state.lock().await.http_calls,
            pre_offline_http,
        );

        // 5. Re-unlock online as A, verify persisted content excluded rejected writes, switch host to B, and call direct rt.start(read_only_offline=true) without stop() -> cleared unlocked state and rejected.
        *host_tok.lock() = Some("tok-alpha-1".into());
        drop(
            Box::pin(host_ctrl.switch_profile(switch_params(false)))
                .await
                .expect("restore online A"),
        );
        drop(
            test_e2ee_json(&rt, &ws_a, "unlock", json!({}))
                .await
                .expect("online re-unlock A"),
        );
        let snap_off_online = rt
            .doc_bridge()
            .open_doc(doc_a)
            .await
            .expect("read back E2EE A after online re-unlock");
        let texts_off_online = decode_today_doc_texts(&clock, &snap_off_online);
        let has_reopen_1 = texts_off_online.iter().any(|t| t == "offline-write-1");
        let has_reopen_2 = texts_off_online.iter().any(|t| t == "offline-write-2");
        let has_switched_rej = texts_off_online
            .iter()
            .any(|t| t == "switched-offline-reject");
        let has_signed_out_rej = texts_off_online
            .iter()
            .any(|t| t == "signed-out-offline-reject");
        assert!(
            has_reopen_1 && has_reopen_2 && !has_switched_rej && !has_signed_out_rej,
            "unexpected offline E2EE doc A texts after re-unlock (count={} has_write_1={has_reopen_1} has_write_2={has_reopen_2} has_switched_reject={has_switched_rej} has_signed_out_reject={has_signed_out_rej})",
            texts_off_online.len()
        );
        *host_tok.lock() = Some("tok-beta-1".into());
        let pre_direct_off = hub_state.lock().await.http_calls.len();
        Box::pin(rt.start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: true,
        }))
        .await
        .expect("direct offline start without stop");
        for err in [
            test_e2ee_json(&rt, &ws_a, "unlock", json!({}))
                .await
                .map(|_| ())
                .expect_err("direct start unlock rejected"),
            rt.doc_bridge()
                .open_doc(doc_a)
                .await
                .map(|_| ())
                .expect_err("direct start open rejected"),
            rt.doc_bridge()
                .apply_local_update(
                    doc_a,
                    rejected_off.next_update("direct-start-offline-reject"),
                )
                .await
                .map(|_| ())
                .expect_err("direct start write rejected"),
            test_ws_sync(&rt, &ws_a)
                .await
                .expect_err("direct start ws sync rejected"),
        ] {
            assert_eq!(err.kind, PortErrorKind::Unauthorized);
        }
        assert_zero_http_since(
            "direct_start_offline_ops",
            &hub_state.lock().await.http_calls,
            pre_direct_off,
        );
        rt.stop().await.expect("stop");

        srv_task.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_stale_async_ops_never_poison_restarted_session_and_unlock_only_blocks_switch()
     {
        use loro_e2ee::{RotationKind, SimControlCloud};
        use tokio::sync::Notify;

        let dir = tempfile::tempdir().expect("dir");
        let cloud = Arc::new(SimControlCloud::default());
        let mid = [0x22u8; 16];
        let peers = setup_connected_test_peers(
            &cloud,
            "test-gen-stale",
            &[("ws-alpha", [0x11u8; 32]), ("ws-beta", [0x33u8; 32])],
            mid,
        )
        .await;
        let hub_state = Arc::new(AsyncMutex::new(ConnectedTestHub {
            groups: HashMap::from([
                ("ws-alpha".into(), (peers[0].2, "acct-alpha")),
                ("ws-beta".into(), (peers[1].2, "acct-beta")),
            ]),
            token_accounts: HashMap::from([
                ("tok-alpha-1".into(), "acct-alpha"),
                ("tok-alpha-2".into(), "acct-alpha"),
                ("tok-beta-1".into(), "acct-beta"),
            ]),
            member_id: mid,
            ..ConnectedTestHub::default()
        }));
        let (origin, srv_task) =
            spawn_connected_test_hub(Arc::clone(&cloud), Arc::clone(&hub_state)).await;
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = connected_test_profile("test-gen-stale", &origin);
        let ws_a = WorkspaceId("ws-alpha".into());
        let ws_b = WorkspaceId("ws-beta".into());

        let host_tok = Arc::new(Mutex::new(Some("tok-alpha-1".into())));
        let (rt, _) = start_connected_test_runtime(
            dir.path(),
            "m-gen",
            &profile,
            &clock,
            Arc::clone(&host_tok),
            SharedKekPort::default(),
            Some("tok-alpha-1"),
        )
        .await;

        // 1. Pause 2nd current_user_id (inside resolve_authenticated_account) across stop() -> restart as B must reject late A without poisoning B.
        let ent_u = Arc::new(Notify::new());
        let rel_u = Arc::new(Notify::new());
        {
            let mut g = hub_state.lock().await;
            g.pause_skip = 1;
            g.pause = Some((
                "deviceAuth:listMyWorkspacesForCliToken",
                Arc::clone(&ent_u),
                Arc::clone(&rel_u),
            ));
        }
        let rt_u = Arc::clone(&rt);
        let ws_u = ws_a.clone();
        let stale_a_ok = tokio::spawn(async move {
            test_e2ee_json(&rt_u, &ws_u, "pair_discover_workspaces", json!({})).await
        });
        ent_u.notified().await;

        rt.stop()
            .await
            .expect("stop after stale user check started");
        {
            let mut g = hub_state.lock().await;
            g.pause = None;
            g.pause_skip = 0;
        }
        *host_tok.lock() = Some("tok-beta-1".into());
        rt.start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("restart B gen 2");

        let init_b = test_e2ee_json(&rt, &ws_b, "pair_initiate", json!({}))
            .await
            .expect("B initiates before stale A returns");
        assert_eq!(init_b["account"], "acct-beta");
        rel_u.notify_one();
        assert_eq!(
            stale_a_ok
                .await
                .expect("join")
                .expect_err("stale A discover must reject")
                .kind,
            PortErrorKind::Unauthorized
        );
        let disc_b = test_e2ee_json(&rt, &ws_b, "pair_discover_workspaces", json!({}))
            .await
            .expect("B remains unfenced after stale A completion");
        assert_eq!(disc_b["workspaces"][0]["workspaceId"], "ws-beta");
        rt.stop().await.expect("stop");

        // 2. Late error in A's pair_complete after stop() -> restart as B must not reinsert A's pending_pairing into B!
        *host_tok.lock() = Some("tok-alpha-1".into());
        rt.start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start A for pair_complete race");
        let init_a = test_e2ee_json(&rt, &ws_a, "pair_initiate", json!({}))
            .await
            .expect("pair_initiate A");
        peers[0]
            .1
            .approve_pairing(init_a["pairingCode"].as_str().expect("code"))
            .await
            .expect("approve A");
        assert_eq!(
            Box::pin(peers[0].1.rotate_epoch(RotationKind::PublishEpoch))
                .await
                .expect("rotate A"),
            1
        );
        let ent_c = Arc::new(Notify::new());
        let rel_c = Arc::new(Notify::new());
        {
            let mut g = hub_state.lock().await;
            g.pause = Some((
                "e2eeWorkspaces:history",
                Arc::clone(&ent_c),
                Arc::clone(&rel_c),
            ));
            g.force_error_path = Some("e2eeWorkspaces:history");
        }
        let rt_c = Arc::clone(&rt);
        let ws_c = ws_a.clone();
        let stale_complete =
            tokio::spawn(
                async move { test_e2ee_json(&rt_c, &ws_c, "pair_complete", json!({})).await },
            );
        ent_c.notified().await;

        rt.stop()
            .await
            .expect("stop A while pair_complete in flight");
        {
            let mut g = hub_state.lock().await;
            g.pause = None;
            g.force_error_path = None;
        }
        *host_tok.lock() = Some("tok-beta-1".into());
        rt.start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start B while A pair_complete finishes");
        rel_c.notify_one();
        assert_eq!(
            stale_complete
                .await
                .expect("join")
                .expect_err("stale pair_complete must reject")
                .kind,
            PortErrorKind::Unauthorized
        );
        // Verify B on ws-alpha still has no reinserted pending_pairing from A!
        let b_complete_after = test_e2ee_json(&rt, &ws_a, "pair_complete", json!({}))
            .await
            .expect_err("A's failed pending_pairing must not be restored into B's workspace");
        assert_eq!(b_complete_after.kind, PortErrorKind::Conflict);
        rt.stop().await.expect("stop B");

        // 3. Complete A properly, restart cleanly as A and ONLY unlock (bound_user_id == None) -> switching to B must fence!
        *host_tok.lock() = Some("tok-alpha-1".into());
        rt.start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("restart A to complete pairing");
        let init_a2 = test_e2ee_json(&rt, &ws_a, "pair_initiate", json!({}))
            .await
            .expect("pair_initiate A2");
        peers[0]
            .1
            .approve_pairing(init_a2["pairingCode"].as_str().expect("code2"))
            .await
            .expect("approve A2");
        assert_eq!(
            Box::pin(peers[0].1.rotate_epoch(RotationKind::PublishEpoch))
                .await
                .expect("rotate A2"),
            2
        );
        drop(
            test_e2ee_json(&rt, &ws_a, "pair_complete", json!({}))
                .await
                .expect("complete A2"),
        );
        drop(
            test_e2ee_json(&rt, &ws_a, "sync_envelopes", json!({}))
                .await
                .expect("sync A2"),
        );
        rt.stop().await.expect("stop A2");

        rt.start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start A unlock-only session");
        drop(
            test_e2ee_json(&rt, &ws_a, "unlock", json!({}))
                .await
                .expect("restart A unlock-only preserves verified same-account identity"),
        );
        // Same-account refresh (A -> A2) after unlock-only restart keeps read/write/sync working.
        *host_tok.lock() = Some("tok-alpha-2".into());
        test_ws_sync(&rt, &ws_a)
            .await
            .expect("same-account refresh after unlock-only must succeed");
        let author_unlock = TestLoroDocAuthor::new(&clock, "ws-alpha", "acct-alpha", "2026-12-13");
        drop(
            rt.doc_bridge()
                .open_doc("ws::ws-alpha::today-unlock-only")
                .await
                .expect("open doc after same-account refresh"),
        );
        rt.doc_bridge()
            .apply_local_update(
                "ws::ws-alpha::today-unlock-only",
                author_unlock.next_update("unlock-only-write-1"),
            )
            .await
            .expect("write doc after same-account refresh");
        let snap_unlock = rt
            .doc_bridge()
            .open_doc("ws::ws-alpha::today-unlock-only")
            .await
            .expect("read back unlock-only doc");
        assert_eq!(
            decode_today_doc_texts(&clock, &snap_unlock),
            vec!["unlock-only-write-1".to_string()]
        );

        // Switching to a different account B after unlock-only must still fence immediately.
        *host_tok.lock() = Some("tok-beta-1".into());
        for err in [
            test_ws_sync(&rt, &ws_a)
                .await
                .expect_err("sync after unlock-only switch must fence"),
            test_e2ee_json(&rt, &ws_a, "pair_discover_workspaces", json!({}))
                .await
                .map(|_| ())
                .expect_err("discover after unlock-only switch must fence"),
            rt.doc_bridge()
                .open_doc("ws::ws-alpha::today-unlock-only")
                .await
                .map(|_| ())
                .expect_err("doc open after unlock-only switch must fence"),
        ] {
            assert_eq!(err.kind, PortErrorKind::Unauthorized);
        }

        rt.stop().await.expect("stop final");
        srv_task.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_standalone_mode_and_live_auth_status_and_plaintext_sync_follow_host_state() {
        use loro_e2ee::SimControlCloud;

        struct StandaloneHostBridge;

        #[async_trait]
        impl ClientHostBridge for StandaloneHostBridge {
            fn is_host_connected(&self) -> bool {
                false
            }

            async fn current_auth_token(
                &self,
                _server_id: &ServerId,
            ) -> PortResult<Option<String>> {
                Err(PortError::capability_unavailable("host/auth-token"))
            }
        }

        let dir_sa = tempfile::tempdir().expect("dir_sa");
        let dir_con = tempfile::tempdir().expect("dir_con");
        let cloud = Arc::new(SimControlCloud::default());
        let mid = [0x22u8; 16];
        let peers =
            setup_connected_test_peers(&cloud, "test-sa-auth", &[("ws-alpha", [0x11u8; 32])], mid)
                .await;
        let hub_state = Arc::new(AsyncMutex::new(ConnectedTestHub {
            groups: HashMap::from([("ws-alpha".into(), (peers[0].2, "acct-alpha"))]),
            token_accounts: HashMap::from([
                ("tok-alpha-1".into(), "acct-alpha"),
                ("tok-alpha-2".into(), "acct-alpha"),
                ("tok-beta-1".into(), "acct-beta"),
            ]),
            member_id: mid,
            plaintext_workspaces: vec!["ws-plain"],
            ..ConnectedTestHub::default()
        }));
        let (origin, srv_task) =
            spawn_connected_test_hub(Arc::clone(&cloud), Arc::clone(&hub_state)).await;
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = connected_test_profile("test-sa-auth", &origin);
        let ws_a = WorkspaceId("ws-alpha".into());
        let ws_plain = WorkspaceId("ws-plain".into());

        // 1. Standalone mode (is_host_connected == false): pair_discover_workspaces calls gate twice + pair_initiate + auth status all succeed!
        let hub_sa =
            LoroEngineHub::open_dir(dir_sa.path(), MachineId("m-sa".into())).expect("hub sa");
        let bearer_sa = lody_backend::shared_bearer_token(Some("tok-alpha-1".to_string()));
        let backend_sa: Arc<dyn LodyControlBackend> = Arc::new(
            lody_backend::ConvexControlBackend::from_profile_with_shared_token(
                profile.clone(),
                Arc::clone(&bearer_sa),
                Some("tok-alpha-1".to_string()),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            )
            .expect("backend sa"),
        );
        let (rt_sa, _) = build_connected_client_runtime_with_engine(ConnectedClientRuntimeConfig {
            repo_client: hub_sa.engine().connect_in_process(ClientOptions::default()),
            control_backend: backend_sa,
            host_bridge: Arc::new(StandaloneHostBridge),
            e2ee_store: Arc::new(
                SqliteE2eeStore::open(dir_sa.path().join("e2ee.sqlite3")).expect("sqlite sa"),
            ),
            e2ee_verifier: None,
            profile: profile.clone(),
            shared_bearer: bearer_sa,
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
        });
        rt_sa
            .start(ClientStartConfig {
                server_profile: profile.clone(),
                base_data_dir: dir_sa.path().to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start sa");

        let ClientReply::Json { data: sa_stat, .. } = rt_sa
            .execute(ClientCommand::Auth {
                action: "current_token_status".into(),
                payload: json!({}),
            })
            .await
            .expect("sa current_token_status")
        else {
            panic!("json");
        };
        assert_eq!(sa_stat["authenticated"], true);
        assert_eq!(sa_stat["userId"], "acct-alpha");

        let sa_disc = test_e2ee_json(&rt_sa, &ws_a, "pair_discover_workspaces", json!({}))
        .await
        .expect(
            "standalone pair_discover_workspaces must not falsely report DesktopHost disconnected",
        );
        assert_eq!(sa_disc["workspaces"][0]["workspaceId"], "ws-alpha");
        let sa_init = test_e2ee_json(&rt_sa, &ws_a, "pair_initiate", json!({}))
            .await
            .expect("standalone follow-up pair_initiate succeeds");
        assert_eq!(sa_init["account"], "acct-alpha");
        rt_sa.stop().await.expect("stop sa");

        // 2. Connected mode: startup bearer is stale "tok-alpha-1" while host holds "tok-beta-1":
        // first current_token_status, current_user, and plaintext streams token mint all use live "tok-beta-1"!
        let host_tok = Arc::new(Mutex::new(Some("tok-beta-1".into())));
        let (rt_con, _) = start_connected_test_runtime(
            dir_con.path(),
            "m-con",
            &profile,
            &clock,
            Arc::clone(&host_tok),
            SharedKekPort::default(),
            Some("tok-alpha-1"),
        )
        .await;

        let ClientReply::Json { data: tok_st, .. } = rt_con
            .execute(ClientCommand::Auth {
                action: "current_token_status".into(),
                payload: json!({}),
            })
            .await
            .expect("connected current_token_status")
        else {
            panic!("json");
        };
        assert_eq!(tok_st["authenticated"], true);
        assert_eq!(tok_st["userId"], "acct-beta");

        let ClientReply::Json { data: cur_u, .. } = rt_con
            .execute(ClientCommand::Auth {
                action: "current_user".into(),
                payload: json!({}),
            })
            .await
            .expect("connected current_user")
        else {
            panic!("json");
        };
        assert_eq!(cur_u["userId"], "acct-beta");

        // Host sign-out immediately reflects unauthenticated on status/user without restarting.
        *host_tok.lock() = None;
        let ClientReply::Json { data: off_st, .. } = rt_con
            .execute(ClientCommand::Auth {
                action: "current_token_status".into(),
                payload: json!({}),
            })
            .await
            .expect("signed-out status")
        else {
            panic!("json");
        };
        assert_eq!(off_st["authenticated"], false);
        assert!(off_st["userId"].is_null());

        // Unverified standalone LodyAuthTokenProvider must still block unpinned plaintext streams auth;
        // once connected runtime attaches & pins ws-plain as Plaintext with a Streams URL, sync mints via live host token.
        *host_tok.lock() = Some("tok-beta-1".into());
        let plain_bearer = lody_backend::shared_bearer_token(Some("tok-alpha-1".to_string()));
        let plain_backend = Arc::new(
            lody_backend::ConvexControlBackend::from_profile_with_shared_token(
                profile.clone(),
                Arc::clone(&plain_bearer),
                Some("tok-alpha-1".to_string()),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            )
            .expect("plain backend"),
        );
        let plain_provider = lody_client::LodyAuthTokenProvider::new(
            plain_backend as Arc<dyn LodyControlBackend>,
            Arc::new(LiveTestHostBridge {
                token: Arc::clone(&host_tok),
                kek: SharedKekPort::default(),
            }),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        );
        let unverified_err = loro_repo_client::AuthTokenProvider::fetch_token(
            &plain_provider,
            &ws_plain.0,
            "origin",
            None,
        )
        .await
        .expect_err("unverified LodyAuthTokenProvider must block streams auth");
        assert!(
            unverified_err
                .to_string()
                .contains("security mode is unverified"),
            "unexpected unverified error: {unverified_err}"
        );

        let mut plain_profile = profile.clone();
        plain_profile.discovery.streams_sync_url = Some(format!("{origin}/streams"));
        let dir_plain = tempfile::tempdir().expect("dir_plain");
        let (rt_plain, _) = start_connected_test_runtime(
            dir_plain.path(),
            "m-plain",
            &plain_profile,
            &clock,
            Arc::clone(&host_tok),
            SharedKekPort::default(),
            Some("tok-alpha-1"),
        )
        .await;
        hub_state.lock().await.http_calls.clear();
        test_ws_attach_plain(&rt_plain, &ws_plain)
            .await
            .expect("attach verified plaintext workspace");
        drop(
            rt_plain
                .doc_bridge()
                .open_doc("ws::ws-plain::today-plain-live")
                .await
                .expect("open verified plaintext doc"),
        );
        test_ws_sync(&rt_plain, &ws_plain)
            .await
            .expect("plaintext sync uses live host token");
        let plain_calls = hub_state.lock().await.http_calls.clone();
        let plain_summary = summarize_http_calls("connected_plaintext_live_token", &plain_calls);
        assert!(
            plain_calls
                .iter()
                .any(|(p, t)| p == "/api/loro-streams/token" && t == "tok-beta-1"),
            "expected live plaintext streams token mint ({plain_summary})"
        );
        assert!(
            !plain_calls
                .iter()
                .any(|(p, t)| p == "/api/loro-streams/token" && t == "tok-alpha-1"),
            "stale token must not be used for connected plaintext token mint ({plain_summary})"
        );
        assert!(
            plain_calls
                .iter()
                .any(|(p, t)| p.starts_with("/streams/") && t == "plain-stream-tok-beta-1-ws-plain"),
            "expected streams request carrying minted plaintext stream token ({plain_summary})"
        );
        rt_plain.stop().await.expect("stop plain");

        rt_con.stop().await.expect("stop con");
        srv_task.abort();
    }
}

#[cfg(test)]
#[path = "assembly_connected_outbox_tests.rs"]
mod outbox_tests;
