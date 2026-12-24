//! Copies the files of a local workspace to where a cloud workspace keeps them.

use std::path::Path;
use std::{fs, io};

use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};

/// `from` and `to` are the directories that hold `session-files/` and the like. They are the
/// same for a workspace without a folder of its own.
pub(crate) fn copy_workspace_files(
    from: &Path,
    to: &Path,
    source: &WorkspaceId,
    target: &WorkspaceId,
) -> PortResult<()> {
    copy_all(from, to, &source.0, &target.0).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Unavailable,
            "the workspace's files could not be copied",
            err,
        )
    })
}

fn copy_all(from: &Path, to: &Path, source: &str, target: &str) -> io::Result<()> {
    for kind in ["session-files", "today-assets"] {
        let (from, to) = (from.join(kind), to.join(kind));
        copy_dir(&from.join(source), &to.join(target))?;
        if from == to || !from.is_dir() {
            continue;
        }
        for entry in fs::read_dir(&from)? {
            let name = entry?.file_name();
            if name != source {
                copy_dir(&from.join(&name), &to.join(&name))?;
            }
        }
    }
    Ok(())
}

/// Keeps files that exist: they are from an earlier attempt, or newer.
fn copy_dir(from: &Path, to: &Path) -> io::Result<()> {
    if !from.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let (path, copy) = (entry.path(), to.join(entry.file_name()));
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_dir(&path, &copy)?;
        } else if kind.is_file() && !copy.exists() {
            let partial = to.join(format!("{}.moving", entry.file_name().to_string_lossy()));
            fs::copy(&path, &partial)?;
            fs::rename(&partial, &copy)?;
        }
    }
    Ok(())
}
