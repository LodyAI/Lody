#![allow(clippy::disallowed_methods, clippy::let_underscore_must_use)]

use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, CloudAttachmentUploadPort,
    LocalImageSource, LoroPendingUserTurn, MachineId, PortError, PortErrorKind, PortResult,
    PrepareAttachmentRequest, PrepareLocalImageRequest, PreparedAttachmentResult,
    PreparedSessionImage, ResolveLocalAttachmentRequest, ResolveLocalImageRequest,
    ResolvedLocalAttachment, SESSION_FILE_MAX_COUNT, SESSION_IMAGE_MAX_COUNT,
    SESSION_IMAGE_MAX_SIZE_BYTES, SendLocalFilesRequest, SentLocalFileRecord,
    SessionAttachmentPort, SessionId, TurnId, UploadedSessionFile, UploadedSessionImage,
    VerifiedPrincipal, WorkspaceId,
};
use lody_entry::{
    LocalDaemonOptions, McpDispatcher, McpRequestContext, probe_live_daemon, send_unix_http,
    serve_local_daemon,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tempfile::TempDir;

#[derive(Clone, Debug, PartialEq, Eq)]
enum UploadCall {
    EncryptedImage(String),
    EncryptedFile(String),
    CloudImage(String),
    CloudFile(String),
    LocalImage(String),
    LocalFiles(Vec<String>),
}

#[derive(Default)]
struct TestAttachmentsState {
    encrypted_workspaces: HashSet<String>,
    archived_sessions: HashSet<(String, String)>,
    registered_sessions: HashSet<(String, String)>,
    calls: Vec<UploadCall>,
    recorded_history: Vec<(String, String, String, String, Vec<Value>)>,
    dispatched_turns: Vec<(String, String, LoroPendingUserTurn)>,
    next_seq: u64,
}

impl TestAttachmentsState {
    fn next_id(&mut self, prefix: &str) -> String {
        self.next_seq += 1;
        format!("{prefix}-{}", self.next_seq)
    }
}

struct MockAttachmentPorts {
    state: Arc<Mutex<TestAttachmentsState>>,
    cloud_configured: bool,
    storage_root: PathBuf,
}

impl SessionAttachmentPort for MockAttachmentPorts {
    fn prepare_local_image(
        &self,
        request: &PrepareLocalImageRequest,
    ) -> PortResult<PreparedSessionImage> {
        let mut st = self.state.lock();
        let src_desc = match &request.source {
            LocalImageSource::Path { path } => path.to_string_lossy().into_owned(),
            LocalImageSource::Base64 { .. } => "base64".to_string(),
        };
        st.calls.push(UploadCall::LocalImage(src_desc));
        let bytes = match &request.source {
            LocalImageSource::Path { path } => fs::read(path)
                .map_err(|e| PortError::new(PortErrorKind::NotFound, e.to_string()))?,
            LocalImageSource::Base64 { base64 } => base64.as_bytes().to_vec(),
        };
        let dest = self
            .storage_root
            .join("local-images")
            .join(format!("{}.png", request.image_id));
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        }
        fs::write(&dest, &bytes)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        Ok(PreparedSessionImage {
            image_id: request.image_id.clone(),
            transport: "local".to_string(),
            machine_id: "m-e2e".to_string(),
            local_image_id: request.image_id.clone(),
            mime_type: request.mime_type.clone(),
            file_name: Some(request.file_name.clone()),
            size_bytes: bytes.len() as u64,
            width: None,
            height: None,
            storage_session_id: Some(request.session_id.0.clone()),
        })
    }

    fn resolve_local_image(&self, request: &ResolveLocalImageRequest) -> PortResult<PathBuf> {
        Ok(self
            .storage_root
            .join("local-images")
            .join(format!("{}.png", request.image_id)))
    }

    fn prepare_attachment(
        &self,
        request: &PrepareAttachmentRequest,
    ) -> PortResult<PreparedAttachmentResult> {
        Ok(PreparedAttachmentResult {
            attachment_type: "local_attachment".to_string(),
            machine_id: "m-e2e".to_string(),
            path: request.path.to_string_lossy().into_owned(),
            kind: request.kind.clone(),
            file_name: request.file_name.clone(),
            mime_type: request.mime_type.clone(),
            size_bytes: 0,
        })
    }

    fn resolve_local_attachment(
        &self,
        request: &ResolveLocalAttachmentRequest,
    ) -> PortResult<ResolvedLocalAttachment> {
        let len = fs::metadata(&request.path).map(|m| m.len()).unwrap_or(0);
        Ok(ResolvedLocalAttachment {
            path: request.path.clone(),
            size_bytes: len,
        })
    }

    fn send_local_files(
        &self,
        request: &SendLocalFilesRequest,
    ) -> PortResult<Vec<SentLocalFileRecord>> {
        let mut st = self.state.lock();
        let names: Vec<String> = request
            .paths
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        st.calls.push(UploadCall::LocalFiles(names));
        let mut out = Vec::new();
        for path in &request.paths {
            let bytes = fs::read(path)
                .map_err(|e| PortError::new(PortErrorKind::NotFound, e.to_string()))?;
            let fid = st.next_id("local-file");
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .to_string();
            out.push(SentLocalFileRecord {
                block_type: "file".to_string(),
                file_id: fid,
                file_name,
                mime_type: "text/plain".to_string(),
                size_bytes: bytes.len() as u64,
                sha256: hex::encode(Sha256::digest(&bytes)),
                text_preview: true,
                transport: "local".to_string(),
                machine_id: "m-e2e".to_string(),
                uploaded_at: 1_700_000_000_000,
            });
        }
        Ok(out)
    }
}

