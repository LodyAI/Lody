//! Validated canonical relative POSIX paths and segment glob matching.

use crate::error::{CloudFsError, CloudFsResult};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

/// Maximum UTF-8 byte length permitted for a canonical `VolumePath`.
///
/// Matches the 512-byte metadata path ceiling of TiDB Cloud Filesystem (`file_nodes.path`)
/// and Lody's cross-platform path constraints.
pub const MAX_VOLUME_PATH_BYTES: usize = 512;

/// Canonical relative POSIX path inside a volume.
///
/// - The volume root is represented by [`VolumePath::root()`] (`""`).
/// - Every non-root path uses `/` separators with no leading or trailing slash,
///   no empty segments, no `.` or `..` segments, no backslashes, and no ASCII
///   control characters.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct VolumePath(String);

impl VolumePath {
    /// Returns the volume root path (`""`).
    pub fn root() -> Self {
        Self(String::new())
    }

    /// Parses and validates a non-root relative POSIX path.
    pub fn parse(raw: impl AsRef<str>) -> CloudFsResult<Self> {
        let raw = raw.as_ref();
        validate_non_root_path(raw)?;
        Ok(Self(raw.to_owned()))
    }

    /// Parses either the empty string (volume root) or a validated relative path.
    pub fn parse_prefix(raw: impl AsRef<str>) -> CloudFsResult<Self> {
        let raw = raw.as_ref();
        if raw.is_empty() {
            return Ok(Self::root());
        }
        Self::parse(raw)
    }

    /// Returns `true` when this path represents the volume root.
    pub fn is_root(&self) -> bool {
        self.0.is_empty()
    }

    /// Returns the canonical relative string (`""` for root).
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Iterates over non-empty path segments (empty for root).
    pub fn segments(&self) -> impl Iterator<Item = &str> {
        let s = self.0.as_str();
        s.split('/').filter(|seg| !seg.is_empty())
    }

    /// Returns the final segment name, or `None` for the volume root.
    pub fn file_name(&self) -> Option<&str> {
        if self.is_root() {
            return None;
        }
        self.0.rsplit('/').next()
    }

    /// Returns the parent directory path, or `None` for the volume root.
    pub fn parent(&self) -> Option<Self> {
        if self.is_root() {
            return None;
        }
        match self.0.rsplit_once('/') {
            Some((parent, _)) => Some(Self(parent.to_owned())),
            None => Some(Self::root()),
        }
    }

    /// Joins another validated `VolumePath` beneath `self`, enforcing the total length ceiling.
    pub fn join(&self, child: &Self) -> CloudFsResult<Self> {
        if self.is_root() {
            return Ok(child.clone());
        }
        if child.is_root() {
            return Ok(self.clone());
        }
        let combined = format!("{}/{}", self.0, child.0);
        if combined.len() > MAX_VOLUME_PATH_BYTES {
            return Err(CloudFsError::InvalidPath {
                path: combined,
                reason: format!("path exceeds {MAX_VOLUME_PATH_BYTES} bytes"),
            });
        }
        Ok(Self(combined))
    }

    /// Joins a single validated path segment beneath `self`.
    pub fn join_segment(&self, segment: &str) -> CloudFsResult<Self> {
        if segment.contains('/') {
            return Err(CloudFsError::InvalidPath {
                path: segment.to_owned(),
                reason: "segment must not contain `/`".to_owned(),
            });
        }
        let child = Self::parse(segment)?;
        self.join(&child)
    }

    /// Strips a leading directory prefix from `self`, returning the relative remainder.
    pub fn strip_prefix(&self, prefix: &Self) -> Option<Self> {
        if prefix.is_root() {
            return Some(self.clone());
        }
        if self.0 == prefix.0 {
            return Some(Self::root());
        }
        let rest = self.0.strip_prefix(prefix.0.as_str())?;
        let rest = rest.strip_prefix('/')?;
        Some(Self(rest.to_owned()))
    }

