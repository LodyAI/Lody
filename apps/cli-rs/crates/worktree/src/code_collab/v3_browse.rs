use super::{
    build_dir_gitignore_matcher, has_git_metadata_segment, is_windows_drive_prefix,
    to_posix_relative,
};
use crate::bounded_git::{GitRunOutcome, run_program_bounded};
use crate::git_meta::{resolve_git_dirs, score_local_project_file_path};
use crate::scan::is_ignored_directory_name;
use ignore::gitignore::Gitignore;
use ignore::{Walk, WalkBuilder};
use lody_ports::{
    CODE_COLLAB_V3_MAX_PATH_BYTES, CodeCollabDirEntryKind, CodeCollabV3CheckEntryKind,
    CodeCollabV3DirEntry, CodeCollabV3DirScanBatch, CodeCollabV3DirScanner, CodeCollabV3ScanError,
    CodeCollabV3SearchEntry, CodeCollabV3SearchScanBatch, CodeCollabV3SearchScanner,
};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::io::{self, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

const MAX_V3_SEARCH_CANDIDATE_FILES: usize = 100_000;
const MAX_GIT_INDEX_SCAN_BYTES: u64 = 32 * 1024 * 1024;
const MAX_GIT_INDEX_SCAN_ENTRIES: usize = 200_000;
const MAX_GIT_INDEX_ENTRY_NAME_BYTES: usize = 16 * 1024;
const MAX_TRACKED_CHILDREN: usize = 8192;
const MAX_SEARCH_PATH_BYTES: usize = 4 * 1024 * 1024;
const MAX_GIT_LS_FILES_BYTES: usize = 2 * 1024 * 1024;

fn is_valid_v3_entry_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= CODE_COLLAB_V3_MAX_PATH_BYTES
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', '\0'])
        && !name.bytes().any(|b| b.is_ascii_control())
}

fn is_valid_v3_relative_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= CODE_COLLAB_V3_MAX_PATH_BYTES
        && !path.contains(['\0', '\\'])
        && !path.bytes().any(|b| b.is_ascii_control())
        && !path.starts_with('/')
        && !is_windows_drive_prefix(path)
        && path
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
        && !has_git_metadata_segment(path)
}

fn canonicalize_v3_root(root: &Path) -> Result<PathBuf, CodeCollabV3ScanError> {
    let canonical = fs::canonicalize(root).map_err(|err| match err.kind() {
        io::ErrorKind::PermissionDenied => CodeCollabV3ScanError::PermissionDenied,
        _ => CodeCollabV3ScanError::Unavailable,
    })?;
    let meta = fs::metadata(&canonical).map_err(|err| match err.kind() {
        io::ErrorKind::PermissionDenied => CodeCollabV3ScanError::PermissionDenied,
        _ => CodeCollabV3ScanError::Unavailable,
    })?;
    if !meta.is_dir() {
        return Err(CodeCollabV3ScanError::Unavailable);
    }
    Ok(canonical)
}

fn normalize_v3_dir_path(raw_path: &str) -> Result<String, CodeCollabV3ScanError> {
    if raw_path.is_empty() {
        return Ok(String::new());
    }
    if raw_path.len() > CODE_COLLAB_V3_MAX_PATH_BYTES
        || raw_path.contains(['\0', '\\'])
        || raw_path.bytes().any(|b| b.is_ascii_control())
        || raw_path.starts_with('/')
        || is_windows_drive_prefix(raw_path)
    {
        return Err(CodeCollabV3ScanError::InvalidRequest);
    }
    let segments: Vec<&str> = raw_path.split('/').collect();
    if segments
        .iter()
        .any(|seg| seg.is_empty() || *seg == "." || *seg == "..")
    {
        return Err(CodeCollabV3ScanError::InvalidRequest);
    }
    if segments.iter().any(|seg| seg.eq_ignore_ascii_case(".git")) {
        return Err(CodeCollabV3ScanError::PermissionDenied);
    }
    Ok(segments.join("/"))
}

