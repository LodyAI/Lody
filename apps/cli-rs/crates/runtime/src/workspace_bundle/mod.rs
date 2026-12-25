mod manifest;
mod zip;

use chrono::DateTime;
use lody_ports::attachments::is_safe_session_file_segment;
use lody_ports::{
    BUNDLE_META_ROOM_ID, ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, PortError,
    PortErrorKind, PortResult, WorkspaceBundleApplyRoomRequest, WorkspaceBundleAttachmentRef,
    WorkspaceBundleExportSummary, WorkspaceBundleGap, WorkspaceBundleImportCounts,
    WorkspaceBundleImportOutcome, WorkspaceBundleImportPlanRequest, WorkspaceBundleImportRoomInput,
    WorkspaceBundlePort, WorkspaceBundleRoomModel, WorkspaceId, WorkspaceSecurityMode,
    bundle_codec_traits, bundle_room_matches_id,
};
use manifest::{BundleSource, BundleWriter, OpenBundle, sha256_hex};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use uuid::Uuid;

const DEFAULT_ACTOR_USER_ID: &str = "local-oss";
const MAX_BLOB_FILE_BYTES: u64 = 512 * 1024 * 1024;
const SESSION_FILE_REF_PREFIX: &str = "session-file:";
const BUNDLE_SYNC_CONCURRENCY: usize = 4;
const BUNDLE_ROOM_SYNC_TIMEOUT_MS: u64 = 30_000;

pub(crate) struct LocalWorkspaceBundleService {
    machine_id: String,
    clock: Arc<dyn ClockPort>,
    data_plane: RwLock<Option<Arc<dyn DataPlaneSyncPort>>>,
    push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    trust_port: RwLock<Option<Arc<dyn crate::e2ee_gateway::E2eeWorkspaceTrustPort>>>,
    data_dir: RwLock<Option<PathBuf>>,
}

impl LocalWorkspaceBundleService {
    pub(crate) fn new(
        machine_id: String,
        clock: Arc<dyn ClockPort>,
        push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    ) -> Self {
        Self {
            machine_id,
            clock,
            data_plane: RwLock::new(None),
            push_sink,
            trust_port: RwLock::new(None),
            data_dir: RwLock::new(None),
        }
    }

    pub(crate) fn attach_data_plane(&self, data_plane: Arc<dyn DataPlaneSyncPort>) {
        *self.data_plane.write() = Some(data_plane);
    }

    pub(crate) fn set_trust_port(
        &self,
        trust_port: Arc<dyn crate::e2ee_gateway::E2eeWorkspaceTrustPort>,
    ) {
        *self.trust_port.write() = Some(trust_port);
    }

    pub(crate) fn set_data_dir(&self, data_dir: PathBuf) {
        *self.data_dir.write() = Some(data_dir);
    }

    fn require_dp(&self) -> PortResult<Arc<dyn DataPlaneSyncPort>> {
        self.data_plane.read().clone().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "local data plane is not attached to runtime",
            )
        })
    }

    fn current_iso_timestamp(&self) -> String {
        let ms = i64::try_from(self.clock.now_epoch_ms().as_u64()).unwrap_or(i64::MAX);
        DateTime::from_timestamp_millis(ms)
            .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
    }
}

fn effective_actor_user_id(actor_user_id: &str) -> &str {
    let trimmed = actor_user_id.trim();
    if trimmed.is_empty() {
        DEFAULT_ACTOR_USER_ID
    } else {
        trimmed
    }
}

fn read_local_session_blob(
    data_dir: &Path,
    workspace_id: &str,
    storage_session_id: &str,
    file_id: &str,
) -> Option<Vec<u8>> {
    let candidates = [
        data_dir
            .join("session-files")
            .join(workspace_id)
            .join(storage_session_id)
            .join(file_id),
        data_dir
            .join("session-files")
            .join(storage_session_id)
            .join("files")
            .join(file_id),
    ];
    for candidate in candidates {
        let Ok(meta) = fs::metadata(&candidate) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_BLOB_FILE_BYTES {
            continue;
        }
        if let Ok(bytes) = fs::read(&candidate) {
            return Some(bytes);
        }
    }
    None
}

