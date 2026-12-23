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
            data_dir: RwLock::new(None),
        }
    }

    pub(crate) fn attach_data_plane(&self, data_plane: Arc<dyn DataPlaneSyncPort>) {
        *self.data_plane.write() = Some(data_plane);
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
        if dp.workspace_bundle_security_mode(workspace_id)? != WorkspaceSecurityMode::Plaintext {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "workspace bundle export is only supported for plaintext workspaces in Rust daemon yet",
            ));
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
        if dp.workspace_bundle_security_mode(workspace_id)? != WorkspaceSecurityMode::Plaintext {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "workspace bundle import is only supported for plaintext workspaces in Rust daemon yet",
            ));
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
mod tests {
    use super::*;
    use crate::workspace_bundle::manifest::OpenBundle;
    use crate::workspace_bundle::zip::{ZipStoreReader, ZipStoreWriter};
    use flock::{Flock, FormatConfig};
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, EnginePort, LoroSessionDocMutation,
        MachineId, SessionId, SessionMetaSnapshot, SessionRunStatus, UserId, VirtualClock,
        WorkspaceId,
    };
    use serde_json::{Value, json};
    use std::fs;
    use std::sync::Arc;
    use tempfile::TempDir;

    pub(super) fn setup_service(
        dir: &Path,
        machine_id: &str,
    ) -> (Arc<LoroEngineHub>, LocalWorkspaceBundleService) {
        let hub =
            LoroEngineHub::open_dir(dir, MachineId(machine_id.to_string())).expect("open hub");
        let clock = Arc::new(VirtualClock::default());
        clock.set_epoch_ms(1_732_000_000_000);
        let svc = LocalWorkspaceBundleService::new(
            machine_id.to_string(),
            clock,
            Arc::new(RwLock::new(None)),
        );
        svc.attach_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
        svc.set_data_dir(dir.to_path_buf());
        (hub, svc)
    }

    // Seed the same movable-list rows as the TS session queue. Legacy Rust
    // draft records use different keys and have no userTurnId to preserve.
    fn seed_queued_input(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        turn_id: &str,
        task: &str,
    ) {
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        let doc = loro::LoroDoc::new();
        let draft = doc
            .get_movable_list("mq")
            .push_container(loro::LoroMap::new())
            .expect("queue row");
        draft.insert("userTurnId", turn_id).expect("turn id");
        draft.insert("userId", "owner-1").expect("author");
        draft.insert("task", task).expect("prompt");
        doc.commit();
        hub.import_room_delta(
            ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{sid}"),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD
                    .encode(doc.export(loro::ExportMode::Snapshot).expect("snapshot")),
            },
        )
        .expect("seed session queue");
    }

    fn upsert_test_session(
        repo: &RepoEngineClient,
        ws: &WorkspaceId,
        session_id: &SessionId,
        owner_user_id: &str,
        owner_machine_id: &str,
        title: &str,
    ) {
        repo.upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: session_id.clone(),
            root_session_id: session_id.clone(),
            owner_user_id: UserId(owner_user_id.to_string()),
            owner_machine_id: MachineId(owner_machine_id.to_string()),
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
        })
        .expect("upsert session meta");
    }

    fn seed_session(
        hub: &Arc<LoroEngineHub>,
        ws: &WorkspaceId,
        sid: &str,
        title: &str,
        prompt: &str,
    ) {
        let repo = RepoEngineClient::new(Arc::clone(hub));
        let session_id = SessionId(sid.to_string());
        let turn_id = format!("turn-{sid}-1");
        upsert_test_session(
            &repo,
            ws,
            &session_id,
            "owner-1",
            &hub.machine_id().0,
            title,
        );
        seed_queued_input(hub, ws, sid, &turn_id, prompt);
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();
        let promoted = dp
            .mutate_loro_session_doc(
                ws,
                sid,
                false,
                &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                    new_turn_id: turn_id.clone(),
                    timestamp: "2026-11-19T00:00:00.000Z".to_string(),
                    now_ms: Some(1_795_046_400_000),
                },
            )
            .expect("promote turn");
        assert_eq!(promoted.as_deref(), Some(turn_id.as_str()));
        dp.update_loro_session_meta_fields(
            ws,
            sid,
            &std::collections::BTreeMap::from([("lastHandledUserMsgId".into(), json!(turn_id))]),
        )
        .expect("mark promoted turn handled");
        dp.mutate_loro_session_doc(
            ws,
            sid,
            false,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: format!("asst-{sid}-1"),
                user_turn_id: turn_id,
                timestamp: "2026-11-19T00:00:01.000Z".to_string(),
                started_at: 1_732_000_001_100,
                model_info: None,
            },
        )
        .expect("ensure assistant");
        dp.mutate_loro_session_doc(
            ws,
            sid,
            false,
            &LoroSessionDocMutation::AppendAssistantText {
                assistant_id: format!("asst-{sid}-1"),
                text: format!("reply to {prompt}"),
            },
        )
        .expect("append assistant text");
    }

    fn seed_workspace_catalog(
        hub: &Arc<LoroEngineHub>,
        ws: &WorkspaceId,
        entries: &[(&[&str], Value)],
        deleted: &[&[&str]],
    ) {
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();
        let wf_id = format!("{}:wf:workspace", ws.0);
        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: wf_id.clone(),
        };
        let meta_room = DataPlaneRoom::Meta;
        dp.flock_put_batch(ws, &meta_room, &[(&["ef", wf_id.as_str()], &json!(true))])
            .expect("register wf in meta");
        let put_refs: Vec<(&[&str], &Value)> = entries.iter().map(|(k, v)| (*k, v)).collect();
        if !put_refs.is_empty() {
            dp.flock_put_batch(ws, &wf_room, &put_refs)
                .expect("put wf entries");
        }
        for key in deleted {
            let segs: Vec<String> = key.iter().map(|s| (*s).to_string()).collect();
            let key_json: Vec<Value> = segs.into_iter().map(Value::String).collect();
            let mut temp = Flock::create(FormatConfig::v1(), "deleter").expect("flock");
            temp.put(key_json.clone(), json!({"tmp": true}), Some(100))
                .expect("put");
            temp.delete(key_json, Some(200)).expect("delete");
            let bundle = serde_json::to_value(temp.export_json(None, None, None)).expect("json");
            dp.import_room_delta(ws, &wf_room, DataPlaneDelta::FlockJson { bundle })
                .expect("import tombstone");
        }
    }

    #[test]
    fn zip64_roundtrip_and_canonical_json_key_ordering() {
        let val = json!({
            "z": 1,
            "a": { "d": true, "b": [3, 2, 1] },
            "m": "hello"
        });
        let canonical = manifest::canonical_json(&val).expect("canonical");
        assert_eq!(
            canonical,
            r#"{"a":{"b":[3,2,1],"d":true},"m":"hello","z":1}"#
        );

        let tmp = TempDir::new().expect("tmp");
        let zip_path = tmp.path().join("test.zip");
        {
            let file = fs::File::create(&zip_path).expect("create");
            let mut writer = ZipStoreWriter::new(file);
            writer.add("rooms/meta/0-abc.0", b"hello").expect("add 1");
            writer
                .add("manifest.json", br#"{"ok":true}"#)
                .expect("add 2");
            writer.finish().expect("finish");
        }

        let mut reader = ZipStoreReader::open(&zip_path).expect("open");
        assert_eq!(
            reader
                .read_entry("rooms/meta/0-abc.0", 1024)
                .expect("read 1"),
            b"hello"
        );
        assert_eq!(
            reader.read_entry("manifest.json", 1024).expect("read 2"),
            br#"{"ok":true}"#
        );
    }

    #[test]
    fn export_emits_zip64_bundle_records_gaps_and_protects_existing_file() {
        let src_dir = TempDir::new().expect("src");
        let out_dir = TempDir::new().expect("out");
        let (hub, svc) = setup_service(src_dir.path(), "m-src");
        let ws = WorkspaceId("ws_a".to_string());

        seed_session(&hub, &ws, "s1", "One", "hello from rust");
        seed_workspace_catalog(
            &hub,
            &ws,
            &[(&["project", "p1"], json!({"name": "Proj 1"}))],
            &[&["project", "p2"]],
        );

        let dp: &dyn DataPlaneSyncPort = hub.as_ref();
        // Machine metadata-only entry (no Loro body -> omitted without gap)
        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "machine-m-src"], &json!(true)),
                (&["m", "machine-m-src", "name"], &json!("Dev Box")),
                // Excluded file-index room -> omitted without gap
                (&["ef", "ws_a:fi:s1"], &json!(true)),
                // Unknown doc kind -> gap
                (&["e", "mystery-1"], &json!(true)),
                // Roost session -> gap for roost body
                (&["e", "session-r1"], &json!(true)),
                (&["m", "session-r1", "historyBackend"], &json!("roost")),
                (&["m", "session-r1", "title"], &json!("Roost Session")),
            ],
        )
        .expect("seed meta entries");
        dp.mutate_loro_session_doc(
            &ws,
            "r1",
            false,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "a-r1".to_string(),
                user_turn_id: "u-r1".to_string(),
                timestamp: "2026-11-19T00:00:00.000Z".to_string(),
                started_at: 100,
                model_info: None,
            },
        )
        .expect("seed r1 shell");

        let bundle_path = out_dir.path().join("ws_a.lodybundle");
        let summary = svc
            .export_bundle_with_actor(&ws, &bundle_path, "owner-1")
            .expect("export bundle");
        assert!(bundle_path.exists());
        assert!(
            summary.rooms >= 3,
            "expected meta, session-s1, wf:workspace"
        );
        assert!(
            summary
                .gaps
                .iter()
                .any(|g| g.id == "mystery-1" && g.kind == "unknown")
        );
        assert!(
            summary
                .gaps
                .iter()
                .any(|g| g.id == "session-r1" && g.kind == "roost")
        );
        assert!(!summary.gaps.iter().any(|g| g.id == "machine-m-src"));

        let raw = fs::read(&bundle_path).expect("read bundle");
        assert!(raw.starts_with(b"PK\x03\x04"), "must be a ZIP archive");

        let opened = OpenBundle::open(&bundle_path).expect("open bundle");
        assert_eq!(opened.manifest.source.workspace_id, "ws_a");
        assert_eq!(opened.manifest.source.exporter_user_id, "owner-1");
        assert!(opened.manifest.rooms.iter().any(|r| r.id == "meta"));
        assert!(opened.manifest.rooms.iter().any(|r| r.id == "session-s1"));
        assert!(
            opened
                .manifest
                .rooms
                .iter()
                .any(|r| r.id == "ws_a:wf:workspace")
        );
        assert!(
            !opened
                .manifest
                .rooms
                .iter()
                .any(|r| r.id == "machine-m-src" || r.id == "ws_a:fi:s1")
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&bundle_path)
                .expect("stat")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Re-exporting to existing file must fail instead of overwriting.
        let err = svc
            .export_bundle(&ws, &bundle_path)
            .expect_err("must refuse overwriting existing bundle");
        assert_eq!(err.kind, lody_ports::PortErrorKind::Conflict);
    }

    #[test]
    fn cross_workspace_dry_run_import_fences_receipt_and_idempotency() {
        let src_dir = TempDir::new().expect("src");
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, src_svc) = setup_service(src_dir.path(), "m-src");
        let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
        let ws_a = WorkspaceId("ws_a".to_string());
        let ws_b = WorkspaceId("ws_b".to_string());

        seed_session(&src_hub, &ws_a, "s1", "Shared Conv", "hi target");
        seed_workspace_catalog(
            &src_hub,
            &ws_a,
            &[(&["project", "p1"], json!({"name": "Alpha"}))],
            &[&["project", "p2"]],
        );
        let src_dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
        let mf_a = "ws_a:mf:m-src".to_string();
        src_dp
            .flock_put_batch(
                &ws_a,
                &DataPlaneRoom::Meta,
                &[(&["ef", mf_a.as_str()], &json!(true))],
            )
            .expect("register mf");
        src_dp
            .flock_put_batch(
                &ws_a,
                &DataPlaneRoom::FlockDoc {
                    flock_doc_id: mf_a.clone(),
                },
                &[(&["localProject", "lp1"], &json!({"rootPath": "/tmp/a"}))],
            )
            .expect("put mf");

        let bundle_path = out_dir.path().join("cross.lodybundle");
        src_svc
            .export_bundle_with_actor(&ws_a, &bundle_path, "owner-1")
            .expect("export");

        // Dry run must leave target completely untouched.
        let dry = dst_svc
            .import_bundle_with_actor(&ws_b, &bundle_path, true, "admin-1")
            .expect("dryRun");
        assert!(dry.result.is_none());
        assert_eq!(dry.plan.source_workspace_id, "ws_a");
        assert_eq!(dry.plan.target_workspace_id, "ws_b");
        let s1_plan = dry
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "session-s1")
            .expect("s1 in plan");
        assert_eq!(s1_plan.action, "merge");
        assert_eq!(s1_plan.state.as_deref(), Some("new"));
        assert_eq!(s1_plan.label.as_deref(), Some("Shared Conv"));
        let mf_plan = dry
            .plan
            .rooms
            .iter()
            .find(|r| r.id == mf_a)
            .expect("mf in plan");
        assert_eq!(mf_plan.action, "skip");
        assert_eq!(mf_plan.reason.as_deref(), Some("machine-room"));

        let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        assert!(
            dst_dp
                .read_session_meta_entry(&ws_b, "s1")
                .expect("read meta")
                .is_none(),
            "dryRun must not write session metadata"
        );

        // Real import writes sessions, catalogs, meta, fences, and receipt.
        let applied = dst_svc
            .import_bundle_with_actor(&ws_b, &bundle_path, false, "admin-1")
            .expect("real import");
        let counts = applied.result.expect("counts");
        assert_eq!(counts.imported, 3);
        assert_eq!(counts.skipped, 1);
        assert_eq!(counts.resumed, 0);

        let history = dst_dp
            .read_loro_session_history_entries(&ws_b, "s1")
            .expect("history");
        assert_eq!(history.len(), 2);
        assert_eq!(history[0]["id"], "turn-s1-1");
        assert_eq!(history[0]["userId"], "owner-1");
        assert_eq!(history[0]["items"][0]["text"], "hi target");

        let fence = dst_dp
            .flock_get_value(
                &ws_b,
                &DataPlaneRoom::Meta,
                &["m", "session-s1", "importFence"],
            )
            .expect("get fence")
            .expect("importFence present");
        assert_eq!(fence["workspaceId"], "ws_b");
        assert_eq!(fence["importedBy"], "admin-1");
        assert!(
            fence["turnIds"]
                .as_array()
                .expect("turnIds")
                .iter()
                .any(|v| v == "turn-s1-1")
        );

        let wf_b = DataPlaneRoom::FlockDoc {
            flock_doc_id: "ws_b:wf:workspace".to_string(),
        };
        assert_eq!(
            dst_dp
                .flock_get_value(&ws_b, &wf_b, &["project", "p1"])
                .expect("get p1"),
            Some(json!({"name": "Alpha"}))
        );
        assert!(
            dst_dp
                .flock_get_value(&ws_b, &wf_b, &["importReceipt", &applied.plan.digest])
                .expect("get receipt")
                .is_some()
        );
        // Machine room must stay excluded from target.
        assert!(
            dst_dp
                .flock_get_value(&ws_b, &DataPlaneRoom::Meta, &["ef", "ws_b:mf:m-src"])
                .expect("get ef")
                .is_none()
        );

        // Re-running dryRun sees unchanged; re-running real import resumes from journal.
        let dry_again = dst_svc
            .import_bundle_with_actor(&ws_b, &bundle_path, true, "admin-1")
            .expect("dryRun again");
        assert!(
            dry_again
                .plan
                .rooms
                .iter()
                .filter(|r| r.action == "merge")
                .all(|r| r.state.as_deref() == Some("unchanged"))
        );
        let resumed = dst_svc
            .import_bundle_with_actor(&ws_b, &bundle_path, false, "admin-1")
            .expect("resumed import");
        let r_counts = resumed.result.expect("counts");
        assert_eq!(r_counts.imported, 0);
        assert_eq!(r_counts.resumed, 3);
    }

    #[test]
    fn protects_unrelated_same_id_deletions_and_unauthorized_role_changes() {
        let src_dir = TempDir::new().expect("src");
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, src_svc) = setup_service(src_dir.path(), "m-src");
        let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
        let ws = WorkspaceId("ws_same".to_string());

        seed_session(&src_hub, &ws, "s1", "Bundle S1", "bundle prompt");
        seed_session(&src_hub, &ws, "s2", "Bundle S2", "second session");

        // Target has unrelated s1, deleted s2, and existing r1 owned by other-user (at deterministic HLC 1000).
        seed_session(&dst_hub, &ws, "s1", "Target S1", "target prompt");
        let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        let src_dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
        let wf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: "ws_same:wf:workspace".to_string(),
        };
        let mut dst_wf = Flock::create(FormatConfig::v1(), "dst-role").expect("flock");
        dst_wf
            .put(
                vec![
                    Value::String("agentRole".into()),
                    Value::String("r1".into()),
                ],
                json!({"name": "Original", "ownerUserId": "other-user"}),
                Some(1_000),
            )
            .expect("put");
        dst_dp
            .flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[(&["ef", "ws_same:wf:workspace"], &json!(true))],
            )
            .expect("ef dst");
        dst_dp
            .import_room_delta(
                &ws,
                &wf_room,
                DataPlaneDelta::FlockJson {
                    bundle: serde_json::to_value(dst_wf.export_json(None, None, None))
                        .expect("json"),
                },
            )
            .expect("seed dst role");

        // Source updates agentRole/r1 at a strictly newer deterministic HLC (2000) so merge would overwrite it.
        let mut src_wf = Flock::create(FormatConfig::v1(), "src-role").expect("flock");
        src_wf
            .put(
                vec![
                    Value::String("agentRole".into()),
                    Value::String("r1".into()),
                ],
                json!({"name": "Hijacked", "ownerUserId": "other-user"}),
                Some(2_000),
            )
            .expect("put");
        src_dp
            .flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[(&["ef", "ws_same:wf:workspace"], &json!(true))],
            )
            .expect("ef src");
        src_dp
            .import_room_delta(
                &ws,
                &wf_room,
                DataPlaneDelta::FlockJson {
                    bundle: serde_json::to_value(src_wf.export_json(None, None, None))
                        .expect("json"),
                },
            )
            .expect("seed src role");
        dst_dp
            .flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[(&["e", "s2_placeholder"], &json!(false))],
            )
            .expect("noop");
        // Delete session-s2 in target Meta with a newer timestamp.
        let mut del_meta = Flock::create(FormatConfig::v1(), "dst-deleter").expect("flock");
        del_meta
            .put(
                vec![
                    Value::String("e".into()),
                    Value::String("session-s2".into()),
                ],
                json!(false),
                Some(9_999_999_999_999),
            )
            .expect("put false");
        let del_bundle =
            serde_json::to_value(del_meta.export_json(None, None, None)).expect("json");
        dst_dp
            .import_room_delta(
                &ws,
                &DataPlaneRoom::Meta,
                DataPlaneDelta::FlockJson { bundle: del_bundle },
            )
            .expect("mark s2 deleted");

        let bundle_path = out_dir.path().join("protect.lodybundle");
        src_svc
            .export_bundle_with_actor(&ws, &bundle_path, "owner-1")
            .expect("export");

        let outcome = dst_svc
            .import_bundle_with_actor(&ws, &bundle_path, false, "admin-1")
            .expect("import");

        let s1 = outcome
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "session-s1")
            .expect("s1");
        assert_eq!(s1.action, "skip");
        assert_eq!(s1.reason.as_deref(), Some("unrelated-same-id"));
        assert_eq!(s1.label.as_deref(), Some("Bundle S1"));

        let s2 = outcome
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "session-s2")
            .expect("s2");
        assert_eq!(s2.action, "skip");
        assert_eq!(s2.reason.as_deref(), Some("deleted-in-target"));

        let wf = outcome
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "ws_same:wf:workspace")
            .expect("wf");
        assert_eq!(wf.action, "skip");
        assert_eq!(wf.reason.as_deref(), Some("unauthorized"));

        // Verify target s1 and r1 are completely intact and s2 was not resurrected.
        let target_s1_meta = dst_dp
            .read_session_meta_entry(&ws, "s1")
            .expect("meta s1")
            .expect("present");
        assert_eq!(target_s1_meta.session_id, "s1");
        assert_eq!(
            dst_dp
                .flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", "session-s1", "title"])
                .expect("title"),
            Some(json!("Target S1"))
        );
        assert!(
            dst_dp
                .read_session_meta_entry(&ws, "s2")
                .expect("meta s2")
                .is_none(),
            "deleted session-s2 must not be resurrected"
        );
        let role = dst_dp
            .flock_get_value(
                &ws,
                &DataPlaneRoom::FlockDoc {
                    flock_doc_id: "ws_same:wf:workspace".to_string(),
                },
                &["agentRole", "r1"],
            )
            .expect("role");
        assert_eq!(
            role.as_ref().and_then(|v| v.get("name")),
            Some(&json!("Original"))
        );
    }

    #[test]
    fn rejects_corrupt_bundle_unknown_codec_and_encrypted_workspace() {
        let src_dir = TempDir::new().expect("src");
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, src_svc) = setup_service(src_dir.path(), "m-src");
        let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
        let ws = WorkspaceId("ws_sec".to_string());

        seed_session(&src_hub, &ws, "s1", "One", "hello");
        let bundle_path = out_dir.path().join("good.lodybundle");
        src_svc.export_bundle(&ws, &bundle_path).expect("export");

        // Corrupt a byte inside the zip -> must fail verification.
        let corrupt_path = out_dir.path().join("corrupt.lodybundle");
        let mut corrupted = fs::read(&bundle_path).expect("read");
        let len = corrupted.len();
        corrupted[len / 3] ^= 0xff;
        fs::write(&corrupt_path, &corrupted).expect("write corrupt");
        assert!(
            dst_svc.import_bundle(&ws, &corrupt_path, true).is_err(),
            "corrupt bundle must fail preflight"
        );

        // Unknown codec bundle -> must fail before touching target.
        let odd_path = out_dir.path().join("odd.lodybundle");
        {
            let mut w = BundleWriter::create(&odd_path).expect("writer");
            w.add_room(
                "odd-1",
                WorkspaceBundleRoomModel::Loro,
                "odd/v99",
                "loro-snapshot/v1",
                b"abc",
            )
            .expect("add odd");
            w.finish(BundleSource {
                workspace_id: "ws_sec".to_string(),
                exporter_user_id: "u".to_string(),
                exporter_machine_id: "m".to_string(),
                lody_version: "0.1.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:01.000Z".to_string(),
            })
            .expect("finish");
        }
        let odd_err = dst_svc
            .import_bundle(&ws, &odd_path, true)
            .expect_err("unknown codec rejected");
        assert!(odd_err.message().contains("odd/v99"));

        // Encrypted workspace -> conservative refusal.
        let enc_ws = WorkspaceId("ws_enc".to_string());
        dst_hub
            .configure_workspace_e2ee(&enc_ws, [7u8; 32], [9u8; 32], &[])
            .expect("configure e2ee");
        let enc_err = dst_svc
            .import_bundle(&enc_ws, &bundle_path, true)
            .expect_err("encrypted workspace rejected");
        assert_eq!(enc_err.kind, lody_ports::PortErrorKind::Forbidden);
    }

    #[test]
    fn rejects_non_zip_input_and_malformed_roost_turns() {
        let dir = TempDir::new().expect("dir");
        let out_dir = TempDir::new().expect("out");
        let (hub, svc) = setup_service(dir.path(), "m-1");
        let ws = WorkspaceId("ws_leg".to_string());
        let dp: &dyn DataPlaneSyncPort = hub.as_ref();

        // 1. Plain JSON is not a Lody workspace bundle.
        let json_path = out_dir.path().join("not-a-bundle.json");
        fs::write(&json_path, br#"{"formatVersion":1,"rooms":[]}"#).expect("write json");
        let json_err = svc
            .import_bundle(&ws, &json_path, true)
            .expect_err("json input rejected");
        assert_eq!(json_err.kind, lody_ports::PortErrorKind::InvalidInput);

        // 2. Malformed roost-turns/v1 must fail preflight in both dryRun and real import without mutating target.
        let bad_roost_path = out_dir.path().join("bad-roost.lodybundle");
        let mut meta_flock = Flock::create(FormatConfig::v1(), "p-roost").expect("flock");
        meta_flock
            .put(
                vec![
                    Value::String("e".into()),
                    Value::String("session-r99".into()),
                ],
                json!(true),
                Some(1000),
            )
            .expect("put");
        meta_flock
            .put(
                vec![
                    Value::String("m".into()),
                    Value::String("session-r99".into()),
                    Value::String("title".into()),
                ],
                json!("Roost 99"),
                Some(1001),
            )
            .expect("put title");
        meta_flock
            .put(
                vec![
                    Value::String("m".into()),
                    Value::String("session-r99".into()),
                    Value::String("historyBackend".into()),
                ],
                json!("roost"),
                Some(1002),
            )
            .expect("put backend");
        let meta_bytes = meta_flock.export_file_bytes().expect("export");
        {
            let mut w = BundleWriter::create(&bad_roost_path).expect("writer");
            w.add_room(
                "meta",
                WorkspaceBundleRoomModel::Meta,
                "meta/v1",
                "flock-file/v1",
                &meta_bytes,
            )
            .expect("add meta");
            w.add_room(
                "roost:session-r99",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                br#"[{"id":"u1","role":"user"}]"#,
            )
            .expect("add bad roost");
            w.finish(BundleSource {
                workspace_id: "ws_leg".to_string(),
                exporter_user_id: "u".to_string(),
                exporter_machine_id: "m".to_string(),
                lody_version: "0.1.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:01.000Z".to_string(),
            })
            .expect("finish");
        }
        let dry_bad = svc
            .import_bundle(&ws, &bad_roost_path, true)
            .expect_err("malformed roost dryRun must fail preflight");
        assert_eq!(dry_bad.kind, lody_ports::PortErrorKind::InvalidInput);
        let real_bad = svc
            .import_bundle(&ws, &bad_roost_path, false)
            .expect_err("malformed roost real import must fail preflight");
        assert_eq!(real_bad.kind, lody_ports::PortErrorKind::InvalidInput);
        assert!(
            dp.read_session_meta_entry(&ws, "r99")
                .expect("read r99")
                .is_none(),
            "preflight refusal must leave target untouched"
        );

        // 3. Valid roost-turns/v1 bundle: when target already has session-r99, skip as roost-exists.
        let roost_path = out_dir.path().join("roost.lodybundle");
        {
            let mut w = BundleWriter::create(&roost_path).expect("writer");
            w.add_room(
                "meta",
                WorkspaceBundleRoomModel::Meta,
                "meta/v1",
                "flock-file/v1",
                &meta_bytes,
            )
            .expect("add meta");
            w.add_room(
                "roost:session-r99",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                br#"[{"id":"u1","role":"user","timestamp":"2026-11-19T00:00:00.000Z","items":[{"type":"text","text":"hi"}]}]"#,
            )
            .expect("add roost");
            w.finish(BundleSource {
                workspace_id: "ws_leg".to_string(),
                exporter_user_id: "u".to_string(),
                exporter_machine_id: "m".to_string(),
                lody_version: "0.1.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:01.000Z".to_string(),
            })
            .expect("finish");
        }

        let mut existing_r99 = Flock::create(FormatConfig::v1(), "dst-roost").expect("flock");
        existing_r99
            .put(
                vec![
                    Value::String("e".into()),
                    Value::String("session-r99".into()),
                ],
                json!(true),
                Some(2000),
            )
            .expect("put");
        dp.import_room_delta(
            &ws,
            &DataPlaneRoom::Meta,
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(existing_r99.export_json(None, None, None))
                    .expect("json"),
            },
        )
        .expect("seed existing r99");
        let dry_existing = svc
            .import_bundle(&ws, &roost_path, true)
            .expect("dryRun succeeds when roost already exists");
        let roost_room = dry_existing
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "roost:session-r99")
            .expect("roost room");
        assert_eq!(roost_room.action, "skip");
        assert_eq!(roost_room.reason.as_deref(), Some("roost-exists"));
        let real_existing = svc
            .import_bundle(&ws, &roost_path, false)
            .expect("real import succeeds when roost already exists");
        assert_eq!(real_existing.result.expect("counts").skipped, 1);

        // 4. Into a fresh workspace, valid roost-turns/v1 rewrites into Loro history.
        let ws_fresh = WorkspaceId("ws_leg_fresh".to_string());
        let dry_fresh = svc
            .import_bundle(&ws_fresh, &roost_path, true)
            .expect("fresh dryRun succeeds");
        assert_eq!(
            dry_fresh
                .plan
                .rooms
                .iter()
                .find(|r| r.id == "roost:session-r99")
                .expect("roost")
                .state
                .as_deref(),
            Some("new")
        );
        let real_fresh = svc
            .import_bundle(&ws_fresh, &roost_path, false)
            .expect("fresh real import succeeds");
        assert_eq!(real_fresh.result.expect("counts").imported, 2);
        let r99_meta = dp
            .read_session_meta_entry(&ws_fresh, "r99")
            .expect("meta")
            .expect("present");
        assert_eq!(r99_meta.history_backend.as_deref(), Some("loro"));
        let r99_history = dp
            .read_loro_session_history_entries(&ws_fresh, "r99")
            .expect("history");
        assert_eq!(r99_history.len(), 1);
        assert_eq!(r99_history[0]["id"], "u1");
    }

    #[test]
    fn exports_and_restores_local_session_file_blobs() {
        let src_dir = TempDir::new().expect("src");
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, _src_svc) = setup_service(src_dir.path(), "m-src");
        let (_dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
        let ws_a = WorkspaceId("ws_a".to_string());
        let ws_b = WorkspaceId("ws_b".to_string());

        let blob_bytes = b"hello attachment bytes\n";
        let blob_sha = sha256_hex(blob_bytes);
        let blob_file = src_dir
            .path()
            .join("session-files")
            .join("ws_a")
            .join("s-blob")
            .join("file_1");
        fs::create_dir_all(blob_file.parent().expect("parent")).expect("mkdir");
        fs::write(&blob_file, blob_bytes).expect("write blob");

        let repo = RepoEngineClient::new(Arc::clone(&src_hub));
        let sid = SessionId("s-blob".to_string());
        upsert_test_session(&repo, &ws_a, &sid, "owner-1", "m-src", "With Blob");
        seed_queued_input(&src_hub, &ws_a, "s-blob", "u-file-1", "see file");
        let dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
        dp.mutate_loro_session_doc(
            &ws_a,
            "s-blob",
            false,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: "u-file-1".to_string(),
                timestamp: "2026-11-19T00:00:00.000Z".to_string(),
                now_ms: Some(1_795_046_400_000),
            },
        )
        .expect("promote");

        let bundle_path = out_dir.path().join("blobs.lodybundle");
        let exported = dp
            .export_workspace_bundle_rooms(&ws_a)
            .expect("export rooms");
        let mut writer = BundleWriter::create(&bundle_path).expect("writer");
        for room in exported.rooms {
            writer
                .add_room(
                    &room.id,
                    room.model,
                    &room.codec,
                    &room.encoding,
                    &room.bytes,
                )
                .expect("add room");
            if room.id == "session-s-blob" {
                export_session_blobs(
                    Some(src_dir.path()),
                    &ws_a.0,
                    &room.id,
                    &[
                        WorkspaceBundleAttachmentRef::File {
                            transport: "local".to_string(),
                            file_id: "file_1".to_string(),
                            storage_session_id: "s-blob".to_string(),
                            sha256: Some(blob_sha.clone()),
                            file_name: Some("note.txt".to_string()),
                            mime_type: Some("text/plain".to_string()),
                        },
                        WorkspaceBundleAttachmentRef::File {
                            transport: "r2".to_string(),
                            file_id: "file_r2".to_string(),
                            storage_session_id: "s-blob".to_string(),
                            sha256: None,
                            file_name: None,
                            mime_type: None,
                        },
                        WorkspaceBundleAttachmentRef::Image,
                    ],
                    &mut writer,
                )
                .expect("export blobs");
            }
        }
        let manifest = writer
            .finish(BundleSource {
                workspace_id: "ws_a".to_string(),
                exporter_user_id: "owner-1".to_string(),
                exporter_machine_id: "m-src".to_string(),
                lody_version: "0.1.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:01.000Z".to_string(),
            })
            .expect("finish");
        assert_eq!(manifest.blobs.len(), 1);
        assert!(
            manifest
                .gaps
                .iter()
                .any(|g| g.kind == "attachment" && g.id == "session-file:s-blob/file_r2")
        );
        assert!(
            manifest
                .gaps
                .iter()
                .any(|g| g.kind == "images" && g.id == "session-s-blob")
        );

        // Without data_dir configured, both dryRun and real import must consistently refuse
        // when blobs need restoring.
        let no_dir_svc = LocalWorkspaceBundleService::new(
            "m-nodir".to_string(),
            Arc::new(VirtualClock::default()),
            Arc::new(RwLock::new(None)),
        );
        no_dir_svc.attach_data_plane(Arc::clone(&_dst_hub) as Arc<dyn DataPlaneSyncPort>);
        let dry_nodir = no_dir_svc
            .import_bundle(&ws_b, &bundle_path, true)
            .expect_err("dryRun without data_dir must match real import refusal");
        assert_eq!(dry_nodir.kind, lody_ports::PortErrorKind::Unavailable);
        let err_nodir = no_dir_svc
            .import_bundle(&ws_b, &bundle_path, false)
            .expect_err("real import without data_dir must refuse blobs");
        assert_eq!(err_nodir.kind, lody_ports::PortErrorKind::Unavailable);

        // With data_dir configured, real import restores blob and preserves existing files.
        let outcome = dst_svc
            .import_bundle(&ws_b, &bundle_path, false)
            .expect("import");
        assert!(outcome.result.expect("counts").imported >= 2);
        let restored = dst_dir
            .path()
            .join("session-files")
            .join("ws_b")
            .join("s-blob")
            .join("file_1");
        assert_eq!(fs::read(&restored).expect("read restored"), blob_bytes);
    }

    #[test]
    fn exports_valid_plaintext_rust_roost_history_bundle_for_ts_import() {
        use crate::roost_history::RoostHistoryService;
        use lody_ports::SessionHistoryRpcPort;

        let src_dir = TempDir::new().expect("src");
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, src_svc) = setup_service(src_dir.path(), "m-roost-src");
        let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-roost-dst");
        let ws_a = WorkspaceId("ws_roost_a".to_string());
        let ws_b = WorkspaceId("ws_roost_b".to_string());

        let repo = RepoEngineClient::new(Arc::clone(&src_hub));
        let sid = "roost-export-1";
        let session_id = SessionId(sid.to_string());
        upsert_test_session(
            &repo,
            &ws_a,
            &session_id,
            "owner-roost",
            "m-roost-src",
            "Rust Roost Session",
        );

        let dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
        dp.update_loro_session_meta_fields(
            &ws_a,
            sid,
            &std::collections::BTreeMap::from([("historyBackend".into(), json!("roost"))]),
        )
        .expect("set historyBackend=roost");

        let roost_rpc = RoostHistoryService::new();
        roost_rpc.attach_data_plane(Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>);
        roost_rpc
            .write_history(
                &ws_a,
                &session_id,
                "append",
                &json!({
                    "entry": {
                        "id": "u-roost-1",
                        "role": "user",
                        "timestamp": "2026-11-19T00:00:00.000Z",
                        "userId": "owner-roost",
                        "status": "handled",
                        "items": [{ "type": "text", "text": "hello roost" }]
                    }
                }),
            )
            .expect("append user roost turn");
        dp.mutate_loro_session_doc(
            &ws_a,
            sid,
            true,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: "a-roost-1".to_string(),
                user_turn_id: "u-roost-1".to_string(),
                timestamp: "2026-11-19T00:00:01.000Z".to_string(),
                started_at: 1_732_000_001_000,
                model_info: None,
            },
        )
        .expect("ensure assistant roost turn");
        dp.mutate_loro_session_doc(
            &ws_a,
            sid,
            true,
            &LoroSessionDocMutation::AppendAssistantText {
                assistant_id: "a-roost-1".to_string(),
                text: "reply from rust roost".to_string(),
            },
        )
        .expect("append assistant text");
        dp.mutate_loro_session_doc(
            &ws_a,
            sid,
            true,
            &LoroSessionDocMutation::FinishAssistantTurn {
                assistant_id: "a-roost-1".to_string(),
                ended_at: 1_732_000_002_000,
                error_text: None,
            },
        )
        .expect("finish assistant turn");

        let bundle_path = out_dir.path().join("rust-roost.lodybundle");
        let summary = src_svc
            .export_bundle_with_actor(&ws_a, &bundle_path, "owner-roost")
            .expect("export bundle");
        assert!(
            !summary.gaps.iter().any(|g| g.kind == "roost"),
            "unexpected roost gaps: {:?}",
            summary.gaps
        );

        let mut opened = OpenBundle::open(&bundle_path).expect("open bundle");
        let verified_rooms = opened.verify_all().expect("verify bundle hashes");
        assert_eq!(opened.manifest.source.workspace_id, "ws_roost_a");
        assert_eq!(opened.manifest.source.exporter_user_id, "owner-roost");
        assert_eq!(opened.manifest.source.exporter_machine_id, "m-roost-src");

        let roost_idx = opened
            .manifest
            .rooms
            .iter()
            .position(|r| r.id == "roost:session-roost-export-1")
            .expect("roost room in manifest");
        let roost_entry = &opened.manifest.rooms[roost_idx];
        assert_eq!(roost_entry.model, WorkspaceBundleRoomModel::Roost);
        assert_eq!(roost_entry.codec, "roost-turns/v1");
        assert_eq!(roost_entry.encoding, "json/v1");
        assert!(bundle_room_matches_id(
            &roost_entry.id,
            roost_entry.model,
            &roost_entry.codec,
            &roost_entry.encoding,
            "ws_roost_a",
        ));

        let turns: Vec<Value> =
            serde_json::from_slice(&verified_rooms[roost_idx]).expect("parse roost turns JSON");
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0]["id"], "u-roost-1");
        assert_eq!(turns[0]["role"], "user");
        assert_eq!(turns[0]["userId"], "owner-roost");
        assert_eq!(turns[0]["items"][0]["text"], "hello roost");
        assert_eq!(turns[1]["id"], "a-roost-1");
        assert_eq!(turns[1]["role"], "assistant");
        assert_eq!(turns[1]["userTurnId"], "u-roost-1");
        assert_eq!(turns[1]["finished"], true);
        assert_eq!(turns[1]["items"][0]["text"], "reply from rust roost");
        assert!(turns[0].get("rawEntry").is_none());
        assert!(turns[0].get("sealed_hash").is_none());

        // Reverse import into Rust rewrites Roost turns into Loro history, switches backend to loro, and fences ws_roost_b.
        let imported = dst_svc
            .import_bundle_with_actor(&ws_b, &bundle_path, false, "admin-1")
            .expect("rust reverse import of roost-turns/v1 must succeed");
        assert!(imported.result.expect("counts").imported >= 2);
        let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        let dst_meta = dst_dp
            .read_session_meta_entry(&ws_b, sid)
            .expect("read dst meta")
            .expect("dst meta present");
        assert_eq!(dst_meta.history_backend.as_deref(), Some("loro"));
        let dst_turns = dst_dp
            .read_loro_session_history_entries(&ws_b, sid)
            .expect("read dst loro history");
        assert_eq!(dst_turns.len(), 2);
        assert_eq!(dst_turns[0]["id"], "u-roost-1");
        assert_eq!(dst_turns[1]["id"], "a-roost-1");
        assert_eq!(dst_turns[1]["items"][0]["text"], "reply from rust roost");
        let fence = dst_dp
            .flock_get_value(
                &ws_b,
                &DataPlaneRoom::Meta,
                &["m", "session-roost-export-1", "importFence"],
            )
            .expect("fence")
            .expect("fence present");
        assert_eq!(fence["workspaceId"], "ws_roost_b");
        assert_eq!(fence["importedBy"], "admin-1");
        let reimport = dst_svc
            .import_bundle_with_actor(&ws_b, &bundle_path, true, "admin-1")
            .expect("reimport dryRun");
        let reimport_roost = reimport
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "roost:session-roost-export-1")
            .expect("roost plan");
        assert_eq!(reimport_roost.action, "skip");
        assert_eq!(reimport_roost.reason.as_deref(), Some("roost-exists"));
    }

    #[test]
    fn exports_roost_attachment_boundaries() {
        let src_dir = TempDir::new().expect("src");
        let out_dir = TempDir::new().expect("out");
        let (src_hub, src_svc) = setup_service(src_dir.path(), "m-roost-att");
        let ws = WorkspaceId("ws_roost_att".to_string());
        let dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
        let repo = RepoEngineClient::new(Arc::clone(&src_hub));

        let create_roost_session = |sid: &str, title: &str| {
            let session_id = SessionId(sid.to_string());
            upsert_test_session(&repo, &ws, &session_id, "owner-1", "m-roost-att", title);
            dp.update_loro_session_meta_fields(
                &ws,
                sid,
                &std::collections::BTreeMap::from([("historyBackend".into(), json!("roost"))]),
            )
            .expect("set historyBackend");
        };

        let roost_rpc = crate::roost_history::RoostHistoryService::new();
        roost_rpc.attach_data_plane(Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>);
        use lody_ports::SessionHistoryRpcPort;
        // Roost session WITH session/v1 LoroDoc + local blob + missing local + r2 + image.
        create_roost_session("att-doc", "With Doc And Blobs");
        let ok_bytes = b"roost attachment bytes\n";
        let ok_sha = sha256_hex(ok_bytes);
        let ok_path = src_dir
            .path()
            .join("session-files")
            .join(&ws.0)
            .join("att-doc")
            .join("f-ok");
        fs::create_dir_all(ok_path.parent().expect("parent")).expect("mkdir");
        fs::write(&ok_path, ok_bytes).expect("write ok blob");

        let doc = loro::LoroDoc::new();
        doc.get_map("session")
            .insert("id", "att-doc")
            .expect("insert id");
        doc.commit();
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        dp.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: "session-att-doc".to_string(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(
                    doc.export(loro::ExportMode::Snapshot)
                        .expect("export snapshot"),
                ),
            },
        )
        .expect("seed session-att-doc");
        roost_rpc
            .write_history(
                &ws,
                &SessionId("att-doc".to_string()),
                "append",
                &json!({
                    "entry": {
                        "id": "u-doc-att",
                        "role": "user",
                        "timestamp": "2026-11-19T00:00:00.000Z",
                        "items": [
                            { "type": "file", "transport": "local", "fileId": "f-ok", "sha256": ok_sha, "fileName": "ok.txt", "mimeType": "text/plain" },
                            { "type": "file", "transport": "local", "fileId": "f-missing" },
                            { "type": "file", "transport": "r2", "fileId": "f-r2" },
                            { "type": "image" }
                        ]
                    }
                }),
            )
            .expect("append att-doc");

        // Roost-only session (no session/v1 LoroDoc) with local blob on disk -> records gap, does not pack un-restorable blob.
        create_roost_session("att-nodoc", "No Doc");
        let nodoc_path = src_dir
            .path()
            .join("session-files")
            .join(&ws.0)
            .join("att-nodoc")
            .join("f-nodoc");
        fs::create_dir_all(nodoc_path.parent().expect("parent")).expect("mkdir");
        fs::write(&nodoc_path, b"cannot restore without session/v1").expect("write nodoc blob");
        roost_rpc
            .write_history(
                &ws,
                &SessionId("att-nodoc".to_string()),
                "append",
                &json!({
                    "entry": {
                        "id": "u-nodoc-att",
                        "role": "user",
                        "timestamp": "2026-11-19T00:00:00.000Z",
                        "items": [
                            { "type": "file", "transport": "local", "fileId": "f-nodoc" },
                            { "type": "file", "transport": "r2", "fileId": "f-nodoc-r2" },
                            { "type": "image" }
                        ]
                    }
                }),
            )
            .expect("append att-nodoc");

        let bundle_path = out_dir.path().join("roost-att.lodybundle");
        src_svc
            .export_bundle_with_actor(&ws, &bundle_path, "owner-1")
            .expect("export bundle");

        let mut opened = OpenBundle::open(&bundle_path).expect("open");
        drop(opened.verify_all().expect("verify"));
        assert!(
            opened
                .manifest
                .rooms
                .iter()
                .any(|r| r.id == "roost:session-att-doc")
        );
        assert_eq!(opened.manifest.blobs.len(), 1);
        assert_eq!(
            opened.manifest.blobs[0].refs.as_deref(),
            Some(&["session-file:att-doc/f-ok".to_string()][..])
        );
        for missing_ref in [
            "session-file:att-doc/f-missing",
            "session-file:att-doc/f-r2",
            "session-file:att-nodoc/f-nodoc",
            "session-file:att-nodoc/f-nodoc-r2",
        ] {
            assert!(
                opened
                    .manifest
                    .gaps
                    .iter()
                    .any(|g| g.id == missing_ref && g.kind == "attachment"),
                "expected attachment gap for {missing_ref}: {:?}",
                opened.manifest.gaps
            );
        }
        assert!(
            opened
                .manifest
                .gaps
                .iter()
                .any(|g| g.id == "session-att-doc" && g.kind == "images")
        );
        assert!(
            opened
                .manifest
                .gaps
                .iter()
                .any(|g| g.id == "session-att-nodoc" && g.kind == "images")
        );
    }

    #[test]
    fn pre_export_sync_gaps_offline_push_upload_pending_and_no_auto_dispatch() {
        use base64::Engine as _;
        use loro::LoroDoc;
        use std::sync::Mutex;
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct RecordingPushSink {
            synced: Mutex<Vec<DataPlaneRoom>>,
            pushed: Mutex<Vec<DataPlaneRoom>>,
            fail_sync_doc: Option<String>,
            fail_push_doc: Option<String>,
            active_sync: AtomicUsize,
            max_sync_concurrency: AtomicUsize,
        }

        impl DataPlanePushSink for RecordingPushSink {
            fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
            fn push_session_presence(&self, _ws: &str, _sid: &str, _status: Option<Value>) {}

            fn sync_bundle_room_for_read_blocking(
                &self,
                _ws: &str,
                room: DataPlaneRoom,
                _timeout_ms: u64,
            ) -> PortResult<()> {
                let cur = self.active_sync.fetch_add(1, Ordering::SeqCst) + 1;
                self.max_sync_concurrency.fetch_max(cur, Ordering::SeqCst);
                self.synced.lock().unwrap().push(room.clone());
                self.active_sync.fetch_sub(1, Ordering::SeqCst);
                if let DataPlaneRoom::Doc { doc_id } = &room
                    && self.fail_sync_doc.as_deref() == Some(doc_id.as_str())
                {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "sync failed for test",
                    ));
                }
                Ok(())
            }

            fn push_room_blocking(
                &self,
                _ws: &str,
                room: DataPlaneRoom,
                _timeout_ms: u64,
            ) -> PortResult<()> {
                self.pushed.lock().unwrap().push(room.clone());
                if let DataPlaneRoom::Doc { doc_id } = &room
                    && self.fail_push_doc.as_deref() == Some(doc_id.as_str())
                {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "upload failed for test",
                    ));
                }
                Ok(())
            }
        }

        let src_dir = tempfile::tempdir().unwrap();
        let dst_dir = tempfile::tempdir().unwrap();
        let ws_src = WorkspaceId("ws_src_pr1".to_string());
        let ws_dst = WorkspaceId("ws_dst_pr1".to_string());
        let src_hub = LoroEngineHub::open_dir(src_dir.path(), MachineId("m-src".into())).unwrap();
        let dst_hub = LoroEngineHub::open_dir(dst_dir.path(), MachineId("m-dst".into())).unwrap();
        let dp_src: &dyn DataPlaneSyncPort = src_hub.as_ref();

        // Seed two sessions: one ok with unhandled latestUserMsgId != lastHandledUserMsgId + queued mq entry,
        // and one whose pre-export sync fails.
        let s_ok = LoroDoc::new();
        let hist = s_ok.get_list("history");
        let turn = hist.push_container(loro::LoroMap::new()).unwrap();
        turn.insert("id", "u-unhandled").unwrap();
        turn.insert("role", "user").unwrap();
        turn.insert("status", "pending").unwrap();
        let mq = s_ok.get_movable_list("mq");
        let q = mq.insert_container(0, loro::LoroMap::new()).unwrap();
        q.insert("userTurnId", "q-1").unwrap();
        s_ok.commit();
        let s_ok_b64 = base64::engine::general_purpose::STANDARD
            .encode(s_ok.export(loro::ExportMode::Snapshot).unwrap());
        dp_src
            .import_room_delta(
                &ws_src,
                &DataPlaneRoom::Doc {
                    doc_id: "session-ok".into(),
                },
                lody_ports::DataPlaneDelta::DocUpdate {
                    data_base64: s_ok_b64.clone(),
                },
            )
            .unwrap();
        dp_src
            .import_room_delta(
                &ws_src,
                &DataPlaneRoom::Doc {
                    doc_id: "session-bad-sync".into(),
                },
                lody_ports::DataPlaneDelta::DocUpdate {
                    data_base64: s_ok_b64,
                },
            )
            .unwrap();
        dp_src
            .flock_put_batch(
                &ws_src,
                &DataPlaneRoom::Meta,
                &[
                    (&["e", "session-ok"], &serde_json::json!(true)),
                    (
                        &["m", "session-ok", "machineId"],
                        &serde_json::json!("m-src"),
                    ),
                    (
                        &["m", "session-ok", "latestUserMsgId"],
                        &serde_json::json!("u-unhandled"),
                    ),
                    (
                        &["m", "session-ok", "lastHandledUserMsgId"],
                        &serde_json::json!("u-old"),
                    ),
                    (&["e", "session-bad-sync"], &serde_json::json!(true)),
                    (
                        &["m", "session-bad-sync", "machineId"],
                        &serde_json::json!("m-src"),
                    ),
                ],
            )
            .unwrap();

        let sink = Arc::new(RecordingPushSink {
            synced: Mutex::new(Vec::new()),
            pushed: Mutex::new(Vec::new()),
            fail_sync_doc: Some("session-bad-sync".into()),
            fail_push_doc: Some("session-ok".into()),
            active_sync: AtomicUsize::new(0),
            max_sync_concurrency: AtomicUsize::new(0),
        });
        let sink_slot: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>> = Arc::new(RwLock::new(
            Some(Arc::clone(&sink) as Arc<dyn DataPlanePushSink>),
        ));

        let src_svc = LocalWorkspaceBundleService::new(
            "m-src".into(),
            Arc::new(VirtualClock::default()),
            Arc::clone(&sink_slot),
        );
        src_svc.attach_data_plane(Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>);
        src_svc.set_data_dir(src_dir.path().to_path_buf());

        // 1. Export with sync: Meta synced first, session-bad-sync becomes unreadable gap.
        let out_sync = src_dir.path().join("synced.lodybundle");
        let summary = src_svc
            .export_bundle_with_options(&ws_src, &out_sync, "owner-1", false)
            .unwrap();
        assert!(
            summary
                .gaps
                .iter()
                .any(|g| g.id == "session-bad-sync" && g.kind == "unreadable"),
            "sync failure must be recorded as unreadable gap: {:?}",
            summary.gaps
        );
        assert!(sink.max_sync_concurrency.load(Ordering::SeqCst) <= BUNDLE_SYNC_CONCURRENCY);
        {
            let synced = sink.synced.lock().unwrap();
            assert_eq!(synced.first(), Some(&DataPlaneRoom::Meta));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&out_sync).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "bundle file must be created 0600");
        }

        // 2. Offline export skips remote sync completely.
        sink.synced.lock().unwrap().clear();
        let out_offline = src_dir.path().join("offline.lodybundle");
        let offline_summary = src_svc
            .export_bundle_with_options(&ws_src, &out_offline, "owner-1", true)
            .unwrap();
        assert!(sink.synced.lock().unwrap().is_empty());
        assert_eq!(offline_summary.gaps.len(), 0);

        // 3. Import into ws_dst notifies push sink, reports failed upload in upload_pending,
        //    and fences unhandled message + queued item so no agent starts.
        let dst_svc = LocalWorkspaceBundleService::new(
            "m-dst".into(),
            Arc::new(VirtualClock::default()),
            Arc::clone(&sink_slot),
        );
        dst_svc.attach_data_plane(Arc::clone(&dst_hub) as Arc<dyn DataPlaneSyncPort>);
        dst_svc.set_data_dir(dst_dir.path().to_path_buf());
        let outcome = dst_svc
            .import_bundle_with_actor(&ws_dst, &out_sync, false, "owner-1")
            .unwrap();
        assert!(
            outcome.upload_pending.iter().any(|id| id == "session-ok"),
            "failed upload must appear in uploadPending: {:?}",
            outcome.upload_pending
        );
        assert!(
            sink.pushed
                .lock()
                .unwrap()
                .iter()
                .any(|r| matches!(r, DataPlaneRoom::Doc { doc_id } if doc_id == "session-ok"))
        );
        let fence = dst_hub
            .flock_get_value(
                &ws_dst,
                &DataPlaneRoom::Meta,
                &["m", "session-ok", "importFence"],
            )
            .unwrap()
            .expect("importFence must be written on cross-workspace import");
        assert_eq!(fence["workspaceId"], "ws_dst_pr1");
        assert!(
            fence["turnIds"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v == "u-unhandled")
        );
        assert!(
            fence["turnIds"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v == "q-1")
        );
        assert!(
            !fence["queueItemIds"].as_array().unwrap().is_empty(),
            "queueItemIds must fence the imported mq container id"
        );
        // Dispatch admission must skip the fenced unhandled turn and queued item.
        let meta_entry = dst_hub
            .read_session_meta_entry(&ws_dst, "ok")
            .unwrap()
            .unwrap();
        assert_eq!(meta_entry.machine_id, "m-src");
        assert!(
            !dst_hub
                .list_machine_sessions_needing_dispatch(&ws_dst, "m-dst")
                .unwrap()
                .iter()
                .any(|s| s.session_id == "ok"),
            "imported session must never dispatch on target machine"
        );
        assert!(
            dst_hub
                .read_pending_loro_session_turns(&ws_dst, "ok")
                .unwrap()
                .is_empty(),
            "imported unhandled turn and queued item must be fenced and never admitted"
        );

        // 4. Unknown security mode refuses before creating output file.
        struct UnknownModeDp(Arc<dyn DataPlaneSyncPort>);
        impl DataPlaneSyncPort for UnknownModeDp {
            fn export_room_delta(
                &self,
                ws: &WorkspaceId,
                room: &DataPlaneRoom,
                have: Option<&str>,
            ) -> PortResult<lody_ports::DataPlaneSyncResult> {
                self.0.export_room_delta(ws, room, have)
            }
            fn import_room_delta(
                &self,
                ws: &WorkspaceId,
                room: &DataPlaneRoom,
                delta: lody_ports::DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                self.0.import_room_delta(ws, room, delta)
            }
            fn workspace_bundle_security_mode(
                &self,
                _ws: &WorkspaceId,
            ) -> PortResult<WorkspaceSecurityMode> {
                Ok(WorkspaceSecurityMode::Unknown)
            }
        }
        let refused_path = src_dir.path().join("must-not-exist.lodybundle");
        let unknown_svc = LocalWorkspaceBundleService::new(
            "m-src".into(),
            Arc::new(VirtualClock::default()),
            Arc::new(RwLock::new(None)),
        );
        unknown_svc.attach_data_plane(Arc::new(UnknownModeDp(
            Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>
        )));
        let err = unknown_svc
            .export_bundle_with_options(&ws_src, &refused_path, "owner-1", true)
            .expect_err("unknown security mode must refuse export");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert!(!refused_path.exists(), "refused export must create no file");
    }
}

#[cfg(test)]
mod roost_import_tests;