fn map_v3_io_error(err: &io::Error) -> CodeCollabV3ScanError {
    match err.kind() {
        io::ErrorKind::PermissionDenied => CodeCollabV3ScanError::PermissionDenied,
        _ => CodeCollabV3ScanError::Unavailable,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DirMarker {
    requested_target: PathBuf,
    canonical_path: PathBuf,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    mtime_sec: i64,
    #[cfg(unix)]
    mtime_nsec: i64,
    #[cfg(unix)]
    ctime_sec: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    #[cfg(not(unix))]
    modified: Option<std::time::SystemTime>,
}

impl DirMarker {
    fn capture(
        requested_target: PathBuf,
        canonical_path: PathBuf,
    ) -> Result<Self, CodeCollabV3ScanError> {
        let meta = fs::metadata(&canonical_path).map_err(|e| map_v3_io_error(&e))?;
        if !meta.is_dir() {
            return Err(CodeCollabV3ScanError::Unavailable);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(Self {
                requested_target,
                canonical_path,
                dev: meta.dev(),
                ino: meta.ino(),
                mtime_sec: meta.mtime(),
                mtime_nsec: meta.mtime_nsec(),
                ctime_sec: meta.ctime(),
                ctime_nsec: meta.ctime_nsec(),
            })
        }
        #[cfg(not(unix))]
        {
            Ok(Self {
                requested_target,
                canonical_path,
                modified: match meta.modified() {
                    Ok(t) => Some(t),
                    Err(_) => None,
                },
            })
        }
    }

    fn verify(&self) -> Result<(), CodeCollabV3ScanError> {
        let current_canonical =
            fs::canonicalize(&self.requested_target).map_err(|_| CodeCollabV3ScanError::Stale)?;
        if current_canonical != self.canonical_path {
            return Err(CodeCollabV3ScanError::Stale);
        }
        let current = Self::capture(self.requested_target.clone(), self.canonical_path.clone())
            .map_err(|_| CodeCollabV3ScanError::Stale)?;
        if &current != self {
            return Err(CodeCollabV3ScanError::Stale);
        }
        Ok(())
    }
}

/// Streaming, bounded reader for `.git/index` v2/v3 entries without loading the whole file.
struct GitIndexStream {
    reader: BufReader<fs::File>,
    version: u32,
    total_entries: usize,
    read_entries: usize,
    subdir_prefix: String,
}

enum GitIndexOpenResult {
    NoIndex,
    Stream(GitIndexStream),
    BudgetExceeded,
    UnsupportedFormat,
}

enum GitIndexReadOutcome {
    Entry(String),
    Skipped,
    Eof,
    BudgetExceeded,
    UnsupportedOrCorrupt,
}

impl GitIndexStream {
    fn open(index_path: &Path, subdir_prefix: String) -> GitIndexOpenResult {
        let file = match fs::File::open(index_path) {
            Ok(f) => f,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return GitIndexOpenResult::NoIndex;
            }
            Err(_) => return GitIndexOpenResult::UnsupportedFormat,
        };
        let Ok(meta) = file.metadata() else {
            return GitIndexOpenResult::UnsupportedFormat;
        };
        if meta.len() > MAX_GIT_INDEX_SCAN_BYTES {
            return GitIndexOpenResult::BudgetExceeded;
        }
        let mut reader = BufReader::new(file);
        let mut header = [0u8; 12];
        if reader.read_exact(&mut header).is_err() || &header[0..4] != b"DIRC" {
            return GitIndexOpenResult::UnsupportedFormat;
        }
        let version = u32::from_be_bytes([header[4], header[5], header[6], header[7]]);
        if version != 2 && version != 3 {
            return GitIndexOpenResult::UnsupportedFormat;
        }
        let total_entries =
            u32::from_be_bytes([header[8], header[9], header[10], header[11]]) as usize;
        if total_entries > MAX_GIT_INDEX_SCAN_ENTRIES {
            return GitIndexOpenResult::BudgetExceeded;
        }
        GitIndexOpenResult::Stream(Self {
            reader,
            version,
            total_entries,
            read_entries: 0,
            subdir_prefix,
        })
    }

    fn next_entry(&mut self) -> GitIndexReadOutcome {
        if self.read_entries >= self.total_entries {
            return GitIndexReadOutcome::Eof;
        }
        if self.read_entries >= MAX_GIT_INDEX_SCAN_ENTRIES {
            return GitIndexReadOutcome::BudgetExceeded;
        }
        self.read_entries += 1;

        let mut fixed = [0u8; 62];
        if self.reader.read_exact(&mut fixed).is_err() {
            return GitIndexReadOutcome::UnsupportedOrCorrupt;
        }
        let flags = u16::from_be_bytes([fixed[60], fixed[61]]);
        let mut consumed = 62usize;
        if self.version == 3 && (flags & 0x4000) != 0 {
            let mut ext_flags = [0u8; 2];
            if self.reader.read_exact(&mut ext_flags).is_err() {
                return GitIndexReadOutcome::UnsupportedOrCorrupt;
            }
            consumed += 2;
        }

        let mut name_bytes = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            if self.reader.read_exact(&mut byte).is_err() {
                return GitIndexReadOutcome::UnsupportedOrCorrupt;
            }
            consumed += 1;
            if byte[0] == 0 {
                break;
            }
            if name_bytes.len() >= MAX_GIT_INDEX_ENTRY_NAME_BYTES {
                return GitIndexReadOutcome::BudgetExceeded;
            }
            name_bytes.push(byte[0]);
        }

        let padded = (consumed + 7) & !7;
        let padding = padded - consumed;
        if padding > 0 {
            let mut pad_buf = [0u8; 8];
            if self.reader.read_exact(&mut pad_buf[..padding]).is_err() {
                return GitIndexReadOutcome::UnsupportedOrCorrupt;
            }
        }

        let Ok(raw_path) = std::str::from_utf8(&name_bytes) else {
            return GitIndexReadOutcome::Skipped;
        };
        if self.subdir_prefix.is_empty() {
            if raw_path.is_empty() {
                GitIndexReadOutcome::Skipped
            } else {
                GitIndexReadOutcome::Entry(raw_path.to_string())
            }
        } else if let Some(rest) = raw_path.strip_prefix(&self.subdir_prefix)
            && !rest.is_empty()
        {
            GitIndexReadOutcome::Entry(rest.to_string())
        } else {
            GitIndexReadOutcome::Skipped
        }
    }
}