impl CloudAttachmentUploadPort for MockAttachmentPorts {
    fn base_url(&self) -> Option<&str> {
        Some("https://mock-cloud.lody.local")
    }

    fn upload_session_image(
        &self,
        _workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_path: &Path,
        mime_type_hint: Option<&str>,
    ) -> PortResult<UploadedSessionImage> {
        let bytes = fs::read(file_path)
            .map_err(|e| PortError::new(PortErrorKind::NotFound, e.to_string()))?;
        let mut st = self.state.lock();
        let name = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("img.png")
            .to_string();
        st.calls.push(UploadCall::CloudImage(name.clone()));
        let image_id = st.next_id("cloud-img");
        Ok(UploadedSessionImage {
            image_id: image_id.clone(),
            local_image_id: None,
            transport: Some("r2".to_string()),
            machine_id: None,
            storage_id: Some(format!("st-{image_id}")),
            url: None,
            download_url: Some(format!(
                "https://mock-cloud.lody.local/api/workspaces/ws-cloud/session-images/{}/{image_id}",
                session_id.0
            )),
            mime_type: mime_type_hint.unwrap_or("image/png").to_string(),
            file_name: Some(name),
            size_bytes: bytes.len() as u64,
            width: None,
            height: None,
            storage_session_id: None,
            uploaded_at: Some(1_700_000_000_000),
        })
    }

    fn upload_session_file(
        &self,
        _workspace_id: &WorkspaceId,
        session_id: &SessionId,
        file_path: &Path,
        mime_type_hint: Option<&str>,
    ) -> PortResult<UploadedSessionFile> {
        let bytes = fs::read(file_path)
            .map_err(|e| PortError::new(PortErrorKind::NotFound, e.to_string()))?;
        let mut st = self.state.lock();
        let name = file_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file.txt")
            .to_string();
        st.calls.push(UploadCall::CloudFile(name.clone()));
        let file_id = st.next_id("cloud-file");
        let sha256 = hex::encode(Sha256::digest(&bytes));
        let text_preview = !bytes.contains(&0) && std::str::from_utf8(&bytes).is_ok();
        Ok(UploadedSessionFile {
            block_type: "file".to_string(),
            file_id: file_id.clone(),
            file_name: name,
            mime_type: mime_type_hint
                .unwrap_or("application/octet-stream")
                .to_string(),
            size_bytes: bytes.len() as u64,
            sha256,
            text_preview,
            storage_id: Some(format!("st-{file_id}")),
            download_url: Some(format!(
                "https://mock-cloud.lody.local/api/workspaces/ws-cloud/session-files/{}/{file_id}",
                session_id.0
            )),
            transport: Some("r2".to_string()),
            storage_session_id: None,
            uploaded_at: 1_700_000_000_000,
        })
    }
}

