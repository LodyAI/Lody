//! Content-addressed Code Collab diffs: `open-diff-manifest` pages and `read-blob` chunks.
//!
//! Manifest cursors and blob handles are short-lived, session-scoped grants kept in a
//! process-wide bounded registry. A caller-supplied hash is never resolved on its own: it
//! must match a handle this daemon issued to the same session, owner, and workspace root.

use lody_ports::{
    CODE_COLLAB_DIFF_MANIFEST_PATHS, CODE_COLLAB_DIFF_MAX_RAW_BYTES, CODE_COLLAB_DIFF_PAGE_BYTES,
    CodeCollabAllChangesScope, CodeCollabChangedPath, CodeCollabDiffBlob,
    CodeCollabDiffEntryStatus, CodeCollabDiffManifestEntry, CodeCollabDiffUnavailableReason,
    CodeCollabErrorCode, CodeCollabFileRead, CodeCollabFilesPort,
    CodeCollabOpenDiffManifestRequest, CodeCollabOpenDiffManifestResponse, CodeCollabReadBlobOk,
    CodeCollabReadBlobRequest, CodeCollabRpcError, CodeCollabRpcResult, CodeCollabTextFormat,
    DiffStorePort, PortResult, SessionId, TurnFileTexts, TurnId, WorkspaceId,
};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

const GRANT_TTL_MS: i64 = 600_000;
const MAX_HANDLES: usize = 65_536;
const MAX_PAGES: usize = 256;
const MAX_BUFFERED_BYTES: usize = 128 * 1024 * 1024;
/// Room for the `read-blob` envelope around the base64 data.
const READ_BLOB_ENVELOPE_BYTES: usize = 256;

static REGISTRY: LazyLock<Mutex<DiffRegistry>> = LazyLock::new(Mutex::default);

#[derive(Clone)]
enum BlobSource {
    Disk { rel_path: String },
    Git { oid: String },
    Bytes(Arc<Vec<u8>>),
}

#[derive(Clone)]
struct BlobHandle {
    owner_session_id: String,
    root: PathBuf,
    raw_bytes: usize,
    source: BlobSource,
    issued_at_ms: i64,
}

struct ManifestPage {
    request_key: String,
    base: String,
    paths: Vec<CodeCollabChangedPath>,
    created_at_ms: i64,
}

type HandleKey = (String, String);

#[derive(Default)]
struct DiffRegistry {
    handles: HashMap<HandleKey, BlobHandle>,
    handle_order: VecDeque<(HandleKey, i64)>,
    buffered_bytes: usize,
    pages: HashMap<String, ManifestPage>,
    page_order: VecDeque<String>,
}

fn buffered_len(handle: &BlobHandle) -> usize {
    match &handle.source {
        BlobSource::Bytes(bytes) => bytes.len(),
        _ => 0,
    }
}

impl DiffRegistry {
    fn remove_handle(&mut self, key: &HandleKey) {
        if let Some(old) = self.handles.remove(key) {
            self.buffered_bytes -= buffered_len(&old);
        }
    }

    fn issue(&mut self, session_id: &str, key: &str, handle: BlobHandle) {
        let id = (session_id.to_string(), key.to_string());
        self.remove_handle(&id);
        self.buffered_bytes += buffered_len(&handle);
        self.handle_order
            .push_back((id.clone(), handle.issued_at_ms));
        self.handles.insert(id, handle);
        while self.handles.len() > MAX_HANDLES || self.buffered_bytes > MAX_BUFFERED_BYTES {
            let Some((oldest, at)) = self.handle_order.pop_front() else {
                break;
            };
            if self
                .handles
                .get(&oldest)
                .is_some_and(|h| h.issued_at_ms == at)
            {
                self.remove_handle(&oldest);
            }
        }
    }

    fn handle(&self, session_id: &str, key: &str, now_ms: i64) -> Option<BlobHandle> {
        self.handles
            .get(&(session_id.to_string(), key.to_string()))
            .filter(|h| now_ms - h.issued_at_ms < GRANT_TTL_MS)
            .cloned()
    }

    fn insert_page(&mut self, page_id: String, page: ManifestPage) {
        self.page_order.push_back(page_id.clone());
        self.pages.insert(page_id, page);
        while self.pages.len() > MAX_PAGES {
            let Some(oldest) = self.page_order.pop_front() else {
                break;
            };
            self.pages.remove(&oldest);
        }
    }
}