fn worktree_subdir_prefix(worktree_root: &Path, dir: &Path) -> String {
    let Ok(canonical_wt) = fs::canonicalize(worktree_root) else {
        return String::new();
    };
    let Ok(rel) = dir.strip_prefix(&canonical_wt) else {
        return String::new();
    };
    let s = rel.to_string_lossy().replace('\\', "/");
    let trimmed = s.trim_matches('/');
    if trimmed.is_empty() {
        String::new()
    } else {
        format!("{trimmed}/")
    }
}

/// Collects ONLY immediate child names in `canonical_target` that are tracked in Git.
/// Bounded by `MAX_GIT_INDEX_SCAN_BYTES`, `MAX_GIT_INDEX_SCAN_ENTRIES`, and `MAX_GIT_LS_FILES_BYTES`.
fn collect_bounded_tracked_children(
    canonical_root: &Path,
    canonical_target: &Path,
) -> (HashSet<String>, Option<&'static str>) {
    let mut children = HashSet::new();
    let Some(git_dirs) = resolve_git_dirs(canonical_root) else {
        return (children, None);
    };
    let prefix = worktree_subdir_prefix(&git_dirs.worktree_root, canonical_target);
    let index_path = git_dirs.git_dir.join("index");

    match GitIndexStream::open(&index_path, prefix) {
        GitIndexOpenResult::NoIndex => (children, None),
        GitIndexOpenResult::BudgetExceeded => (children, Some("git_index_budget_exceeded")),
        GitIndexOpenResult::Stream(mut stream) => loop {
            match stream.next_entry() {
                GitIndexReadOutcome::Entry(rel_from_target) => {
                    let child_name = rel_from_target.split('/').next().unwrap_or_default();
                    if !child_name.is_empty() {
                        children.insert(child_name.to_string());
                        if children.len() > MAX_TRACKED_CHILDREN {
                            return (children, Some("git_index_budget_exceeded"));
                        }
                    }
                }
                GitIndexReadOutcome::Skipped => {}
                GitIndexReadOutcome::Eof => return (children, None),
                GitIndexReadOutcome::BudgetExceeded => {
                    return (children, Some("git_index_budget_exceeded"));
                }
                GitIndexReadOutcome::UnsupportedOrCorrupt => {
                    return (children, Some("git_index_budget_exceeded"));
                }
            }
        },
        GitIndexOpenResult::UnsupportedFormat => {
            // Fall back ONLY to scoped `git ls-files` for this single directory, bounded in output.
            let Some(rel) = canonical_target
                .strip_prefix(canonical_root)
                .ok()
                .and_then(Path::to_str)
            else {
                return (children, Some("git_index_budget_exceeded"));
            };
            let target_arg = if rel.is_empty() { "." } else { rel };
            let GitRunOutcome::Ok(out) = run_program_bounded(
                "git",
                canonical_root,
                &["--literal-pathspecs", "ls-files", "-z", "--", target_arg],
                None,
                MAX_GIT_LS_FILES_BYTES,
                Duration::from_secs(3),
                None,
            ) else {
                return (children, Some("git_index_budget_exceeded"));
            };
            let rel_prefix = to_posix_relative(canonical_root, canonical_target)
                .filter(|s| !s.is_empty())
                .map(|s| format!("{s}/"))
                .unwrap_or_default();
            for slice in out.split(|b| *b == 0).filter(|s| !s.is_empty()) {
                let Ok(path_str) = std::str::from_utf8(slice) else {
                    continue;
                };
                let rest = if rel_prefix.is_empty() {
                    path_str
                } else {
                    let Some(r) = path_str.strip_prefix(&rel_prefix) else {
                        continue;
                    };
                    r
                };
                if let Some(child_name) = rest.split('/').next().filter(|s| !s.is_empty()) {
                    children.insert(child_name.to_string());
                    if children.len() > MAX_TRACKED_CHILDREN {
                        return (children, Some("git_index_budget_exceeded"));
                    }
                }
            }
            (children, None)
        }
    }
}

pub(crate) struct LocalV3DirScanner {
    canonical_root: PathBuf,
    canonical_target: PathBuf,
    marker: DirMarker,
    gitignore: Gitignore,
    tracked_children: Option<HashSet<String>>,
    read_dir: fs::ReadDir,
    pending_front: VecDeque<CodeCollabV3DirEntry>,
    exhausted: bool,
    limited_reason: Option<&'static str>,
}

