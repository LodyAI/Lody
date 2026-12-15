//! Rust mobile composition through real HTTP, with an isolated Streams peer.
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{post, put},
};
use lody_backend::ConvexControlBackend;
use lody_client::{
    ClientHostBridge, LoroE2eeRuntimeEngine, StreamsRemoteMachineRpc,
    streams_remote_rpc::FEATURE_METHODS,
};
use lody_core::ServerProfile;
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEventV2, MobileEventListenerV2,
    MobileExternalDocUpdate, MobileProductionConfig,
    callbacks::{MobileHostBridgeAdapter, MobileRpcHttp},
    open_mobile_lody_client_production,
};
use lody_ports::{MachineId, PortErrorKind, VirtualClock, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::MemE2eeStore;
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
};

#[test]
fn all_admitted_methods_are_in_the_production_enum() {
    let ts = include_str!("../../../../../packages/loro-streams-rpc/src/rpc.ts");
    let body = ts
        .split_once("export const LoroStreamsRpcMethodSchema = z.enum([")
        .unwrap()
        .1
        .split_once("]);")
        .unwrap()
        .0;
    let allowed = body
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("//"))
        .map(|line| line.trim_end_matches(',').trim_matches(['\'', '"']))
        .collect::<BTreeSet<_>>();
    assert!(FEATURE_METHODS.contains(&"session/edit-and-resend"));
    for &method in FEATURE_METHODS {
        assert!(
            allowed.contains(method),
            "{method} is not a production Streams RPC"
        );
    }
}

struct Auth;
impl MobileAuthBridge for Auth {
    fn current_auth_token(&self, _: String) -> Result<Option<String>, MobileClientError> {
        Ok(Some("host".into()))
    }
}

#[derive(Default, Clone)]
struct Gateway(Arc<Mutex<BTreeMap<String, Vec<Value>>>>);

async fn create(
    State(g): State<Gateway>,
    Path(stream): Path<String>,
    headers: HeaderMap,
) -> StatusCode {
    if headers["authorization"] != "Bearer scoped" || headers["content-type"] != "application/json"
    {
        return StatusCode::FORBIDDEN;
    }
    g.0.lock().unwrap().entry(stream).or_default();
    StatusCode::CREATED
}

async fn append(
    State(g): State<Gateway>,
    Path(stream): Path<String>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> StatusCode {
    if headers["authorization"] != "Bearer scoped"
        || stream != "ws:rpc:req:machine"
        || request["workspaceId"] != "ws"
        || request["machineId"] != "machine"
        || request["rpcVersion"] != "1"
        || request["jsonrpc"] != "2.0"
        || request["expiresAt"].as_u64() <= request["sentAt"].as_u64()
    {
        return StatusCode::BAD_REQUEST;
    }
    let mut streams = g.0.lock().unwrap();
    let Some(res) = request["replyTo"]
        .as_str()
        .filter(|s| s.starts_with("ws:rpc:res:"))
        .and_then(|k| streams.get_mut(k))
    else {
        return StatusCode::BAD_REQUEST;
    };
    let mut response = json!({"id":request["id"],"method":request["method"],"machineId":"machine","jsonrpc":"2.0","rpcVersion":"1"});
    match request["id"].as_str().unwrap() {
        "wrong-target" => {
            response["machineId"] = json!("another");
            response["result"] = json!({});
        }
        "denied" => {
            response["error"] =
                json!({"code":"permission_denied","message":"private upstream detail"})
        }
        _ => response["result"] = request["params"].clone(),
    }
    res.push(json!({"id":"unrelated"}));
    res.push(response);
    streams.get_mut(&stream).unwrap().push(request);
    StatusCode::OK
}

async fn read(
    State(g): State<Gateway>,
    Path(stream): Path<String>,
    headers: HeaderMap,
) -> impl axum::response::IntoResponse {
    assert_eq!(headers["authorization"], "Bearer scoped");
    let mut streams = g.0.lock().unwrap();
    (
        [("stream-next-offset", "2")],
        Json(streams.remove(&stream).unwrap()),
    )
}

#[tokio::test]
async fn attached_mobile_port_roundtrips_and_rejects_unknown_or_untrusted_routes() {
    let _provider = rustls::crypto::ring::default_provider().install_default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let gateway = Gateway::default();
    let base = origin.clone();
    let app = Router::new()
        .route(
            "/api/loro-streams/token",
            post(move |h: HeaderMap, Json(v): Json<Value>| async move {
                assert_eq!(h["authorization"], "Bearer host");
                assert_eq!(v, json!({"workspaceId":"ws"}));
                Json(json!({"token":"scoped","gatewayBaseUrl":base,"expiresIn":60}))
            }),
        )
        .route("/ds/lody/{stream}", put(create).post(append).get(read))
        .with_state(gateway.clone());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let discovery = json!({
        "schemaVersion": 1, "instanceId": "local", "controlApiUrl": origin,
        "authIssuerUrl": origin, "streamsSyncUrl": origin,
    });
    let profile =
        ServerProfile::from_discovery_json(&origin, &discovery.to_string(), Default::default())
            .unwrap();
    let http = Arc::new(MobileRpcHttp::new(&profile.network).unwrap());
    let clock = Arc::new(VirtualClock::new(1000));
    let backend = Arc::new(
        ConvexControlBackend::from_profile(profile, Some("host".into()), clock.clone()).unwrap(),
    );
    let host = Arc::new(MobileHostBridgeAdapter::new(
        Arc::new(Auth),
        None,
        None,
        None,
    ));
    let (io, _peer) = tokio::io::duplex(4096);
    let repo = RepoClient::new(
        Box::new(FramedStreamTransport::new(io)),
        ClientOptions::default(),
    );
    let engine = Arc::new(LoroE2eeRuntimeEngine::new(
        repo,
        backend,
        host.clone(),
        Arc::new(MemE2eeStore::new()),
        clock,
    ));
    let transport = Arc::new(StreamsRemoteMachineRpc::new(&engine, http));
    host.attach_remote_rpc(transport.clone()).unwrap();
    assert!(host.attach_remote_rpc(transport.clone()).is_err());
    let rpc = host.remote_machine_rpc().expect("installed host port");
    let ws = WorkspaceId("ws".into());
    let machine = MachineId("machine".into());
    let ping = |id: &'static str| {
        rpc.send_feature_rpc(
            &ws,
            &machine,
            id,
            "machine/ping",
            json!({"requestId":id}),
            None,
        )
    };
    assert_eq!(
        ping("unknown").await.unwrap_err().kind,
        PortErrorKind::Forbidden
    );
    engine
        .seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
        .unwrap();
    assert_eq!(
        rpc.send_feature_rpc(
            &ws,
            &machine,
            "invalid",
            "session/edit-turn",
            json!({}),
            None
        )
        .await
        .unwrap_err()
        .kind,
        PortErrorKind::CapabilityUnavailable
    );
    assert!(
        rpc.send_feature_rpc(
            &ws,
            &machine,
            "private",
            "machine/ping",
            json!({}),
            Some("e2ee".into())
        )
        .await
        .is_err()
    );
    assert!(gateway.0.lock().unwrap().is_empty());
    assert_eq!(ping("ok").await.unwrap().result, json!({"requestId":"ok"}));
    assert!(ping("wrong-target").await.is_err());
    let error = ping("denied").await.unwrap_err();
    assert_eq!(error.kind, PortErrorKind::Forbidden);
    assert!(!error.message.contains("private"));
    let payload = json!({"v":3,"sessionId":"child","path":"private.txt"});
    let mut params = payload.clone();
    params["ownerSessionId"] = json!("parent");
    let reply = rpc
        .send_feature_rpc(&ws, &machine, "preview", "file/preview", params, None)
        .await
        .unwrap();
    assert_eq!(reply.result, payload);
    let frames = &gateway.0.lock().unwrap()["ws:rpc:req:machine"];
    assert_eq!(frames.len(), 4);
    assert_eq!(frames[3]["params"]["ownerSessionId"], "parent");
    assert_eq!(
        frames[3]["params"]["keyId"],
        "ccv2:4843ba6747f3a3cdac91a326"
    );
    assert!(!frames[3].to_string().contains("private.txt"));
    task.abort();
}

