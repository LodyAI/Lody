//! Windows storage for local MCP grants. Never accept plaintext on this platform.
use lody_win_pipe_acl::{create_private_entry, protect_mcp_record};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const NO_REPARSE: u32 = 0x0020_0000; // FILE_FLAG_OPEN_REPARSE_POINT
const REPARSE: u32 = 0x400;
const BACKUP_SEMANTICS: u32 = 0x0200_0000; // open a directory handle
const LIMIT: u64 = 256 * 1024;

fn checked_open(path: &Path, directory: bool) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(3) // hold directories without FILE_SHARE_DELETE while accessing children
        .custom_flags(NO_REPARSE | if directory { BACKUP_SEMANTICS } else { 0 })
        .open(path)?;
    let m = file.metadata()?;
    if m.file_attributes() & REPARSE != 0
        || if directory {
            !m.is_dir()
        } else {
            !m.is_file() || m.len() > LIMIT
        }
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(file)
}

pub struct McpFile {
    _parents: Vec<File>,
    path: PathBuf,
    slot: String,
}

impl McpFile {
    pub fn open(root: &Path, key: &str, create: bool) -> io::Result<Self> {
        if !root.is_absolute() || key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut path = root.to_owned();
        let mut parents = vec![checked_open(root, true)?];
        for name in ["auth", "mcp"] {
            path.push(name);
            if create {
                match create_private_entry(&path, true) {
                    Ok(_) => (),
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                    Err(e) => return Err(e),
                }
            }
            parents.push(checked_open(&path, true)?);
        }
        path.push(format!("{key}.json"));
        Ok(Self {
            _parents: parents,
            path,
            slot: key.to_owned(),
        })
    }

    pub fn read(&self) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        checked_open(&self.path, false)?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let sealed: serde_json::Value = serde_json::from_slice(&bytes)?;
        let ciphertext = hex::decode(sealed["dpapi"].as_str().ok_or(io::ErrorKind::InvalidData)?)
            .map_err(|_| io::ErrorKind::InvalidData)?;
        protect_mcp_record(&ciphertext, &self.slot, false)
    }

    pub fn save(&self, record: &[u8]) -> io::Result<()> {
        match checked_open(&self.path, false) {
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        let sealed = protect_mcp_record(record, &self.slot, true)?;
        let bytes = serde_json::to_vec(&serde_json::json!({"dpapi":hex::encode(sealed)}))?;
        if bytes.len() as u64 > LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let temp = self
            .path
            .with_extension(format!("{}.tmp", std::process::id()));
        let mut file = create_private_entry(&temp, false)?.ok_or(io::ErrorKind::InvalidData)?;
        let result = file.write_all(&bytes).and_then(|()| file.sync_all());
        drop(file);
        result
            .and_then(|()| std::fs::rename(&temp, &self.path))
            .inspect_err(|_| drop(std::fs::remove_file(&temp)))
    }

    pub fn remove(&self) -> io::Result<()> {
        drop(checked_open(&self.path, false)?);
        std::fs::remove_file(&self.path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_file_is_sealed_per_slot_and_removable() {
        let root = tempfile::tempdir().unwrap();
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let file = McpFile::open(root.path(), &a, true).unwrap();
        file.save(b"synthetic-token").unwrap();
        let disk = std::fs::read_to_string(&file.path).unwrap();
        assert!(!disk.contains("synthetic-token"));
        assert_eq!(file.read().unwrap(), b"synthetic-token");
        let other = McpFile::open(root.path(), &b, false).unwrap();
        std::fs::copy(&file.path, &other.path).unwrap();
        assert!(other.read().is_err());
        file.save(b"rotated").unwrap();
        assert_eq!(file.read().unwrap(), b"rotated");
        file.remove().unwrap();
        assert_eq!(file.read().unwrap_err().kind(), io::ErrorKind::NotFound);
    }
}