impl LocalV3DirScanner {
    pub(crate) fn open(root: &Path, relative_path: &str) -> Result<Self, CodeCollabV3ScanError> {
        let normalized_rel = normalize_v3_dir_path(relative_path)?;
        let canonical_root = canonicalize_v3_root(root)?;
        let target_path = if normalized_rel.is_empty() {
            canonical_root.clone()
        } else {
            canonical_root.join(&normalized_rel)
        };
        let canonical_target = fs::canonicalize(&target_path).map_err(|e| map_v3_io_error(&e))?;
        let Some(canonical_rel) = to_posix_relative(&canonical_root, &canonical_target) else {
            return Err(CodeCollabV3ScanError::PermissionDenied);
        };
        if has_git_metadata_segment(&canonical_rel) {
            return Err(CodeCollabV3ScanError::PermissionDenied);
        }
        let marker = DirMarker::capture(target_path, canonical_target.clone())?;
        let gitignore = build_dir_gitignore_matcher(&canonical_root, &canonical_target);
        let read_dir = fs::read_dir(&canonical_target).map_err(|e| map_v3_io_error(&e))?;
        Ok(Self {
            canonical_root,
            canonical_target,
            marker,
            gitignore,
            tracked_children: None,
            read_dir,
            pending_front: VecDeque::new(),
            exhausted: false,
            limited_reason: None,
        })
    }

    fn is_tracked_child(&mut self, name: &str) -> bool {
        if let Some(children) = &self.tracked_children {
            return children.contains(name);
        }
        let (children, limit_hit) =
            collect_bounded_tracked_children(&self.canonical_root, &self.canonical_target);
        if let Some(reason) = limit_hit
            && self.limited_reason.is_none()
        {
            self.limited_reason = Some(reason);
        }
        let contained = children.contains(name);
        self.tracked_children = Some(children);
        contained
    }

    fn classify_entry(&mut self, entry: fs::DirEntry) -> Option<CodeCollabV3DirEntry> {
        let os_name = entry.file_name();
        let Some(name_str) = os_name.to_str() else {
            if self.limited_reason.is_none() {
                self.limited_reason = Some("unsupported_entry_name");
            }
            return None;
        };
        if name_str == "." || name_str == ".." {
            return None;
        }
        if name_str.eq_ignore_ascii_case(".git") {
            return None;
        }
        if !is_valid_v3_entry_name(name_str) {
            if self.limited_reason.is_none() {
                self.limited_reason = Some("unsupported_entry_name");
            }
            return None;
        }
        let name = name_str.to_string();

        let Ok(ft) = entry.file_type() else {
            self.limited_reason = Some("entry_io_error");
            return None;
        };
        let (kind, is_dir) = if ft.is_dir() {
            if is_ignored_directory_name(&name) {
                return None;
            }
            (CodeCollabDirEntryKind::Dir, true)
        } else if ft.is_file() {
            (CodeCollabDirEntryKind::File, false)
        } else if ft.is_symlink() {
            let Ok(linked) = fs::canonicalize(self.canonical_target.join(&name)) else {
                return None;
            };
            let linked_rel = to_posix_relative(&self.canonical_root, &linked)?;
            if has_git_metadata_segment(&linked_rel) {
                return None;
            }
            let Ok(linked_meta) = fs::metadata(&linked) else {
                return None;
            };
            if linked_meta.is_dir() {
                if is_ignored_directory_name(&name) {
                    return None;
                }
                (CodeCollabDirEntryKind::Dir, true)
            } else if linked_meta.is_file() {
                (CodeCollabDirEntryKind::File, false)
            } else {
                (CodeCollabDirEntryKind::Symlink, false)
            }
        } else {
            (CodeCollabDirEntryKind::Special, false)
        };

        let entry_abs = self.canonical_target.join(&name);
        if self
            .gitignore
            .matched_path_or_any_parents(&entry_abs, is_dir)
            .is_ignore()
            && !self.is_tracked_child(&name)
        {
            return None;
        }

        Some(CodeCollabV3DirEntry { name, kind })
    }
}

impl CodeCollabV3DirScanner for LocalV3DirScanner {
    fn next_batch(
        &mut self,
        max_entries: usize,
        max_candidates: usize,
    ) -> Result<CodeCollabV3DirScanBatch, CodeCollabV3ScanError> {
        self.marker.verify()?;
        let mut entries = Vec::with_capacity(max_entries.min(128));
        while entries.len() < max_entries {
            let Some(front) = self.pending_front.pop_front() else {
                break;
            };
            entries.push(front);
        }

        let mut candidates_checked = 0usize;
        if entries.len() < max_entries || (self.pending_front.is_empty() && !self.exhausted) {
            while candidates_checked < max_candidates && !self.exhausted {
                let Some(next_res) = self.read_dir.next() else {
                    self.exhausted = true;
                    break;
                };
                candidates_checked += 1;
                let visible = match next_res {
                    Ok(entry) => self.classify_entry(entry),
                    Err(_) => {
                        if self.limited_reason.is_none() {
                            self.limited_reason = Some("entry_io_error");
                        }
                        None
                    }
                };
                if let Some(item) = visible {
                    if entries.len() < max_entries {
                        entries.push(item);
                    } else {
                        self.pending_front.push_back(item);
                        break;
                    }
                }
            }
        }

        self.marker.verify()?;
        Ok(CodeCollabV3DirScanBatch {
            entries,
            exhausted: self.exhausted && self.pending_front.is_empty(),
            limited_reason: self.limited_reason,
        })
    }