#[test]
fn production_factory_wires_streams_remote_machine_rpc_and_roundtrips() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let gateway = Gateway::default();
    let (origin, task) = rt.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let base = origin.clone();
        let gw = gateway.clone();
        let app = Router::new()
            .route(
                "/api/loro-streams/token",
                post(move |h: HeaderMap, Json(v): Json<Value>| async move {
                    assert_eq!(h["authorization"], "Bearer host");
                    assert_eq!(v, json!({ "workspaceId": "ws" }));
                    Json(json!({ "token": "scoped", "gatewayBaseUrl": base, "expiresIn": 60 }))
                }),
            )
            .route("/ds/lody/{stream}", put(create).post(append).get(read))
            .with_state(gw);
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (origin, task)
    });

    struct NoopListener;
    impl MobileEventListenerV2 for NoopListener {
        fn on_client_event_v2(&self, _: MobileClientEventV2) {}
        fn on_external_doc_update(&self, _: MobileExternalDocUpdate) {}
    }

    let dir = tempfile::tempdir().unwrap();
    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "srv-rt2a".into(),
        base_data_dir: dir.path().to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-rt2a".into(),
        control_api_url: origin.clone(),
        auth_issuer_url: origin.clone(),
        streams_sync_url: Some(origin),
        user_id: Some("u-rt2a".into()),
    })
    .unwrap();
    client
        .start_v2(Box::new(Auth), None, None, Box::new(NoopListener))
        .unwrap();

    let host_bridge = client
        .host_bridge_adapter()
        .unwrap()
        .expect("host_bridge attached");
    let rpc = host_bridge
        .remote_machine_rpc()
        .expect("open_mobile_lody_client_production must wire StreamsRemoteMachineRpc");

    client.verify_plaintext_workspace("ws".into()).unwrap();
    let reply = rt
        .block_on(rpc.send_feature_rpc(
            &WorkspaceId("ws".into()),
            &MachineId("machine".into()),
            "prod-ping",
            "machine/ping",
            json!({ "requestId": "prod-ping" }),
            None,
        ))
        .unwrap();
    assert_eq!(reply.result, json!({ "requestId": "prod-ping" }));
    assert_eq!(gateway.0.lock().unwrap()["ws:rpc:req:machine"].len(), 1);

    client.stop().unwrap();
    task.abort();
}
