//! Codex generated and inline image upload, presence, and history attachment.
//!
//! Mirrors TS `apps/cli/src/lib/message-handler.ts` (`handleImageGenerationBegin`,
//! `handleImageGenerationEnd`, `uploadCodexGeneratedImage`,
//! `uploadCodexGeneratedInlineImage`, `flushCodexGeneratedImageUploads`).

use crate::DaemonDependencies;
use crate::attachments::record_uploaded_session_attachments_with;
use crate::kernel_action_exec::SessionSlot;
use crate::session_history_sink::{LoroHistorySink, RoostMutatedCallback};
use base64::Engine as _;
use lody_ports::{
    AcpInlineImage, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, LocalImageSource,
    LoroSessionDocMutation, PortError, PortErrorKind, PortResult, PrepareLocalImageRequest,
    SESSION_IMAGE_MAX_SIZE_BYTES, SessionAttachmentPort, SessionId, WorkspaceId,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::task::JoinHandle;

#[derive(Clone)]
pub(crate) struct ImageGenUploadContext {
    pub deps: Arc<DaemonDependencies>,
    pub data_plane: Arc<dyn DataPlaneSyncPort>,
    pub attachments: Arc<dyn SessionAttachmentPort>,
    pub local_e2ee_control: Arc<RwLock<Option<Arc<dyn crate::LocalE2eeControlPort>>>>,
    pub push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    pub roost_mutated: Arc<RwLock<Option<RoostMutatedCallback>>>,
    pub workspace_id: WorkspaceId,
    pub session_id: String,
    pub workspace_encrypted: bool,
    pub is_roost: bool,
    pub host_workdir: Option<PathBuf>,
}

/// Per-turn tracker for Codex image generation uploads and deduplication.
pub(crate) struct TurnImageGenState {
    uploaded_call_ids: Arc<Mutex<BTreeSet<String>>>,
    in_flight_call_ids: Arc<Mutex<BTreeSet<String>>>,
    tasks: Vec<JoinHandle<()>>,
    inline_seq: u64,
}

impl TurnImageGenState {
    pub(crate) fn new() -> Self {
        Self {
            uploaded_call_ids: Arc::new(Mutex::new(BTreeSet::new())),
            in_flight_call_ids: Arc::new(Mutex::new(BTreeSet::new())),
            tasks: Vec::new(),
            inline_seq: 0,
        }
    }

    pub(crate) async fn handle_begin(
        &mut self,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        call_id: &str,
    ) {
        let should_push = {
            let mut guard = slot.lock();
            guard.image_gen_active_calls.insert(call_id.to_string());
            guard.pending_perm_meta.is_empty()
        };
        if should_push {
            sink.push_presence_only(Some(json!({
                "type": "running",
                "activity": "image_generation",
            })));
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_end(
        &mut self,
        ctx: &ImageGenUploadContext,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        assistant_id: &str,
        call_id: String,
        status: String,
        saved_path: Option<String>,
        image: Option<AcpInlineImage>,
    ) {
        let is_terminal = matches!(status.as_str(), "completed" | "failed");
        if is_terminal {
            let became_idle_of_image_gen = {
                let mut guard = slot.lock();
                guard.image_gen_active_calls.remove(&call_id)
                    && guard.image_gen_active_calls.is_empty()
                    && guard.pending_perm_meta.is_empty()
            };
            if became_idle_of_image_gen {
                sink.push_presence_only(Some(json!({ "type": "running" })));
            }
        }

        if self.uploaded_call_ids.lock().contains(&call_id)
            || self.in_flight_call_ids.lock().contains(&call_id)
        {
            return;
        }

        let resolved_path = resolve_saved_path(saved_path.as_deref(), ctx.host_workdir.as_deref());
        if resolved_path.is_none() && image.is_none() {
            return;
        }

        self.in_flight_call_ids.lock().insert(call_id.clone());
        let ctx = ctx.clone();
        let assistant_id = assistant_id.to_string();
        let uploaded_set = Arc::clone(&self.uploaded_call_ids);
        let in_flight_set = Arc::clone(&self.in_flight_call_ids);

        let handle = tokio::task::spawn_blocking(move || {
            let result = upload_and_attach_image(
                &ctx,
                Some(&assistant_id),
                &call_id,
                resolved_path.as_deref(),
                image.as_ref(),
            );
            match result {
                Ok(()) => {
                    uploaded_set.lock().insert(call_id.clone());
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ctx.workspace_id.0,
                        session_id = %ctx.session_id,
                        call_id = %call_id,
                        error = %err,
                        "codex_image_gen.upload_failed"
                    );
                }
            }
            in_flight_set.lock().remove(&call_id);
        });
        self.tasks.push(handle);
    }

    pub(crate) fn handle_inline_image(
        &mut self,
        ctx: &ImageGenUploadContext,
        assistant_id: &str,
        image: AcpInlineImage,
    ) {
        self.inline_seq = self.inline_seq.saturating_add(1);
        let call_id = format!("inline-image-{}", self.inline_seq);
        let ctx = ctx.clone();
        let assistant_id = assistant_id.to_string();
        let handle = tokio::task::spawn_blocking(move || {
            if let Err(err) =
                upload_and_attach_image(&ctx, Some(&assistant_id), &call_id, None, Some(&image))
            {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ctx.workspace_id.0,
                    session_id = %ctx.session_id,
                    call_id = %call_id,
                    error = %err,
                    "codex_image_gen.inline_upload_failed"
                );
            }
        });
        self.tasks.push(handle);
    }

    /// Waits for all in-flight generated/inline image uploads before turn settlement
    /// and clears any lingering image-generation activity calls from the slot.
    pub(crate) async fn flush(mut self, slot: &Arc<Mutex<SessionSlot>>) {
        slot.lock().image_gen_active_calls.clear();
        for task in self.tasks.drain(..) {
            if let Err(err) = task.await {
                lody_telemetry::tracing::warn!(
                    error = %err,
                    "codex_image_gen.flush_join_failed"
                );
            }
        }
    }
}

fn is_local_workspace(workspace_id: &str) -> bool {
    workspace_id == "local"
}

fn resolve_saved_path(saved_path: Option<&str>, host_workdir: Option<&Path>) -> Option<PathBuf> {
    let trimmed = saved_path?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if path.is_absolute() {
        Some(path)
    } else {
        host_workdir.map(|dir| dir.join(path))
    }
}

fn normalize_image_mime(raw: &str) -> Option<&'static str> {
    let lower = raw
        .split(';')
        .next()
        .unwrap_or(raw)
        .trim()
        .to_ascii_lowercase();
    match lower.as_str() {
        "image/png" => Some("image/png"),
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/webp" => Some("image/webp"),
        "image/gif" => Some("image/gif"),
        _ => None,
    }
}