    fn push_front(&mut self, entries: Vec<CodeCollabV3DirEntry>) {
        for entry in entries.into_iter().rev() {
            self.pending_front.push_front(entry);
        }
    }

    fn verify_unchanged(&self) -> Result<(), CodeCollabV3ScanError> {
        self.marker.verify()
    }
}

fn is_contained_regular_file(canonical_root: &Path, rel: &str) -> bool {
    let mut cursor = canonical_root.to_path_buf();
    let segments: Vec<&str> = rel.split('/').collect();
    for (idx, seg) in segments.iter().enumerate() {
        cursor.push(seg);
        let Ok(meta) = fs::symlink_metadata(&cursor) else {
            return false;
        };
        let is_last = idx + 1 == segments.len();
        if meta.file_type().is_symlink() {
            let Ok(linked) = fs::canonicalize(&cursor) else {
                return false;
            };
            let Some(linked_rel) = to_posix_relative(canonical_root, &linked) else {
                return false;
            };
            if has_git_metadata_segment(&linked_rel) {
                return false;
            }
            let Ok(linked_meta) = fs::metadata(&linked) else {
                return false;
            };
            if is_last {
                return linked_meta.is_file();
            }
            if !linked_meta.is_dir() {
                return false;
            }
        } else if is_last {
            return meta.file_type().is_file();
        } else if !meta.file_type().is_dir() {
            return false;
        }
    }
    false
}

pub(crate) struct LocalV3SearchScanner {
    canonical_root: PathBuf,
    normalized_query: String,
    walk: Walk,
    walk_done: bool,
    git_index_path: Option<PathBuf>,
    git_worktree_prefix: String,
    git_index_stream: Option<GitIndexStream>,
    git_index_finished: bool,
    seen_paths: HashSet<String>,
    seen_path_bytes: usize,
    exhausted: bool,
    limited_reason: Option<&'static str>,
}

impl LocalV3SearchScanner {
    pub(crate) fn open(root: &Path, query: &str) -> Result<Self, CodeCollabV3ScanError> {
        let canonical_root = canonicalize_v3_root(root)?;
        let root_for_filter = canonical_root.clone();
        let mut builder = WalkBuilder::new(&canonical_root);
        builder
            .hidden(false)
            .git_ignore(true)
            .git_global(true)
            .git_exclude(true)
            .parents(true)
            .filter_entry(move |entry| {
                if entry.path() == root_for_filter {
                    return true;
                }
                let Some(file_name) = entry.file_name().to_str() else {
                    return true; // Handled in accept_walk_entry so we can mark `limited`.
                };
                if file_name.eq_ignore_ascii_case(".git") {
                    return false;
                }
                if entry.file_type().is_some_and(|ft| ft.is_dir())
                    && is_ignored_directory_name(file_name)
                {
                    return false;
                }
                true
            });
        let walk = builder.build();
        let (git_index_path, git_worktree_prefix) = match resolve_git_dirs(&canonical_root) {
            Some(info) => (
                Some(info.git_dir.join("index")),
                worktree_subdir_prefix(&info.worktree_root, &canonical_root),
            ),
            None => (None, String::new()),
        };
        let normalized_query = query.trim().trim_start_matches('@').to_ascii_lowercase();
        Ok(Self {
            canonical_root,
            normalized_query,
            walk,
            walk_done: false,
            git_index_path,
            git_worktree_prefix,
            git_index_stream: None,
            git_index_finished: false,
            seen_paths: HashSet::new(),
            seen_path_bytes: 0,
            exhausted: false,
            limited_reason: None,
        })
    }

    fn score_path(&self, rel_path: &str) -> Option<i64> {
        if self.normalized_query.is_empty() {
            let depth = rel_path.bytes().filter(|&b| b == b'/').count();
            let depth_i64 = i64::try_from(depth).unwrap_or(i64::MAX / 1_000);
            Some(1_000_000_i64.saturating_sub(depth_i64.saturating_mul(1_000)))
        } else {
            score_local_project_file_path(rel_path, &self.normalized_query)
        }
    }

    fn set_limited_if_unset(&mut self, reason: &'static str) {
        if self.limited_reason.is_none() {
            self.limited_reason = Some(reason);
        }
    }

    fn accept_walk_entry(&mut self, entry: ignore::DirEntry) -> Option<String> {
        let path = entry.path();
        if path == self.canonical_root || entry.file_type().is_some_and(|ft| ft.is_dir()) {
            return None;
        }
        if entry.file_type().is_some_and(|ft| ft.is_symlink()) {
            let Ok(linked) = fs::canonicalize(path) else {
                return None;
            };
            let Ok(linked_rel) = linked.strip_prefix(&self.canonical_root) else {
                return None;
            };
            if linked_rel
                .components()
                .any(|c| c.as_os_str().to_string_lossy().eq_ignore_ascii_case(".git"))
            {
                return None;
            }
            let Ok(meta) = fs::metadata(&linked) else {
                return None;
            };
            if meta.is_dir() {
                return None;
            }
        }
        let Ok(rel) = path.strip_prefix(&self.canonical_root) else {
            return None;
        };
        let Some(rel_str) = rel.to_str() else {
            self.set_limited_if_unset("unsupported_entry_name");
            return None;
        };
        let unified = rel_str.replace('\\', "/");
        if unified.split('/').any(|s| s.eq_ignore_ascii_case(".git")) {
            return None;
        }
        if !is_valid_v3_relative_path(rel_str) {
            self.set_limited_if_unset("unsupported_entry_name");
            return None;
        }
        Some(rel_str.to_string())
    }