struct MockUploadService {
    ports: Arc<MockAttachmentPorts>,
}

impl ApplicationService for MockUploadService {
    fn execute(&self, _caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
        match cmd {
            AppCommand::CreateSession { session_id, .. }
            | AppCommand::SendChat { session_id, .. } => Ok(AppResponse::SessionAccepted {
                session_id,
                turn_id: TurnId("t-accepted".to_string()),
            }),
            _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
        }
    }

    fn query(&self, _caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
        match query {
            AppQuery::MachineIdentity => Ok(AppResponse::MachineIdentity {
                machine_id: MachineId("m-e2e".to_string()),
            }),
            AppQuery::ListAttachedWorkspaces => Ok(AppResponse::AttachedWorkspacesListed {
                workspaces: Vec::new(),
            }),
            _ => Err(PortError::new(PortErrorKind::Unavailable, "stub")),
        }
    }

    fn session_attachments(&self) -> Option<Arc<dyn SessionAttachmentPort>> {
        Some(Arc::clone(&self.ports) as Arc<dyn SessionAttachmentPort>)
    }

    fn is_workspace_encrypted(&self, workspace_id: &str) -> bool {
        self.ports
            .state
            .lock()
            .encrypted_workspaces
            .contains(workspace_id)
    }

    fn upload_encrypted_file(
        &self,
        workspace_id: &str,
        _session_id: &str,
        kind: &str,
        file_path: &Path,
        file_name: &str,
        mime_type: &str,
    ) -> PortResult<Value> {
        let bytes = fs::read(file_path)
            .map_err(|e| PortError::new(PortErrorKind::NotFound, e.to_string()))?;
        let sha256 = hex::encode(Sha256::digest(&bytes));
        let mut st = self.ports.state.lock();
        if kind == "image" {
            st.calls
                .push(UploadCall::EncryptedImage(file_name.to_string()));
        } else {
            st.calls
                .push(UploadCall::EncryptedFile(file_name.to_string()));
        }
        let id = st.next_id(if kind == "image" {
            "e2ee-img"
        } else {
            "e2ee-file"
        });
        if kind == "image" {
            Ok(json!({
                "type": "image",
                "imageId": id,
                "fileName": file_name,
                "mimeType": mime_type,
                "sizeBytes": bytes.len() as u64,
                "transport": "r2",
                "encryption": {
                    "algorithm": "aes-256-gcm",
                    "chunkSizeBytes": 4 * 1024 * 1024,
                    "resourceId": format!("res-{id}"),
                    "workspaceId": workspace_id,
                    "parts": [id],
                },
            }))
        } else {
            Ok(json!({
                "type": "file",
                "fileId": id,
                "fileName": file_name,
                "mimeType": mime_type,
                "sizeBytes": bytes.len() as u64,
                "sha256": sha256,
                "textPreview": false,
                "transport": "r2",
                "uploadedAt": 1_700_000_000_000u64,
                "encryption": {
                    "algorithm": "aes-256-gcm",
                    "chunkSizeBytes": 4 * 1024 * 1024,
                    "resourceId": format!("res-{id}"),
                    "workspaceId": workspace_id,
                    "parts": [id],
                },
            }))
        }
    }

    fn cloud_attachment_upload(&self) -> Option<&dyn CloudAttachmentUploadPort> {
        self.ports
            .cloud_configured
            .then_some(self.ports.as_ref() as &dyn CloudAttachmentUploadPort)
    }

