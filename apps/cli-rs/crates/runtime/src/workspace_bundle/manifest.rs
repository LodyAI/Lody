use super::zip::{ZipStoreReader, ZipStoreWriter};
use lody_ports::{
    PortError, PortErrorKind, PortResult, WorkspaceBundleGap, WorkspaceBundleRoomModel,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub(crate) const BUNDLE_FORMAT: &str = "lody-workspace-bundle";
pub(crate) const BUNDLE_VERSION: u64 = 1;
pub(crate) const MANIFEST_PATH: &str = "manifest.json";
pub(crate) const DEFAULT_CHUNK_SIZE: usize = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 64 * 1024 * 1024;
const MAX_ENTRY_BYTES: usize = 512 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleChunk {
    pub(crate) path: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleRoomEntry {
    pub(crate) id: String,
    pub(crate) model: WorkspaceBundleRoomModel,
    pub(crate) codec: String,
    pub(crate) encoding: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
    pub(crate) chunks: Vec<BundleChunk>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleBlobEntry {
    pub(crate) sha256: String,
    pub(crate) size: u64,
    pub(crate) kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) mime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) refs: Option<Vec<String>>,
    pub(crate) path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleSource {
    pub(crate) workspace_id: String,
    pub(crate) exporter_user_id: String,
    pub(crate) exporter_machine_id: String,
    pub(crate) lody_version: String,
    pub(crate) started_at: String,
    pub(crate) finished_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestBody {
    format: String,
    version: u64,
    source: BundleSource,
    rooms: Vec<BundleRoomEntry>,
    blobs: Vec<BundleBlobEntry>,
    gaps: Vec<WorkspaceBundleGap>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleManifest {
    pub(crate) format: String,
    pub(crate) version: u64,
    pub(crate) source: BundleSource,
    pub(crate) rooms: Vec<BundleRoomEntry>,
    pub(crate) blobs: Vec<BundleBlobEntry>,
    pub(crate) gaps: Vec<WorkspaceBundleGap>,
    pub(crate) digest: String,
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Canonical JSON matching TS `manifest.ts#canonicalJson`: object keys sorted by UTF-16 code units.
pub(crate) fn canonical_json(value: &Value) -> PortResult<String> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
        }
        Value::Array(items) => {
            let mut out = String::from("[");
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json(item)?);
            }
            out.push(']');
            Ok(out)
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            let mut out = String::from("{");
            for (idx, (key, item)) in entries.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                let encoded_key = serde_json::to_string(key)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                out.push_str(&encoded_key);
                out.push(':');
                out.push_str(&canonical_json(item)?);
            }
            out.push('}');
            Ok(out)
        }
    }
}

fn validate_manifest_fields(manifest: &BundleManifest) -> PortResult<()> {
    if manifest.source.workspace_id.is_empty()
        || manifest.source.exporter_user_id.is_empty()
        || manifest.source.exporter_machine_id.is_empty()
        || manifest.source.lody_version.is_empty()
        || manifest.source.started_at.is_empty()
        || manifest.source.finished_at.is_empty()
        || !is_sha256_hex(&manifest.digest)
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Bundle manifest is malformed",
        ));
    }
    for room in &manifest.rooms {
        if room.id.is_empty()
            || room.id.len() > 1024
            || room.codec.is_empty()
            || room.codec.len() > 64
            || room.encoding.is_empty()
            || room.encoding.len() > 64
            || !is_sha256_hex(&room.sha256)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Bundle manifest is malformed",
            ));
        }
        for chunk in &room.chunks {
            if chunk.path.is_empty() || !is_sha256_hex(&chunk.sha256) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Bundle manifest is malformed",
                ));
            }
        }
    }
    for blob in &manifest.blobs {
        if !is_sha256_hex(&blob.sha256)
            || blob.kind.is_empty()
            || blob.kind.len() > 32
            || blob.path.is_empty()
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Bundle manifest is malformed",
            ));
        }
    }
    for gap in &manifest.gaps {
        if gap.id.is_empty()
            || gap.id.len() > 1024
            || gap.kind.is_empty()
            || gap.kind.len() > 64
            || gap.reason.is_empty()
            || gap.reason.len() > 1024
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Bundle manifest is malformed",
            ));
        }
    }
    Ok(())
}