fn export_session_blobs(
    data_dir: Option<&Path>,
    workspace_id: &str,
    room_id: &str,
    attachments: &[WorkspaceBundleAttachmentRef],
    writer: &mut BundleWriter,
) -> PortResult<()> {
    let mut images = 0usize;
    for item in attachments {
        match item {
            WorkspaceBundleAttachmentRef::Image => {
                images += 1;
            }
            WorkspaceBundleAttachmentRef::File {
                transport,
                file_id,
                storage_session_id,
                sha256,
                file_name,
                mime_type,
            } => {
                let blob_ref = format!("{SESSION_FILE_REF_PREFIX}{storage_session_id}/{file_id}");
                if transport != "local" {
                    writer.add_gap(WorkspaceBundleGap {
                        id: blob_ref,
                        kind: "attachment".to_string(),
                        reason: "Relay-hosted files are not copied into bundles yet".to_string(),
                    });
                    continue;
                }
                let Some(root) = data_dir else {
                    writer.add_gap(WorkspaceBundleGap {
                        id: blob_ref,
                        kind: "attachment".to_string(),
                        reason: "File bytes are not available on this device".to_string(),
                    });
                    continue;
                };
                let Some(bytes) =
                    read_local_session_blob(root, workspace_id, storage_session_id, file_id)
                else {
                    writer.add_gap(WorkspaceBundleGap {
                        id: blob_ref,
                        kind: "attachment".to_string(),
                        reason: "File bytes are not available on this device".to_string(),
                    });
                    continue;
                };
                if let Some(expected_sha) = sha256
                    && sha256_hex(&bytes) != *expected_sha
                {
                    writer.add_gap(WorkspaceBundleGap {
                        id: blob_ref,
                        kind: "attachment".to_string(),
                        reason: "Stored file does not match its history record".to_string(),
                    });
                    continue;
                }
                let name = file_name
                    .as_deref()
                    .map(|s| s.chars().take(1024).collect::<String>());
                let mime = mime_type
                    .as_deref()
                    .map(|s| s.chars().take(256).collect::<String>());
                drop(writer.add_blob("session-file", name, mime, vec![blob_ref], &bytes)?);
            }
        }
    }
    if images > 0 {
        writer.add_gap(WorkspaceBundleGap {
            id: room_id.to_string(),
            kind: "images".to_string(),
            reason: format!("{images} image reference(s) are not copied into bundles yet"),
        });
    }
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JournalHeader {
    version: u64,
    digest: String,
    target_workspace_id: String,
}

fn parse_journal_text(
    text: &str,
    digest: &str,
    target_workspace_id: &str,
) -> PortResult<BTreeSet<String>> {
    let mut lines = text.split('\n');
    let header_line = lines.next().unwrap_or("");
    let header: JournalHeader = serde_json::from_str(header_line).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid import journal header: {e}"),
        )
    })?;
    if header.version != 2
        || header.digest != digest
        || header.target_workspace_id != target_workspace_id
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "Import journal belongs to another bundle or workspace",
        ));
    }
    let mut done = BTreeSet::new();
    for line in lines {
        if let Ok(Value::String(id)) = serde_json::from_str::<Value>(line) {
            done.insert(id);
        }
    }
    Ok(done)
}