    fn record_uploaded_session_attachments(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        kind: &str,
        items: &[Value],
    ) -> PortResult<Option<(String, String)>> {
        let mut st = self.ports.state.lock();
        let key = (workspace_id.0.clone(), session_id.0.clone());
        if st.archived_sessions.contains(&key) {
            return Err(PortError::session_archived(&session_id.0));
        }
        if !st.registered_sessions.contains(&key) {
            return Ok(None);
        }
        let entry_id = st.next_id("assistant-att");
        let cleaned: Vec<Value> = items
            .iter()
            .map(|v| {
                let Some(obj) = v.as_object() else {
                    return v.clone();
                };
                let mut cloned = obj.clone();
                cloned.remove("downloadUrl");
                Value::Object(cloned)
            })
            .collect();
        st.recorded_history.push((
            workspace_id.0.clone(),
            session_id.0.clone(),
            entry_id.clone(),
            kind.to_string(),
            cleaned,
        ));
        Ok(Some((entry_id, "new_entry".to_string())))
    }

    fn steer_session_rpc(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        _expected_turn_id: Option<&str>,
        turn: LoroPendingUserTurn,
    ) -> PortResult<lody_app::SessionSteerRpcOutcome> {
        self.ports.state.lock().dispatched_turns.push((
            workspace_id.0.clone(),
            session_id.0.clone(),
            turn,
        ));
        Ok(lody_app::SessionSteerRpcOutcome {
            applied: false,
            recovery_owned: true,
            disposition: "no-active-turn",
            error: None,
        })
    }
}