fn stale(message: &str) -> CodeCollabRpcError {
    CodeCollabRpcError::new(CodeCollabErrorCode::Stale, message)
}

fn sha256_key(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

pub(super) fn detect_format(bytes: &[u8], text: &str) -> CodeCollabTextFormat {
    let has_crlf = text.contains("\r\n");
    let bare_lf = text.replace("\r\n", "").contains('\n');
    let bare_cr = text.replace("\r\n", "").contains('\r');
    let eol = match (has_crlf, bare_lf, bare_cr) {
        (_, _, true) | (true, true, _) => "mixed",
        (true, false, false) => "crlf",
        (false, true, false) => "lf",
        (false, false, false) => "unknown",
    };
    CodeCollabTextFormat {
        encoding: "utf8".to_string(),
        bom: Some(bytes.starts_with(&[0xEF, 0xBB, 0xBF])),
        eol: Some(eol.to_string()),
    }
}

enum Side {
    Ok {
        blob: CodeCollabDiffBlob,
        digest: String,
    },
    Missing,
    Binary,
    TooLarge,
}

/// Everything one manifest or blob request needs, already authorized by the caller.
pub(crate) struct DiffContext<'a> {
    pub files: &'a dyn CodeCollabFilesPort,
    pub diff_store: &'a dyn DiffStorePort,
    pub workspace_id: &'a WorkspaceId,
    pub session_id: &'a SessionId,
    pub owner_session_id: &'a str,
    pub root: &'a Path,
    pub group: Option<&'a [super::project_group::GroupRepository]>,
    pub default_scope: CodeCollabAllChangesScope,
    pub now_ms: i64,
}

enum Mode {
    Git {
        scope: CodeCollabAllChangesScope,
    },
    Turn {
        turn_id: TurnId,
        store_session: SessionId,
    },
}