fn read_existing_journal(
    journal_path: &Path,
    digest: &str,
    target_workspace_id: &str,
) -> PortResult<Option<BTreeSet<String>>> {
    match fs::read_to_string(journal_path) {
        Ok(text) => Ok(Some(parse_journal_text(
            &text,
            digest,
            target_workspace_id,
        )?)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(PortError::new(PortErrorKind::Unavailable, err.to_string())),
    }
}

fn append_journal_line<T: Serialize>(journal_path: &Path, entry: &T) -> PortResult<()> {
    let encoded = serde_json::to_string(entry)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let mut file = OpenOptions::new()
        .append(true)
        .open(journal_path)
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    file.write_all(format!("\n{encoded}").as_bytes())
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
    Ok(())
}

fn read_or_init_journal(
    journal_path: &Path,
    digest: &str,
    target_workspace_id: &str,
) -> PortResult<BTreeSet<String>> {
    match fs::read_to_string(journal_path) {
        Ok(text) => parse_journal_text(&text, digest, target_workspace_id),
        Err(err) if err.kind() == ErrorKind::NotFound => {
            if let Some(parent) = journal_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                #[cfg(unix)]
                {
                    use lody_telemetry::ResultObserveExt as _;
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                        .log_debug_if_err("workspace_bundle.chmod_journal_dir");
                }
            }
            let header = serde_json::to_string(&JournalHeader {
                version: 2,
                digest: digest.to_string(),
                target_workspace_id: target_workspace_id.to_string(),
            })
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            let initial_contents = header;
            let tmp = journal_path.with_extension(format!("{}.tmp", Uuid::new_v4()));
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts
                .open(&tmp)
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            f.write_all(initial_contents.as_bytes())
                .and_then(|_| f.sync_all())
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            drop(f);
            fs::rename(&tmp, journal_path)
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            Ok(BTreeSet::new())
        }
        Err(err) => Err(PortError::new(PortErrorKind::Unavailable, err.to_string())),
    }
}

fn append_journal_room(journal_path: &Path, room_id: &str) -> PortResult<()> {
    append_journal_line(journal_path, &room_id)
}

fn bundle_has_restorable_blobs(
    bundle: &OpenBundle,
    imported_session_ids: &BTreeSet<String>,
) -> bool {
    for blob in &bundle.manifest.blobs {
        for raw_ref in blob.refs.iter().flatten() {
            let Some(rest) = raw_ref.strip_prefix(SESSION_FILE_REF_PREFIX) else {
                continue;
            };
            let mut parts = rest.split('/');
            let (Some(sid), Some(fid), None) = (parts.next(), parts.next(), parts.next()) else {
                continue;
            };
            if is_safe_session_file_segment(sid)
                && is_safe_session_file_segment(fid)
                && imported_session_ids.contains(sid)
            {
                return true;
            }
        }
    }
    false
}

fn restore_session_file_blobs(
    bundle: &mut OpenBundle,
    data_dir: &Path,
    target_workspace_id: &str,
    imported_session_ids: &BTreeSet<String>,
) -> PortResult<()> {
    if !is_safe_session_file_segment(target_workspace_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid workspaceId for blob restore",
        ));
    }
    let blobs = bundle.manifest.blobs.clone();
    for blob in &blobs {
        let mut cached_bytes: Option<Vec<u8>> = None;
        for raw_ref in blob.refs.iter().flatten() {
            let Some(rest) = raw_ref.strip_prefix(SESSION_FILE_REF_PREFIX) else {
                continue;
            };
            let mut parts = rest.split('/');
            let (Some(sid), Some(fid), None) = (parts.next(), parts.next(), parts.next()) else {
                continue;
            };
            if !is_safe_session_file_segment(sid)
                || !is_safe_session_file_segment(fid)
                || !imported_session_ids.contains(sid)
            {
                continue;
            }
            let dest = data_dir
                .join("session-files")
                .join(target_workspace_id)
                .join(sid)
                .join(fid);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                #[cfg(unix)]
                {
                    use lody_telemetry::ResultObserveExt as _;
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                        .log_debug_if_err("workspace_bundle.chmod_blob_dir");
                }
            }
            if cached_bytes.is_none() {
                cached_bytes = Some(bundle.read_blob(blob)?);
            }
            let Some(bytes) = cached_bytes.as_deref() else {
                continue;
            };
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&dest) {
                Ok(mut f) => {
                    f.write_all(bytes)
                        .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
                }
                Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
                Err(err) => {
                    return Err(PortError::new(PortErrorKind::Unavailable, err.to_string()));
                }
            }
        }
    }
    Ok(())
}