fn mime_for_extension(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn ext_for_mime(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "png",
    }
}

fn validate_image_file(path: &Path) -> PortResult<(String, &'static str)> {
    let meta = std::fs::metadata(path).map_err(|err| {
        PortError::new(
            PortErrorKind::NotFound,
            format!(
                "Generated image path unreadable ({}): {err}",
                path.display()
            ),
        )
    })?;
    if !meta.is_file() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Generated image path is not a file: {}", path.display()),
        ));
    }
    if meta.len() == 0 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Generated image is empty",
        ));
    }
    if meta.len() > SESSION_IMAGE_MAX_SIZE_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "Generated image exceeds {} bytes limit ({} bytes)",
                SESSION_IMAGE_MAX_SIZE_BYTES,
                meta.len()
            ),
        ));
    }
    let mime = mime_for_extension(path).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unsupported image extension: {}", path.display()),
        )
    })?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("generated.png")
        .to_string();
    Ok((file_name, mime))
}

fn decode_inline_image(image: &AcpInlineImage) -> PortResult<(Vec<u8>, String, &'static str)> {
    let mime = normalize_image_mime(&image.mime_type).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unsupported inline image MIME type: {}", image.mime_type),
        )
    })?;
    let payload = image
        .data
        .trim()
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(',').map(|(_, b64)| b64))
        .unwrap_or(image.data.trim());
    let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned.as_bytes())
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(cleaned.as_bytes()))
        .map_err(|err| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("Invalid base64 inline image: {err}"),
            )
        })?;
    if bytes.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Inline image is empty",
        ));
    }
    if bytes.len() as u64 > SESSION_IMAGE_MAX_SIZE_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "Inline image exceeds {} bytes limit ({} bytes)",
                SESSION_IMAGE_MAX_SIZE_BYTES,
                bytes.len()
            ),
        ));
    }
    let file_name = image
        .uri
        .as_deref()
        .and_then(|u| Path::new(u).file_name().and_then(|n| n.to_str()))
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("generated.{}", ext_for_mime(mime)));
    Ok((bytes, file_name, mime))
}