impl DiffContext<'_> {
    fn diff_root(&self) -> super::project_group::DiffRoot<'_> {
        super::project_group::DiffRoot {
            root: self.root,
            group: self.group,
        }
    }

    fn issue(&self, key: &str, raw_bytes: usize, source: BlobSource) {
        REGISTRY.lock().issue(
            &self.session_id.0,
            key,
            BlobHandle {
                owner_session_id: self.owner_session_id.to_string(),
                root: self.root.to_path_buf(),
                raw_bytes,
                source,
                issued_at_ms: self.now_ms,
            },
        );
    }

    /// Classifies one side's bytes and issues its blob handle.
    fn describe_bytes(
        &self,
        bytes: Vec<u8>,
        git_oid: Option<String>,
        disk_rel: Option<&str>,
    ) -> Side {
        if bytes.len() > CODE_COLLAB_DIFF_MAX_RAW_BYTES {
            return Side::TooLarge;
        }
        if bytes.contains(&0) {
            return Side::Binary;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            return Side::Binary;
        };
        let format = detect_format(&bytes, text);
        let digest = sha256_key(&bytes);
        let raw_bytes = bytes.len();
        let (key, source) = match (git_oid, disk_rel) {
            (Some(oid), _) => (format!("git:{oid}"), BlobSource::Git { oid }),
            (None, Some(rel)) => (
                digest.clone(),
                BlobSource::Disk {
                    rel_path: rel.to_string(),
                },
            ),
            (None, None) => (digest.clone(), BlobSource::Bytes(Arc::new(bytes))),
        };
        self.issue(&key, raw_bytes, source);
        Side::Ok {
            blob: CodeCollabDiffBlob {
                key,
                raw_bytes,
                format,
            },
            digest,
        }
    }

    fn describe_read(&self, read: CodeCollabFileRead, disk_rel: Option<&str>) -> Side {
        match read {
            CodeCollabFileRead::Missing => Side::Missing,
            CodeCollabFileRead::Unsupported => Side::Binary,
            CodeCollabFileRead::TooLarge => Side::TooLarge,
            CodeCollabFileRead::Bytes { bytes, git_oid } => {
                self.describe_bytes(bytes, git_oid, disk_rel)
            }
        }
    }

    fn describe_text(&self, text: Option<String>) -> Side {
        match text {
            None => Side::Missing,
            Some(text) => self.describe_bytes(text.into_bytes(), None, None),
        }
    }

    fn resolve_turn_store_session(
        &self,
        turn_id: &TurnId,
    ) -> PortResult<Option<(SessionId, Vec<CodeCollabChangedPath>)>> {
        let mut candidates = vec![self.session_id.clone()];
        if self.owner_session_id != self.session_id.0 {
            candidates.push(SessionId(self.owner_session_id.to_string()));
        }
        for sid in candidates {
            if let Some(summary) =
                self.diff_store
                    .read_turn_diff(self.workspace_id, &sid, turn_id, self.now_ms)?
            {
                let paths = summary
                    .files
                    .into_iter()
                    .map(|f| CodeCollabChangedPath {
                        path: f.relative_path,
                        add: Some(f.additions),
                        del: Some(f.deletions),
                    })
                    .collect();
                return Ok(Some((sid, paths)));
            }
        }
        Ok(None)
    }

    pub(crate) fn open_diff_manifest(
        &self,
        req: &CodeCollabOpenDiffManifestRequest,
    ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenDiffManifestResponse>> {
        let unavailable = |reason| {
            Ok(Ok(CodeCollabOpenDiffManifestResponse::Unavailable {
                reason,
            }))
        };
        let (mode, base, turn_paths) = match &req.turn_id {
            Some(turn_id) => {
                let turn_id = TurnId(turn_id.clone());
                let Some((store_session, paths)) = self.resolve_turn_store_session(&turn_id)?
                else {
                    return unavailable(CodeCollabDiffUnavailableReason::TurnUnavailable);
                };
                let base = format!("turn:{}", turn_id.0);
                (
                    Mode::Turn {
                        turn_id,
                        store_session,
                    },
                    base,
                    Some(paths),
                )
            }
            None => {
                let scope = req.scope.unwrap_or(self.default_scope);
                match self.diff_root().resolve_base(self.files, scope) {
                    Ok(base) => (Mode::Git { scope }, base, None),
                    Err(reason) => return unavailable(reason),
                }
            }
        };
        let request_key = serde_json::json!([
            self.session_id.0,
            self.owner_session_id,
            self.root.to_string_lossy(),
            req.path,
            req.turn_id,
            match &mode {
                Mode::Git { scope } => Some(*scope),
                Mode::Turn { .. } => None,
            },
            req.focus_path,
        ])
        .to_string();

        let (page_id, offset, paths) = if let Some(cursor) = &req.cursor {
            let (id, position) = cursor.split_once(':').unwrap_or((cursor.as_str(), ""));
            let registry = REGISTRY.lock();
            let page = registry.pages.get(id);
            match (page, position.parse::<usize>()) {
                (Some(page), Ok(offset))
                    if page.request_key == request_key
                        && page.base == base
                        && self.now_ms - page.created_at_ms < GRANT_TTL_MS
                        && offset < page.paths.len() =>
                {
                    (id.to_string(), offset, page.paths.clone())
                }
                _ => {
                    return Ok(Err(stale(
                        "Diff manifest cursor expired or its base changed.",
                    )));
                }
            }
        } else {
            let mut paths = match (&req.path, turn_paths, &mode) {
                (Some(path), turn_paths, _) => {
                    let rel = match self.files.resolve_file_path(self.root, path) {
                        Ok(rel) => rel,
                        Err(err) => return Ok(Err(err)),
                    };
                    let stats =
                        turn_paths.and_then(|paths| paths.into_iter().find(|p| p.path == rel));
                    vec![CodeCollabChangedPath {
                        add: stats.as_ref().and_then(|s| s.add),
                        del: stats.as_ref().and_then(|s| s.del),
                        path: rel,
                    }]
                }
                (None, Some(turn_paths), _) => turn_paths,
                (None, None, Mode::Git { scope }) => {
                    match self.diff_root().list_changes(self.files, *scope) {
                        Ok(changes) if changes.base == base => changes.paths,
                        Ok(_) => return Ok(Err(stale("Diff base changed while listing."))),
                        Err(reason) => return unavailable(reason),
                    }
                }
                (None, None, Mode::Turn { .. }) => Vec::new(),
            };
            let focus = req.focus_path.as_deref();
            paths.sort_by(|a, b| {
                let weight = |p: &CodeCollabChangedPath| p.add.unwrap_or(0) + p.del.unwrap_or(0);
                (Some(b.path.as_str()) == focus)
                    .cmp(&(Some(a.path.as_str()) == focus))
                    .then_with(|| weight(a).cmp(&weight(b)))
                    .then_with(|| a.path.cmp(&b.path))
            });
            let page_id = uuid::Uuid::new_v4().simple().to_string();
            REGISTRY.lock().insert_page(
                page_id.clone(),
                ManifestPage {
                    request_key,
                    base: base.clone(),
                    paths: paths.clone(),
                    created_at_ms: self.now_ms,
                },
            );
            (page_id, 0, paths)
        };

        let limit = req
            .limit
            .unwrap_or(CODE_COLLAB_DIFF_MANIFEST_PATHS)
            .min(CODE_COLLAB_DIFF_MANIFEST_PATHS);
        let end = offset.saturating_add(limit).min(paths.len());
        let mut entries = Vec::with_capacity(end - offset);
        for file in &paths[offset..end] {
            let entry = match self.describe_file(&mode, &base, &file.path)? {
                Ok(entry) => entry,
                Err(DescribeFailure::Fatal(err)) => return Ok(Err(err)),
                Err(DescribeFailure::TurnUnavailable) if req.path.is_some() => {
                    return unavailable(CodeCollabDiffUnavailableReason::TurnUnavailable);
                }
                Err(DescribeFailure::TurnUnavailable) => failed_entry(
                    &file.path,
                    CodeCollabRpcError::new(CodeCollabErrorCode::TransientIo, "turn_unavailable"),
                ),
                Err(DescribeFailure::File(err)) => failed_entry(&file.path, err),
            };
            entries.push(CodeCollabDiffManifestEntry {
                add: file.add,
                del: file.del,
                ..entry
            });
        }
        Ok(Ok(CodeCollabOpenDiffManifestResponse::Ok {
            base: Some(super::project_group::display_base(&base).to_owned()),
            entries,
            next_cursor: (end < paths.len()).then(|| format!("{page_id}:{end}")),
        }))
    }

    fn describe_file(
        &self,
        mode: &Mode,
        base: &str,
        rel_path: &str,
    ) -> PortResult<Result<CodeCollabDiffManifestEntry, DescribeFailure>> {
        let (old, new) = match mode {
            Mode::Turn {
                turn_id,
                store_session,
            } => match self.diff_store.read_turn_file_texts(
                self.workspace_id,
                store_session,
                turn_id,
                rel_path,
                self.now_ms,
                CODE_COLLAB_DIFF_MAX_RAW_BYTES,
            )? {
                TurnFileTexts::Ready { old_text, new_text } => {
                    (self.describe_text(old_text), self.describe_text(new_text))
                }
                TurnFileTexts::TooLarge => (Side::TooLarge, Side::TooLarge),
                TurnFileTexts::Unavailable => return Ok(Err(DescribeFailure::TurnUnavailable)),
            },
            Mode::Git { .. } => {
                let read = |result: CodeCollabRpcResult<CodeCollabFileRead>| {
                    result.map_err(|err| {
                        if matches!(
                            err.code,
                            CodeCollabErrorCode::SessionNotFound
                                | CodeCollabErrorCode::WorkspaceRootUnavailable
                        ) {
                            DescribeFailure::Fatal(err)
                        } else {
                            DescribeFailure::File(err)
                        }
                    })
                };
                let old = match read(self.diff_root().read_base_file(self.files, base, rel_path)) {
                    Ok(old) => self.describe_read(old, None),
                    Err(failure) => return Ok(Err(failure)),
                };
                let new = match read(self.files.read_disk_file(
                    self.root,
                    rel_path,
                    CODE_COLLAB_DIFF_MAX_RAW_BYTES,
                )) {
                    Ok(new) => self.describe_read(new, Some(rel_path)),
                    Err(failure) => return Ok(Err(failure)),
                };
                (old, new)
            }
        };
        Ok(Ok(manifest_entry(rel_path, old, new)))
    }

    pub(crate) fn read_blob(
        &self,
        req: &CodeCollabReadBlobRequest,
    ) -> CodeCollabRpcResult<CodeCollabReadBlobOk> {
        let handle = REGISTRY
            .lock()
            .handle(&self.session_id.0, &req.key, self.now_ms)
            .filter(|h| h.owner_session_id == self.owner_session_id && h.root == self.root)
            .ok_or_else(|| stale("Blob handle expired or was not issued to this session."))?;
        if req.offset > handle.raw_bytes {
            return Err(stale("Blob offset exceeds its size."));
        }
        let length = req
            .length
            .min(CODE_COLLAB_DIFF_PAGE_BYTES)
            .min(handle.raw_bytes - req.offset);
        let range = req.offset..req.offset + length;
        let bytes: Vec<u8> = match &handle.source {
            BlobSource::Disk { rel_path } => self.files.read_disk_range(
                self.root,
                rel_path,
                handle.raw_bytes,
                req.offset,
                length,
            )?,
            BlobSource::Git { oid } => {
                let all = self.diff_root().read_object(self.files, oid)?;
                if all.len() != handle.raw_bytes {
                    return Err(stale("Blob size changed."));
                }
                all[range].to_vec()
            }
            BlobSource::Bytes(all) => all[range].to_vec(),
        };
        let mut length = bytes.len();
        loop {
            let data = self.files.gzip_base64(&bytes[..length])?;
            if data.len() + READ_BLOB_ENVELOPE_BYTES <= CODE_COLLAB_DIFF_PAGE_BYTES {
                return Ok(CodeCollabReadBlobOk {
                    offset: req.offset,
                    length,
                    total_bytes: handle.raw_bytes,
                    encoding: "gzip-base64".to_string(),
                    data,
                });
            }
            if length <= 1 {
                return Err(CodeCollabRpcError::new(
                    CodeCollabErrorCode::TooLarge,
                    "Blob envelope exceeds page budget.",
                ));
            }
            length = (length * 3 / 4).max(1);
        }
    }
}