impl WorkspaceBundlePort for LocalWorkspaceBundleService {
    fn verify_bundle_role(
        &self,
        workspace_id: &WorkspaceId,
        actor_user_id: &str,
        operation: &str,
    ) -> PortResult<bool> {
        let forbidden = || {
            PortError::new(
                PortErrorKind::Forbidden,
                format!("Only workspace owners and admins can {operation} a workspace bundle"),
            )
        };
        let dp = self.require_dp()?;
        match dp.workspace_bundle_security_mode(workspace_id)? {
            WorkspaceSecurityMode::Plaintext => Ok(false),
            WorkspaceSecurityMode::Unknown => Err(forbidden()),
            WorkspaceSecurityMode::Encrypted { .. } => {
                let Some(trust) = self.trust_port.read().clone() else {
                    return Err(forbidden());
                };
                match trust.resolve_member_role(workspace_id, actor_user_id) {
                    Ok(Some(role)) if matches!(role.as_str(), "owner" | "admin") => Ok(true),
                    Ok(_) | Err(_) => Err(forbidden()),
                }
            }
        }
    }

    fn export_bundle(
        &self,
        workspace_id: &WorkspaceId,
        out_path: &Path,
    ) -> PortResult<WorkspaceBundleExportSummary> {
        self.export_bundle_with_actor(workspace_id, out_path, DEFAULT_ACTOR_USER_ID)
    }

    fn export_bundle_with_actor(
        &self,
        workspace_id: &WorkspaceId,
        out_path: &Path,
        actor_user_id: &str,
    ) -> PortResult<WorkspaceBundleExportSummary> {
        self.export_bundle_with_options(workspace_id, out_path, actor_user_id, false)
    }