fn write_temp_image_file(bytes: &[u8], mime: &str) -> PortResult<(tempfile::TempDir, PathBuf)> {
    let dir = tempfile::Builder::new()
        .prefix("lody-codex-img-")
        .tempdir()
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    let path = dir.path().join(format!("image.{}", ext_for_mime(mime)));
    std::fs::write(&path, bytes)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    }
    Ok((dir, path))
}

fn normalize_encrypted_image_record(mut record: Value) -> Value {
    if let Some(obj) = record.as_object_mut() {
        if !obj.contains_key("imageId")
            && let Some(fid) = obj.get("fileId").cloned()
        {
            obj.insert("imageId".to_string(), fid);
        }
        obj.remove("fileId");
        obj.remove("type");
        obj.remove("textPreview");
        obj.remove("sha256");
        obj.remove("downloadUrl");
    }
    record
}

fn strip_download_url(mut record: Value) -> Value {
    if let Some(obj) = record.as_object_mut() {
        obj.remove("downloadUrl");
    }
    record
}

fn upload_image_path(
    ctx: &ImageGenUploadContext,
    path: &Path,
    file_name: &str,
    mime: &str,
) -> PortResult<Value> {
    if ctx.workspace_encrypted {
        let handler = ctx.local_e2ee_control.read().clone().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Encrypted image upload is unavailable without active E2EE control",
            )
        })?;
        let record = handler.upload_encrypted_file(
            &ctx.workspace_id.0,
            &ctx.session_id,
            "image",
            path,
            file_name,
            mime,
        )?;
        return Ok(normalize_encrypted_image_record(record));
    }

    if !is_local_workspace(&ctx.workspace_id.0) {
        let uploader = ctx
            .deps
            .backend
            .as_ref()
            .and_then(|b| b.cloud_attachment_upload())
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Cloud image upload is unavailable without an authenticated cloud backend",
                )
            })?;
        let uploaded = uploader.upload_session_image(
            &ctx.workspace_id,
            &SessionId(ctx.session_id.clone()),
            path,
            Some(mime),
        )?;
        let val = serde_json::to_value(&uploaded)
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
        return Ok(strip_download_url(val));
    }

    let req = PrepareLocalImageRequest {
        workspace_id: ctx.workspace_id.clone(),
        session_id: SessionId(ctx.session_id.clone()),
        image_id: format!("img-{}", ctx.deps.ids.next_uuid()),
        source: LocalImageSource::Path {
            path: path.to_path_buf(),
        },
        file_name: file_name.to_string(),
        mime_type: mime.to_string(),
    };
    let prepared = ctx.attachments.prepare_local_image(&req)?;
    let val = serde_json::to_value(&prepared)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    Ok(strip_download_url(val))
}

fn upload_inline_image(ctx: &ImageGenUploadContext, image: &AcpInlineImage) -> PortResult<Value> {
    let (bytes, file_name, mime) = decode_inline_image(image)?;
    if !ctx.workspace_encrypted && is_local_workspace(&ctx.workspace_id.0) {
        let req = PrepareLocalImageRequest {
            workspace_id: ctx.workspace_id.clone(),
            session_id: SessionId(ctx.session_id.clone()),
            image_id: format!("img-{}", ctx.deps.ids.next_uuid()),
            source: LocalImageSource::Base64 {
                base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            },
            file_name,
            mime_type: mime.to_string(),
        };
        let prepared = ctx.attachments.prepare_local_image(&req)?;
        let val = serde_json::to_value(&prepared)
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
        return Ok(strip_download_url(val));
    }

    let (_guard_dir, temp_path) = write_temp_image_file(&bytes, mime)?;
    upload_image_path(ctx, &temp_path, &file_name, mime)
}

