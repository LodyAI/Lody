//! Temporary originals live only in the verified local plaintext profile.
//! Sealed bytes are promoted to the existing session stores on explicit Submit.
//! Reopening this store never offers an input to the runner.
use super::{
    CAPS, Host, local_file, parse,
    pending::{NextPendingStore, PendingEntryStatus, PendingScope, PendingSnapshot},
    port, wire,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_app::ApplicationService as _;
use lody_app_protocol::next::{
    Attachment, AttachmentKind, Error, InputId, MachineId, Receipt, ScopeId, SessionId, Submit,
};
use lody_ports::{
    CloudAttachmentUploadPort, LocalImageSource, PrepareAttachmentRequest,
    PrepareLocalImageRequest, SessionAttachmentPort, SessionImageMime, UploadedSessionFile,
    UploadedSessionImage,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

// Per-session bounds. Never evict an unresolved ledger entry to free space.
const MAX_ORIGINALS: usize = 64;
const MAX_MANIFEST: u64 = 4 * 1024 * 1024;
const MAX_CHUNK: usize = 32 * 1024;
const RETAIN_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const LABEL: &str = "next-originals";

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    List {},
    Status {
        input_id: InputId,
    },
    Original {
        input_id: InputId,
    },
    Cancel {
        input_id: InputId,
    },
    Chunk {
        input_id: InputId,
        index: usize,
        offset: u64,
        base64: String,
    },
}

#[derive(Serialize, Deserialize, Default)]
struct Part {
    received: u64,
    // Reopening an incomplete item requires re-reading from byte zero.
    cursor: Option<(ScopeId, u64)>,
    sealed: Option<String>,
}

impl Part {
    fn verified(&self, scope: ScopeId) -> u64 {
        if self.sealed.is_some() {
            return self.received;
        }
        self.cursor
            .filter(|(saved, _)| *saved == scope)
            .map_or(0, |(_, n)| n)
    }
}

#[derive(Serialize, Deserialize)]
struct Original {
    input: Submit,
    config: Value,
    recorded_at_ms: u64,
    submitted: bool,
    /// Used solely to compare a lost reply with the actual row. Never
    /// returned to the window or used to launch a subsequent turn.
    #[serde(default)]
    prepared: Vec<Value>,
    parts: Vec<Part>,
}

impl Original {
    fn expected_config(&self) -> Result<Value, Error> {
        if !self.config.is_object() || self.prepared.len() != self.parts.len() {
            return Err(Error::Unconfirmed);
        }
        let composed = super::input::compose_input(&self.input.text, &self.input.quotes)?;
        let mut expected = self.config.clone();
        expected["prompt"] = json!(composed.prompt);
        if !self.prepared.is_empty() || !self.input.quotes.is_empty() {
            let mut blocks = self.prepared.clone();
            if let Some(text_block) = composed.text_block {
                blocks.insert(0, text_block);
            }
            expected["inputBlocks"] = Value::Array(blocks);
        }
        Ok(expected)
    }

    fn ready(&self) -> bool {
        self.parts.iter().all(|part| part.sealed.is_some())
    }

    fn status(&self, scope: ScopeId, original: bool, submitted: bool) -> Result<Value, Error> {
        let mut out = json!({
            "received": self.parts.iter().map(|p|p.received).collect::<Vec<_>>(),
            "verified": self.parts.iter().map(|p|p.verified(scope)).collect::<Vec<_>>(),
            "ready":self.ready(), "submitted":submitted,
        });
        if original {
            let mode = serde_json::to_value(&self.input.mode).map_err(|_| Error::Unconfirmed)?;
            out["mode"] = mode["mode"].clone();
            if let Some(turn) = mode.get("expectedTurnId") {
                out["expectedTurnId"] = turn.clone();
            }
            out["text"] = json!(self.input.text);
            out["attachments"] = json!(self.input.attachments);
            if !self.input.quotes.is_empty() {
                out["quotes"] = json!(self.input.quotes);
            }
        }
        wire(out)
    }

    fn total(&self) -> u64 {
        self.input.attachments.iter().map(|a| a.size_bytes).sum()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OriginalState {
    /// Neither marked `submitted` nor recorded in `next-pending`.
    Unsubmitted,
    /// `submitted == true`, unresolved in `next-pending`, or unverifiable (fail closed).
    SubmittedUnknown,
    /// Explicitly settled (`!= Unknown`) or user-dismissed in `next-pending`.
    Resolved,
}

fn classify(entry: &Original, snapshot: &PendingSnapshot) -> OriginalState {
    let Ok(digest) = binding(&entry.input, &entry.config) else {
        return OriginalState::SubmittedUnknown;
    };
    match snapshot.lookup(&entry.input.input_id.0, &digest) {
        Ok(None) if entry.submitted => OriginalState::SubmittedUnknown,
        Ok(None) => OriginalState::Unsubmitted,
        // `Unresolved`, legacy ID-only records, or binding mismatches stay protected
        // from time-based deletion and cannot be cancelled as unsubmitted.
        Ok(Some(
            PendingEntryStatus::Unresolved | PendingEntryStatus::Confirmed(Receipt::Unknown),
        ))
        | Err(_) => OriginalState::SubmittedUnknown,
        Ok(Some(PendingEntryStatus::Dismissed | PendingEntryStatus::Confirmed(_))) => {
            OriginalState::Resolved
        }
    }
}

pub(super) enum Offer {
    Known(Receipt),
    New { config: Value, blocks: Vec<Value> },
}

fn binding(input: &Submit, config: &Value) -> Result<String, Error> {
    let bytes = serde_json::to_vec(&(input, config)).map_err(|_| Error::InvalidRequest)?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn storage(_: std::io::Error) -> Error {
    Error::Unconfirmed
}

fn part_path(root: &Path, scope: &str, input: &InputId, index: usize) -> PathBuf {
    root.join(format!("{scope}-{}-{index}.part", input.0))
}

struct TempUploadLink {
    dir: PathBuf,
    path: PathBuf,
}

impl TempUploadLink {
    fn create(root: &Path, part: &Path, file_name: &str, fallback: &str) -> Result<Self, Error> {
        let base = file_name
            .rsplit(['/', '\\'])
            .next()
            .map(str::trim)
            .filter(|s| {
                !s.is_empty() && *s != "." && *s != ".." && !s.chars().any(char::is_control)
            })
            .unwrap_or(fallback);
        let dir = root.join(format!(".upload-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).map_err(storage)?;
        let path = dir.join(base);
        if fs::hard_link(part, &path).is_err() {
            if let Err(err) = fs::copy(part, &path) {
                let _ = fs::remove_dir_all(&dir);
                return Err(storage(err));
            }
        }
        Ok(Self { dir, path })
    }
}

impl Drop for TempUploadLink {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn cloud_image_block(uploaded: UploadedSessionImage, spec: &Attachment) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("type".to_owned(), json!("image"));
    map.insert("imageId".to_owned(), json!(uploaded.image_id));
    if let Some(transport) = uploaded.transport.filter(|t| t == "r2" || t == "local") {
        map.insert("transport".to_owned(), json!(transport));
        if transport == "local" {
            if let Some(machine_id) = uploaded.machine_id {
                map.insert("machineId".to_owned(), json!(machine_id));
            }
            if let Some(local_image_id) = uploaded.local_image_id {
                map.insert("localImageId".to_owned(), json!(local_image_id));
            }
        }
    } else if let Some(machine_id) = uploaded.machine_id
        && let Some(local_image_id) = uploaded.local_image_id
    {
        map.insert("machineId".to_owned(), json!(machine_id));
        map.insert("localImageId".to_owned(), json!(local_image_id));
    }
    map.insert("mimeType".to_owned(), json!(uploaded.mime_type));
    if let Some(name) = uploaded
        .file_name
        .filter(|n| !n.trim().is_empty())
        .or_else(|| (!spec.file_name.trim().is_empty()).then(|| spec.file_name.clone()))
    {
        map.insert("fileName".to_owned(), json!(name));
    }
    map.insert("sizeBytes".to_owned(), json!(uploaded.size_bytes));
    if let Some(w) = uploaded.width.filter(|&v| v > 0) {
        map.insert("width".to_owned(), json!(w));
    }
    if let Some(h) = uploaded.height.filter(|&v| v > 0) {
        map.insert("height".to_owned(), json!(h));
    }
    if let Some(storage_session_id) = uploaded.storage_session_id {
        map.insert("storageSessionId".to_owned(), json!(storage_session_id));
    }
    Value::Object(map)
}

fn cloud_file_block(uploaded: UploadedSessionFile) -> Value {
    let mut map = serde_json::Map::new();
    let transport = uploaded
        .transport
        .filter(|t| t == "r2" || t == "local")
        .unwrap_or_else(|| "r2".to_owned());
    map.insert("type".to_owned(), json!("file"));
    map.insert("fileId".to_owned(), json!(uploaded.file_id));
    map.insert("fileName".to_owned(), json!(uploaded.file_name));
    map.insert("mimeType".to_owned(), json!(uploaded.mime_type));
    map.insert("sizeBytes".to_owned(), json!(uploaded.size_bytes));
    map.insert("sha256".to_owned(), json!(uploaded.sha256));
    map.insert("textPreview".to_owned(), json!(uploaded.text_preview));
    map.insert("transport".to_owned(), json!(transport));
    map.insert("uploadedAt".to_owned(), json!(uploaded.uploaded_at));
    if let Some(storage_session_id) = uploaded.storage_session_id {
        map.insert("storageSessionId".to_owned(), json!(storage_session_id));
    }
    Value::Object(map)
}

fn seal(path: &Path, spec: &Attachment) -> Result<String, Error> {
    local_file::reject_symlink_if_present(path)?;
    let file = File::open(path).map_err(storage)?;
    if file.metadata().map_err(storage)?.len() != spec.size_bytes {
        return Err(Error::Unconfirmed);
    }
    let mut file = file.take(spec.size_bytes);
    let mut hash = Sha256::new();
    if spec.kind == AttachmentKind::Image {
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(storage)?;
        if bytes.len() as u64 != spec.size_bytes {
            return Err(Error::Unconfirmed);
        }
        SessionImageMime::validate_for_upload(&bytes, None, Some(&spec.mime_type)).map_err(port)?;
        hash.update(bytes);
    } else {
        let mut buffer = [0; 8192];
        while file.limit() > 0 {
            let n = file.read(&mut buffer).map_err(storage)?;
            if n == 0 {
                return Err(Error::Unconfirmed);
            }
            hash.update(&buffer[..n]);
        }
    }
    Ok(hex::encode(hash.finalize()))
}

fn open_part(path: &Path, create: bool) -> Result<File, Error> {
    local_file::reject_symlink_if_present(path)?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(create);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map_err(storage)
}

fn append(
    path: &Path,
    spec: &Attachment,
    part: &mut Part,
    scope: ScopeId,
    offset: u64,
    bytes: &[u8],
) -> Result<(), Error> {
    let end = offset
        .checked_add(bytes.len() as u64)
        .ok_or(Error::InvalidRequest)?;
    if bytes.is_empty() || bytes.len() > MAX_CHUNK || end > spec.size_bytes {
        return Err(Error::InvalidRequest);
    }
    let verified = part.verified(scope);
    if offset > verified {
        return Err(Error::Stale);
    }
    let mut file = open_part(path, part.received == 0)?;
    let len = file.metadata().map_err(storage)?.len();
    if len < part.received || len > spec.size_bytes {
        return Err(Error::Unconfirmed);
    }
    file.seek(SeekFrom::Start(offset)).map_err(storage)?;
    // Also check bytes written immediately before a lost checkpoint.
    let overlap = (len.min(end) - offset) as usize;
    let mut prefix = vec![0; overlap];
    file.read_exact(&mut prefix).map_err(storage)?;
    let Some(suffix) = bytes.strip_prefix(prefix.as_slice()) else {
        return Err(Error::InvalidRequest);
    };
    if !suffix.is_empty() {
        file.write_all(suffix).map_err(storage)?;
        file.sync_data().map_err(storage)?;
    }
    part.received = part.received.max(end);
    part.cursor = Some((scope, end.max(verified)));
    if end == spec.size_bytes {
        let digest = seal(path, spec)?;
        if part.sealed.as_ref().is_some_and(|old| *old != digest) {
            return Err(Error::Unconfirmed);
        }
        part.sealed = Some(digest);
    }
    Ok(())
}

struct Sources<'a> {
    root: PathBuf,
    key: String,
    entries: Vec<Original>,
    pending: &'a NextPendingStore,
    scope: &'a PendingScope,
}

impl<'a> Sources<'a> {
    /// Invoked in a blocking worker. Synchronize windows at session scope,
    /// never hold a directory-wide lock across disk writes or agent work.
    fn with<T>(
        dir: &Path,
        pending: &'a NextPendingStore,
        scope: &'a PendingScope,
        now_ms: u64,
        work: impl FnOnce(&mut Self, Option<&PendingSnapshot>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let root = dir.join(LABEL).join("v1");
        let key = scope.digest_hex()?;
        let lock = local_file::path_lock(&local_file::json_path(&root, &key));
        let _guard = lock.lock();
        let entries: Vec<Original> =
            local_file::read_json(&root, &key, MAX_MANIFEST, LABEL)?.unwrap_or_default();
        if entries.len() > MAX_ORIGINALS {
            return Err(Error::Unconfirmed);
        }
        for entry in &entries {
            let input = &entry.input;
            if !scope.matches_input(input)
                || input.validate(CAPS).is_err()
                || super::input::validate_quotes(&input.quotes).is_err()
                || input.attachments.len() != entry.parts.len()
                || input.attachments.iter().zip(&entry.parts).any(|(a, p)| {
                    p.received > a.size_bytes
                        || p.cursor.is_some_and(|(_, n)| n > p.received)
                        || (p.sealed.is_some() && p.received != a.size_bytes)
                })
            {
                return Err(Error::Unconfirmed);
            }
        }
        let snapshot = if entries.is_empty() {
            None
        } else {
            Some(pending.snapshot(scope)?)
        };
        let mut store = Self {
            root,
            key,
            entries,
            pending,
            scope,
        };
        if let Some(snap) = snapshot.as_ref() {
            for idx in (0..store.entries.len()).rev() {
                if now_ms.saturating_sub(store.entries[idx].recorded_at_ms) >= RETAIN_MS
                    && classify(&store.entries[idx], snap) != OriginalState::SubmittedUnknown
                {
                    store.remove(idx)?;
                }
            }
        }
        work(&mut store, snapshot.as_ref())
    }

    fn save(&self) -> Result<(), Error> {
        if self.entries.is_empty() {
            let path = local_file::json_path(&self.root, &self.key);
            local_file::reject_symlink_if_present(&path)?;
            return fs::remove_file(path).map_err(storage);
        }
        local_file::write_json(&self.root, &self.key, &self.entries, MAX_MANIFEST, LABEL)
    }

    fn remove(&mut self, idx: usize) -> Result<(), Error> {
        let entry = self.entries.remove(idx);
        for i in 0..entry.parts.len() {
            let path = part_path(&self.root, &self.key, &entry.input.input_id, i);
            if let Err(err) = fs::remove_file(path)
                && err.kind() != std::io::ErrorKind::NotFound
            {
                return Err(storage(err));
            }
        }
        self.save()
    }

    fn find(&self, id: &InputId) -> Option<usize> {
        self.entries
            .iter()
            .position(|entry| &entry.input.input_id == id)
    }

    fn reserve(
        &mut self,
        snapshot: Option<&PendingSnapshot>,
        input: &Submit,
        config: &Value,
        now: u64,
    ) -> Result<(usize, bool), Error> {
        if let Some(snap) = snapshot {
            if let Some(idx) = self.find(&input.input_id) {
                let current = &self.entries[idx];
                if current.input != *input || current.config != *config {
                    return Err(Error::InvalidRequest);
                }
                if classify(current, snap) != OriginalState::Unsubmitted {
                    return Err(Error::Unconfirmed);
                }
                return Ok((idx, false));
            }
            if self.entries.len() >= MAX_ORIGINALS
                || self.entries.iter().any(|e| {
                    !e.input.attachments.is_empty()
                        && classify(e, snap) == OriginalState::Unsubmitted
                })
            {
                return Err(Error::Busy);
            }
        } else if !self.entries.is_empty() {
            return Err(Error::Unconfirmed);
        }
        let entry = Original {
            input: input.clone(),
            config: config.clone(),
            recorded_at_ms: now,
            submitted: false,
            prepared: Vec::new(),
            parts: (0..input.attachments.len())
                .map(|_| Part::default())
                .collect(),
        };
        if self.entries.iter().map(Original::total).sum::<u64>() + entry.total()
            > lody_ports::SESSION_FILE_MAX_SIZE_BYTES
        {
            return Err(Error::Busy);
        }
        let idx = self.entries.len();
        self.entries.push(entry);
        self.save()?;
        Ok((idx, true))
    }

    fn begin(
        &mut self,
        snapshot: Option<&PendingSnapshot>,
        input: &Submit,
        config: &Value,
        now: u64,
        scope: ScopeId,
    ) -> Result<Value, Error> {
        if input.attachments.is_empty() {
            return Err(Error::InvalidRequest);
        }
        let (idx, _) = self.reserve(snapshot, input, config, now)?;
        for (i, spec) in input.attachments.iter().enumerate() {
            let part = &mut self.entries[idx].parts[i];
            part.cursor = None;
            if spec.size_bytes == 0 {
                let path = part_path(&self.root, &self.key, &input.input_id, i);
                open_part(&path, true)?.sync_data().map_err(storage)?;
                part.sealed = Some(seal(&path, spec)?);
            }
        }
        self.save()?;
        self.entries[idx].status(scope, false, false)
    }

    fn action(
        &mut self,
        action: Action,
        scope: ScopeId,
        snapshot: Option<&PendingSnapshot>,
        now: u64,
    ) -> Result<Value, Error> {
        let id = match &action {
            Action::List {} => {
                let items = match snapshot {
                    None => Vec::new(),
                    Some(snap) => self
                        .entries
                        .iter()
                        .rev()
                        .map(|e| {
                            json!({
                                "inputId":e.input.input_id, "recordedAtMs":e.recorded_at_ms,
                                "submitted": classify(e, snap) != OriginalState::Unsubmitted,
                                "ready":e.ready(),
                            })
                        })
                        .collect(),
                };
                return wire(json!({"items":items}));
            }
            Action::Chunk { input_id, .. }
            | Action::Cancel { input_id }
            | Action::Original { input_id }
            | Action::Status { input_id } => input_id,
        };
        let Some(idx) = self.find(id) else {
            return if matches!(action, Action::Cancel { .. }) {
                wire(false)
            } else {
                Err(Error::Stale)
            };
        };
        let snap = snapshot.ok_or(Error::Unconfirmed)?;
        let state = classify(&self.entries[idx], snap);
        match action {
            Action::Cancel { .. } => {
                if state != OriginalState::Unsubmitted {
                    return wire(false);
                }
                let current = &self.entries[idx];
                let id = &current.input.input_id.0;
                let digest = binding(&current.input, &current.config)?;
                // A delayed Begin or Submit with this ID must not recreate a
                // cancelled draft, even if the cancelling window disappears.
                let prior = self
                    .pending
                    .freeze_bound(self.scope, id, now, Some(digest))?;
                if prior.is_some_and(|r| r != Receipt::Rejected) {
                    return Err(Error::Unconfirmed);
                }
                self.pending
                    .settle(self.scope, id, Receipt::Rejected, now)?;
                self.remove(idx)?;
                wire(true)
            }
            Action::Chunk {
                index,
                offset,
                base64,
                input_id,
            } => {
                if state != OriginalState::Unsubmitted {
                    return Err(Error::Stale);
                }
                let entry = &mut self.entries[idx];
                let spec = entry
                    .input
                    .attachments
                    .get(index)
                    .ok_or(Error::InvalidRequest)?;
                let bytes = STANDARD.decode(base64).map_err(|_| Error::InvalidRequest)?;
                let path = part_path(&self.root, &self.key, &input_id, index);
                append(&path, spec, &mut entry.parts[index], scope, offset, &bytes)?;
                self.save()?;
                self.entries[idx].status(scope, false, false)
            }
            _ => self.entries[idx].status(
                scope,
                matches!(action, Action::Original { .. }),
                state != OriginalState::Unsubmitted,
            ),
        }
    }

    fn materialize(
        &self,
        idx: usize,
        media: &dyn SessionAttachmentPort,
    ) -> Result<Vec<Value>, Error> {
        let source = &self.entries[idx];
        if !source.ready() {
            return Err(Error::Busy);
        }
        let input = &source.input;
        let mut blocks = Vec::new();
        for (i, spec) in input.attachments.iter().enumerate() {
            let path = part_path(&self.root, &self.key, &input.input_id, i);
            if source.parts[i].sealed.as_deref() != Some(seal(&path, spec)?.as_str()) {
                return Err(Error::Unconfirmed);
            }
            let block = match spec.kind {
                AttachmentKind::Image => {
                    let stored = media
                        .prepare_local_image(&PrepareLocalImageRequest {
                            workspace_id: input.target.workspace_id.clone(),
                            session_id: input.target.session_id.clone(),
                            image_id: uuid::Uuid::new_v4().to_string(),
                            source: LocalImageSource::Path { path },
                            file_name: spec.file_name.clone(),
                            mime_type: spec.mime_type.clone(),
                        })
                        .map_err(port)?;
                    let mut block = json!(stored);
                    block["type"] = json!("image");
                    block
                }
                AttachmentKind::File => {
                    let stored = media
                        .prepare_attachment(&PrepareAttachmentRequest {
                            workspace_id: input.target.workspace_id.clone(),
                            session_id: input.target.session_id.clone(),
                            path,
                            kind: "file".to_string(),
                            file_name: spec.file_name.clone(),
                            mime_type: spec.mime_type.clone(),
                        })
                        .map_err(port)?;
                    json!(stored)
                }
            };
            blocks.push(block);
        }
        Ok(blocks)
    }

    fn materialize_cloud(
        &mut self,
        idx: usize,
        uploader: &dyn CloudAttachmentUploadPort,
    ) -> Result<Vec<Value>, Error> {
        if !self.entries[idx].ready() {
            return Err(Error::Busy);
        }
        let attachment_count = self.entries[idx].input.attachments.len();
        if self.entries[idx].prepared.len() > attachment_count {
            return Err(Error::Unconfirmed);
        }
        for i in self.entries[idx].prepared.len()..attachment_count {
            let (ws, sid, input_id, spec, sealed) = {
                let source = &self.entries[idx];
                (
                    source.input.target.workspace_id.clone(),
                    source.input.target.session_id.clone(),
                    source.input.input_id.clone(),
                    source.input.attachments[i].clone(),
                    source.parts[i].sealed.clone(),
                )
            };
            let path = part_path(&self.root, &self.key, &input_id, i);
            if sealed.as_deref() != Some(seal(&path, &spec)?.as_str()) {
                return Err(Error::Unconfirmed);
            }
            let fallback = match spec.kind {
                AttachmentKind::Image => "image",
                AttachmentKind::File => "file",
            };
            let link = TempUploadLink::create(&self.root, &path, &spec.file_name, fallback)?;
            let block = match spec.kind {
                AttachmentKind::Image => {
                    let uploaded = uploader
                        .upload_session_image(&ws, &sid, &link.path, Some(&spec.mime_type))
                        .map_err(port)?;
                    cloud_image_block(uploaded, &spec)
                }
                AttachmentKind::File => {
                    let uploaded = uploader
                        .upload_session_file(&ws, &sid, &link.path, Some(&spec.mime_type))
                        .map_err(port)?;
                    cloud_file_block(uploaded)
                }
            };
            drop(link);
            // Persist each uploaded block immediately while leaving `submitted = false`
            // so a partial failure retries only the remaining attachments.
            self.entries[idx].prepared.push(block);
            self.save()?;
        }
        Ok(self.entries[idx].prepared.clone())
    }

    fn freeze_cloud(
        &mut self,
        snapshot: Option<&PendingSnapshot>,
        input: &Submit,
        config: Value,
        uploader: &dyn CloudAttachmentUploadPort,
        now: u64,
    ) -> Result<Offer, Error> {
        if input.attachments.is_empty() || self.find(&input.input_id).is_none() {
            return Err(Error::InvalidRequest);
        }
        let (idx, _) = self.reserve(snapshot, input, &config, now)?;
        let blocks = self.materialize_cloud(idx, uploader)?;
        let digest = binding(input, &config)?;
        let reserved =
            self.pending
                .freeze_bound(self.scope, &input.input_id.0, now, Some(digest))?;
        if reserved.is_some() {
            return Err(Error::Unconfirmed);
        }
        self.entries[idx].submitted = true;
        self.save()?;
        Ok(Offer::New { config, blocks })
    }

    fn freeze(
        &mut self,
        snapshot: Option<&PendingSnapshot>,
        input: &Submit,
        config: Value,
        media: Option<&dyn SessionAttachmentPort>,
        now: u64,
    ) -> Result<Offer, Error> {
        if !input.attachments.is_empty() && self.find(&input.input_id).is_none() {
            return Err(Error::InvalidRequest);
        }
        let (idx, created) = self.reserve(snapshot, input, &config, now)?;
        let blocks = if input.attachments.is_empty() {
            Vec::new()
        } else {
            self.materialize(idx, media.ok_or(Error::Unsupported)?)?
        };
        // Reserve in `next-pending` first so the ID remains visible in `list` and
        // `dismiss` even if we crash before `self.save()` persists `submitted: true`.
        let digest = match binding(input, &config) {
            Ok(digest) => digest,
            Err(err) => {
                if created {
                    self.remove(idx)?;
                }
                return Err(err);
            }
        };
        let reserved =
            match self
                .pending
                .freeze_bound(self.scope, &input.input_id.0, now, Some(digest))
            {
                Ok(reserved) => reserved,
                Err(err) => {
                    if created {
                        // Only roll back a newly created text/quote original when `next-pending`
                        // provably did not record it. Never drop an existing attachment draft or
                        // an entry that may have been persisted before an I/O error.
                        if err == Error::Busy {
                            self.remove(idx)?;
                        } else if let Ok(fresh) = self.pending.snapshot(self.scope)
                            && classify(&self.entries[idx], &fresh) == OriginalState::Unsubmitted
                        {
                            self.remove(idx)?;
                        }
                    }
                    return Err(err);
                }
            };
        if reserved.is_some() {
            return Err(Error::Unconfirmed);
        }
        self.entries[idx].submitted = true;
        self.entries[idx].prepared = blocks.clone();
        self.save()?;
        Ok(Offer::New { config, blocks })
    }
}

pub(super) fn release(
    dir: &Path,
    pending: &NextPendingStore,
    scope: &PendingScope,
    id: &str,
    now: u64,
) -> Result<(), Error> {
    Sources::with(dir, pending, scope, now, |store, snapshot| {
        if let Some(index) = store.find(&InputId(id.into()))
            && let Some(snap) = snapshot
            && classify(&store.entries[index], snap) != OriginalState::Unsubmitted
        {
            store.remove(index)?;
        }
        Ok(())
    })
}

pub(super) fn expected_config(
    dir: &Path,
    pending: &NextPendingStore,
    scope: &PendingScope,
    id: &str,
    now: u64,
) -> Result<Option<Value>, Error> {
    Sources::with(dir, pending, scope, now, |store, snapshot| {
        let Some(snap) = snapshot else {
            return Ok(None);
        };
        store
            .entries
            .iter()
            .find(|e| e.input.input_id.0 == id && classify(e, snap) != OriginalState::Unsubmitted)
            .map(Original::expected_config)
            .transpose()
    })
}

impl Host {
    fn cloud_target_machine(&self, sid: &SessionId) -> Result<MachineId, Error> {
        let meta = self.session(sid)?;
        let machine = meta
            .get("machineId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|m| !m.is_empty() && !m.chars().any(char::is_control))
            .ok_or(Error::Unauthorized)?;
        Ok(MachineId(machine.to_owned()))
    }

    pub(super) async fn attachments_cloud(&self, mut data: Value) -> Result<Value, Error> {
        let object = data.as_object_mut().ok_or(Error::InvalidRequest)?;
        let sid: SessionId = parse(object.remove("sessionId").ok_or(Error::InvalidRequest)?)?;
        if lody_app::local_roost::archived(&self.session(&sid)?) {
            return Err(Error::Unauthorized);
        }
        let machine = self.cloud_target_machine(&sid)?;
        let clock = self.server.ports.clock.clone();
        let pending = self.server.next_pending.clone();
        let scope = self.pending_scope_for(&sid, &machine)?;
        let window = self.scope;
        let dir = self.server.data_dir.clone();
        let result = if object.get("action").and_then(Value::as_str) == Some("begin") {
            object.remove("action");
            if object
                .insert(
                    "target".to_owned(),
                    json!({
                        "workspaceId": self.owner.ws,
                        "sessionId": sid,
                        "machineId": machine,
                    }),
                )
                .is_some()
            {
                return Err(Error::InvalidRequest);
            }
            let input: Submit = parse(data)?;
            input.validate(CAPS)?;
            if input.create_session.is_some() {
                return Err(Error::Unsupported);
            }
            self.validate_input(&input)?;
            if self
                .lookup_for_target(&sid, Some(&machine), &input.input_id.0, None)
                .await?
                == Receipt::Accepted
            {
                return Err(Error::Unconfirmed);
            }
            tokio::task::spawn_blocking(move || {
                let config = json!({});
                if pending
                    .binding(&scope, &input.input_id.0, &binding(&input, &config)?)?
                    .is_some()
                {
                    return Err(Error::Unconfirmed);
                }
                let now = clock.now_epoch_ms().as_u64();
                Sources::with(&dir, &pending, &scope, now, |store, snapshot| {
                    store.begin(snapshot, &input, &config, now, window)
                })
            })
            .await
        } else {
            let action: Action = parse(data)?;
            tokio::task::spawn_blocking(move || {
                let now = clock.now_epoch_ms().as_u64();
                Sources::with(&dir, &pending, &scope, now, |store, snapshot| {
                    store.action(action, window, snapshot, now)
                })
            })
            .await
        }
        .map_err(|_| Error::Unconfirmed)??;
        self.verify().await?;
        self.session(&sid)?;
        Ok(result)
    }

    pub(super) async fn materialize_cloud_offer(&self, input: &Submit) -> Result<Offer, Error> {
        let uploader = self
            .server
            .cloud_attachments
            .as_ref()
            .cloned()
            .ok_or(Error::Unsupported)?;
        let expected_machine = self.cloud_target_machine(&input.target.session_id)?;
        if input.target.machine_id != expected_machine {
            return Err(Error::Unauthorized);
        }
        let scope = self.pending_scope_for(&input.target.session_id, &expected_machine)?;
        let input = input.clone();
        let clock = self.server.ports.clock.clone();
        let pending = self.server.next_pending.clone();
        let dir = self.server.data_dir.clone();
        tokio::task::spawn_blocking(move || {
            let config = json!({});
            let existing =
                pending.binding(&scope, &input.input_id.0, &binding(&input, &config)?)?;
            if let Some(receipt) = existing {
                return if receipt == Receipt::Rejected {
                    Ok(Offer::Known(Receipt::Rejected))
                } else {
                    Err(Error::Unconfirmed)
                };
            }
            let now = clock.now_epoch_ms().as_u64();
            Sources::with(&dir, &pending, &scope, now, |store, snapshot| {
                store.freeze_cloud(snapshot, &input, config, uploader.as_ref(), now)
            })
        })
        .await
        .map_err(|_| Error::Unconfirmed)?
    }

    pub(super) async fn attachments(&self, mut data: Value) -> Result<Value, Error> {
        let object = data.as_object_mut().ok_or(Error::InvalidRequest)?;
        let sid: SessionId = parse(object.remove("sessionId").ok_or(Error::InvalidRequest)?)?;
        if lody_app::local_roost::archived(&self.session(&sid)?) {
            return Err(Error::Unauthorized);
        }
        let clock = self.server.ports.clock.clone();
        let pending = self.server.next_pending.clone();
        let scope = self.pending_scope(&sid)?;
        let window = self.scope;
        let dir = self.server.data_dir.clone();
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let owner = self.owner.clone();
        let caller = self.caller();
        let session = sid.clone();
        let result = if object.get("action").and_then(Value::as_str) == Some("begin") {
            object.remove("action");
            if object
                .insert("target".to_owned(), json!(self.target(sid.clone())))
                .is_some()
            {
                return Err(Error::InvalidRequest);
            }
            let input: Submit = parse(data)?;
            input.validate(CAPS)?;
            self.validate_input(&input)?;
            let _permit = runtime.local_roost_submission(&self.owner.ws, &sid).await;
            if self.prior(&sid, &input.input_id.0, None).await?.is_some() {
                return Err(Error::Unconfirmed);
            }
            let worker = runtime.clone();
            tokio::task::spawn_blocking(move || {
                let config = worker
                    .local_roost_input_config(&caller, &owner.machine, &owner.ws, &session, true)
                    .map_err(port)?;
                if pending
                    .binding(&scope, &input.input_id.0, &binding(&input, &config)?)?
                    .is_some()
                {
                    return Err(Error::Unconfirmed);
                }
                let now = clock.now_epoch_ms().as_u64();
                Sources::with(&dir, &pending, &scope, now, |store, snapshot| {
                    store.begin(snapshot, &input, &config, now, window)
                })
            })
            .await
        } else {
            let action: Action = parse(data)?;
            tokio::task::spawn_blocking(move || {
                let writing = matches!(action, Action::Chunk { .. });
                runtime
                    .local_roost_input_config(&caller, &owner.machine, &owner.ws, &session, writing)
                    .map_err(port)?;
                let now = clock.now_epoch_ms().as_u64();
                Sources::with(&dir, &pending, &scope, now, |store, snapshot| {
                    store.action(action, window, snapshot, now)
                })
            })
            .await
        }
        .map_err(|_| Error::Unconfirmed)??;
        self.verify().await?;
        self.session(&sid)?;
        Ok(result)
    }

    pub(super) async fn frozen_offer(
        &self,
        runtime: &std::sync::Arc<lody_runtime::DaemonRuntime>,
        input: &Submit,
        prior: Option<Receipt>,
    ) -> Result<Offer, Error> {
        let owner = self.owner.clone();
        let caller = self.caller();
        let runtime = runtime.clone();
        let input = input.clone();
        let clock = self.server.ports.clock.clone();
        let pending = self.server.next_pending.clone();
        let scope = self.pending_scope(&input.target.session_id)?;
        let dir = self.server.data_dir.clone();
        tokio::task::spawn_blocking(move || {
            let config = runtime
                .local_roost_input_config(
                    &caller,
                    &owner.machine,
                    &owner.ws,
                    &input.target.session_id,
                    !input.attachments.is_empty(),
                )
                .map_err(port)?;
            let existing =
                pending.binding(&scope, &input.input_id.0, &binding(&input, &config)?)?;
            if prior.is_some() || existing.is_some() {
                return match (existing, prior) {
                    (Some(_), Some(Receipt::Accepted)) => Ok(Offer::Known(Receipt::Accepted)),
                    (Some(Receipt::Rejected), None) => Ok(Offer::Known(Receipt::Rejected)),
                    _ => Err(Error::Unconfirmed),
                };
            }
            let media = runtime.session_attachments();
            let now = clock.now_epoch_ms().as_u64();
            Sources::with(&dir, &pending, &scope, now, |store, snapshot| {
                store.freeze(snapshot, &input, config, media.as_deref(), now)
            })
        })
        .await
        .map_err(|_| Error::Unconfirmed)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app_protocol::next::{MachineId, SendMode, Target, WorkspaceId};
    use lody_ports::UserId;

    fn fixture() -> (PendingScope, Submit) {
        let target = Target {
            workspace_id: WorkspaceId("lw_input".into()),
            session_id: SessionId("session".into()),
            machine_id: MachineId("machine".into()),
        };
        let scope = PendingScope::new(
            UserId("local:owner".into()),
            target.workspace_id.clone(),
            target.machine_id.clone(),
            target.session_id.clone(),
        )
        .unwrap();
        let input = Submit {
            target,
            input_id: InputId(uuid::Uuid::from_u128(7).to_string()),
            text: String::new(),
            quotes: Vec::new(),
            run_config: None,
            create_session: None,
            mode: SendMode::Queue {},
            attachments: vec![Attachment {
                kind: AttachmentKind::File,
                file_name: "peer.txt".into(),
                mime_type: "text/plain".into(),
                size_bytes: 6,
            }],
        };
        (scope, input)
    }

    #[test]
    fn next_media_restart_requires_the_original_prefix_and_keeps_later_text_out()
    -> Result<(), Error> {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (scope, input) = fixture();
        let config = json!({"modelId":"chosen"});
        let pending = NextPendingStore::new(dir);
        let chunk = |offset: u64, bytes: &[u8]| Action::Chunk {
            input_id: input.input_id.clone(),
            index: 0,
            offset,
            base64: STANDARD.encode(bytes),
        };
        let status = Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            store.begin(snapshot, &input, &config, 10, ScopeId(2))
        })?;
        assert_eq!(status["ready"], false);
        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            store.action(chunk(0, b"abc"), ScopeId(2), snapshot, 10)
        })?;
        let mut later = input.clone();
        later.attachments.clear();
        later.text = "later".into();
        later.input_id = InputId(uuid::Uuid::from_u128(8).to_string());
        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            assert!(matches!(
                store.freeze(snapshot, &later, config.clone(), None, 10),
                Err(Error::Busy)
            ));
            Ok(())
        })?;
        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            assert_eq!(
                store.reserve(snapshot, &input, &json!({"modelId":"other"}), 10),
                Err(Error::InvalidRequest)
            );
            Ok(())
        })?;
        let pending = NextPendingStore::new(dir);
        let id = input.input_id.clone();
        let run = |action| {
            Sources::with(dir, &pending, &scope, 20, |store, snapshot| {
                store.action(action, ScopeId(3), snapshot, 20)
            })
        };
        let result = run(Action::Original {
            input_id: id.clone(),
        })?;
        assert_eq!(result["received"], json!([3]));
        assert_eq!(result["verified"], json!([0]));
        assert_eq!(result["submitted"], false);
        assert_eq!(run(chunk(3, b"def")), Err(Error::Stale));
        assert_eq!(run(chunk(0, b"xyz")), Err(Error::InvalidRequest));
        assert_eq!(run(chunk(0, b"abc"))?["verified"], json!([3]));
        let result = run(chunk(3, b"def"))?;
        assert_eq!(result["ready"], true);
        assert_eq!(run(chunk(3, b"XYZ")), Err(Error::InvalidRequest));
        let public = run(Action::Original {
            input_id: id.clone(),
        })?;
        assert_eq!(public["attachments"], json!(input.attachments));
        assert!(public.get("config").is_none());
        assert!(public.get("parts").is_none());
        Sources::with(dir, &pending, &scope, 20, |store, _| {
            let path = part_path(&store.root, &store.key, &id, 0);
            assert_eq!(std::fs::read(&path).unwrap(), b"abcdef");
            std::fs::write(&path, b"abcXXX").unwrap();
            let sealed = store.entries[0].parts[0].sealed.as_deref().unwrap();
            assert_ne!(sealed, seal(&path, &input.attachments[0])?);
            Ok(())
        })?;
        Sources::with(dir, &pending, &scope, 10 + RETAIN_MS, |store, _| {
            assert!(store.entries.is_empty());
            assert!(!part_path(&store.root, &store.key, &id, 0).exists());
            Ok(())
        })
    }

    #[test]
    fn next_media_frozen_input_reopens_without_replaying_or_retargeting() -> Result<(), Error> {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (scope, mut input) = fixture();
        let config =
            json!({"agentConfigId":"agent","modelId":"alpha","configOptionValues":{"q":true}});
        let pending = NextPendingStore::new(dir);
        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            store.begin(snapshot, &input, &config, 10, ScopeId(1))
        })?;
        let cancelled = Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            store.action(
                Action::Cancel {
                    input_id: input.input_id.clone(),
                },
                ScopeId(1),
                snapshot,
                10,
            )
        })?;
        assert_eq!(cancelled, true);
        assert_eq!(
            pending.binding(&scope, &input.input_id.0, &binding(&input, &config)?)?,
            Some(Receipt::Rejected)
        );
        input.input_id = InputId(uuid::Uuid::from_u128(9).to_string());
        input.text = "keep this original".into();
        input.attachments.clear();
        Sources::with(dir, &pending, &scope, 20, |store, snapshot| {
            let offer = store.freeze(snapshot, &input, config.clone(), None, 20)?;
            assert!(matches!(offer, Offer::New { .. }));
            Ok(())
        })?;
        let pending = NextPendingStore::new(dir);
        let id = &input.input_id.0;
        assert_eq!(
            pending.binding(&scope, id, &binding(&input, &config)?)?,
            Some(Receipt::Unknown)
        );
        let mut changed = input.clone();
        changed.mode = SendMode::InterruptAndSend {
            expected_turn_id: lody_ports::TurnId("old".into()),
        };
        assert_eq!(
            pending.binding(&scope, id, &binding(&changed, &config)?),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            pending.binding(&scope, id, &binding(&input, &json!({"modelId":"beta"}))?),
            Err(Error::InvalidRequest)
        );
        let original = Sources::with(dir, &pending, &scope, 30, |store, snapshot| {
            store.action(
                Action::Original {
                    input_id: input.input_id.clone(),
                },
                ScopeId(9),
                snapshot,
                30,
            )
        })?;
        assert_eq!(original["text"], input.text);
        assert_eq!(original["submitted"], true);
        Sources::with(dir, &pending, &scope, 30, |store, snapshot| {
            assert!(matches!(
                store.freeze(snapshot, &input, config.clone(), None, 30),
                Err(Error::Unconfirmed)
            ));
            Ok(())
        })?;
        pending.settle(&scope, id, Receipt::Accepted, 40)?;
        release(dir, &pending, &scope, id, 40)?;
        Sources::with(dir, &pending, &scope, 50, |store, _| {
            assert!(store.entries.is_empty());
            assert_eq!(
                pending.binding(&scope, id, &binding(&input, &config)?)?,
                Some(Receipt::Accepted)
            );
            Ok(())
        })
    }

    #[test]
    fn quote_only_expected_config_and_binding_detect_quote_changes() -> Result<(), Error> {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (scope, mut input) = fixture();
        input.input_id = InputId(uuid::Uuid::from_u128(11).to_string());
        input.attachments.clear();
        input.text = String::new();
        input.quotes = vec![lody_app_protocol::next::Quote {
            id: "msg-9".into(),
            text: "quoted snapshot".into(),
        }];
        let config = json!({"modelId":"alpha"});
        let pending = NextPendingStore::new(dir);

        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            let offer = store.freeze(snapshot, &input, config.clone(), None, 10)?;
            assert!(matches!(offer, Offer::New { .. }));
            let expected = store.entries[0].expected_config()?;
            let composed = super::super::input::compose_input(&input.text, &input.quotes)?;
            assert_eq!(expected["prompt"], json!(composed.prompt));
            assert_eq!(
                expected["inputBlocks"],
                json!([composed.text_block.expect("quote text block")])
            );
            assert_eq!(
                expected["inputBlocks"][0]["spans"][0]["target"],
                json!("msg-9")
            );
            Ok(())
        })?;

        let mut altered = input.clone();
        altered.quotes[0].text = "tampered snapshot".into();
        assert_eq!(
            pending.binding(&scope, &input.input_id.0, &binding(&altered, &config)?),
            Err(Error::InvalidRequest)
        );
        Ok(())
    }

    #[test]
    fn retention_preserves_unconfirmed_and_crash_window_entries_without_deadlock()
    -> Result<(), Error> {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (scope, mut submitted_input) = fixture();
        submitted_input.input_id = InputId(uuid::Uuid::from_u128(21).to_string());
        submitted_input.attachments.clear();
        submitted_input.text = "unconfirmed".into();
        let config = json!({"modelId":"alpha"});
        let pending = NextPendingStore::new(dir);

        // Submitted but unconfirmed original survives past RETAIN_MS until explicitly released.
        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            store.freeze(snapshot, &submitted_input, config.clone(), None, 10)?;
            Ok(())
        })?;
        Sources::with(
            dir,
            &pending,
            &scope,
            10 + RETAIN_MS * 2,
            |store, snapshot| {
                assert_eq!(store.entries.len(), 1);
                assert_eq!(
                    classify(&store.entries[0], snapshot.expect("snapshot")),
                    OriginalState::SubmittedUnknown
                );
                Ok(())
            },
        )?;
        pending.settle(
            &scope,
            &submitted_input.input_id.0,
            Receipt::SavedInOrder,
            20,
        )?;
        Sources::with(dir, &pending, &scope, 10 + RETAIN_MS, |store, _| {
            assert!(store.entries.is_empty());
            Ok(())
        })?;

        // A dismissed entry cleans up on expiry even if `release` was skipped on crash.
        let dismissed_id = uuid::Uuid::from_u128(24).to_string();
        let mut dismissed_input = fixture().1;
        dismissed_input.input_id = InputId(dismissed_id.clone());
        dismissed_input.attachments.clear();
        dismissed_input.text = "dismissed".into();
        Sources::with(dir, &pending, &scope, 30, |store, snapshot| {
            store.freeze(snapshot, &dismissed_input, config.clone(), None, 30)?;
            Ok(())
        })?;
        assert_eq!(
            pending.dismiss_at(&scope, &dismissed_id, 40)?,
            super::super::pending::DismissOutcome::Removed
        );
        Sources::with(dir, &pending, &scope, 30 + RETAIN_MS, |store, _| {
            assert!(store.entries.is_empty());
            Ok(())
        })?;

        // Simulate crash between `pending.freeze_bound` and `self.save()` for an attachment entry.
        let (_, mut crash_input) = fixture();
        crash_input.input_id = InputId(uuid::Uuid::from_u128(22).to_string());
        let id = crash_input.input_id.clone();
        Sources::with(dir, &pending, &scope, 100, |store, snapshot| {
            store.begin(snapshot, &crash_input, &config, 100, ScopeId(1))
        })?;
        Sources::with(dir, &pending, &scope, 100, |store, snapshot| {
            store.action(
                Action::Chunk {
                    input_id: id.clone(),
                    index: 0,
                    offset: 0,
                    base64: STANDARD.encode(b"abcdef"),
                },
                ScopeId(1),
                snapshot,
                100,
            )
        })?;
        let digest = binding(&crash_input, &config)?;
        assert_eq!(
            pending.freeze_bound(&scope, &id.0, 100, Some(digest))?,
            None
        );
        // Crash-window entry survives expiry, cannot be cancelled or mutated, and fails closed
        // on expected_config (missing `prepared`).
        let orig = Sources::with(
            dir,
            &pending,
            &scope,
            100 + RETAIN_MS * 2,
            |store, snapshot| {
                assert_eq!(store.entries.len(), 1);
                assert_eq!(
                    classify(&store.entries[0], snapshot.expect("snapshot")),
                    OriginalState::SubmittedUnknown
                );
                store.action(
                    Action::Original {
                        input_id: id.clone(),
                    },
                    ScopeId(2),
                    snapshot,
                    100 + RETAIN_MS * 2,
                )
            },
        )?;
        assert_eq!(orig["submitted"], true);
        let cancelled = Sources::with(
            dir,
            &pending,
            &scope,
            100 + RETAIN_MS * 2,
            |store, snapshot| {
                store.action(
                    Action::Cancel {
                        input_id: id.clone(),
                    },
                    ScopeId(2),
                    snapshot,
                    100 + RETAIN_MS * 2,
                )
            },
        )?;
        assert_eq!(cancelled, json!(false));
        Sources::with(
            dir,
            &pending,
            &scope,
            100 + RETAIN_MS * 2,
            |store, snapshot| {
                assert_eq!(
                    store.action(
                        Action::Chunk {
                            input_id: id.clone(),
                            index: 0,
                            offset: 0,
                            base64: STANDARD.encode(b"abcdef"),
                        },
                        ScopeId(2),
                        snapshot,
                        100 + RETAIN_MS * 2,
                    ),
                    Err(Error::Stale)
                );
                Ok(())
            },
        )?;
        // A distinct new draft is not permanently blocked by the crash-window entry.
        Sources::with(
            dir,
            &pending,
            &scope,
            100 + RETAIN_MS * 2,
            |store, snapshot| {
                crash_input.input_id = InputId(uuid::Uuid::from_u128(23).to_string());
                let (new_idx, created) = store.reserve(snapshot, &crash_input, &config, 120)?;
                assert!(created);
                assert_eq!(new_idx, 1);
                Ok(())
            },
        )?;
        assert_eq!(
            expected_config(dir, &pending, &scope, &id.0, 120),
            Err(Error::Unconfirmed)
        );
        // Explicit release clears the crash-window entry even though `submitted` stayed false.
        release(dir, &pending, &scope, &id.0, 200)?;
        Sources::with(dir, &pending, &scope, 200, |store, _| {
            assert_eq!(store.entries.len(), 1);
            assert_eq!(
                store.entries[0].input.input_id.0,
                uuid::Uuid::from_u128(23).to_string()
            );
            Ok(())
        })
    }

    #[test]
    fn text_freeze_failure_rolls_back_without_blocking_new_sends_or_dropping_attachments()
    -> Result<(), Error> {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (scope, mut text_input) = fixture();
        text_input.attachments.clear();
        text_input.text = "blocked send".into();
        let config = json!({"modelId":"alpha"});
        let pending = NextPendingStore::new(dir);

        // Fill the pending ledger to hit `Error::Busy` on `freeze_bound`.
        let mut first_id = None;
        for n in 100u128..700 {
            let id = uuid::Uuid::from_u128(n).to_string();
            match pending.freeze_bound(&scope, &id, 10, None) {
                Ok(None) => {
                    first_id.get_or_insert(id);
                }
                Err(Error::Busy) => break,
                other => panic!("unexpected freeze_bound result: {other:?}"),
            }
        }
        let first_id = first_id.expect("at least one pending entry");

        text_input.input_id = InputId(uuid::Uuid::from_u128(900).to_string());
        Sources::with(dir, &pending, &scope, 20, |store, snapshot| {
            assert!(matches!(
                store.freeze(snapshot, &text_input, config.clone(), None, 20),
                Err(Error::Busy)
            ));
            assert!(store.entries.is_empty());
            assert!(!local_file::json_path(&store.root, &store.key).exists());
            Ok(())
        })?;

        // Free one slot; a new text send succeeds without being blocked by the failed one.
        assert_eq!(
            pending.dismiss_at(&scope, &first_id, 30)?,
            super::super::pending::DismissOutcome::Removed
        );
        text_input.input_id = InputId(uuid::Uuid::from_u128(901).to_string());
        Sources::with(dir, &pending, &scope, 40, |store, snapshot| {
            let offer = store.freeze(snapshot, &text_input, config.clone(), None, 40)?;
            assert!(matches!(offer, Offer::New { .. }));
            Ok(())
        })?;

        // Existing attachment draft (`created == false`) must remain intact on freeze failure.
        let (_, mut att_input) = fixture();
        att_input.input_id = InputId(uuid::Uuid::from_u128(902).to_string());
        let att_id = att_input.input_id.clone();
        Sources::with(dir, &pending, &scope, 50, |store, snapshot| {
            store.begin(snapshot, &att_input, &config, 50, ScopeId(1))
        })?;
        Sources::with(dir, &pending, &scope, 50, |store, snapshot| {
            store.action(
                Action::Chunk {
                    input_id: att_id.clone(),
                    index: 0,
                    offset: 0,
                    base64: STANDARD.encode(b"abcdef"),
                },
                ScopeId(1),
                snapshot,
                50,
            )
        })?;
        Sources::with(dir, &pending, &scope, 50, |store, snapshot| {
            let part = part_path(&store.root, &store.key, &att_id, 0);
            assert!(matches!(
                store.freeze(snapshot, &att_input, config.clone(), None, 50),
                Err(Error::Unsupported)
            ));
            assert!(store.find(&att_id).is_some());
            assert_eq!(std::fs::read(part).unwrap(), b"abcdef");
            Ok(())
        })?;

        // When `next-pending` is unreadable during freeze_bound failure, fail closed and keep
        // the newly written original rather than deleting uncertain evidence.
        let bad_dir = tempfile::tempdir().unwrap();
        let bad_pending = NextPendingStore::new(bad_dir.path());
        let bad_path = bad_dir
            .path()
            .join("next-pending")
            .join("v1")
            .join(format!("{}.json", scope.digest_hex()?));
        std::fs::create_dir_all(&bad_path).unwrap();
        text_input.input_id = InputId(uuid::Uuid::from_u128(903).to_string());
        Sources::with(
            bad_dir.path(),
            &bad_pending,
            &scope,
            60,
            |store, snapshot| {
                assert!(matches!(
                    store.freeze(snapshot, &text_input, config.clone(), None, 60),
                    Err(Error::Unconfirmed)
                ));
                assert_eq!(store.entries.len(), 1);
                Ok(())
            },
        )
    }

    #[test]
    fn crashed_unsubmitted_text_original_allows_new_id_but_keeps_entry_cap_and_binding()
    -> Result<(), Error> {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let (scope, mut orphan) = fixture();
        orphan.attachments.clear();
        orphan.text = "orphaned text".into();
        orphan.quotes = vec![lody_app_protocol::next::Quote {
            id: "q-1".into(),
            text: "quoted context".into(),
        }];
        let orphan_id = InputId(uuid::Uuid::from_u128(950).to_string());
        orphan.input_id = orphan_id.clone();
        let config = json!({"modelId":"alpha"});

        // Simulate hard crash after `reserve` wrote `submitted: false` without `freeze_bound`.
        let pending = NextPendingStore::new(dir);
        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            let (idx, created) = store.reserve(snapshot, &orphan, &config, 10)?;
            assert_eq!((idx, created), (0, true));
            Ok(())
        })?;
        drop(pending);

        // Reopen store to simulate process restart: orphan remains, new ID succeeds,
        // and same-ID mismatches are rejected.
        let pending = NextPendingStore::new(dir);
        let mut next_input = orphan.clone();
        next_input.input_id = InputId(uuid::Uuid::from_u128(951).to_string());
        next_input.text = "fresh message".into();
        next_input.quotes.clear();
        Sources::with(dir, &pending, &scope, 20, |store, snapshot| {
            assert_eq!(
                classify(&store.entries[0], snapshot.expect("snapshot")),
                OriginalState::Unsubmitted
            );
            let offer = store.freeze(snapshot, &next_input, config.clone(), None, 20)?;
            assert!(matches!(offer, Offer::New { .. }));
            assert!(store.find(&orphan_id).is_some());
            Ok(())
        })?;
        let mut altered_text = orphan.clone();
        altered_text.text = "tampered".into();
        Sources::with(dir, &pending, &scope, 20, |store, snapshot| {
            assert!(matches!(
                store.freeze(snapshot, &altered_text, config.clone(), None, 20),
                Err(Error::InvalidRequest)
            ));
            Ok(())
        })?;
        Sources::with(dir, &pending, &scope, 20, |store, snapshot| {
            assert!(matches!(
                store.freeze(snapshot, &orphan, json!({"modelId":"beta"}), None, 20),
                Err(Error::InvalidRequest)
            ));
            Ok(())
        })?;

        // Fill `next-pending` to trigger `Err(Busy)` on the existing orphan (`created == false`)
        // and verify rollback never deletes a pre-existing original.
        for n in 2000u128..2600 {
            match pending.freeze_bound(&scope, &uuid::Uuid::from_u128(n).to_string(), 25, None) {
                Ok(None) => {}
                Err(Error::Busy) => break,
                other => panic!("unexpected freeze_bound result: {other:?}"),
            }
        }
        Sources::with(dir, &pending, &scope, 30, |store, snapshot| {
            assert!(matches!(
                store.freeze(snapshot, &orphan, config.clone(), None, 30),
                Err(Error::Busy)
            ));
            assert!(store.find(&orphan_id).is_some());
            assert!(store.find(&next_input.input_id).is_some());
            Ok(())
        })?;

        // Verify the 64-entry hard cap still rejects additional unsubmitted text entries.
        let mut filler = next_input.clone();
        for n in 1000u128..1062 {
            filler.input_id = InputId(uuid::Uuid::from_u128(n).to_string());
            Sources::with(dir, &pending, &scope, 30, |store, snapshot| {
                let (_, created) = store.reserve(snapshot, &filler, &config, 30)?;
                assert!(created);
                Ok(())
            })?;
        }
        Sources::with(dir, &pending, &scope, 30, |store, snapshot| {
            assert_eq!(store.entries.len(), MAX_ORIGINALS);
            filler.input_id = InputId(uuid::Uuid::from_u128(1062).to_string());
            assert_eq!(
                store.reserve(snapshot, &filler, &config, 30),
                Err(Error::Busy)
            );
            Ok(())
        })
    }

    #[test]
    fn cloud_materialize_caches_partial_uploads_and_emits_strict_blocks() -> Result<(), Error> {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        struct FakeUploader {
            image_calls: AtomicUsize,
            file_calls: AtomicUsize,
            fail_file_once: AtomicBool,
            seen_names: parking_lot::Mutex<Vec<String>>,
        }

        impl CloudAttachmentUploadPort for FakeUploader {
            fn upload_session_image(
                &self,
                _ws: &WorkspaceId,
                _sid: &SessionId,
                file_path: &Path,
                mime_hint: Option<&str>,
            ) -> lody_ports::PortResult<UploadedSessionImage> {
                self.image_calls.fetch_add(1, Ordering::SeqCst);
                let name = file_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_owned();
                self.seen_names.lock().push(name.clone());
                Ok(UploadedSessionImage {
                    image_id: "img-1".into(),
                    local_image_id: None,
                    transport: Some("r2".into()),
                    machine_id: None,
                    storage_id: Some("internal-storage-id".into()),
                    url: Some("https://internal.example/img".into()),
                    download_url: Some("https://internal.example/dl".into()),
                    mime_type: mime_hint.unwrap_or("image/png").into(),
                    file_name: Some(name),
                    size_bytes: 67,
                    width: Some(1),
                    height: Some(1),
                    storage_session_id: Some("session".into()),
                    uploaded_at: Some(123),
                })
            }

            fn upload_session_file(
                &self,
                _ws: &WorkspaceId,
                _sid: &SessionId,
                file_path: &Path,
                mime_hint: Option<&str>,
            ) -> lody_ports::PortResult<UploadedSessionFile> {
                self.file_calls.fetch_add(1, Ordering::SeqCst);
                let name = file_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_owned();
                self.seen_names.lock().push(name.clone());
                if self.fail_file_once.swap(false, Ordering::SeqCst) {
                    return Err(lody_ports::PortError::new(
                        lody_ports::PortErrorKind::Unavailable,
                        "transient upload failure",
                    ));
                }
                Ok(UploadedSessionFile {
                    block_type: "file".into(),
                    file_id: "file-1".into(),
                    file_name: name,
                    mime_type: mime_hint.unwrap_or("text/plain").into(),
                    size_bytes: 6,
                    sha256: "abc".into(),
                    text_preview: true,
                    storage_id: Some("internal-file-storage".into()),
                    download_url: Some("https://internal.example/file".into()),
                    transport: None,
                    storage_session_id: Some("session".into()),
                    uploaded_at: 456,
                })
            }
        }

        // Valid 1x1 PNG (67 bytes).
        let png: Vec<u8> = STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
            .unwrap();
        let file_bytes = b"hello!".to_vec();

        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let target = Target {
            workspace_id: WorkspaceId("jx7plaincloud".into()),
            session_id: SessionId("session".into()),
            machine_id: MachineId("m_remote_a".into()),
        };
        let scope = PendingScope::new(
            UserId("user_1".into()),
            target.workspace_id.clone(),
            target.machine_id.clone(),
            target.session_id.clone(),
        )?;
        let input = Submit {
            target,
            input_id: InputId(uuid::Uuid::from_u128(99).to_string()),
            text: String::new(),
            quotes: Vec::new(),
            run_config: None,
            create_session: None,
            mode: SendMode::Send {},
            attachments: vec![
                Attachment {
                    kind: AttachmentKind::Image,
                    file_name: "pixel.png".into(),
                    mime_type: "image/png".into(),
                    size_bytes: png.len() as u64,
                },
                Attachment {
                    kind: AttachmentKind::File,
                    file_name: "note.txt".into(),
                    mime_type: "text/plain".into(),
                    size_bytes: file_bytes.len() as u64,
                },
            ],
        };
        let config = json!({});
        let pending = NextPendingStore::new(dir);
        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            store.begin(snapshot, &input, &config, 10, ScopeId(1))
        })?;
        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            store.action(
                Action::Chunk {
                    input_id: input.input_id.clone(),
                    index: 0,
                    offset: 0,
                    base64: STANDARD.encode(&png),
                },
                ScopeId(1),
                snapshot,
                10,
            )
        })?;
        Sources::with(dir, &pending, &scope, 10, |store, snapshot| {
            store.action(
                Action::Chunk {
                    input_id: input.input_id.clone(),
                    index: 1,
                    offset: 0,
                    base64: STANDARD.encode(&file_bytes),
                },
                ScopeId(1),
                snapshot,
                10,
            )
        })?;

        let uploader = FakeUploader {
            image_calls: AtomicUsize::new(0),
            file_calls: AtomicUsize::new(0),
            fail_file_once: AtomicBool::new(true),
            seen_names: parking_lot::Mutex::new(Vec::new()),
        };

        // First attempt uploads image, fails on file -> remains unsubmitted and unfrozen.
        let first = Sources::with(dir, &pending, &scope, 11, |store, snapshot| {
            store.freeze_cloud(snapshot, &input, config.clone(), &uploader, 11)
        });
        assert!(matches!(first, Err(Error::Busy)));
        assert_eq!(uploader.image_calls.load(Ordering::SeqCst), 1);
        assert_eq!(uploader.file_calls.load(Ordering::SeqCst), 1);
        assert!(
            pending
                .binding(&scope, &input.input_id.0, &binding(&input, &config)?)?
                .is_none()
        );

        // Retry skips the already-uploaded image and only retries the file.
        let offer = Sources::with(dir, &pending, &scope, 12, |store, snapshot| {
            store.freeze_cloud(snapshot, &input, config.clone(), &uploader, 12)
        })?;
        assert_eq!(uploader.image_calls.load(Ordering::SeqCst), 1);
        assert_eq!(uploader.file_calls.load(Ordering::SeqCst), 2);
        let seen = uploader.seen_names.lock().clone();
        assert_eq!(seen, vec!["pixel.png", "note.txt", "note.txt"]);

        let Offer::New { blocks, .. } = offer else {
            panic!("expected Offer::New");
        };
        assert_eq!(blocks.len(), 2);
        let img = blocks[0].as_object().unwrap();
        assert_eq!(img["type"], json!("image"));
        assert!(!img.contains_key("storageId"));
        assert!(!img.contains_key("url"));
        assert!(!img.contains_key("downloadUrl"));
        assert!(!img.contains_key("uploadedAt"));

        let file = blocks[1].as_object().unwrap();
        assert_eq!(file["type"], json!("file"));
        assert_eq!(file["transport"], json!("r2"));
        assert!(!file.contains_key("storageId"));
        assert!(!file.contains_key("downloadUrl"));

        // Entry is now frozen in next-pending.
        assert!(
            pending
                .binding(&scope, &input.input_id.0, &binding(&input, &config)?)?
                .is_some()
        );
        Ok(())
    }
}