    fn ensure_git_index_stream(&mut self) {
        if self.git_index_finished || self.git_index_stream.is_some() {
            return;
        }
        let Some(index_path) = self.git_index_path.take() else {
            self.git_index_finished = true;
            return;
        };
        match GitIndexStream::open(&index_path, self.git_worktree_prefix.clone()) {
            GitIndexOpenResult::NoIndex => {
                self.git_index_finished = true;
            }
            GitIndexOpenResult::Stream(stream) => {
                self.git_index_stream = Some(stream);
            }
            GitIndexOpenResult::BudgetExceeded | GitIndexOpenResult::UnsupportedFormat => {
                self.set_limited_if_unset("git_index_budget_exceeded");
                self.git_index_finished = true;
            }
        }
    }
}

impl CodeCollabV3SearchScanner for LocalV3SearchScanner {
    fn next_batch(
        &mut self,
        max_candidates: usize,
    ) -> Result<CodeCollabV3SearchScanBatch, CodeCollabV3ScanError> {
        if self.exhausted {
            return Ok(CodeCollabV3SearchScanBatch {
                matches: Vec::new(),
                exhausted: true,
                limited_reason: self.limited_reason,
            });
        }

        let mut matches = Vec::new();
        let mut checked = 0usize;

        while checked < max_candidates && !self.walk_done {
            let Some(next_res) = self.walk.next() else {
                self.walk_done = true;
                break;
            };
            checked += 1;
            let rel_path = match next_res {
                Ok(entry) => self.accept_walk_entry(entry),
                Err(_) => {
                    self.set_limited_if_unset("entry_io_error");
                    None
                }
            };
            if let Some(rel) = rel_path {
                if self.seen_paths.len() >= MAX_V3_SEARCH_CANDIDATE_FILES
                    || self.seen_path_bytes + rel.len() > MAX_SEARCH_PATH_BYTES
                {
                    self.set_limited_if_unset("max_files_limit");
                    self.exhausted = true;
                    break;
                }
                if self.seen_paths.insert(rel.clone()) {
                    self.seen_path_bytes += rel.len();
                    if let Some(score) = self.score_path(&rel) {
                        matches.push(CodeCollabV3SearchEntry { path: rel, score });
                    }
                }
            }
        }

        if self.walk_done && !self.exhausted && checked < max_candidates {
            self.ensure_git_index_stream();
            while checked < max_candidates && !self.exhausted && !self.git_index_finished {
                let outcome = match self.git_index_stream.as_mut() {
                    Some(stream) => stream.next_entry(),
                    None => GitIndexReadOutcome::Eof,
                };
                checked += 1;
                match outcome {
                    GitIndexReadOutcome::Entry(rel) => {
                        if rel.split('/').any(is_ignored_directory_name) {
                            continue;
                        }
                        if !is_valid_v3_relative_path(&rel) {
                            self.set_limited_if_unset("unsupported_entry_name");
                            continue;
                        }
                        if self.seen_paths.contains(&rel) {
                            continue;
                        }
                        if !is_contained_regular_file(&self.canonical_root, &rel) {
                            continue;
                        }
                        if self.seen_paths.len() >= MAX_V3_SEARCH_CANDIDATE_FILES
                            || self.seen_path_bytes + rel.len() > MAX_SEARCH_PATH_BYTES
                        {
                            self.set_limited_if_unset("max_files_limit");
                            self.exhausted = true;
                            break;
                        }
                        self.seen_paths.insert(rel.clone());
                        self.seen_path_bytes += rel.len();
                        if let Some(score) = self.score_path(&rel) {
                            matches.push(CodeCollabV3SearchEntry { path: rel, score });
                        }
                    }
                    GitIndexReadOutcome::Skipped => {}
                    GitIndexReadOutcome::Eof => {
                        self.git_index_finished = true;
                        self.git_index_stream = None;
                    }
                    GitIndexReadOutcome::BudgetExceeded
                    | GitIndexReadOutcome::UnsupportedOrCorrupt => {
                        self.set_limited_if_unset("git_index_budget_exceeded");
                        self.git_index_finished = true;
                        self.git_index_stream = None;
                    }
                }
            }
        }

        if self.walk_done && self.git_index_finished {
            self.exhausted = true;
        }

        Ok(CodeCollabV3SearchScanBatch {
            matches,
            exhausted: self.exhausted,
            limited_reason: self.limited_reason,
        })
    }
}