pub(crate) fn parse_and_verify_manifest(bytes: &[u8]) -> PortResult<BundleManifest> {
    let raw: Value = serde_json::from_slice(bytes).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "Bundle manifest is not valid JSON",
        )
    })?;
    let Some(obj) = raw.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Not a Lody workspace bundle",
        ));
    };
    if obj.get("format").and_then(Value::as_str) != Some(BUNDLE_FORMAT) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Not a Lody workspace bundle",
        ));
    }
    let version = obj.get("version").and_then(Value::as_u64);
    if version != Some(BUNDLE_VERSION) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "Unsupported bundle version {}; this Lody reads version {BUNDLE_VERSION}",
                obj.get("version")
                    .map(Value::to_string)
                    .unwrap_or_else(|| "unknown".to_string())
            ),
        ));
    }
    let manifest: BundleManifest = serde_json::from_value(raw.clone())
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "Bundle manifest is malformed"))?;
    validate_manifest_fields(&manifest)?;

    let mut body_obj = obj.clone();
    body_obj.remove("digest");
    let body_canonical = canonical_json(&Value::Object(body_obj))?;
    if sha256_hex(body_canonical.as_bytes()) != manifest.digest {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Bundle manifest digest does not match its contents",
        ));
    }
    Ok(manifest)
}

pub(crate) fn assert_destination_absent(destination: &Path) -> PortResult<()> {
    match fs::symlink_metadata(destination) {
        Ok(_) => Err(PortError::new(
            PortErrorKind::Conflict,
            format!("Destination already exists: {}", destination.display()),
        )),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(PortError::new(PortErrorKind::Unavailable, err.to_string())),
    }
}

pub(crate) struct BundleWriter {
    destination: PathBuf,
    partial: PathBuf,
    zip: Option<ZipStoreWriter>,
    chunk_size: usize,
    rooms: Vec<BundleRoomEntry>,
    blobs: BTreeMap<String, BundleBlobEntry>,
    blob_order: Vec<String>,
    gaps: Vec<WorkspaceBundleGap>,
}

impl BundleWriter {
    pub(crate) fn create(destination: &Path) -> PortResult<Self> {
        assert_destination_absent(destination)?;
        let parent = destination.parent().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "export output path must have a parent directory",
            )
        })?;
        fs::create_dir_all(parent)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        let base_name = destination
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("bundle");
        let partial = parent.join(format!(".{base_name}.{}.partial", Uuid::new_v4()));

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts
            .open(&partial)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        Ok(Self {
            destination: destination.to_path_buf(),
            partial,
            zip: Some(ZipStoreWriter::new(file)),
            chunk_size: DEFAULT_CHUNK_SIZE,
            rooms: Vec::new(),
            blobs: BTreeMap::new(),
            blob_order: Vec::new(),
            gaps: Vec::new(),
        })
    }

    pub(crate) fn add_room(
        &mut self,
        id: &str,
        model: WorkspaceBundleRoomModel,
        codec: &str,
        encoding: &str,
        bytes: &[u8],
    ) -> PortResult<()> {
        let Some(zip) = self.zip.as_mut() else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "bundle writer already closed",
            ));
        };
        let whole = sha256_hex(bytes);
        let index = self.rooms.len();
        let mut chunks = Vec::new();
        let mut start = 0usize;
        let mut part = 0usize;
        while start < bytes.len() || part == 0 {
            let end = (start + self.chunk_size).min(bytes.len());
            let chunk = &bytes[start..end];
            let chunk_path = format!("rooms/{}/{index}-{whole}.{part}", model.as_str());
            zip.add(&chunk_path, chunk)?;
            chunks.push(BundleChunk {
                path: chunk_path,
                sha256: sha256_hex(chunk),
                size: chunk.len() as u64,
            });
            start = end;
            part += 1;
        }
        self.rooms.push(BundleRoomEntry {
            id: id.to_string(),
            model,
            codec: codec.to_string(),
            encoding: encoding.to_string(),
            sha256: whole,
            size: bytes.len() as u64,
            chunks,
        });
        Ok(())
    }

    pub(crate) fn add_blob(
        &mut self,
        kind: &str,
        name: Option<String>,
        mime: Option<String>,
        refs: Vec<String>,
        bytes: &[u8],
    ) -> PortResult<String> {
        let digest = sha256_hex(bytes);
        if let Some(existing) = self.blobs.get_mut(&digest) {
            if !refs.is_empty() {
                let mut seen: BTreeSet<String> = existing
                    .refs
                    .get_or_insert_with(Vec::new)
                    .iter()
                    .cloned()
                    .collect();
                let target = existing.refs.get_or_insert_with(Vec::new);
                for r in refs {
                    if seen.insert(r.clone()) {
                        target.push(r);
                    }
                }
            }
            return Ok(digest);
        }

        let Some(zip) = self.zip.as_mut() else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "bundle writer already closed",
            ));
        };
        let blob_path = format!("blobs/sha256/{}/{}", &digest[..2], digest);
        zip.add(&blob_path, bytes)?;
        let refs_opt = if refs.is_empty() {
            None
        } else {
            let mut deduped = Vec::new();
            let mut seen = BTreeSet::new();
            for r in refs {
                if seen.insert(r.clone()) {
                    deduped.push(r);
                }
            }
            Some(deduped)
        };
        self.blobs.insert(
            digest.clone(),
            BundleBlobEntry {
                sha256: digest.clone(),
                size: bytes.len() as u64,
                kind: kind.to_string(),
                name,
                mime,
                refs: refs_opt,
                path: blob_path,
            },
        );
        self.blob_order.push(digest.clone());
        Ok(digest)
    }

    pub(crate) fn add_gap(&mut self, gap: WorkspaceBundleGap) {
        self.gaps.push(gap);
    }

    pub(crate) fn finish(mut self, source: BundleSource) -> PortResult<BundleManifest> {
        let mut blobs = Vec::with_capacity(self.blob_order.len());
        for digest in std::mem::take(&mut self.blob_order) {
            if let Some(blob) = self.blobs.remove(&digest) {
                blobs.push(blob);
            }
        }
        let body = ManifestBody {
            format: BUNDLE_FORMAT.to_string(),
            version: BUNDLE_VERSION,
            source,
            rooms: std::mem::take(&mut self.rooms),
            blobs,
            gaps: std::mem::take(&mut self.gaps),
        };
        let body_val = serde_json::to_value(&body)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let digest = sha256_hex(canonical_json(&body_val)?.as_bytes());
        let manifest = BundleManifest {
            format: body.format,
            version: body.version,
            source: body.source,
            rooms: body.rooms,
            blobs: body.blobs,
            gaps: body.gaps,
            digest,
        };
        let manifest_val = serde_json::to_value(&manifest)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let manifest_json = canonical_json(&manifest_val)?;

        let Some(mut zip) = self.zip.take() else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "bundle writer already closed",
            ));
        };
        zip.add(MANIFEST_PATH, manifest_json.as_bytes())?;
        let file = zip.finish()?;
        drop(file);

        assert_destination_absent(&self.destination)?;
        fs::rename(&self.partial, &self.destination)
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
        Ok(manifest)
    }
}

