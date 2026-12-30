//! Temporary originals live only in the verified local plaintext profile.
//! Sealed bytes are promoted to the existing session stores on explicit Submit.
//! Reopening this store never offers an input to the runner.
use super::{
    CAPS, Host, local_file, parse,
    pending::{NextPendingStore, PendingScope},
    port, wire,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_app::ApplicationService as _;
use lody_app_protocol::next::{
    Attachment, AttachmentKind, Error, InputId, Receipt, ScopeId, SessionId, Submit,
};
use lody_ports::{
    LocalImageSource, PrepareAttachmentRequest, PrepareLocalImageRequest, SessionAttachmentPort,
    SessionImageMime,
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

    fn status(&self, scope: ScopeId, original: bool) -> Result<Value, Error> {
        let mut out = json!({
            "received": self.parts.iter().map(|p|p.received).collect::<Vec<_>>(),
            "verified": self.parts.iter().map(|p|p.verified(scope)).collect::<Vec<_>>(),
            "ready":self.ready(), "submitted":self.submitted,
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

struct Sources {
    root: PathBuf,
    key: String,
    entries: Vec<Original>,
}

impl Sources {
    /// Invoked in a blocking worker. Synchronize windows at session scope,
    /// never hold a directory-wide lock across disk writes or agent work.
    fn with<T>(
        dir: &Path,
        scope: &PendingScope,
        now_ms: u64,
        work: impl FnOnce(&mut Self) -> Result<T, Error>,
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
        let mut store = Self { root, key, entries };
        for idx in (0..store.entries.len()).rev() {
            if now_ms.saturating_sub(store.entries[idx].recorded_at_ms) >= RETAIN_MS {
                store.remove(idx)?;
            }
        }
        work(&mut store)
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

    fn reserve(&mut self, input: &Submit, config: &Value, now: u64) -> Result<usize, Error> {
        if let Some(idx) = self.find(&input.input_id) {
            let current = &self.entries[idx];
            if current.input != *input || current.config != *config {
                return Err(Error::InvalidRequest);
            }
            if current.submitted {
                return Err(Error::Unconfirmed);
            }
            return Ok(idx);
        }
        if self.entries.len() >= MAX_ORIGINALS || self.entries.iter().any(|e| !e.submitted) {
            return Err(Error::Busy);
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
        Ok(idx)
    }

    fn begin(
        &mut self,
        input: &Submit,
        config: &Value,
        now: u64,
        scope: ScopeId,
    ) -> Result<Value, Error> {
        if input.attachments.is_empty() {
            return Err(Error::InvalidRequest);
        }
        let idx = self.reserve(input, config, now)?;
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
        self.entries[idx].status(scope, false)
    }

    fn action(
        &mut self,
        action: Action,
        scope: ScopeId,
        pending: &NextPendingStore,
        key: &PendingScope,
        now: u64,
    ) -> Result<Value, Error> {
        let id = match &action {
            Action::List {} => {
                let items = self
                    .entries
                    .iter()
                    .rev()
                    .map(|e| {
                        json!({
                            "inputId":e.input.input_id, "recordedAtMs":e.recorded_at_ms,
                            "submitted":e.submitted, "ready":e.ready(),
                        })
                    })
                    .collect::<Vec<_>>();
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
        match action {
            Action::Cancel { .. } => {
                let current = &self.entries[idx];
                if current.submitted {
                    return wire(false);
                }
                let id = &current.input.input_id.0;
                let digest = binding(&current.input, &current.config)?;
                // A delayed Begin or Submit with this ID must not recreate a
                // cancelled draft, even if the cancelling window disappears.
                let prior = pending.freeze_bound(key, id, now, Some(digest))?;
                if prior.is_some_and(|r| r != Receipt::Rejected) {
                    return Err(Error::Unconfirmed);
                }
                pending.settle(key, id, Receipt::Rejected, now)?;
                self.remove(idx)?;
                wire(true)
            }
            Action::Chunk {
                index,
                offset,
                base64,
                input_id,
            } => {
                let entry = &mut self.entries[idx];
                if entry.submitted {
                    return Err(Error::Stale);
                }
                let spec = entry
                    .input
                    .attachments
                    .get(index)
                    .ok_or(Error::InvalidRequest)?;
                let bytes = STANDARD.decode(base64).map_err(|_| Error::InvalidRequest)?;
                let path = part_path(&self.root, &self.key, &input_id, index);
                append(&path, spec, &mut entry.parts[index], scope, offset, &bytes)?;
                self.save()?;
                self.entries[idx].status(scope, false)
            }
            _ => self.entries[idx].status(scope, matches!(action, Action::Original { .. })),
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

    fn freeze(
        &mut self,
        pending: &NextPendingStore,
        scope: &PendingScope,
        input: &Submit,
        config: Value,
        media: Option<&dyn SessionAttachmentPort>,
        now: u64,
    ) -> Result<Offer, Error> {
        if !input.attachments.is_empty() && self.find(&input.input_id).is_none() {
            return Err(Error::InvalidRequest);
        }
        let idx = self.reserve(input, &config, now)?;
        let blocks = if input.attachments.is_empty() {
            Vec::new()
        } else {
            self.materialize(idx, media.ok_or(Error::Unsupported)?)?
        };
        // Save the original before reserving dispatch. If we lose power
        // between the writes, the pending ledger still forbids another offer.
        let digest = binding(input, &config)?;
        if pending
            .freeze_bound(scope, &input.input_id.0, now, Some(digest))?
            .is_some()
        {
            return Err(Error::Unconfirmed);
        }
        self.entries[idx].submitted = true;
        self.entries[idx].prepared = blocks.clone();
        self.save()?;
        Ok(Offer::New { config, blocks })
    }
}

pub(super) fn release(dir: &Path, scope: &PendingScope, id: &str, now: u64) -> Result<(), Error> {
    Sources::with(dir, scope, now, |store| {
        if let Some(index) = store.find(&InputId(id.into()))
            && store.entries[index].submitted
        {
            store.remove(index)?;
        }
        Ok(())
    })
}

pub(super) fn expected_config(
    dir: &Path,
    scope: &PendingScope,
    id: &str,
    now: u64,
) -> Result<Option<Value>, Error> {
    Sources::with(dir, scope, now, |store| {
        store
            .entries
            .iter()
            .find(|e| e.submitted && e.input.input_id.0 == id)
            .map(Original::expected_config)
            .transpose()
    })
}

impl Host {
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
                Sources::with(&dir, &scope, now, |store| {
                    store.begin(&input, &config, now, window)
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
                Sources::with(&dir, &scope, now, |store| {
                    store.action(action, window, &pending, &scope, now)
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
            Sources::with(&dir, &scope, now, |store| {
                store.freeze(&pending, &scope, &input, config, media.as_deref(), now)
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
        Sources::with(dir, &scope, 10, |store| {
            let status = store.begin(&input, &config, 10, ScopeId(2))?;
            assert_eq!(status["ready"], false);
            store.action(chunk(0, b"abc"), ScopeId(2), &pending, &scope, 10)?;
            let mut later = input.clone();
            later.attachments.clear();
            later.text = "later".into();
            later.input_id = InputId(uuid::Uuid::from_u128(8).to_string());
            assert!(matches!(
                store.freeze(&pending, &scope, &later, config.clone(), None, 10),
                Err(Error::Busy)
            ));
            assert_eq!(
                store.reserve(&input, &json!({"modelId":"other"}), 10),
                Err(Error::InvalidRequest)
            );
            Ok(())
        })?;
        let pending = NextPendingStore::new(dir);
        let id = input.input_id.clone();
        Sources::with(dir, &scope, 20, |store| {
            let mut run = |action| store.action(action, ScopeId(3), &pending, &scope, 20);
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
            let path = part_path(&store.root, &store.key, &id, 0);
            assert_eq!(std::fs::read(&path).unwrap(), b"abcdef");
            std::fs::write(&path, b"abcXXX").unwrap();
            let sealed = store.entries[0].parts[0].sealed.as_deref().unwrap();
            assert_ne!(sealed, seal(&path, &input.attachments[0])?);
            Ok(())
        })?;
        Sources::with(dir, &scope, 10 + RETAIN_MS, |store| {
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
        Sources::with(dir, &scope, 10, |store| {
            store.begin(&input, &config, 10, ScopeId(1))?;
            let cancelled = store.action(
                Action::Cancel {
                    input_id: input.input_id.clone(),
                },
                ScopeId(1),
                &pending,
                &scope,
                10,
            )?;
            assert_eq!(cancelled, true);
            assert_eq!(
                pending.binding(&scope, &input.input_id.0, &binding(&input, &config)?)?,
                Some(Receipt::Rejected)
            );
            Ok(())
        })?;
        input.input_id = InputId(uuid::Uuid::from_u128(9).to_string());
        input.text = "keep this original".into();
        input.attachments.clear();
        Sources::with(dir, &scope, 20, |store| {
            let offer = store.freeze(&pending, &scope, &input, config.clone(), None, 20)?;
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
        Sources::with(dir, &scope, 30, |store| {
            let original = store.action(
                Action::Original {
                    input_id: input.input_id.clone(),
                },
                ScopeId(9),
                &pending,
                &scope,
                30,
            )?;
            assert_eq!(original["text"], input.text);
            assert_eq!(original["submitted"], true);
            assert!(matches!(
                store.freeze(&pending, &scope, &input, config.clone(), None, 30),
                Err(Error::Unconfirmed)
            ));
            Ok(())
        })?;
        pending.settle(&scope, id, Receipt::Accepted, 40)?;
        release(dir, &scope, id, 40)?;
        Sources::with(dir, &scope, 50, |store| {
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

        Sources::with(dir, &scope, 10, |store| {
            let offer = store.freeze(&pending, &scope, &input, config.clone(), None, 10)?;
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
}