fn is_safe_v3_check_path(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= CODE_COLLAB_V3_MAX_PATH_BYTES
        && !raw.contains(['\0', '\\'])
        && !raw.bytes().any(|b| b.is_ascii_control())
        && !raw.starts_with('/')
        && !is_windows_drive_prefix(raw)
        && raw
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
        && !has_git_metadata_segment(raw)
}

fn prefix_has_escaping_or_dangling_symlink(canonical_root: &Path, path: &str) -> bool {
    let mut cursor = canonical_root.to_path_buf();
    for seg in path.split('/') {
        cursor.push(seg);
        let Ok(meta) = fs::symlink_metadata(&cursor) else {
            return false;
        };
        if meta.file_type().is_symlink() {
            let Ok(linked) = fs::canonicalize(&cursor) else {
                return true;
            };
            let Some(rel) = to_posix_relative(canonical_root, &linked) else {
                return true;
            };
            if has_git_metadata_segment(&rel) {
                return true;
            }
        }
    }
    false
}

pub(crate) fn v3_check_paths(
    root: &Path,
    paths: &[String],
) -> Result<Vec<CodeCollabV3CheckEntryKind>, CodeCollabV3ScanError> {
    let canonical_root = canonicalize_v3_root(root)?;
    let mut out = Vec::with_capacity(paths.len());
    for raw in paths {
        if !is_safe_v3_check_path(raw) {
            out.push(CodeCollabV3CheckEntryKind::Unavailable);
            continue;
        }
        if prefix_has_escaping_or_dangling_symlink(&canonical_root, raw) {
            out.push(CodeCollabV3CheckEntryKind::Unavailable);
            continue;
        }
        let candidate = canonical_root.join(raw);
        match fs::canonicalize(&candidate) {
            Ok(target) => {
                let Some(target_rel) = to_posix_relative(&canonical_root, &target) else {
                    out.push(CodeCollabV3CheckEntryKind::Unavailable);
                    continue;
                };
                if has_git_metadata_segment(&target_rel) {
                    out.push(CodeCollabV3CheckEntryKind::Unavailable);
                    continue;
                }
                match fs::metadata(&target) {
                    Ok(meta) if meta.is_file() => out.push(CodeCollabV3CheckEntryKind::File),
                    Ok(meta) if meta.is_dir() => out.push(CodeCollabV3CheckEntryKind::Dir),
                    Ok(_) => out.push(CodeCollabV3CheckEntryKind::Unavailable),
                    Err(err)
                        if matches!(
                            err.kind(),
                            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                        ) =>
                    {
                        out.push(CodeCollabV3CheckEntryKind::Missing);
                    }
                    Err(_) => out.push(CodeCollabV3CheckEntryKind::Unavailable),
                }
            }
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                out.push(CodeCollabV3CheckEntryKind::Missing);
            }
            Err(_) => out.push(CodeCollabV3CheckEntryKind::Unavailable),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v3_directory_lookup_preserves_leading_spaces_in_names() {
        let root = tempfile::tempdir().unwrap();
        for (dir, name) in [("src", "other.ts"), (" src", "expected.ts")] {
            let target = root.path().join(dir);
            fs::create_dir(&target).unwrap();
            fs::write(target.join(name), "").unwrap();
        }
        let mut scanner = LocalV3DirScanner::open(root.path(), " src").unwrap();
        let page = scanner.next_batch(8, 8).unwrap();
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].name, "expected.ts");
    }

    #[test]
    fn v3_dir_scanner_pauses_cold_directory_and_detects_mutation() {
        let dir = tempfile::tempdir().unwrap();
        let count = 2_500usize;
        for i in 0..count {
            fs::write(dir.path().join(format!("file_{i:05}.txt")), "").unwrap();
        }
        let mut scanner = LocalV3DirScanner::open(dir.path(), "").unwrap();
        let first = scanner.next_batch(64, 1_024).unwrap();
        assert_eq!(first.entries.len(), 64);
        assert!(!first.exhausted);

        let mut total = first.entries.len();
        let mut pages = 1usize;
        loop {
            let batch = scanner.next_batch(64, 1_024).unwrap();
            total += batch.entries.len();
            pages += 1;
            if batch.exhausted {
                break;
            }
        }
        assert_eq!(total, count);
        assert!(pages > 10);

        // Directory mutation after scan must be detected as Stale.
        fs::write(dir.path().join("added_after.txt"), "x").unwrap();
        assert_eq!(
            scanner.verify_unchanged(),
            Err(CodeCollabV3ScanError::Stale)
        );
    }

    #[test]
    fn v3_search_scanner_bounds_candidates_per_step_and_respects_gitignore() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(".gitignore"), "ignored_sub/\n").unwrap();
        fs::create_dir_all(dir.path().join("ignored_sub")).unwrap();
        fs::write(dir.path().join("ignored_sub/secret.txt"), "").unwrap();
        for i in 0..1_500usize {
            fs::write(dir.path().join(format!("item_{i:04}.rs")), "").unwrap();
        }
        let mut scanner = LocalV3SearchScanner::open(dir.path(), "item").unwrap();
        let step1 = scanner.next_batch(256).unwrap();
        assert!(
            !step1.exhausted,
            "256-candidate step must pause on >1500 files"
        );
        assert!(step1.matches.len() <= 256);

        let mut all_paths = Vec::new();
        all_paths.extend(step1.matches.into_iter().map(|m| m.path));
        loop {
            let step = scanner.next_batch(512).unwrap();
            all_paths.extend(step.matches.into_iter().map(|m| m.path));
            if step.exhausted {
                break;
            }
        }
        assert_eq!(all_paths.len(), 1_500);
        assert!(!all_paths.iter().any(|p| p.contains("ignored_sub")));
    }

    #[cfg(unix)]
    #[test]
    fn v3_dir_and_search_hide_git_files_control_names_and_tracked_parent_symlinks() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().join("root");
        let outside = sandbox.path().join("outside");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "secret\n").unwrap();
        fs::write(root.join("src/ok.rs"), "pub fn ok() {}\n").unwrap();
        // Worktree-style `.git` regular file must never appear in dir or search.
        fs::write(root.join(".git"), "gitdir: ../fake-gitdir\n").unwrap();
        // Filename containing newline / control char must be skipped with limited_reason.
        fs::write(root.join("bad\nname.txt"), "bad\n").unwrap();
        // Parent symlink pointing outside root: even if referenced in `.git/index`, must not leak.
        std::os::unix::fs::symlink(&outside, root.join("linked_out")).unwrap();

        let mut dir_scanner = LocalV3DirScanner::open(&root, "").unwrap();
        let dir_batch = dir_scanner.next_batch(64, 1_024).unwrap();
        assert!(dir_batch.exhausted);
        assert_eq!(dir_batch.limited_reason, Some("unsupported_entry_name"));
        let names: Vec<&str> = dir_batch.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["src"]);

        // Test tracked candidate crossing parent symlink via is_contained_regular_file.
        assert!(!is_contained_regular_file(&root, "linked_out/secret.txt"));
        assert!(is_contained_regular_file(&root, "src/ok.rs"));

        let mut search_scanner = LocalV3SearchScanner::open(&root, "").unwrap();
        let search_batch = search_scanner.next_batch(1_024).unwrap();
        assert!(search_batch.exhausted);
        assert_eq!(search_batch.limited_reason, Some("unsupported_entry_name"));
        let paths: Vec<&str> = search_batch
            .matches
            .iter()
            .map(|m| m.path.as_str())
            .collect();
        assert_eq!(paths, vec!["src/ok.rs"]);
    }

    #[test]
    fn v3_git_index_entry_budget_exceeded_marks_limited_without_full_load() {
        let dir = tempfile::tempdir().unwrap();
        let git_dir = dir.path().join(".git");
        fs::create_dir_all(&git_dir).unwrap();
        fs::write(dir.path().join(".gitignore"), "*.log\n").unwrap();
        fs::write(dir.path().join("app.log"), "secret\n").unwrap();
        fs::write(dir.path().join("keep.rs"), "pub fn keep() {}\n").unwrap();

        // Craft a minimal DIRC v2 header claiming more entries than MAX_GIT_INDEX_SCAN_ENTRIES.
        let mut header = [0u8; 12];
        header[0..4].copy_from_slice(b"DIRC");
        header[4..8].copy_from_slice(&2u32.to_be_bytes());
        header[8..12].copy_from_slice(&((MAX_GIT_INDEX_SCAN_ENTRIES as u32) + 1).to_be_bytes());
        fs::write(git_dir.join("index"), header).unwrap();

        let mut scanner = LocalV3SearchScanner::open(dir.path(), "").unwrap();
        let batch = scanner.next_batch(256).unwrap();
        assert!(batch.exhausted);
        assert_eq!(batch.limited_reason, Some("git_index_budget_exceeded"));
        let mut paths: Vec<&str> = batch.matches.iter().map(|m| m.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, vec![".gitignore", "keep.rs"]);
    }

    #[cfg(unix)]
    #[test]
    fn v3_check_paths_isolates_escaping_symlinks_and_git_metadata() {
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path().join("root");
        let outside = sandbox.path().join("outside");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(root.join("src/a.rs"), "a").unwrap();
        fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(outside.join("secret.txt"), "secret").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("escape")).unwrap();
        std::os::unix::fs::symlink(root.join("nonexistent"), root.join("dangling")).unwrap();

        let kinds = v3_check_paths(
            &root,
            &[
                "src/a.rs".to_string(),
                "src".to_string(),
                "missing.rs".to_string(),
                "../outside/secret.txt".to_string(),
                ".git/HEAD".to_string(),
                "escape".to_string(),
                "dangling".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(
            kinds,
            vec![
                CodeCollabV3CheckEntryKind::File,
                CodeCollabV3CheckEntryKind::Dir,
                CodeCollabV3CheckEntryKind::Missing,
                CodeCollabV3CheckEntryKind::Unavailable,
                CodeCollabV3CheckEntryKind::Unavailable,
                CodeCollabV3CheckEntryKind::Unavailable,
                CodeCollabV3CheckEntryKind::Unavailable,
            ]
        );
    }
}
