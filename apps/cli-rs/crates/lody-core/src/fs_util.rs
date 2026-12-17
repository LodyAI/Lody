//! Owner-only atomic file persistence shared by profile, binding, and custody stores.

use lody_telemetry::ResultObserveExt as _;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::Path;

/// Atomically replaces `target` with `bytes` through a unique sibling temp file.
///
/// The temp file is created exclusively with `0o600` on Unix (plain exclusive create
/// elsewhere), flushed with `sync_all`, then renamed over `target`; the parent directory
/// is fsynced on Unix so the rename survives power loss. A failed write or rename removes
/// the temp file so readers never observe partial content.
pub fn write_atomic_0600(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = target.parent().unwrap_or_else(|| Path::new("."));
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let mut suffix = [0u8; 8];
    getrandom::fill(&mut suffix).map_err(|e| std::io::Error::other(e.to_string()))?;
    let temp = dir.join(format!(".{name}.tmp-{}", hex::encode(suffix)));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
    }
    let written = opts.open(&temp).and_then(|mut file| {
        file.write_all(bytes)?;
        file.sync_all()
    });
    if let Err(err) = written.and_then(|()| fs::rename(&temp, target)) {
        fs::remove_file(&temp).log_trace_if_err("core.write_atomic_0600.remove_tmp");
        return Err(err);
    }
    #[cfg(unix)]
    {
        if let Ok(d) = fs::File::open(dir) {
            d.sync_all()
                .log_trace_if_err("core.write_atomic_0600.sync_parent_dir");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_target_owner_only_without_leaving_temp_files() {
        let dir = std::env::temp_dir().join(format!(
            "lody-core-fs-util-{}-{}",
            std::process::id(),
            line!()
        ));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("state.json");
        write_atomic_0600(&target, b"first").unwrap();
        write_atomic_0600(&target, b"second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let entries: Vec<_> = fs::read_dir(&dir).unwrap().collect();
        assert_eq!(
            entries.len(),
            1,
            "temp file must not survive a successful write"
        );
        fs::remove_dir_all(&dir).unwrap();
    }
}