fn setup_service(
    cloud_configured: bool,
    storage_root: &Path,
) -> (
    Arc<Mutex<TestAttachmentsState>>,
    Arc<dyn ApplicationService>,
) {
    let mut state = TestAttachmentsState::default();
    state.encrypted_workspaces.insert("ws-e2ee".to_string());
    state
        .registered_sessions
        .insert(("ws-cloud".to_string(), "sess-cloud".to_string()));
    state
        .registered_sessions
        .insert(("ws-e2ee".to_string(), "sess-e2ee".to_string()));
    state
        .registered_sessions
        .insert(("local".to_string(), "sess-local".to_string()));
    let state = Arc::new(Mutex::new(state));
    let svc = Arc::new(MockUploadService {
        ports: Arc::new(MockAttachmentPorts {
            state: Arc::clone(&state),
            cloud_configured,
            storage_root: storage_root.to_path_buf(),
        }),
    });
    (state, svc as Arc<dyn ApplicationService>)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_tools_list_includes_lody_upload_with_ts_aligned_schema() {
    let dir = TempDir::new().expect("tempdir");
    let (_, service) = setup_service(true, dir.path());
    let dispatcher = McpDispatcher::new(service, "0.1.0");
    let ctx = McpRequestContext {
        session_id: SessionId("sess-cloud".to_string()),
        workspace_id: WorkspaceId("ws-cloud".to_string()),
        machine_id: "m-e2e".to_string(),
        workdir: dir.path().to_string_lossy().into_owned(),
        source_turn_id: None,
    };

    let list_resp = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/list",
                "params": {}
            }),
        )
        .await
        .expect("tools/list reply");
    let tools = list_resp["result"]["tools"]
        .as_array()
        .expect("tools array");
    let upload_tool = tools
        .iter()
        .find(|t| t["name"] == "lody_upload")
        .expect("tools/list must contain lody_upload");

    assert_eq!(
        upload_tool["title"],
        "Upload images or files to Lody conversation"
    );
    let desc = upload_tool["description"].as_str().expect("description");
    assert!(desc.contains(&format!("Upload 1-{SESSION_IMAGE_MAX_COUNT} local images")));
    assert!(desc.contains(&format!("Upload 1-{SESSION_FILE_MAX_COUNT} local files")));

    let schema = &upload_tool["inputSchema"];
    assert_eq!(schema["type"], "object");
    assert_eq!(schema["additionalProperties"], false);
    assert_eq!(schema["required"], json!(["kind", "paths"]));
    assert_eq!(
        schema["properties"]["kind"]["enum"],
        json!(["images", "files"])
    );
    assert_eq!(schema["properties"]["paths"]["minItems"], 1);
    assert_eq!(
        schema["properties"]["paths"]["maxItems"],
        SESSION_FILE_MAX_COUNT
    );

    // Extra unrecognized keys are strictly rejected.
    let extra_key = dispatcher
        .dispatch_jsonrpc(
            &ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "lody_upload",
                    "arguments": {
                        "kind": "images",
                        "paths": ["shot.png"],
                        "unexpected": true
                    }
                }
            }),
        )
        .await
        .expect("extra key reply");
    assert_eq!(extra_key["result"]["isError"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_lody_upload_routes_cloud_e2ee_and_local_without_e2ee_plaintext_leak() {
    let dir = TempDir::new().expect("tempdir");
    let workdir = dir.path().join("work");
    fs::create_dir_all(&workdir).expect("mkdir workdir");

    let png_path = workdir.join("shot.png");
    let jpg_path = workdir.join("photo.jpeg");
    let txt_path = workdir.join("notes.txt");
    let bin_path = workdir.join("artifact.bin");
    fs::write(&png_path, b"\x89PNG\r\n\x1a\nmock").expect("write png");
    fs::write(&jpg_path, b"\xff\xd8\xff\xe0mock").expect("write jpg");
    fs::write(&txt_path, b"hello lody attachment\n").expect("write txt");
    fs::write(&bin_path, b"\x00\x01\x02\x03").expect("write bin");

    let (state, service) = setup_service(true, dir.path());
    let dispatcher = McpDispatcher::new(service, "0.1.0");

    // 1. Plaintext Cloud workspace: relative paths resolve against ctx.workdir.
    let cloud_ctx = McpRequestContext {
        session_id: SessionId("sess-cloud".to_string()),
        workspace_id: WorkspaceId("ws-cloud".to_string()),
        machine_id: "m-e2e".to_string(),
        workdir: workdir.to_string_lossy().into_owned(),
        source_turn_id: None,
    };
    let cloud_img_res = dispatcher
        .dispatch_jsonrpc(
            &cloud_ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "lody_upload",
                    "arguments": {
                        "kind": "images",
                        "paths": ["shot.png", jpg_path.to_string_lossy()]
                    }
                }
            }),
        )
        .await
        .expect("cloud img reply");
    assert_eq!(cloud_img_res["result"]["isError"], false);
    assert_eq!(
        cloud_img_res["result"]["content"][0]["text"],
        "Uploaded 2 images to the current Lody conversation."
    );

    let cloud_file_res = dispatcher
        .dispatch_jsonrpc(
            &cloud_ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "lody_upload",
                    "arguments": {
                        "kind": "files",
                        "paths": ["notes.txt", "artifact.bin"]
                    }
                }
            }),
        )
        .await
        .expect("cloud file reply");
    assert_eq!(cloud_file_res["result"]["isError"], false);
    let file_text = cloud_file_res["result"]["content"][0]["text"]
        .as_str()
        .expect("file result text");
    assert!(file_text.starts_with("Uploaded 2 files to the current Lody conversation.\n"));
    assert!(file_text.contains("- notes.txt (fileId="));
    assert!(file_text.contains("- artifact.bin (fileId="));

    // 2. E2EE workspace EVEN WITH cloud uploader configured: MUST route strictly to E2EE!
    state.lock().calls.clear();
    let e2ee_ctx = McpRequestContext {
        session_id: SessionId("sess-e2ee".to_string()),
        workspace_id: WorkspaceId("ws-e2ee".to_string()),
        machine_id: "m-e2e".to_string(),
        workdir: workdir.to_string_lossy().into_owned(),
        source_turn_id: None,
    };
    let e2ee_img = dispatcher
        .dispatch_jsonrpc(
            &e2ee_ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 20,
                "method": "tools/call",
                "params": { "name": "lody_upload", "arguments": { "kind": "images", "paths": ["shot.png"] } }
            }),
        )
        .await
        .expect("e2ee img reply");
    assert_eq!(e2ee_img["result"]["isError"], false);
    let e2ee_file = dispatcher
        .dispatch_jsonrpc(
            &e2ee_ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "tools/call",
                "params": { "name": "lody_upload", "arguments": { "kind": "files", "paths": ["notes.txt"] } }
            }),
        )
        .await
        .expect("e2ee file reply");
    assert_eq!(e2ee_file["result"]["isError"], false);
    {
        let calls = &state.lock().calls;
        assert_eq!(
            calls.as_slice(),
            &[
                UploadCall::EncryptedImage("shot.png".to_string()),
                UploadCall::EncryptedFile("notes.txt".to_string()),
            ],
            "E2EE workspace must never invoke plaintext Cloud or Local upload paths"
        );
    }

    // 3. Local workspace: prepares local images & local files cleanly.
    state.lock().calls.clear();
    let local_ctx = McpRequestContext {
        session_id: SessionId("sess-local".to_string()),
        workspace_id: WorkspaceId("local".to_string()),
        machine_id: "m-e2e".to_string(),
        workdir: workdir.to_string_lossy().into_owned(),
        source_turn_id: None,
    };
    let local_img = dispatcher
        .dispatch_jsonrpc(
            &local_ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 30,
                "method": "tools/call",
                "params": { "name": "lody_upload", "arguments": { "kind": "images", "paths": ["shot.png"] } }
            }),
        )
        .await
        .expect("local img reply");
    assert_eq!(local_img["result"]["isError"], false);
    let local_file = dispatcher
        .dispatch_jsonrpc(
            &local_ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 31,
                "method": "tools/call",
                "params": { "name": "lody_upload", "arguments": { "kind": "files", "paths": ["notes.txt"] } }
            }),
        )
        .await
        .expect("local file reply");
    assert_eq!(local_file["result"]["isError"], false);
    {
        let guard = state.lock();
        assert!(matches!(guard.calls[0], UploadCall::LocalImage(_)));
        assert!(matches!(guard.calls[1], UploadCall::LocalFiles(_)));
        assert_eq!(
            guard.recorded_history.len(),
            6,
            "all 6 uploads (cloud/e2ee/local x image/file) must persist history"
        );
        // Persisted cloud/e2ee history items never store transient downloadUrl.
        assert!(
            guard.recorded_history[0].4[0]["images"][0]
                .get("downloadUrl")
                .is_none()
        );
    }

    // 4. Rejects missing, empty, oversized, and non-image extensions clearly.
    let empty_path = workdir.join("empty.txt");
    fs::write(&empty_path, b"").expect("empty file");
    let err_empty = dispatcher
        .dispatch_jsonrpc(
            &cloud_ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 40,
                "method": "tools/call",
                "params": { "name": "lody_upload", "arguments": { "kind": "files", "paths": ["empty.txt"] } }
            }),
        )
        .await
        .expect("err empty reply");
    assert_eq!(err_empty["result"]["isError"], true);
    assert!(
        err_empty["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("empty.txt")
    );

    let big_img = workdir.join("oversize.png");
    fs::write(
        &big_img,
        vec![0u8; (SESSION_IMAGE_MAX_SIZE_BYTES + 1) as usize],
    )
    .expect("big img");
    let err_big = dispatcher
        .dispatch_jsonrpc(
            &cloud_ctx,
            json!({
                "jsonrpc": "2.0",
                "id": 41,
                "method": "tools/call",
                "params": { "name": "lody_upload", "arguments": { "kind": "images", "paths": ["oversize.png"] } }
            }),
        )
        .await
        .expect("err big reply");
    assert_eq!(err_big["result"]["isError"], true);
}

