//! Operate relative to a private directory handle, never through a link.
use rustix::fs::{AtFlags, Mode, OFlags, mkdirat, open, openat, renameat, unlinkat};
use rustix::io::Errno;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

const LIMIT: u64 = 256 * 1024;

pub struct McpFile {
    dir: File,
    name: String,
}

fn verify(file: &File, directory: bool) -> io::Result<()> {
    let m = file.metadata()?;
    if m.uid() != rustix::process::geteuid().as_raw()
        || m.mode() & 0o077 != 0
        || if directory {
            !m.is_dir()
        } else {
            !m.is_file() || m.nlink() != 1 || m.len() > LIMIT
        }
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

fn flags() -> OFlags {
    OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK
}

impl McpFile {
    pub fn open(root: &Path, key: &str, create: bool) -> io::Result<Self> {
        if !root.is_absolute() || key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let dirs = flags() | OFlags::RDONLY | OFlags::DIRECTORY;
        let mut dir = File::from(open(root, dirs, Mode::empty())?);
        let m = dir.metadata()?;
        if m.uid() != rustix::process::geteuid().as_raw() || m.mode() & 0o022 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        for name in ["auth", "mcp"] {
            if create {
                match mkdirat(&dir, name, Mode::from_raw_mode(0o700)) {
                    Ok(()) | Err(Errno::EXIST) => (),
                    Err(e) => return Err(e.into()),
                }
            }
            dir = File::from(openat(&dir, name, dirs, Mode::empty())?);
            verify(&dir, true)?;
        }
        Ok(Self {
            dir,
            name: format!("{key}.json"),
        })
    }

    fn existing(&self) -> io::Result<File> {
        let file = File::from(openat(
            &self.dir,
            self.name.as_str(),
            flags() | OFlags::RDONLY,
            Mode::empty(),
        )?);
        verify(&file, false)?;
        Ok(file)
    }

    pub fn read(&self) -> io::Result<Vec<u8>> {
        let mut raw = Vec::new();
        self.existing()?.take(LIMIT + 1).read_to_end(&mut raw)?;
        if raw.len() as u64 > LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(raw)
    }

    pub fn save(&self, record: &[u8]) -> io::Result<()> {
        if record.len() as u64 > LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        match self.existing() {
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let tmp = format!(
            ".{}.{}.{}.tmp",
            self.name,
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        );
        let mut file = File::from(openat(
            &self.dir,
            tmp.as_str(),
            flags() | OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL,
            Mode::from_raw_mode(0o600),
        )?);
        let mut persist = || -> io::Result<()> {
            verify(&file, false)?;
            file.write_all(record)?;
            file.sync_all()?;
            renameat(&self.dir, tmp.as_str(), &self.dir, self.name.as_str())?;
            Ok(())
        };
        persist().inspect_err(|_| {
            if unlinkat(&self.dir, tmp.as_str(), AtFlags::empty()).is_err() {
                lody_telemetry::tracing::warn!("Could not remove temporary MCP credential");
            }
        })
    }

    pub fn remove(&self) -> io::Result<()> {
        drop(self.existing()?);
        unlinkat(&self.dir, self.name.as_str(), AtFlags::empty())?;
        Ok(())
    }
}