    fn export_bundle_with_options(
        &self,
        workspace_id: &WorkspaceId,
        out_path: &Path,
        actor_user_id: &str,
        offline: bool,
    ) -> PortResult<WorkspaceBundleExportSummary> {
        if !out_path.is_absolute() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "export output path must be absolute",
            ));
        }
        let dp = self.require_dp()?;
        match dp.workspace_bundle_security_mode(workspace_id)? {
            WorkspaceSecurityMode::Plaintext => {}
            WorkspaceSecurityMode::Encrypted { .. } => {
                dp.check_workspace_bundle_export_ready(workspace_id)?;
            }
            WorkspaceSecurityMode::Unknown => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace security mode is unknown; refusing bundle export",
                ));
            }
        }

        let mut sync_failures = std::collections::BTreeMap::<String, String>::new();
        if !offline && let Some(sink) = self.push_sink.read().clone() {
            sink.sync_bundle_room_for_read_blocking(
                &workspace_id.0,
                DataPlaneRoom::Meta,
                BUNDLE_ROOM_SYNC_TIMEOUT_MS,
            )?;
            let candidates = dp.list_workspace_bundle_sync_rooms(workspace_id)?;
            for chunk in candidates.chunks(BUNDLE_SYNC_CONCURRENCY) {
                let results: Vec<(String, PortResult<()>)> = std::thread::scope(|scope| {
                    let handles: Vec<_> = chunk
                        .iter()
                        .map(|room| {
                            let sink = Arc::clone(&sink);
                            let ws = workspace_id.0.clone();
                            let room_id = match room {
                                DataPlaneRoom::Meta => BUNDLE_META_ROOM_ID.to_string(),
                                DataPlaneRoom::Doc { doc_id } => doc_id.clone(),
                                DataPlaneRoom::FlockDoc { flock_doc_id } => flock_doc_id.clone(),
                                DataPlaneRoom::RoostStream { session_id } => {
                                    format!("roost:session-{session_id}")
                                }
                            };
                            let room_owned = room.clone();
                            scope.spawn(move || {
                                let res = sink.sync_bundle_room_for_read_blocking(
                                    &ws,
                                    room_owned,
                                    BUNDLE_ROOM_SYNC_TIMEOUT_MS,
                                );
                                (room_id, res)
                            })
                        })
                        .collect();
                    handles
                        .into_iter()
                        .map(|h| match h.join() {
                            Ok(pair) => pair,
                            Err(_) => (
                                String::new(),
                                Err(PortError::new(
                                    PortErrorKind::Internal,
                                    "room sync worker panicked",
                                )),
                            ),
                        })
                        .collect()
                });
                for (room_id, res) in results {
                    if !room_id.is_empty()
                        && let Err(err) = res
                    {
                        sync_failures.insert(room_id, err.message);
                    }
                }
            }
        }

        let started_at = self.current_iso_timestamp();
        let exported = dp.export_workspace_bundle_rooms(workspace_id)?;
        let mut writer = BundleWriter::create(out_path)?;
        let data_dir = self.data_dir.read().clone();

        for gap in exported.gaps {
            writer.add_gap(gap);
        }
        for (room_id, reason) in &sync_failures {
            writer.add_gap(WorkspaceBundleGap {
                id: room_id.clone(),
                kind: "unreadable".to_string(),
                reason: reason.clone(),
            });
        }
        for room in exported.rooms {
            if sync_failures.contains_key(&room.id) {
                continue;
            }
            writer.add_room(
                &room.id,
                room.model,
                &room.codec,
                &room.encoding,
                &room.bytes,
            )?;
            if room.codec == "session/v1" && !room.session_attachments.is_empty() {
                export_session_blobs(
                    data_dir.as_deref(),
                    &workspace_id.0,
                    &room.id,
                    &room.session_attachments,
                    &mut writer,
                )?;
            }
        }

        let finished_at = self.current_iso_timestamp();
        let manifest = writer.finish(BundleSource {
            workspace_id: workspace_id.0.clone(),
            exporter_user_id: effective_actor_user_id(actor_user_id).to_string(),
            exporter_machine_id: self.machine_id.clone(),
            lody_version: env!("CARGO_PKG_VERSION").to_string(),
            started_at,
            finished_at,
        })?;

        let canonical = fs::canonicalize(out_path).unwrap_or_else(|_| out_path.to_path_buf());
        Ok(WorkspaceBundleExportSummary {
            file: canonical.to_string_lossy().into_owned(),
            rooms: manifest.rooms.len(),
            blobs: manifest.blobs.len(),
            gaps: manifest.gaps,
            digest: manifest.digest,
        })
    }

    fn import_bundle(
        &self,
        workspace_id: &WorkspaceId,
        file_path: &Path,
        dry_run: bool,
    ) -> PortResult<WorkspaceBundleImportOutcome> {
        self.import_bundle_with_actor(workspace_id, file_path, dry_run, DEFAULT_ACTOR_USER_ID)
    }

    fn import_bundle_with_actor(
        &self,
        workspace_id: &WorkspaceId,
        file_path: &Path,
        dry_run: bool,
        actor_user_id: &str,
    ) -> PortResult<WorkspaceBundleImportOutcome> {
        if !file_path.is_absolute() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "import file path must be absolute",
            ));
        }
        let dp = self.require_dp()?;
        match dp.workspace_bundle_security_mode(workspace_id)? {
            WorkspaceSecurityMode::Plaintext => {}
            WorkspaceSecurityMode::Encrypted { .. } => {
                dp.check_workspace_bundle_import_ready(workspace_id)?;
            }
            WorkspaceSecurityMode::Unknown => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "workspace security mode is unknown; refusing bundle import",
                ));
            }
        }

        let mut bundle = OpenBundle::open(file_path)?;
        let room_bytes = bundle.verify_all()?;

        let mut unknown_codecs = BTreeSet::new();
        for room in &bundle.manifest.rooms {
            if bundle_codec_traits(&room.codec).is_none() {
                unknown_codecs.insert(room.codec.clone());
            }
        }
        if !unknown_codecs.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "This bundle contains data this Lody cannot import: {}",
                    unknown_codecs.into_iter().collect::<Vec<_>>().join(", ")
                ),
            ));
        }

        let source_ws = &bundle.manifest.source.workspace_id;
        let mislabelled: Vec<String> = bundle
            .manifest
            .rooms
            .iter()
            .filter(|room| {
                !bundle_room_matches_id(
                    &room.id,
                    room.model,
                    &room.codec,
                    &room.encoding,
                    source_ws,
                )
            })
            .map(|room| room.id.clone())
            .collect();
        if !mislabelled.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "This bundle labels rooms inconsistently: {}",
                    mislabelled.join(", ")
                ),
            ));
        }

        let Some(meta_idx) = bundle
            .manifest
            .rooms
            .iter()
            .position(|room| room.id == BUNDLE_META_ROOM_ID)
        else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Bundle has no workspace metadata",
            ));
        };

        let rooms_input: Vec<WorkspaceBundleImportRoomInput> = bundle
            .manifest
            .rooms
            .iter()
            .zip(room_bytes)
            .map(|(meta, bytes)| WorkspaceBundleImportRoomInput {
                id: meta.id.clone(),
                model: meta.model,
                codec: meta.codec.clone(),
                encoding: meta.encoding.clone(),
                bytes,
            })
            .collect();
        let actor = effective_actor_user_id(actor_user_id);
        let data_dir = self.data_dir.read().clone();
        let journal_path = data_dir.as_ref().map(|dir| {
            dir.join("workspace-imports").join(format!(
                "{}-{}.json",
                workspace_id.0, bundle.manifest.digest
            ))
        });
        // Roost rooms merge after Meta. A journal that already finished Meta but not a Roost
        // room is resuming that room, so its own earlier writes must not read as conflicts.
        let resume_roost_room_ids: BTreeSet<String> = match journal_path.as_deref() {
            Some(path) => read_existing_journal(path, &bundle.manifest.digest, &workspace_id.0)?
                .filter(|done| done.contains(BUNDLE_META_ROOM_ID))
                .map(|done| {
                    bundle
                        .manifest
                        .rooms
                        .iter()
                        .filter(|room| {
                            room.model == WorkspaceBundleRoomModel::Roost
                                && !done.contains(&room.id)
                        })
                        .map(|room| room.id.clone())
                        .collect()
                })
                .unwrap_or_default(),
            None => BTreeSet::new(),
        };

        // The request owns the room bytes only while planning; take them back afterwards so
        // the bundle is held in memory once.
        let mut plan_request = WorkspaceBundleImportPlanRequest {
            digest: bundle.manifest.digest.clone(),
            source_workspace_id: source_ws.clone(),
            actor_user_id: actor.to_string(),
            rooms: rooms_input,
            gaps: bundle.manifest.gaps.clone(),
            resume_roost_room_ids,
        };
        let planned = dp.plan_workspace_bundle_import(workspace_id, &plan_request)?;
        let rooms_input = std::mem::take(&mut plan_request.rooms);
        let source_meta_bytes: &[u8] = &rooms_input[meta_idx].bytes;

        let imported_session_ids: BTreeSet<String> = planned
            .ordered_rooms
            .iter()
            .filter(|room| {
                room.plan.action == "merge"
                    && (room.codec == "session/v1" || room.codec == "roost-turns/v1")
            })
            .filter_map(|room| room.target_id.strip_prefix("session-").map(str::to_string))
            .collect();
        let needs_unrestorable_blobs =
            data_dir.is_none() && bundle_has_restorable_blobs(&bundle, &imported_session_ids);
        if needs_unrestorable_blobs {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cannot import bundle: local data directory is required to restore session file blobs",
            ));
        }

        if dry_run {
            return Ok(WorkspaceBundleImportOutcome {
                plan: planned.plan,
                result: None,
                upload_pending: Vec::new(),
            });
        }

        let mut done = match journal_path.as_deref() {
            Some(path) => {
                let mut done = read_or_init_journal(path, &planned.plan.digest, &workspace_id.0)?;
                // Until Meta is merged, record Roost rooms this plan skips as finished room-id
                // lines (TS v2 format), so a resume after Meta never mistakes them for
                // interrupted merges.
                if !done.contains(BUNDLE_META_ROOM_ID) {
                    for room in &planned.ordered_rooms {
                        if room.model == WorkspaceBundleRoomModel::Roost
                            && room.plan.action != "merge"
                            && done.insert(room.plan.id.clone())
                        {
                            append_journal_line(path, &room.plan.id)?;
                        }
                    }
                }
                done
            }
            None => BTreeSet::new(),
        };

        let bytes_by_id: std::collections::BTreeMap<&str, &[u8]> = rooms_input
            .iter()
            .map(|r| (r.id.as_str(), r.bytes.as_slice()))
            .collect();
        let merges: Vec<_> = planned
            .ordered_rooms
            .iter()
            .filter(|room| room.plan.action == "merge")
            .collect();
        let skipped = planned.ordered_rooms.len() - merges.len();
        let mut imported = 0usize;
        let mut resumed = 0usize;
        let mut changed_push_rooms: Vec<(String, DataPlaneRoom)> = Vec::new();

        for room in merges {
            if done.contains(&room.plan.id) {
                resumed += 1;
                continue;
            }
            let bytes = if room.model == WorkspaceBundleRoomModel::Meta {
                source_meta_bytes
            } else {
                bytes_by_id
                    .get(room.plan.id.as_str())
                    .copied()
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Internal,
                            format!("Bundle room missing: {}", room.plan.id),
                        )
                    })?
            };
            dp.apply_workspace_bundle_room(
                workspace_id,
                &WorkspaceBundleApplyRoomRequest {
                    source_room_id: &room.plan.id,
                    target_id: &room.target_id,
                    model: room.model,
                    codec: &room.codec,
                    state: room.plan.state.as_deref(),
                    bytes,
                    source_workspace_id: source_ws,
                    source_meta_bytes,
                    withheld_meta_ids: &planned.withheld_meta_ids,
                    actor_user_id: actor,
                },
            )?;
            if room.plan.state.as_deref() != Some("unchanged") {
                let dp_room = match room.model {
                    WorkspaceBundleRoomModel::Meta => DataPlaneRoom::Meta,
                    WorkspaceBundleRoomModel::Loro | WorkspaceBundleRoomModel::Roost => {
                        DataPlaneRoom::Doc {
                            doc_id: room.target_id.clone(),
                        }
                    }
                    WorkspaceBundleRoomModel::Flock => DataPlaneRoom::FlockDoc {
                        flock_doc_id: room.target_id.clone(),
                    },
                };
                changed_push_rooms.push((room.target_id.clone(), dp_room));
            }
            if let Some(path) = journal_path.as_deref() {
                append_journal_room(path, &room.plan.id)?;
            }
            done.insert(room.plan.id.clone());
            imported += 1;
        }

        let imported_at = self.current_iso_timestamp();
        dp.write_workspace_bundle_receipt(
            workspace_id,
            source_ws,
            &planned.plan.digest,
            actor,
            &imported_at,
        )?;

        if let Some(root) = data_dir.as_deref()
            && !imported_session_ids.is_empty()
        {
            restore_session_file_blobs(&mut bundle, root, &workspace_id.0, &imported_session_ids)?;
        }

        let mut upload_pending = Vec::new();
        if !changed_push_rooms.is_empty()
            && let Some(sink) = self.push_sink.read().clone()
        {
            for chunk in changed_push_rooms.chunks(BUNDLE_SYNC_CONCURRENCY) {
                let results: Vec<(String, bool)> = std::thread::scope(|scope| {
                    let handles: Vec<_> = chunk
                        .iter()
                        .map(|(target_id, dp_room)| {
                            let sink = Arc::clone(&sink);
                            let ws = workspace_id.0.clone();
                            let tid = target_id.clone();
                            let room_owned = dp_room.clone();
                            scope.spawn(move || {
                                let ok = sink
                                    .push_room_blocking(
                                        &ws,
                                        room_owned,
                                        BUNDLE_ROOM_SYNC_TIMEOUT_MS,
                                    )
                                    .is_ok();
                                (tid, ok)
                            })
                        })
                        .collect();
                    handles
                        .into_iter()
                        .map(|h| h.join().unwrap_or_else(|_| (String::new(), false)))
                        .collect()
                });
                for (tid, ok) in results {
                    if !ok && !tid.is_empty() {
                        upload_pending.push(tid);
                    }
                }
            }
        }

        Ok(WorkspaceBundleImportOutcome {
            plan: planned.plan,
            result: Some(WorkspaceBundleImportCounts {
                imported,
                skipped,
                resumed,
            }),
            upload_pending,
        })
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

#[cfg(test)]
mod roost_import_tests;