    /// Formats the path as a remote absolute POSIX path (`"/"` for root, `"/a/b"` otherwise).
    pub fn to_remote_absolute(&self) -> String {
        if self.is_root() {
            "/".to_owned()
        } else {
            format!("/{}", self.0)
        }
    }
}

impl Default for VolumePath {
    fn default() -> Self {
        Self::root()
    }
}

impl fmt::Display for VolumePath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for VolumePath {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl Serialize for VolumePath {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for VolumePath {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse_prefix(raw).map_err(serde::de::Error::custom)
    }
}

fn validate_non_root_path(raw: &str) -> CloudFsResult<()> {
    if raw.is_empty() {
        return Err(CloudFsError::InvalidPath {
            path: String::new(),
            reason: "path must not be empty".to_owned(),
        });
    }
    if raw.len() > MAX_VOLUME_PATH_BYTES {
        return Err(CloudFsError::InvalidPath {
            path: raw.to_owned(),
            reason: format!("path exceeds {MAX_VOLUME_PATH_BYTES} bytes"),
        });
    }
    if raw.bytes().any(|b| b <= 0x1F || b == 0x7F) {
        return Err(CloudFsError::InvalidPath {
            path: raw.to_owned(),
            reason: "path must not contain ASCII control characters".to_owned(),
        });
    }
    if raw.contains('\\') {
        return Err(CloudFsError::InvalidPath {
            path: raw.to_owned(),
            reason: "path must use forward slashes".to_owned(),
        });
    }
    if raw.starts_with('/') || raw.ends_with('/') {
        return Err(CloudFsError::InvalidPath {
            path: raw.to_owned(),
            reason: "path must not start or end with `/`".to_owned(),
        });
    }
    for segment in raw.split('/') {
        if segment.is_empty() {
            return Err(CloudFsError::InvalidPath {
                path: raw.to_owned(),
                reason: "path must not contain empty segments".to_owned(),
            });
        }
        if segment == "." || segment == ".." {
            return Err(CloudFsError::InvalidPath {
                path: raw.to_owned(),
                reason: "path must not contain `.` or `..` traversal segments".to_owned(),
            });
        }
        if segment.contains(':') {
            return Err(CloudFsError::InvalidPath {
                path: raw.to_owned(),
                reason: "path segments must not contain `:` (Windows drive prefix / ADS)"
                    .to_owned(),
            });
        }
    }
    Ok(())
}

/// Matches a canonical [`VolumePath`] against a lightweight POSIX glob pattern.
///
/// Supported syntax:
/// - Patterns without `/` match any individual path segment (e.g. `".git"`, `"node_modules"`, `"*.tmp"`).
/// - Patterns containing `/` match against the full relative path, where `**` matches zero or more
///   path segments and `*` / `?` match characters within a single segment.
pub fn matches_glob(path: &VolumePath, pattern: &str) -> bool {
    let pattern = pattern.trim().trim_matches('/');
    if pattern.is_empty() {
        return false;
    }
    if !pattern.contains('/') {
        return path.segments().any(|seg| wildcard_match(pattern, seg));
    }
    let pat_segs: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let path_segs: Vec<&str> = path.segments().collect();
    match_segments(&pat_segs, &path_segs)
}

fn match_segments(pat: &[&str], path: &[&str]) -> bool {
    match (pat.first(), path.first()) {
        (None, None) => true,
        (Some(&"**"), _) => {
            match_segments(&pat[1..], path) || (!path.is_empty() && match_segments(pat, &path[1..]))
        }
        (Some(p), Some(s)) => wildcard_match(p, s) && match_segments(&pat[1..], &path[1..]),
        _ => false,
    }
}

/// Wildcard matching within a single path segment (`*` matches 0+ chars, `?` matches 1 char).
pub(crate) fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None, 0usize);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_p = Some(pi);
            star_t = ti;
            pi += 1;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}