impl Drop for BundleWriter {
    fn drop(&mut self) {
        drop(self.zip.take());
        if self.partial.exists() {
            lody_telemetry::ResultObserveExt::log_trace_if_err(
                fs::remove_file(&self.partial),
                "workspace_bundle.remove_partial",
            );
        }
    }
}

pub(crate) struct OpenBundle {
    zip: ZipStoreReader,
    pub(crate) manifest: BundleManifest,
}

impl OpenBundle {
    pub(crate) fn open(path: &Path) -> PortResult<Self> {
        let mut zip = ZipStoreReader::open(path)?;
        if !zip.has_entry(MANIFEST_PATH) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Bundle is incomplete: no manifest",
            ));
        }
        let manifest_bytes = zip.read_entry(MANIFEST_PATH, MAX_MANIFEST_BYTES)?;
        let manifest = parse_and_verify_manifest(&manifest_bytes)?;
        Ok(Self { zip, manifest })
    }

    fn read_checked(
        &mut self,
        path: &str,
        expected_sha256: &str,
        expected_size: u64,
    ) -> PortResult<Vec<u8>> {
        let bytes = self.zip.read_entry(path, MAX_ENTRY_BYTES)?;
        if bytes.len() as u64 != expected_size || sha256_hex(&bytes) != expected_sha256 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Bundle entry is corrupt: {path}"),
            ));
        }
        Ok(bytes)
    }

    pub(crate) fn read_room(&mut self, entry: &BundleRoomEntry) -> PortResult<Vec<u8>> {
        let mut out = Vec::with_capacity(usize::try_from(entry.size).unwrap_or(0));
        for chunk in &entry.chunks {
            let part = self.read_checked(&chunk.path, &chunk.sha256, chunk.size)?;
            out.extend_from_slice(&part);
        }
        if out.len() as u64 != entry.size || sha256_hex(&out) != entry.sha256 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("Bundle room is corrupt: {}", entry.id),
            ));
        }
        Ok(out)
    }

    pub(crate) fn read_blob(&mut self, blob: &BundleBlobEntry) -> PortResult<Vec<u8>> {
        self.read_checked(&blob.path, &blob.sha256, blob.size)
    }

    pub(crate) fn verify_all(&mut self) -> PortResult<Vec<Vec<u8>>> {
        let rooms = self.manifest.rooms.clone();
        let mut room_bytes = Vec::with_capacity(rooms.len());
        for room in &rooms {
            room_bytes.push(self.read_room(room)?);
        }
        let blobs = self.manifest.blobs.clone();
        for blob in &blobs {
            drop(self.read_blob(blob)?);
        }
        Ok(room_bytes)
    }
}
