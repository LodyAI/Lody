use lody_ports::{PortError, PortErrorKind, PortResult};
use std::collections::BTreeSet;
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::Path;
use zip::result::ZipError;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime, ZipArchive, ZipWriter};

fn invalid(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, message)
}

fn io_unavailable(err: impl std::fmt::Display) -> PortError {
    PortError::new(PortErrorKind::Unavailable, err.to_string())
}

/// Store-only ZIP writer matching TS `ZipStoreWriter`: no compression, no timestamps
/// (1980-01-01), unique entry names, ZIP64 once an entry reaches the classic size limit.
pub(crate) struct ZipStoreWriter {
    writer: ZipWriter<BufWriter<File>>,
    names: BTreeSet<String>,
}

impl ZipStoreWriter {
    pub(crate) fn new(file: File) -> Self {
        Self {
            writer: ZipWriter::new(BufWriter::new(file)),
            names: BTreeSet::new(),
        }
    }

    pub(crate) fn add(&mut self, name: &str, bytes: &[u8]) -> PortResult<()> {
        if !self.names.insert(name.to_string()) {
            return Err(invalid(format!("Duplicate bundle entry: {name}")));
        }
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Stored)
            .last_modified_time(DateTime::default())
            .large_file(bytes.len() as u64 >= u64::from(u32::MAX));
        self.writer
            .start_file(name, options)
            .map_err(io_unavailable)?;
        self.writer.write_all(bytes).map_err(io_unavailable)
    }

    pub(crate) fn finish(self) -> PortResult<File> {
        let file = self
            .writer
            .finish()
            .map_err(io_unavailable)?
            .into_inner()
            .map_err(io_unavailable)?;
        file.sync_all().map_err(io_unavailable)?;
        Ok(file)
    }
}

/// Store-only ZIP / ZIP64 reader enforcing safe filenames, no duplicate entries, stored-only
/// entries, a per-entry size cap, and CRC-32 checks (verified by `zip` when an entry is read
/// to its end).
const INITIAL_READ_CAPACITY: usize = 64 * 1024;

pub(crate) struct ZipStoreReader {
    archive: ZipArchive<BufReader<File>>,
}

impl ZipStoreReader {
    pub(crate) fn open(path: &Path) -> PortResult<Self> {
        let file = File::open(path).map_err(|e| {
            PortError::new(PortErrorKind::NotFound, format!("cannot read bundle: {e}"))
        })?;
        let mut archive = ZipArchive::new(BufReader::new(file))
            .map_err(|e| invalid(format!("Cannot read bundle: {e}")))?;
        if archive.has_duplicate_names() {
            return Err(invalid("Duplicate bundle entry"));
        }
        for index in 0..archive.len() {
            let entry = archive
                .by_index_raw(index)
                .map_err(|e| invalid(format!("Cannot read bundle: {e}")))?;
            let name = entry
                .name()
                .map_err(|_| invalid("bundle entry name is not valid UTF-8"))?;
            validate_safe_zip_entry_name(&name)?;
            if entry.encrypted() {
                return Err(invalid(format!("Encrypted bundle entry: {name}")));
            }
            if entry.compression() != CompressionMethod::Stored {
                return Err(invalid(format!("Compressed bundle entry: {name}")));
            }
            if entry.compressed_size() != entry.size() {
                return Err(invalid(format!(
                    "Stored bundle entry size mismatch: {name}"
                )));
            }
        }
        Ok(Self { archive })
    }

    pub(crate) fn has_entry(&self, name: &str) -> bool {
        self.archive.index_for_name(name).is_some()
    }

    pub(crate) fn read_entry(&mut self, name: &str, max_bytes: usize) -> PortResult<Vec<u8>> {
        let mut entry = self.archive.by_name(name).map_err(|e| match e {
            ZipError::FileNotFound => invalid(format!("Bundle entry missing: {name}")),
            other => invalid(format!("Cannot read bundle entry {name}: {other}")),
        })?;
        let expected = entry.size();
        if expected > max_bytes as u64 {
            return Err(invalid(format!(
                "Bundle entry exceeds maximum size: {name}"
            )));
        }
        // The header size is untrusted: bound both the allocation and the read.
        let mut buf = Vec::with_capacity((expected as usize).min(INITIAL_READ_CAPACITY));
        (&mut entry)
            .take(max_bytes as u64 + 1)
            .read_to_end(&mut buf)
            .map_err(|e| {
                invalid(format!(
                    "Bundle entry unreadable or CRC mismatch: {name}: {e}"
                ))
            })?;
        if buf.len() > max_bytes || buf.len() as u64 != expected {
            return Err(invalid(format!("Bundle entry size mismatch: {name}")));
        }
        Ok(buf)
    }
}

fn validate_safe_zip_entry_name(name: &str) -> PortResult<()> {
    if name.is_empty()
        || name.starts_with('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.split('/').any(|seg| seg == "." || seg == "..")
    {
        return Err(invalid(format!("Unsafe bundle entry path: {name}")));
    }
    Ok(())
}