#[cfg(unix)]
async fn spawn_test_ipc_daemon(
    root: &Path,
    service: Arc<dyn ApplicationService>,
) -> (
    PathBuf,
    Option<String>,
    tokio_util::sync::CancellationToken,
    tokio::task::JoinHandle<()>,
) {
    let data_dir = root.join("d");
    let home_dir = root.join("h");
    fs::create_dir_all(&data_dir).expect("mkdir data");
    fs::create_dir_all(&home_dir).expect("mkdir home");

    let cancel = tokio_util::sync::CancellationToken::new();
    let opts = LocalDaemonOptions {
        exit_on_stdin_eof: false,
        shutdown_budget: None,
        external_shutdown: Some(cancel.clone()),
        ..Default::default()
    };
    let dd_bg = data_dir.clone();
    let hd_bg = home_dir.clone();
    let (err_tx, mut err_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let res = serve_local_daemon(
            &dd_bg, &hd_bg, "test", "0.1.0", false, service, None, None, opts,
        )
        .await;
        let _ = err_tx.send(res);
    });

    let mut meta_opt = None;
    for _ in 0..200 {
        if let Some(meta) = probe_live_daemon(&data_dir) {
            meta_opt = Some(meta);
            break;
        }
        if let Ok(res) = err_rx.try_recv() {
            panic!("daemon exited early before readiness: {res:?}");
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let meta = meta_opt.expect("daemon metadata ready");
    let sock_path = if !meta.control_socket_path.is_empty() {
        PathBuf::from(meta.control_socket_path)
    } else {
        PathBuf::from(meta.socket_path)
    };
    (sock_path, meta.token, cancel, handle)
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_control_ipc_supports_image_file_upload_and_attachment_only_steer() {
    let dir = TempDir::new().expect("tempdir");
    let (state, service) = setup_service(true, dir.path());

    let png_path = dir.path().join("ipc-shot.png");
    let log_path = dir.path().join("ipc-log.txt");
    fs::write(&png_path, b"\x89PNG\r\n\x1a\nipc").expect("write png");
    fs::write(&log_path, b"ipc uploaded log\n").expect("write log");

    let (sock_path, token, cancel, server) =
        spawn_test_ipc_daemon(dir.path(), Arc::clone(&service)).await;

    let post = |payload: Value| {
        let sock = sock_path.clone();
        let tok = token.clone();
        tokio::task::spawn_blocking(move || {
            let (_status, body) = send_unix_http(
                &sock,
                "POST",
                "/session-control",
                tok.as_deref(),
                Some(&payload),
            )
            .expect("send_unix_http");
            body
        })
    };

    // 1. session/image-upload on Cloud workspace
    let img_body = post(json!({
        "type": "session/image-upload",
        "machineId": "m-e2e",
        "workspaceId": "ws-cloud",
        "sessionId": "sess-cloud",
        "paths": [png_path.to_string_lossy()],
    }))
    .await
    .expect("join");
    let img_raw: Value = serde_json::from_str(&img_body).expect("json");
    let img_resp = &img_raw["responses"][0];
    assert_eq!(img_resp["type"], "session/image-upload_response");
    assert_eq!(img_resp["success"], true);
    assert_eq!(img_resp["content"]["type"], "image_group");
    assert_eq!(img_resp["images"][0]["fileName"], "ipc-shot.png");
    assert_eq!(img_resp["attachedTo"], "new_entry");
    assert!(img_resp["historyEntryId"].as_str().is_some());

    // 2. session/file-upload on Cloud workspace (must succeed, no legacy "unsupported" error)
    let file_body = post(json!({
        "type": "session/file-upload",
        "machineId": "m-e2e",
        "workspaceId": "ws-cloud",
        "sessionId": "sess-cloud",
        "paths": [log_path.to_string_lossy()],
    }))
    .await
    .expect("join");
    let file_raw: Value = serde_json::from_str(&file_body).expect("json");
    let file_resp = &file_raw["responses"][0];
    assert_eq!(file_resp["type"], "session/file-upload_response");
    assert_eq!(file_resp["success"], true);
    assert_eq!(file_resp["files"][0]["transport"], "r2");
    assert_eq!(file_resp["files"][0]["fileName"], "ipc-log.txt");
    assert!(file_resp["files"][0]["downloadUrl"].as_str().is_some());

    // 3. session/image-upload & session/file-upload on E2EE workspace -> encrypted path only
    state.lock().calls.clear();
    let e2ee_img_body = post(json!({
        "type": "session/image-upload",
        "machineId": "m-e2e",
        "workspaceId": "ws-e2ee",
        "sessionId": "sess-e2ee",
        "paths": [png_path.to_string_lossy()],
    }))
    .await
    .expect("join");
    let e2ee_img_raw: Value = serde_json::from_str(&e2ee_img_body).expect("json");
    let e2ee_img_resp = &e2ee_img_raw["responses"][0];
    assert_eq!(e2ee_img_resp["success"], true);
    assert_eq!(e2ee_img_resp["images"][0]["transport"], "r2");
    assert!(e2ee_img_resp["images"][0]["imageId"].is_string());
    assert!(e2ee_img_resp["images"][0].get("uploadedAt").is_none());
    assert!(e2ee_img_resp["images"][0]["encryption"].is_object());
    assert!(matches!(
        state.lock().calls.as_slice(),
        [UploadCall::EncryptedImage(_)]
    ));

    // 4. Attachment-only turn submitted via session/steer (empty prompt + file/image blocks)
    let att_steer_body = post(json!({
        "type": "session/steer",
        "workspaceId": "ws-cloud",
        "sessionId": "sess-cloud",
        "userTurnId": "turn-att-only-1",
        "inputConfig": {
            "prompt": "",
            "inputBlocks": [
                file_resp["files"][0].clone(),
                {
                    "type": "image",
                    "imageId": img_resp["images"][0]["imageId"].clone(),
                    "mimeType": "image/png",
                }
            ]
        }
    }))
    .await
    .expect("join");
    let att_steer_raw: Value = serde_json::from_str(&att_steer_body).expect("json");
    let att_steer_resp = &att_steer_raw["responses"][0];
    assert_eq!(att_steer_resp["type"], "session/steer_response");
    {
        let turns = &state.lock().dispatched_turns;
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].2.turn_id, "turn-att-only-1");
        assert_eq!(turns[0].2.prompt, "");
        assert_eq!(turns[0].2.input_blocks.len(), 2);
    }

    cancel.cancel();
    let _ = server.await;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn non_local_offline_session_file_upload_reports_unavailable_error() {
    let dir = TempDir::new().expect("tempdir");
    let (_, service) = setup_service(false, dir.path());
    let file_path = dir.path().join("offline.txt");
    fs::write(&file_path, b"offline content").expect("write");

    let (sock_path, token, cancel, server) =
        spawn_test_ipc_daemon(dir.path(), Arc::clone(&service)).await;

    let body = tokio::task::spawn_blocking(move || {
        let (_status, body) = send_unix_http(
            &sock_path,
            "POST",
            "/session-control",
            token.as_deref(),
            Some(&json!({
                "type": "session/file-upload",
                "machineId": "m-e2e",
                "workspaceId": "ws-remote-offline",
                "sessionId": "sess-offline",
                "paths": [file_path.to_string_lossy()],
            })),
        )
        .expect("send_unix_http");
        body
    })
    .await
    .expect("join");
    let raw_resp: Value = serde_json::from_str(&body).expect("json");
    let resp = &raw_resp["responses"][0];
    assert_eq!(resp["success"], false);
    assert_eq!(resp["error"], "cloud_attachment_upload_unavailable");

    cancel.cancel();
    let _ = server.await;
}