enum DescribeFailure {
    /// Session or workspace failures invalidate the whole comparison.
    Fatal(CodeCollabRpcError),
    TurnUnavailable,
    /// Per-file refusals stay local to their entry.
    File(CodeCollabRpcError),
}

fn failed_entry(path: &str, error: CodeCollabRpcError) -> CodeCollabDiffManifestEntry {
    CodeCollabDiffManifestEntry {
        path: path.to_string(),
        add: None,
        del: None,
        status: CodeCollabDiffEntryStatus::Unavailable,
        error: Some(error),
        base: None,
        head: None,
    }
}

fn manifest_entry(path: &str, old: Side, new: Side) -> CodeCollabDiffManifestEntry {
    use CodeCollabDiffEntryStatus as S;
    let status = match (&old, &new) {
        (Side::TooLarge, _) | (_, Side::TooLarge) => S::TooLarge,
        (Side::Binary, _) | (_, Side::Binary) => S::Binary,
        (Side::Missing, Side::Missing) => S::Missing,
        (Side::Ok { digest: a, .. }, Side::Ok { digest: b, .. }) if a == b => S::NotChanged,
        _ => S::Ok,
    };
    let blob = |side: Side| match side {
        Side::Ok { blob, .. } => Some(blob),
        _ => None,
    };
    let keep_blobs = matches!(status, S::Ok | S::NotChanged);
    CodeCollabDiffManifestEntry {
        path: path.to_string(),
        add: None,
        del: None,
        status,
        error: None,
        base: if keep_blobs { blob(old) } else { None },
        head: if keep_blobs { blob(new) } else { None },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{DiffCaptureScope, DiffFileEntry, TurnDiffSummary};
    use lody_worktree::code_collab::LocalCodeCollabFiles;
    use std::process::Command;

    struct FakeTurnStore;

    impl DiffStorePort for FakeTurnStore {
        fn capture_turn_snapshot(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: &Path,
            _: &DiffCaptureScope,
            _: i64,
        ) -> PortResult<TurnDiffSummary> {
            unreachable!()
        }
        fn read_turn_diff(
            &self,
            _: &WorkspaceId,
            session_id: &SessionId,
            turn_id: &TurnId,
            _: i64,
        ) -> PortResult<Option<TurnDiffSummary>> {
            Ok((turn_id.0 == "t1").then(|| TurnDiffSummary {
                session_id: session_id.clone(),
                turn_id: turn_id.clone(),
                files: vec![DiffFileEntry {
                    relative_path: "a.txt".to_string(),
                    status: "modified".to_string(),
                    additions: 1,
                    deletions: 1,
                }],
            }))
        }
        fn read_turn_file_texts(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: &str,
            _: i64,
            _: usize,
        ) -> PortResult<TurnFileTexts> {
            Ok(TurnFileTexts::Ready {
                old_text: Some("before\n".to_string()),
                new_text: Some("after\n".to_string()),
            })
        }
    }

    fn git(root: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(args)
            .current_dir(root)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        git(root, &["init", "-q"]);
        git(root, &["config", "user.email", "t@example.com"]);
        git(root, &["config", "user.name", "T"]);
        fs_write(root, "a.txt", "a1\n");
        fs_write(root, "b.txt", "b1\n");
        git(root, &["add", "."]);
        git(root, &["commit", "-qm", "init"]);
        dir
    }

    fn fs_write(root: &Path, rel: &str, text: &str) {
        std::fs::write(root.join(rel), text).unwrap();
    }

    fn ctx<'a>(
        root: &'a Path,
        session: &'a SessionId,
        store: &'a dyn DiffStorePort,
        now_ms: i64,
    ) -> DiffContext<'a> {
        static WS: LazyLock<WorkspaceId> = LazyLock::new(|| WorkspaceId("local".to_string()));
        DiffContext {
            files: &LocalCodeCollabFiles,
            diff_store: store,
            workspace_id: &WS,
            session_id: session,
            owner_session_id: "owner",
            root,
            group: None,
            default_scope: CodeCollabAllChangesScope::Uncommitted,
            now_ms,
        }
    }

    fn manifest_req(cursor: Option<String>, limit: usize) -> CodeCollabOpenDiffManifestRequest {
        CodeCollabOpenDiffManifestRequest {
            session_id: "s".to_string(),
            root_id: None,
            path: None,
            turn_id: None,
            scope: None,
            focus_path: None,
            cursor,
            limit: Some(limit),
        }
    }

    fn ok_page(
        resp: PortResult<CodeCollabRpcResult<CodeCollabOpenDiffManifestResponse>>,
    ) -> (Vec<CodeCollabDiffManifestEntry>, Option<String>) {
        match resp.unwrap().unwrap() {
            CodeCollabOpenDiffManifestResponse::Ok {
                entries,
                next_cursor,
                ..
            } => (entries, next_cursor),
            other => panic!("expected ok page, got {other:?}"),
        }
    }

    fn read_all(c: &DiffContext<'_>, key: &str, total: usize) -> Vec<u8> {
        let mut offset = 0;
        let mut out = Vec::new();
        while offset < total {
            let page = c
                .read_blob(&CodeCollabReadBlobRequest {
                    session_id: "s".to_string(),
                    root_id: None,
                    key: key.to_string(),
                    offset,
                    length: usize::MAX,
                })
                .unwrap();
            assert!(page.data.len() + READ_BLOB_ENVELOPE_BYTES <= CODE_COLLAB_DIFF_PAGE_BYTES);
            assert!(page.length > 0);
            let expected = &c
                .files
                .read_disk_file(c.root, "big.txt", usize::MAX)
                .unwrap();
            let CodeCollabFileRead::Bytes { bytes, .. } = expected else {
                panic!()
            };
            assert_eq!(
                page.data,
                c.files
                    .gzip_base64(&bytes[offset..offset + page.length])
                    .unwrap()
            );
            out.extend_from_slice(&bytes[offset..offset + page.length]);
            offset += page.length;
        }
        out
    }

    #[test]
    fn manifest_pages_cover_changes_and_blob_reads_stay_within_page_budget() {
        let dir = repo();
        let root = dir.path();
        fs_write(root, "a.txt", "a2\n");
        fs_write(root, "c.txt", "new\n");
        // Incompressible-ish text so one blob needs several gzip pages.
        let big: String = (0..1_500_000u64)
            .map(|i| char::from(b"0123456789abcdef"[((i * 2654435761) >> 7) as usize % 16]))
            .collect();
        fs_write(root, "big.txt", &big);
        let session = SessionId("s".to_string());
        let c = ctx(root, &session, &FakeTurnStore, 1_000);

        let (first, cursor) = ok_page(c.open_diff_manifest(&manifest_req(None, 2)));
        assert_eq!(first.len(), 2);
        let (rest, last) = ok_page(c.open_diff_manifest(&manifest_req(cursor, 2)));
        assert_eq!(last, None);
        let all: Vec<_> = first.iter().chain(rest.iter()).collect();
        let mut paths: Vec<_> = all.iter().map(|e| e.path.as_str()).collect();
        paths.sort_unstable();
        assert_eq!(paths, ["a.txt", "big.txt", "c.txt"]);
        let a = all.iter().find(|e| e.path == "a.txt").unwrap();
        assert_eq!(a.status, CodeCollabDiffEntryStatus::Ok);
        assert!(a.base.as_ref().unwrap().key.starts_with("git:"));
        let created = all.iter().find(|e| e.path == "c.txt").unwrap();
        assert!(created.base.is_none() && created.head.is_some());

        let head = all
            .iter()
            .find(|e| e.path == "big.txt")
            .unwrap()
            .head
            .clone()
            .unwrap();
        assert_eq!(read_all(&c, &head.key, head.raw_bytes), big.as_bytes());

        // Handles are session-scoped grants, not global hash lookups.
        let other = SessionId("other".to_string());
        let foreign =
            ctx(root, &other, &FakeTurnStore, 1_000).read_blob(&CodeCollabReadBlobRequest {
                session_id: "other".to_string(),
                root_id: None,
                key: head.key.clone(),
                offset: 0,
                length: 10,
            });
        assert_eq!(foreign.unwrap_err().code, CodeCollabErrorCode::Stale);

        // A disk blob whose file changed size is stale rather than mixing two versions.
        fs_write(root, "big.txt", "short\n");
        let changed = c.read_blob(&CodeCollabReadBlobRequest {
            session_id: "s".to_string(),
            root_id: None,
            key: head.key.clone(),
            offset: 0,
            length: 10,
        });
        assert_eq!(changed.unwrap_err().code, CodeCollabErrorCode::Stale);

        // Grants expire.
        let late = ctx(root, &session, &FakeTurnStore, 1_000 + GRANT_TTL_MS).read_blob(
            &CodeCollabReadBlobRequest {
                session_id: "s".to_string(),
                root_id: None,
                key: a.base.as_ref().unwrap().key.clone(),
                offset: 0,
                length: 10,
            },
        );
        assert_eq!(late.unwrap_err().code, CodeCollabErrorCode::Stale);
    }

    #[test]
    fn manifest_cursor_is_stale_once_the_base_commit_moves() {
        let dir = repo();
        let root = dir.path();
        fs_write(root, "a.txt", "a2\n");
        fs_write(root, "b.txt", "b2\n");
        let session = SessionId("s".to_string());
        let c = ctx(root, &session, &FakeTurnStore, 1_000);
        let (_, cursor) = ok_page(c.open_diff_manifest(&manifest_req(None, 1)));
        assert!(cursor.is_some());
        git(root, &["commit", "-qam", "move base"]);
        let resp = c.open_diff_manifest(&manifest_req(cursor, 1)).unwrap();
        assert_eq!(resp.unwrap_err().code, CodeCollabErrorCode::Stale);
    }

    #[test]
    fn turn_manifest_serves_stored_snapshots_and_reports_unknown_turns() {
        let dir = tempfile::tempdir().unwrap();
        let session = SessionId("s".to_string());
        let c = ctx(dir.path(), &session, &FakeTurnStore, 1_000);
        let mut req = manifest_req(None, 10);
        req.turn_id = Some("missing".to_string());
        assert_eq!(
            c.open_diff_manifest(&req).unwrap().unwrap(),
            CodeCollabOpenDiffManifestResponse::Unavailable {
                reason: CodeCollabDiffUnavailableReason::TurnUnavailable
            }
        );
        req.turn_id = Some("t1".to_string());
        let (entries, next) = ok_page(c.open_diff_manifest(&req));
        assert_eq!(next, None);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].status, CodeCollabDiffEntryStatus::Ok);
        assert_eq!((entries[0].add, entries[0].del), (Some(1), Some(1)));
        let head = entries[0].head.clone().unwrap();
        let page = c
            .read_blob(&CodeCollabReadBlobRequest {
                session_id: "s".to_string(),
                root_id: None,
                key: head.key,
                offset: 0,
                length: 100,
            })
            .unwrap();
        assert_eq!((page.length, page.total_bytes), (6, 6));
        assert_eq!(page.data, c.files.gzip_base64(b"after\n").unwrap());
    }
}
