#![forbid(unsafe_code)]

use crate::controls::{
    ControlErrResponse, ControlOkResponse, ControlResponseEnvelope, ScheduleCommandWire,
    ScheduleControlRequest, WorkspaceBundleControlRequest,
};
use crate::machine_rpc::{
    LocalMachineRpcEnvelope, LocalMachineRpcOkResponse, LocalMachineRpcRequest,
    MachineAcpBinaryStatusParams, MachinePingParams, MachineStatusParams, SessionLiveActivityWire,
    SessionLiveStateWire, SessionLiveStatusErrResponse, SessionLiveStatusOkResponse,
    SessionLiveStatusParams, SessionLiveStatusResponse,
};
use crate::monitor::{
    AcpSessionMonitorSnapshot, MachineMonitorObserverState, MachineMonitorResourceUsage,
    MachineMonitorSnapshot,
};
use crate::presence::{
    ActiveSessionStatusWire, LodyMachinePresenceResourcesWire, LodyPresenceStateWire,
};
use crate::session_control::{
    DshProviderItemWire, MachineAcpAuthenticateRequest, MachineAcpAuthenticateResponse,
    MachineAcpAuthenticationProgressEvent, MachineAcpBinaryInstallResponse,
    MachineAcpBinaryProgressEvent, MachineAcpBinaryStatusRequest, MachineAcpBinaryStatusResponse,
    MachineAcpCapabilitiesRefreshRequest, MachineAcpCapabilitiesRefreshResponse,
    MachineDshProvidersRequest, MachineDshProvidersResponse, MachineLifecycleCapabilityWire,
    MachinePingRequest, MachinePingResponse, MachineResourceInfoWire, MachineStatusRequest,
    MachineStatusResponse, SessionAttachmentPrepareRequest, SessionAttachmentPrepareResponse,
    SessionCancelResponse, SessionFileSendLocalRequest, SessionFileSendLocalResponse,
    SessionHistoryReadRequest, SessionHistoryReadResponse, SessionHistorySubscriptionResponse,
    SessionHistoryWriteRequest, SessionHistoryWriteResponse, SessionImagePrepareLocalRequest,
    SessionImagePrepareLocalResponse, SessionImagePrepareSourceWire,
    SessionImageResolveLocalRequest, SessionImageResolveLocalResponse,
    SessionPreviewCandidateReportRequest, SessionPreviewCandidateReportResponse,
    SessionPreviewCandidateWire, SessionPreviewConnectionWire, SessionPreviewRevokeRequest,
    SessionPreviewRevokeResponse, SessionPreviewSourceWire, SessionPreviewStatusRequest,
    SessionPreviewStatusResponse, SessionPreviewTargetWire,
};
use lody_ports::{
    AcpAuthMethodSummary, AcpModeSummary, AcpModelSummary, PreparedAttachmentResult,
    PreparedSessionImage, SentLocalFileRecord,
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

fn must_value<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

pub fn export_contract_fixtures() -> Value {
    let mut map = Map::new();

    let monitor_usage = MachineMonitorResourceUsage {
        memory_bytes: Some(134_217_728),
        cpu_cores: Some(0.42),
        cpu_percent_of_machine: Some(5.25),
        process_count: Some(3),
        memory_kind: "rss".to_string(),
        quality: "exact-process".to_string(),
    };
    let monitor_snapshot = MachineMonitorSnapshot {
        kind: "snapshot".to_string(),
        protocol_version: 1,
        machine_id: "11111111-1111-4111-8111-111111111111".to_string(),
        instance_id: "inst-contract-1".to_string(),
        updated_at_ms: 1_760_000_000_000,
        sample_window_ms: Some(2_000),
        platform: "darwin".to_string(),
        cpu_logical_cores: 8,
        device_cpu_cores: Some(8.0),
        effective_memory_bytes: 17_179_869_184,
        available_memory_bytes: 8_589_934_592,
        session_accounting: "process-tree".to_string(),
        cli_control_plane: monitor_usage.clone(),
        sessions_aggregate: monitor_usage.clone(),
        sessions: vec![AcpSessionMonitorSnapshot {
            session_id: "22222222-2222-4222-8222-222222222222".to_string(),
            parent_session_id: None,
            agent_cli_type: Some("builtin".to_string()),
            agent_type: Some("claude".to_string()),
            status: "running".to_string(),
            last_activity_at_ms: Some(1_760_000_000_000),
            started_at_ms: Some(1_759_999_990_000),
            resource: monitor_usage,
        }],
        sessions_truncated: false,
        warnings: vec![],
    };
    let monitor_observer = MachineMonitorObserverState {
        kind: "observer".to_string(),
        protocol_version: 1,
        machine_id: "11111111-1111-4111-8111-111111111111".to_string(),
        observer_id: "obs-contract-1".to_string(),
        updated_at_ms: 1_760_000_000_000,
        expires_at_ms: 1_760_000_030_000,
        force_sample_at_ms: Some(1_760_000_000_500),
    };
    map.insert(
        "machineMonitorSnapshot".to_string(),
        must_value(&monitor_snapshot),
    );
    map.insert(
        "machineMonitorObserver".to_string(),
        must_value(&monitor_observer),
    );

    let presence_machine = LodyPresenceStateWire::Machine {
        machine_id: "11111111-1111-4111-8111-111111111111".to_string(),
        instance_id: "inst-contract-1".to_string(),
        updated_at: 1_760_000_000_000,
        r: Some(LodyMachinePresenceResourcesWire {
            cp: 12,
            cc: 8,
            mu: 4096,
            mt: 16384,
            df: Some(100),
            dt: Some(512),
        }),
    };
    let presence_session = LodyPresenceStateWire::Session {
        session_id: "22222222-2222-4222-8222-222222222222".to_string(),
        machine_id: "11111111-1111-4111-8111-111111111111".to_string(),
        instance_id: "inst-contract-1".to_string(),
        status: ActiveSessionStatusWire::Initializing {
            stage: Some("acp".to_string()),
            detail: None,
        },
        updated_at: 1_760_000_000_000,
    };
    map.insert("presenceMachine".to_string(), must_value(&presence_machine));
    map.insert("presenceSession".to_string(), must_value(&presence_session));

    let rpc_req_live = LocalMachineRpcRequest::SessionLiveStatus {
        machine_id: "m-contract".to_string(),
        workspace_id: "ws-contract".to_string(),
        owner_session_id: None,
        timeout_ms: Some(5_000),
        params: SessionLiveStatusParams {
            session_id: "sess-contract".to_string(),
            include_activity: Some(true),
        },
    };
    let rpc_req_ping = LocalMachineRpcRequest::MachinePing {
        machine_id: "m-contract".to_string(),
        workspace_id: "ws-contract".to_string(),
        owner_session_id: None,
        timeout_ms: None,
        params: MachinePingParams {
            request_id: "req-ping-1".to_string(),
        },
    };
    let rpc_req_status = LocalMachineRpcRequest::MachineStatus {
        machine_id: "m-contract".to_string(),
        workspace_id: "ws-contract".to_string(),
        owner_session_id: None,
        timeout_ms: None,
        params: MachineStatusParams {
            include_disk: Some(true),
            include_daemon_update: None,
        },
    };
    let rpc_req_bin = LocalMachineRpcRequest::MachineAcpBinaryStatus {
        machine_id: "m-contract".to_string(),
        workspace_id: "ws-contract".to_string(),
        owner_session_id: None,
        timeout_ms: None,
        params: MachineAcpBinaryStatusParams {
            agent_type: "claude".to_string(),
            include_runtime_update: None,
        },
    };
    let live_status_ok = SessionLiveStatusOkResponse::new(
        "m-contract",
        "sess-contract",
        SessionLiveStateWire::Running,
        1_760_000_000_000,
        None,
        Some(SessionLiveActivityWire {
            turn_started_at: Some(1_759_999_995_000),
            last_output_at: Some(1_760_000_000_000),
            current_action: Some("running".to_string()),
            queued_inputs: 1,
        }),
    );
    let live_status_err =
        SessionLiveStatusErrResponse::new("m-contract", "sess-contract", "session unavailable");
    let rpc_resp_ok = LocalMachineRpcOkResponse::new(must_value(&live_status_ok));
    map.insert(
        "machineRpcRequestLiveStatus".to_string(),
        must_value(&rpc_req_live),
    );
    map.insert(
        "machineRpcRequestPing".to_string(),
        must_value(&rpc_req_ping),
    );
    map.insert(
        "machineRpcRequestStatus".to_string(),
        must_value(&rpc_req_status),
    );
    map.insert(
        "machineRpcRequestAcpBinaryStatus".to_string(),
        must_value(&rpc_req_bin),
    );
    map.insert(
        "sessionLiveStatusOk".to_string(),
        must_value(&live_status_ok),
    );
    map.insert(
        "sessionLiveStatusErr".to_string(),
        must_value(&live_status_err),
    );
    map.insert("machineRpcResponseOk".to_string(), must_value(&rpc_resp_ok));

    let schedule_req = ScheduleControlRequest {
        machine_id: "m-contract".to_string(),
        workspace_id: "ws-contract".to_string(),
        requester_session_id: Some("sess-contract".to_string()),
        command: ScheduleCommandWire::List {
            query: Some("nightly".to_string()),
            limit: 20,
            offset: Some(0),
        },
    };
    let schedule_resp_ok = ControlOkResponse::new(json!({ "schedules": [] }));
    let schedule_resp_err = ControlErrResponse::new("schedule not found", None);
    map.insert(
        "scheduleControlRequest".to_string(),
        must_value(&schedule_req),
    );
    map.insert(
        "scheduleControlResponseOk".to_string(),
        must_value(&schedule_resp_ok),
    );
    map.insert(
        "scheduleControlResponseErr".to_string(),
        must_value(&schedule_resp_err),
    );

    let bundle_export_req = WorkspaceBundleControlRequest::Export {
        machine_id: "m-contract".to_string(),
        workspace_id: "ws-contract".to_string(),
        out: "/tmp/lody-contract-bundle.zip".to_string(),
    };
    let bundle_import_req = WorkspaceBundleControlRequest::Import {
        machine_id: "m-contract".to_string(),
        workspace_id: "ws-contract".to_string(),
        file: "/tmp/lody-contract-bundle.zip".to_string(),
        dry_run: Some(true),
    };
    let bundle_resp_ok = ControlOkResponse::new(json!({
        "file": "/tmp/lody-contract-bundle.zip",
        "rooms": 2,
        "blobs": 0,
        "gaps": [],
        "digest": "sha256:0000"
    }));
    map.insert(
        "workspaceBundleExportRequest".to_string(),
        must_value(&bundle_export_req),
    );
    map.insert(
        "workspaceBundleImportRequest".to_string(),
        must_value(&bundle_import_req),
    );
    map.insert(
        "workspaceBundleResponseOk".to_string(),
        must_value(&bundle_resp_ok),
    );

    let prepared_img = PreparedSessionImage {
        image_id: "33333333-3333-4333-8333-333333333333".to_string(),
        transport: "local".to_string(),
        machine_id: "m-contract".to_string(),
        local_image_id: "33333333-3333-4333-8333-333333333333".to_string(),
        mime_type: "image/png".to_string(),
        size_bytes: 128,
        file_name: Some("shot.png".to_string()),
        width: Some(16),
        height: Some(16),
        storage_session_id: None,
    };
    let prepared_att = PreparedAttachmentResult {
        attachment_type: "local_attachment".to_string(),
        machine_id: "m-contract".to_string(),
        path: "/tmp/doc.txt".to_string(),
        kind: "file".to_string(),
        file_name: "doc.txt".to_string(),
        mime_type: "text/plain".to_string(),
        size_bytes: 42,
    };
    let sent_file = SentLocalFileRecord {
        block_type: "file".to_string(),
        file_id: "44444444-4444-4444-8444-444444444444".to_string(),
        file_name: "doc.txt".to_string(),
        mime_type: "text/plain".to_string(),
        size_bytes: 42,
        sha256: "a".repeat(64),
        text_preview: true,
        transport: "local".to_string(),
        machine_id: "m-contract".to_string(),
        uploaded_at: 1_760_000_000_000,
    };
    let preview_target = SessionPreviewTargetWire {
        protocol: "http".to_string(),
        host: "127.0.0.1".to_string(),
        port: 5173,
        path: Some("/".to_string()),
    };

    let mut sc_requests = Map::new();
    sc_requests.insert(
        "machinePing".to_string(),
        must_value(&MachinePingRequest {
            kind: "machine/ping".to_string(),
            machine_id: "m-contract".to_string(),
            request_id: "ping-1".to_string(),
            workspace_id: Some("ws-contract".to_string()),
        }),
    );
    sc_requests.insert(
        "machineStatus".to_string(),
        must_value(&MachineStatusRequest {
            kind: "machine/status".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: Some("ws-contract".to_string()),
        }),
    );
    sc_requests.insert(
        "machineDshProviders".to_string(),
        must_value(&MachineDshProvidersRequest {
            kind: "machine/dsh-providers".to_string(),
            machine_id: "m-contract".to_string(),
        }),
    );
    sc_requests.insert(
        "machineAcpBinaryStatus".to_string(),
        must_value(&MachineAcpBinaryStatusRequest {
            kind: "machine/acp-binary-status".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            agent_type: "claude".to_string(),
            include_runtime_update: None,
        }),
    );
    sc_requests.insert(
        "machineAcpCapabilitiesRefresh".to_string(),
        must_value(&MachineAcpCapabilitiesRefreshRequest {
            kind: "machine/acp-capabilities-refresh".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            config_id: "cfg-1".to_string(),
            force: Some(true),
            read_model_options: Some(true),
        }),
    );
    sc_requests.insert(
        "machineAcpAuthenticate".to_string(),
        must_value(&MachineAcpAuthenticateRequest {
            kind: "machine/acp-authenticate".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            request_id: "auth-req-1".to_string(),
            action: "start".to_string(),
            config_id: Some("cfg-1".to_string()),
            method_id: Some("oauth".to_string()),
            authentication_request_id: None,
            authorization_code: None,
            interaction_id: None,
            authentication_input: None,
        }),
    );
    sc_requests.insert(
        "imagePrepareLocal".to_string(),
        must_value(&SessionImagePrepareLocalRequest {
            kind: "session/image-prepare-local".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            session_id: "sess-contract".to_string(),
            image_id: "33333333-3333-4333-8333-333333333333".to_string(),
            file_name: "shot.png".to_string(),
            mime_type: "image/png".to_string(),
            source: SessionImagePrepareSourceWire::Base64 {
                base64: "iVBORw0KGgo=".to_string(),
            },
        }),
    );
    sc_requests.insert(
        "imageResolveLocal".to_string(),
        must_value(&SessionImageResolveLocalRequest {
            kind: "session/image-resolve-local".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            session_id: "sess-contract".to_string(),
            image: prepared_img.clone(),
        }),
    );
    sc_requests.insert(
        "attachmentPrepare".to_string(),
        must_value(&SessionAttachmentPrepareRequest {
            kind: "session/attachment-prepare".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            session_id: "sess-contract".to_string(),
            path: "/tmp/doc.txt".to_string(),
            attachment_kind: "file".to_string(),
            file_name: "doc.txt".to_string(),
            mime_type: "text/plain".to_string(),
        }),
    );
    sc_requests.insert(
        "fileSendLocal".to_string(),
        must_value(&SessionFileSendLocalRequest {
            kind: "session/file-send-local".to_string(),
            machine_id: "m-contract".to_string(),
            session_id: "sess-contract".to_string(),
            workspace_id: Some("ws-contract".to_string()),
            paths: vec!["/tmp/doc.txt".to_string()],
        }),
    );
    sc_requests.insert(
        "previewCandidateReport".to_string(),
        must_value(&SessionPreviewCandidateReportRequest {
            kind: "session/preview-candidate-report".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            session_id: "sess-contract".to_string(),
            target: preview_target.clone(),
            source: Some(SessionPreviewSourceWire {
                tool_name: Some("dev".to_string()),
                dev_server_type: Some("vite".to_string()),
                command: Some("pnpm dev".to_string()),
                cwd: Some("/tmp/repo".to_string()),
                pid: Some(4242),
            }),
        }),
    );
    sc_requests.insert(
        "previewStatus".to_string(),
        must_value(&SessionPreviewStatusRequest {
            kind: "session/preview-status".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            session_id: "sess-contract".to_string(),
            requested_by_user_id: "user-1".to_string(),
            renew_endpoint_id: None,
        }),
    );
    sc_requests.insert(
        "previewRevoke".to_string(),
        must_value(&SessionPreviewRevokeRequest {
            kind: "session/preview-revoke".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            session_id: "sess-contract".to_string(),
            requested_by_user_id: "user-1".to_string(),
            reason: Some("done".to_string()),
            stop_process: Some(false),
        }),
    );
    sc_requests.insert(
        "historyRead".to_string(),
        must_value(&SessionHistoryReadRequest {
            kind: "session/history-read".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            session_id: "sess-contract".to_string(),
            query: Some(json!({ "kind": "count" })),
        }),
    );
    sc_requests.insert(
        "historyWrite".to_string(),
        must_value(&SessionHistoryWriteRequest {
            kind: "session/history-write".to_string(),
            machine_id: "m-contract".to_string(),
            workspace_id: "ws-contract".to_string(),
            session_id: "sess-contract".to_string(),
            operation: "append".to_string(),
            payload: json!({ "entry": { "id": "u1", "role": "user" } }),
        }),
    );
    map.insert(
        "sessionControlRequests".to_string(),
        Value::Object(sc_requests),
    );

    let mut sc_responses = Map::new();
    sc_responses.insert(
        "machinePing".to_string(),
        must_value(&MachinePingResponse::pong("m-contract", "ping-1")),
    );
    sc_responses.insert(
        "machineStatus".to_string(),
        must_value(&MachineStatusResponse::ok(
            "m-contract",
            Some(MachineResourceInfoWire {
                total_memory_gb: 16.0,
                used_memory_gb: 8.0,
                free_memory_gb: 8.0,
                total_cpus: 8,
                cpu_usage_percent: 12.5,
            }),
            Some(MachineLifecycleCapabilityWire {
                launch_mode: "daemon".to_string(),
                can_remote_restart: true,
                can_remote_upgrade: false,
                reason: None,
            }),
        )),
    );
    sc_responses.insert(
        "machineDshProviders".to_string(),
        must_value(&MachineDshProvidersResponse {
            kind: "machine/dsh-providers_response".to_string(),
            providers: vec![DshProviderItemWire {
                id: "builtin".to_string(),
                name: "Built-in".to_string(),
            }],
        }),
    );
    sc_responses.insert(
        "machineAcpBinaryStatus".to_string(),
        must_value(&MachineAcpBinaryStatusResponse {
            kind: "machine/acp-binary-status_response".to_string(),
            machine_id: "m-contract".to_string(),
            agent_type: "claude".to_string(),
            success: true,
            status: "installed".to_string(),
            command: Some("/usr/local/bin/claude-acp".to_string()),
            platform_arch: Some("darwin-arm64".to_string()),
            install_path: Some("/usr/local/bin/claude-acp".to_string()),
            version: Some("1.0.0".to_string()),
            runtime_update: None,
            current: None,
            required: None,
            error: None,
        }),
    );
    sc_responses.insert(
        "machineAcpBinaryInstall".to_string(),
        must_value(&MachineAcpBinaryInstallResponse {
            kind: "machine/acp-binary-install_response".to_string(),
            machine_id: "m-contract".to_string(),
            agent_type: "claude".to_string(),
            success: true,
            command: Some("/usr/local/bin/claude-acp".to_string()),
            install_path: Some("/usr/local/bin/claude-acp".to_string()),
            version: Some("1.0.0".to_string()),
            error: None,
        }),
    );
    sc_responses.insert(
        "machineAcpBinaryProgress".to_string(),
        must_value(&MachineAcpBinaryProgressEvent {
            kind: "machine/acp-binary-progress".to_string(),
            machine_id: "m-contract".to_string(),
            agent_type: "claude".to_string(),
            status: "downloading".to_string(),
            downloaded_bytes: Some(500),
            total_bytes: Some(1000),
            percent: Some(50.0),
            platform_arch: Some("darwin-arm64".to_string()),
            version: Some("1.0.0".to_string()),
            current: None,
            required: None,
            command: None,
            error: None,
            config_id: None,
            model_id: None,
            model_name: None,
            model_index: None,
            model_count: None,
        }),
    );
    sc_responses.insert(
        "machineAcpCapabilitiesRefresh".to_string(),
        must_value(&MachineAcpCapabilitiesRefreshResponse {
            kind: "machine/acp-capabilities-refresh_response".to_string(),
            machine_id: "m-contract".to_string(),
            config_id: "cfg-1".to_string(),
            cli_type: "builtin".to_string(),
            agent_type: "claude".to_string(),
            success: true,
            modes: Some(vec![AcpModeSummary {
                id: "default".to_string(),
                name: "Default".to_string(),
                description: None,
            }]),
            default_mode_id: Some("default".to_string()),
            models: Some(vec![AcpModelSummary {
                model_id: "claude-sonnet".to_string(),
                name: "Claude Sonnet".to_string(),
                description: None,
            }]),
            default_model_id: Some("claude-sonnet".to_string()),
            commands: None,
            available_commands: None,
            config_options: None,
            config_options_by_model: None,
            auth_required: Some(false),
            auth_methods: Some(vec![AcpAuthMethodSummary {
                id: "oauth".to_string(),
                name: "OAuth".to_string(),
                description: None,
                method_type: Some("agent".to_string()),
                args: None,
            }]),
            error: None,
        }),
    );
    sc_responses.insert(
        "machineAcpAuthenticate".to_string(),
        must_value(&MachineAcpAuthenticateResponse {
            kind: "machine/acp-authenticate_response".to_string(),
            machine_id: "m-contract".to_string(),
            request_id: "auth-req-1".to_string(),
            agent_type: "claude".to_string(),
            success: true,
            disposition: "authenticated".to_string(),
            capabilities_refreshed: Some(true),
            auth_required: Some(false),
            auth_methods: None,
            error: None,
        }),
    );
    sc_responses.insert(
        "machineAcpAuthProgress".to_string(),
        must_value(&MachineAcpAuthenticationProgressEvent {
            kind: "machine/acp-authentication-progress".to_string(),
            machine_id: "m-contract".to_string(),
            request_id: "auth-req-1".to_string(),
            agent_type: "claude".to_string(),
            status: "authorization".to_string(),
            stream: None,
            authorization_url: Some("https://auth.example.com/device".to_string()),
            user_code: Some("ABCD-1234".to_string()),
            accepts_authorization_code: Some(true),
            auth_methods: None,
            interaction_id: None,
            message: Some("Open URL to sign in".to_string()),
            form: None,
            expires_in_seconds: Some(300),
            runtime_name: None,
            runtime_phase: None,
            runtime_percent: None,
            output: None,
            error: None,
        }),
    );
    sc_responses.insert(
        "sessionCancel".to_string(),
        must_value(&SessionCancelResponse::ok("sess-contract")),
    );
    sc_responses.insert(
        "imagePrepareLocal".to_string(),
        must_value(&SessionImagePrepareLocalResponse {
            kind: "session/image-prepare-local_response".to_string(),
            session_id: "sess-contract".to_string(),
            success: true,
            image: Some(prepared_img),
            code: None,
            error: None,
        }),
    );
    sc_responses.insert(
        "imageResolveLocal".to_string(),
        must_value(&SessionImageResolveLocalResponse {
            kind: "session/image-resolve-local_response".to_string(),
            session_id: "sess-contract".to_string(),
            success: true,
            path: Some("/tmp/shot.png".to_string()),
            code: None,
            error: None,
        }),
    );
    sc_responses.insert(
        "attachmentPrepare".to_string(),
        must_value(&SessionAttachmentPrepareResponse {
            kind: "session/attachment-prepare_response".to_string(),
            session_id: "sess-contract".to_string(),
            success: true,
            attachment: Some(prepared_att),
            code: None,
            error: None,
        }),
    );
    sc_responses.insert(
        "fileSendLocal".to_string(),
        must_value(&SessionFileSendLocalResponse {
            kind: "session/file-send-local_response".to_string(),
            session_id: "sess-contract".to_string(),
            workspace_id: Some("ws-contract".to_string()),
            success: true,
            files: Some(vec![sent_file]),
            code: None,
            error: None,
            message: None,
        }),
    );
    sc_responses.insert(
        "previewCandidateReport".to_string(),
        must_value(&SessionPreviewCandidateReportResponse {
            kind: "session/preview-candidate-report_response".to_string(),
            session_id: "sess-contract".to_string(),
            success: true,
            candidate: Some(SessionPreviewCandidateWire {
                status: "ready".to_string(),
                candidate_id: Some("cand-1".to_string()),
                target: Some(preview_target.clone()),
                source: None,
            }),
            code: None,
            error: None,
            message: None,
        }),
    );
    sc_responses.insert(
        "previewStatus".to_string(),
        must_value(&SessionPreviewStatusResponse {
            kind: "session/preview-status_response".to_string(),
            session_id: "sess-contract".to_string(),
            success: true,
            expires_at: Some(1_760_000_060_000),
            connection: Some(SessionPreviewConnectionWire {
                status: "active".to_string(),
                endpoint_id: Some("ep-1".to_string()),
                public_url: Some("http://127.0.0.1:5173".to_string()),
                closed_reason: None,
                target: Some(preview_target),
                approved_by_user_id: Some("user-1".to_string()),
            }),
            error: None,
            message: None,
        }),
    );
    sc_responses.insert(
        "previewRevoke".to_string(),
        must_value(&SessionPreviewRevokeResponse {
            kind: "session/preview-revoke_response".to_string(),
            session_id: "sess-contract".to_string(),
            success: true,
            expires_at: None,
            connection: Some(SessionPreviewConnectionWire {
                status: "closed".to_string(),
                endpoint_id: Some("ep-1".to_string()),
                public_url: None,
                closed_reason: Some("revoked".to_string()),
                target: None,
                approved_by_user_id: None,
            }),
            error: None,
            message: None,
        }),
    );
    sc_responses.insert(
        "historyRead".to_string(),
        must_value(&SessionHistoryReadResponse {
            kind: "session/history-read_response".to_string(),
            session_id: "sess-contract".to_string(),
            success: true,
            result: Some(json!(1)),
            history_revision: Some(1),
            history_count: Some(1),
            history_change: Some(Value::Null),
            page_turns: Some(vec![]),
            code: None,
            error: None,
        }),
    );
    sc_responses.insert(
        "historyWrite".to_string(),
        must_value(&SessionHistoryWriteResponse {
            kind: "session/history-write_response".to_string(),
            session_id: "sess-contract".to_string(),
            operation: "append".to_string(),
            success: true,
            result: Some(json!({ "ok": true })),
            history_revision: Some(2),
            history_count: Some(2),
            history_change: Some(json!({ "kind": "structure", "from": 1, "to": 2 })),
            code: None,
            error: None,
        }),
    );
    sc_responses.insert(
        "historySubscription".to_string(),
        must_value(&SessionHistorySubscriptionResponse {
            kind: "session/history-subscription_response".to_string(),
            session_id: "sess-contract".to_string(),
            subscription_id: "sub-1".to_string(),
            event: "publication".to_string(),
            publication: Some(json!({ "historyRevision": 2 })),
            error: None,
        }),
    );
    map.insert(
        "sessionControlResponses".to_string(),
        Value::Object(sc_responses),
    );

    Value::Object(map)
}

fn check_entry<T: DeserializeOwned>(
    container: &Map<String, Value>,
    key: &str,
    prefix: &str,
    validated: &mut usize,
    errors: &mut Vec<String>,
) {
    let full = if prefix.is_empty() {
        key.to_string()
    } else {
        format!("{prefix}.{key}")
    };
    let Some(val) = container.get(key) else {
        errors.push(format!("missing fixture '{full}'"));
        return;
    };
    match serde_json::from_value::<T>(val.clone()) {
        Ok(_) => {
            *validated += 1;
        }
        Err(err) => {
            errors.push(format!("invalid fixture '{full}': {err}"));
        }
    }
}

pub fn validate_ts_fixtures(input: &Value) -> Result<usize, Vec<String>> {
    let Some(root) = input.as_object() else {
        return Err(vec![
            "top-level fixture payload must be a JSON object".to_string(),
        ]);
    };
    let mut validated = 0usize;
    let mut errors = Vec::new();

    check_entry::<MachineMonitorSnapshot>(
        root,
        "machineMonitorSnapshot",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<MachineMonitorObserverState>(
        root,
        "machineMonitorObserver",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<LodyPresenceStateWire>(root, "presenceMachine", "", &mut validated, &mut errors);
    check_entry::<LodyPresenceStateWire>(root, "presenceSession", "", &mut validated, &mut errors);
    check_entry::<LocalMachineRpcRequest>(
        root,
        "machineRpcRequestLiveStatus",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<LocalMachineRpcRequest>(
        root,
        "machineRpcRequestPing",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<LocalMachineRpcRequest>(
        root,
        "machineRpcRequestStatus",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<LocalMachineRpcRequest>(
        root,
        "machineRpcRequestAcpBinaryStatus",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<SessionLiveStatusResponse>(
        root,
        "sessionLiveStatusOk",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<SessionLiveStatusResponse>(
        root,
        "sessionLiveStatusErr",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<LocalMachineRpcEnvelope>(
        root,
        "machineRpcResponseOk",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<ScheduleControlRequest>(
        root,
        "scheduleControlRequest",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<ControlResponseEnvelope>(
        root,
        "scheduleControlResponseOk",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<ControlResponseEnvelope>(
        root,
        "scheduleControlResponseErr",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<WorkspaceBundleControlRequest>(
        root,
        "workspaceBundleExportRequest",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<WorkspaceBundleControlRequest>(
        root,
        "workspaceBundleImportRequest",
        "",
        &mut validated,
        &mut errors,
    );
    check_entry::<ControlResponseEnvelope>(
        root,
        "workspaceBundleResponseOk",
        "",
        &mut validated,
        &mut errors,
    );

    if let Some(reqs) = root
        .get("sessionControlRequests")
        .and_then(Value::as_object)
    {
        check_entry::<MachinePingRequest>(
            reqs,
            "machinePing",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineStatusRequest>(
            reqs,
            "machineStatus",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineDshProvidersRequest>(
            reqs,
            "machineDshProviders",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineAcpBinaryStatusRequest>(
            reqs,
            "machineAcpBinaryStatus",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineAcpCapabilitiesRefreshRequest>(
            reqs,
            "machineAcpCapabilitiesRefresh",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineAcpAuthenticateRequest>(
            reqs,
            "machineAcpAuthenticate",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionImagePrepareLocalRequest>(
            reqs,
            "imagePrepareLocal",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionImageResolveLocalRequest>(
            reqs,
            "imageResolveLocal",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionAttachmentPrepareRequest>(
            reqs,
            "attachmentPrepare",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionFileSendLocalRequest>(
            reqs,
            "fileSendLocal",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionPreviewCandidateReportRequest>(
            reqs,
            "previewCandidateReport",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionPreviewStatusRequest>(
            reqs,
            "previewStatus",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionPreviewRevokeRequest>(
            reqs,
            "previewRevoke",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionHistoryReadRequest>(
            reqs,
            "historyRead",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionHistoryWriteRequest>(
            reqs,
            "historyWrite",
            "sessionControlRequests",
            &mut validated,
            &mut errors,
        );
    } else {
        errors.push("missing fixture object 'sessionControlRequests'".to_string());
    }

    if let Some(resps) = root
        .get("sessionControlResponses")
        .and_then(Value::as_object)
    {
        check_entry::<MachinePingResponse>(
            resps,
            "machinePing",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineStatusResponse>(
            resps,
            "machineStatus",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineDshProvidersResponse>(
            resps,
            "machineDshProviders",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineAcpBinaryStatusResponse>(
            resps,
            "machineAcpBinaryStatus",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineAcpBinaryInstallResponse>(
            resps,
            "machineAcpBinaryInstall",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineAcpBinaryProgressEvent>(
            resps,
            "machineAcpBinaryProgress",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineAcpCapabilitiesRefreshResponse>(
            resps,
            "machineAcpCapabilitiesRefresh",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineAcpAuthenticateResponse>(
            resps,
            "machineAcpAuthenticate",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<MachineAcpAuthenticationProgressEvent>(
            resps,
            "machineAcpAuthProgress",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionCancelResponse>(
            resps,
            "sessionCancel",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionImagePrepareLocalResponse>(
            resps,
            "imagePrepareLocal",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionImageResolveLocalResponse>(
            resps,
            "imageResolveLocal",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionAttachmentPrepareResponse>(
            resps,
            "attachmentPrepare",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionFileSendLocalResponse>(
            resps,
            "fileSendLocal",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionPreviewCandidateReportResponse>(
            resps,
            "previewCandidateReport",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionPreviewStatusResponse>(
            resps,
            "previewStatus",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionPreviewRevokeResponse>(
            resps,
            "previewRevoke",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionHistoryReadResponse>(
            resps,
            "historyRead",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionHistoryWriteResponse>(
            resps,
            "historyWrite",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
        check_entry::<SessionHistorySubscriptionResponse>(
            resps,
            "historySubscription",
            "sessionControlResponses",
            &mut validated,
            &mut errors,
        );
    } else {
        errors.push("missing fixture object 'sessionControlResponses'".to_string());
    }

    if errors.is_empty() {
        Ok(validated)
    } else {
        Err(errors)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exported_fixtures_round_trip_through_strict_deserialization() {
        let exported = export_contract_fixtures();
        let count = validate_ts_fixtures(&exported).expect("all exported fixtures valid");
        assert_eq!(count, 52);
    }

    #[test]
    fn validator_rejects_missing_required_fields() {
        let mut mutated = export_contract_fixtures();
        if let Some(obj) = mutated
            .get_mut("machineMonitorSnapshot")
            .and_then(Value::as_object_mut)
        {
            obj.remove("machineId");
        }
        let errs = validate_ts_fixtures(&mutated).expect_err("mutated fixture must fail");
        assert!(errs.iter().any(|e| e.contains("machineMonitorSnapshot")));
    }

    #[test]
    fn forward_compat_allows_unknown_fields_on_wire_structs_during_rolling_upgrades() {
        let mut mutated = export_contract_fixtures();
        if let Some(obj) = mutated
            .get_mut("sessionLiveStatusOk")
            .and_then(Value::as_object_mut)
        {
            obj.insert("futureRollingField".to_string(), json!("v2-extra"));
        }
        if let Some(obj) = mutated
            .get_mut("scheduleControlResponseOk")
            .and_then(Value::as_object_mut)
        {
            obj.insert("futureTraceId".to_string(), json!("trace-9"));
        }
        if let Some(obj) = mutated
            .get_mut("presenceMachine")
            .and_then(Value::as_object_mut)
            .and_then(|m| m.get_mut("r"))
            .and_then(Value::as_object_mut)
        {
            obj.insert("gpuTempC".to_string(), json!(61));
        }
        if let Some(obj) = mutated
            .get_mut("sessionControlRequests")
            .and_then(Value::as_object_mut)
            .and_then(|m| m.get_mut("previewStatus"))
            .and_then(Value::as_object_mut)
        {
            obj.insert("futureHint".to_string(), json!(true));
        }
        if let Some(obj) = mutated
            .get_mut("sessionControlResponses")
            .and_then(Value::as_object_mut)
            .and_then(|m| m.get_mut("historyRead"))
            .and_then(Value::as_object_mut)
        {
            obj.insert("futureCursor".to_string(), json!("cur-2"));
        }

        let count = validate_ts_fixtures(&mutated)
            .expect("wire structs must tolerate unknown fields for rolling-upgrade compatibility");
        assert_eq!(count, 52);

        let health_val = json!({
            "ok": true,
            "machineId": "m-1",
            "pid": 123,
            "cliVersion": "0.1.0",
            "homeDir": "/tmp",
            "protocolCapabilities": {
                "localProjectFileSearch": true,
                "localProjectBranchPagination": true,
                "futureCapabilityFlag": true
            },
            "futureHealthField": "ok"
        });
        let health: crate::health::HealthzResponse =
            serde_json::from_value(health_val).expect("healthz ignores unknown fields");
        assert!(health.ok);
    }
}