pub(crate) fn upload_and_attach_image(
    ctx: &ImageGenUploadContext,
    assistant_id: Option<&str>,
    call_id: &str,
    saved_path: Option<&Path>,
    inline_image: Option<&AcpInlineImage>,
) -> PortResult<()> {
    let uploaded_record = match saved_path {
        Some(path) => match validate_image_file(path)
            .and_then(|(file_name, mime)| upload_image_path(ctx, path, &file_name, mime))
        {
            Ok(rec) => rec,
            Err(path_err) => {
                if let Some(img) = inline_image {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %ctx.workspace_id.0,
                        session_id = %ctx.session_id,
                        call_id = %call_id,
                        path = %path.display(),
                        error = %path_err,
                        "codex_image_gen.path_upload_failed_fallback_inline"
                    );
                    upload_inline_image(ctx, img)?
                } else {
                    return Err(path_err);
                }
            }
        },
        None => match inline_image {
            Some(img) => upload_inline_image(ctx, img)?,
            None => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Codex generated image has neither savedPath nor inline image data",
                ));
            }
        },
    };

    if let Some(aid) = assistant_id {
        let item = json!({
            "type": "image_group",
            "images": [uploaded_record],
        });
        let matched = ctx.data_plane.mutate_loro_session_doc(
            &ctx.workspace_id,
            &ctx.session_id,
            ctx.is_roost,
            &LoroSessionDocMutation::AppendAssistantItems {
                assistant_id: aid.to_string(),
                items: vec![item],
            },
        )?;
        if matched.is_none() {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                format!("Generated image owning assistant turn is unavailable: {aid}"),
            ));
        }
        if ctx.is_roost
            && let Some(cb) = ctx.roost_mutated.read().clone()
        {
            cb(&ctx.workspace_id, &ctx.session_id);
        }
        if let Some(sink) = ctx.push_sink.read().clone() {
            sink.notify_room_updated(
                &ctx.workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{}", ctx.session_id),
                },
            );
        }
        return Ok(());
    }

    let push_sink = ctx.push_sink.read().clone();
    let roost_cb = ctx.roost_mutated.read().clone();
    let _recorded = record_uploaded_session_attachments_with(
        &ctx.deps,
        &ctx.data_plane,
        roost_cb.as_ref(),
        push_sink.as_ref(),
        &ctx.workspace_id,
        &SessionId(ctx.session_id.clone()),
        "images",
        &[uploaded_record],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachments::LocalSessionAttachmentStore;
    use crate::test_support::{
        NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
    };
    use crate::{SystemClock, SystemIdGenerator};
    use lody_ports::{
        BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet, ClockPort,
        CloudAttachmentUploadPort, ControlPlanePort, DataPlaneDelta, DataPlaneSyncResult,
        EnginePort, EpochKeyMaterial, IdGeneratorPort, MachineAccessCheck, MachineAccessDecision,
        MachineId, ManagedArtifactSource, ProfileId, QueuedDraftItem, SessionMetaSnapshot,
        StaticMachineIdentity, StorageLeaseMode, StreamsSyncToken, UnavailableAutomationSandbox,
        UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
        UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo,
        UploadedSessionFile, UploadedSessionImage, WellKnownDiscoveryDocument,
        WorkspaceSecurityMode,
    };
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct StubEngine;
    impl EnginePort for StubEngine {
        fn is_connected(&self) -> bool {
            false
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
        fn read_session_meta(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(None)
        }
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn promote_next_queued_draft(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<QueuedDraftItem>> {
            Ok(None)
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
        fn install_workspace_epoch_keys(
            &self,
            _: &WorkspaceId,
            _: &[EpochKeyMaterial],
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct RecordingDataPlane {
        appended_items: Mutex<Vec<(String, Vec<Value>)>>,
    }
    impl DataPlaneSyncPort for RecordingDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn mutate_loro_session_doc(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &str,
            _is_roost: bool,
            mutation: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            if let LoroSessionDocMutation::AppendAssistantItems {
                assistant_id,
                items,
            } = mutation
            {
                self.appended_items
                    .lock()
                    .push((assistant_id.clone(), items.clone()));
                return Ok(Some("matched".to_string()));
            }
            Ok(None)
        }
    }

    struct RecordingPushSink {
        presences: Mutex<Vec<Option<Value>>>,
    }
    impl DataPlanePushSink for RecordingPushSink {
        fn notify_room_updated(&self, _workspace_id: &str, _room: DataPlaneRoom) {}
        fn push_session_presence(
            &self,
            _workspace_id: &str,
            _session_id: &str,
            status: Option<Value>,
        ) {
            self.presences.lock().push(status);
        }
    }

    struct StubControlPlane;
    impl ControlPlanePort for StubControlPlane {
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn verify_delegated_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("stub"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
    }

    struct RecordingCloudUploader {
        calls: AtomicUsize,
    }
    impl CloudAttachmentUploadPort for RecordingCloudUploader {
        fn upload_session_image(
            &self,
            _workspace_id: &WorkspaceId,
            _session_id: &SessionId,
            file_path: &Path,
            mime_type: Option<&str>,
        ) -> PortResult<UploadedSessionImage> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            let bytes = std::fs::read(file_path).unwrap_or_default();
            Ok(UploadedSessionImage {
                image_id: format!("cloud-img-{n}"),
                local_image_id: None,
                transport: None,
                machine_id: None,
                storage_id: None,
                url: None,
                download_url: Some("https://example.invalid/download".to_string()),
                mime_type: mime_type.unwrap_or("image/png").to_string(),
                file_name: Some(
                    file_path
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("image.png")
                        .to_string(),
                ),
                size_bytes: bytes.len() as u64,
                width: None,
                height: None,
                storage_session_id: None,
                uploaded_at: None,
            })
        }
        fn upload_session_file(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &Path,
            _: Option<&str>,
        ) -> PortResult<UploadedSessionFile> {
            unreachable!()
        }
    }

    struct StubCloudBackend {
        profile: BackendProfile,
        control: StubControlPlane,
        uploader: RecordingCloudUploader,
    }
    impl BackendPort for StubCloudBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.control
        }
        fn cloud_attachment_upload(&self) -> Option<&dyn CloudAttachmentUploadPort> {
            Some(&self.uploader)
        }
    }

    struct RecordingE2eeControl {
        calls: AtomicUsize,
    }
    impl crate::LocalE2eeControlPort for RecordingE2eeControl {
        fn handle_local_e2ee_pairing(&self, _: Value) -> PortResult<Value> {
            unreachable!()
        }
        fn handle_local_e2ee_reset_identity(&self, _: Value) -> PortResult<Value> {
            unreachable!()
        }
        fn pair_remote_machine_offer(&self, _: &str, _: bool) -> PortResult<Value> {
            unreachable!()
        }
        fn upload_encrypted_file(
            &self,
            _workspace_id: &str,
            _session_id: &str,
            kind: &str,
            _file_path: &Path,
            file_name: &str,
            mime_type: &str,
        ) -> PortResult<Value> {
            assert_eq!(kind, "image");
            let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(json!({
                "fileId": format!("enc-img-{n}"),
                "type": "file",
                "fileName": file_name,
                "mimeType": mime_type,
                "sizeBytes": 12,
                "sha256": "deadbeef",
                "textPreview": false,
                "downloadUrl": "https://example.invalid/enc",
                "encryption": { "v": 1, "parts": [format!("enc-img-{n}")] }
            }))
        }
    }

    fn make_stub_backend() -> Arc<StubCloudBackend> {
        Arc::new(StubCloudBackend {
            profile: BackendProfile {
                profile_id: ProfileId("prof-img-test".to_string()),
                server_origin: "https://mock.lody.local".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-img".to_string(),
                    control_api_url: "https://mock.lody.local".to_string(),
                    auth_issuer_url: "https://mock.lody.local".to_string(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::local_only(),
                },
                network: BackendNetworkPolicy::default(),
            },
            control: StubControlPlane,
            uploader: RecordingCloudUploader {
                calls: AtomicUsize::new(0),
            },
        })
    }

    fn make_deps(
        dir: &Path,
        backend: Option<Arc<dyn BackendPort>>,
    ) -> (Arc<DaemonDependencies>, Arc<dyn SessionAttachmentPort>) {
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let mid = MachineId("m-img".to_string());
        let attachments: Arc<dyn SessionAttachmentPort> =
            Arc::new(LocalSessionAttachmentStore::new(
                mid.0.clone(),
                dir.join("att"),
                Arc::clone(&clock),
                Arc::clone(&ids),
            ));
        let deps = Arc::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: dir.to_path_buf(),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(StubEngine),
            history: Arc::new(NoopHistory),
            inbox: Arc::new(NoopInbox),
            projects: Arc::new(NoopProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(NoopDiff),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(NoopAcp),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(NoopWorktree),
            backend,
            clock,
            ids,
        });
        (deps, attachments)
    }

    // Minimal valid 1x1 PNG bytes.
    const TINY_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    #[test]
    fn local_workspace_uploads_saved_path_and_falls_back_to_inline_base64() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (deps, attachments) = make_deps(dir.path(), None);
        let dp = Arc::new(RecordingDataPlane {
            appended_items: Mutex::new(Vec::new()),
        });
        let ctx = ImageGenUploadContext {
            deps,
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            attachments,
            local_e2ee_control: Arc::new(RwLock::new(None)),
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            workspace_id: WorkspaceId("local".to_string()),
            session_id: "sess-1".to_string(),
            workspace_encrypted: false,
            is_roost: false,
            host_workdir: Some(dir.path().to_path_buf()),
        };

        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(TINY_PNG_B64)
            .expect("decode");
        let saved = dir.path().join("gen.png");
        std::fs::write(&saved, &png_bytes).expect("write png");

        upload_and_attach_image(&ctx, Some("asst-1"), "call-1", Some(&saved), None)
            .expect("savedPath upload");

        let inline = AcpInlineImage {
            data: TINY_PNG_B64.to_string(),
            mime_type: "image/png".to_string(),
            uri: Some("missing.png".to_string()),
        };
        let missing = dir.path().join("does-not-exist.png");
        upload_and_attach_image(
            &ctx,
            Some("asst-1"),
            "call-2",
            Some(&missing),
            Some(&inline),
        )
        .expect("fallback inline upload");

        let appended = dp.appended_items.lock();
        assert_eq!(appended.len(), 2);
        for (aid, items) in appended.iter() {
            assert_eq!(aid, "asst-1");
            assert_eq!(items.len(), 1);
            assert_eq!(items[0]["type"], "image_group");
            assert!(items[0]["images"][0].get("downloadUrl").is_none());
            assert_eq!(items[0]["images"][0]["mimeType"], "image/png");
        }
    }

    #[test]
    fn encrypted_workspace_uses_e2ee_upload_and_never_falls_back_to_plaintext() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cloud = make_stub_backend();
        let (deps, attachments) =
            make_deps(dir.path(), Some(Arc::clone(&cloud) as Arc<dyn BackendPort>));
        let dp = Arc::new(RecordingDataPlane {
            appended_items: Mutex::new(Vec::new()),
        });
        let e2ee = Arc::new(RecordingE2eeControl {
            calls: AtomicUsize::new(0),
        });
        let ctx = ImageGenUploadContext {
            deps,
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            attachments,
            local_e2ee_control: Arc::new(RwLock::new(Some(
                Arc::clone(&e2ee) as Arc<dyn crate::LocalE2eeControlPort>
            ))),
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            workspace_id: WorkspaceId("ws-enc".to_string()),
            session_id: "sess-enc".to_string(),
            workspace_encrypted: true,
            is_roost: false,
            host_workdir: Some(dir.path().to_path_buf()),
        };

        let inline = AcpInlineImage {
            data: TINY_PNG_B64.to_string(),
            mime_type: "image/png".to_string(),
            uri: Some("secret.png".to_string()),
        };
        upload_and_attach_image(&ctx, Some("asst-enc"), "call-enc", None, Some(&inline))
            .expect("encrypted upload");

        assert_eq!(e2ee.calls.load(Ordering::SeqCst), 1);
        assert_eq!(cloud.uploader.calls.load(Ordering::SeqCst), 0);

        let appended = dp.appended_items.lock();
        assert_eq!(appended.len(), 1);
        let img = &appended[0].1[0]["images"][0];
        assert_eq!(img["imageId"], "enc-img-1");
        assert!(img.get("fileId").is_none());
        assert!(img.get("downloadUrl").is_none());
        assert!(img.get("encryption").is_some());
        drop(appended);

        // Without E2EE control, encrypted workspace must fail closed and never call plaintext cloud uploader.
        *ctx.local_e2ee_control.write() = None;
        let err =
            upload_and_attach_image(&ctx, Some("asst-enc"), "call-enc-2", None, Some(&inline))
                .expect_err("must fail closed without E2EE control");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert_eq!(cloud.uploader.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn turn_state_updates_presence_and_deduplicates_call_ids() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (deps, attachments) = make_deps(dir.path(), None);
        let dp = Arc::new(RecordingDataPlane {
            appended_items: Mutex::new(Vec::new()),
        });
        let push = Arc::new(RecordingPushSink {
            presences: Mutex::new(Vec::new()),
        });
        let push_rw: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>> = Arc::new(RwLock::new(Some(
            Arc::clone(&push) as Arc<dyn DataPlanePushSink>,
        )));
        let roost_rw = Arc::new(RwLock::new(None));
        let sink = LoroHistorySink {
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            push_sink: Arc::clone(&push_rw),
            roost_mutated: Arc::clone(&roost_rw),
            clock: Arc::clone(&deps.clock),
            workspace_id: WorkspaceId("local".to_string()),
            session_id: "sess-p".to_string(),
            is_roost: false,
            writer: None,
            unconfirmed_write_error: Arc::new(Mutex::new(None)),
            pending_tool_details: Default::default(),
            worktree: None,
            data_dir: None,
        };
        let slot = Arc::new(Mutex::new(SessionSlot::new("sess-p", false, 30_000)));
        let ctx = ImageGenUploadContext {
            deps,
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            attachments,
            local_e2ee_control: Arc::new(RwLock::new(None)),
            push_sink: push_rw,
            roost_mutated: roost_rw,
            workspace_id: WorkspaceId("local".to_string()),
            session_id: "sess-p".to_string(),
            workspace_encrypted: false,
            is_roost: false,
            host_workdir: Some(dir.path().to_path_buf()),
        };

        let mut state = TurnImageGenState::new();
        state.handle_begin(&slot, &sink, "call-dup").await;
        assert!(slot.lock().image_gen_active_calls.contains("call-dup"));

        let inline = AcpInlineImage {
            data: TINY_PNG_B64.to_string(),
            mime_type: "image/png".to_string(),
            uri: None,
        };
        state
            .handle_end(
                &ctx,
                &slot,
                &sink,
                "asst-p",
                "call-dup".to_string(),
                "completed".to_string(),
                None,
                Some(inline.clone()),
            )
            .await;
        // Duplicate terminal event with same call_id must be ignored.
        state
            .handle_end(
                &ctx,
                &slot,
                &sink,
                "asst-p",
                "call-dup".to_string(),
                "completed".to_string(),
                None,
                Some(inline),
            )
            .await;

        state.flush(&slot).await;
        assert!(slot.lock().image_gen_active_calls.is_empty());

        let presences = push.presences.lock();
        assert_eq!(presences.len(), 2);
        assert_eq!(
            presences[0],
            Some(json!({ "type": "running", "activity": "image_generation" }))
        );
        assert_eq!(presences[1], Some(json!({ "type": "running" })));

        let appended = dp.appended_items.lock();
        assert_eq!(appended.len(), 1, "duplicate call_id must upload only once");
    }
}
