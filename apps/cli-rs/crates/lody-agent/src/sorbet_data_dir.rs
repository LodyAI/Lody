//! Sorbet's user-level store location and its one-release Lody migration.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// MIGRATION (remove in the next release): earlier Lody builds kept Sorbet state at
/// `<LodyDataDir>/sorbet`. Move that store as a whole into Sorbet's own data directory
/// once, and never replace a Sorbet directory that already holds content.
///
/// Returns `true` only when this call moved the legacy directory.
pub fn migrate_legacy_sorbet_data_directory(legacy: &Path, target: &Path) -> io::Result<bool> {
    if legacy == target || !legacy.is_dir() {
        return Ok(false);
    }
    if target_has_content(target)? {
        return Ok(false);
    }
    if let Ok(metadata) = fs::symlink_metadata(target) {
        if !metadata.is_dir() {
            return Ok(false);
        }
        fs::remove_dir_all(target)?;
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::rename(legacy, target) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::CrossesDevices => {
            copy_tree_atomically(legacy, target)?;
            fs::remove_dir_all(legacy)?;
            Ok(true)
        }
        Err(error) => Err(error),
    }
}

fn target_has_content(target: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(target) {
        Ok(metadata) if metadata.is_dir() => Ok(fs::read_dir(target)?.next().is_some()),
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn copy_tree_atomically(source: &Path, target: &Path) -> io::Result<()> {
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "sorbet".to_string());
    let staging: PathBuf =
        target.with_file_name(format!(".{name}.migrating-{}", std::process::id()));
    if staging.exists() {
        fs::remove_dir_all(&staging)?;
    }
    let copied = copy_dir_all(source, &staging);
    if copied.is_err() {
        let _cleanup = fs::remove_dir_all(&staging);
        return copied;
    }
    if let Err(error) = fs::rename(&staging, target) {
        let _cleanup = fs::remove_dir_all(&staging);
        return Err(error);
    }
    Ok(())
}

fn copy_dir_all(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let destination = target.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_all(&entry.path(), &destination)?;
        } else {
            fs::copy(entry.path(), &destination)?;
        }
    }
    if let Ok(metadata) = fs::metadata(source) {
        let _permissions = fs::set_permissions(target, metadata.permissions());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn moves_a_legacy_store_into_the_sorbet_directory() {
        let root = tempfile::tempdir().expect("tempdir");
        let legacy = root.path().join("lody/sorbet");
        let target = root.path().join("home/.sorbet");
        fs::create_dir_all(legacy.join("units")).expect("legacy dir");
        fs::write(legacy.join("providers.json"), "{\"providers\":[]}").expect("providers");
        fs::write(legacy.join("units/session"), "data").expect("unit");

        assert!(migrate_legacy_sorbet_data_directory(&legacy, &target).expect("migrate"));

        assert!(!legacy.exists());
        assert_eq!(
            fs::read_to_string(target.join("providers.json")).expect("moved providers"),
            "{\"providers\":[]}"
        );
        assert_eq!(
            fs::read_to_string(target.join("units/session")).expect("moved unit"),
            "data"
        );
    }

    #[test]
    fn keeps_both_stores_when_the_sorbet_directory_already_has_content() {
        let root = tempfile::tempdir().expect("tempdir");
        let legacy = root.path().join("lody/sorbet");
        let target = root.path().join("home/.sorbet");
        fs::create_dir_all(&legacy).expect("legacy dir");
        fs::write(legacy.join("providers.json"), "legacy").expect("legacy file");
        fs::create_dir_all(&target).expect("target dir");
        fs::write(target.join("providers.json"), "user").expect("target file");

        assert!(!migrate_legacy_sorbet_data_directory(&legacy, &target).expect("migrate"));

        assert_eq!(
            fs::read_to_string(legacy.join("providers.json")).expect("legacy"),
            "legacy"
        );
        assert_eq!(
            fs::read_to_string(target.join("providers.json")).expect("target"),
            "user"
        );
    }

    #[test]
    fn replaces_an_empty_sorbet_directory_and_ignores_missing_legacy_state() {
        let root = tempfile::tempdir().expect("tempdir");
        let legacy = root.path().join("lody/sorbet");
        let target = root.path().join("home/.sorbet");
        fs::create_dir_all(&target).expect("target dir");
        assert!(!migrate_legacy_sorbet_data_directory(&legacy, &target).expect("no legacy"));

        fs::create_dir_all(&legacy).expect("legacy dir");
        fs::write(legacy.join("credentials.json"), "legacy").expect("credentials");
        assert!(migrate_legacy_sorbet_data_directory(&legacy, &target).expect("migrate"));
        assert_eq!(
            fs::read_to_string(target.join("credentials.json")).expect("moved credentials"),
            "legacy"
        );
    }

    #[test]
    fn leaves_the_store_alone_when_lody_and_sorbet_share_the_same_path() {
        let root = tempfile::tempdir().expect("tempdir");
        let store = root.path().join("sorbet");
        fs::create_dir_all(&store).expect("store");
        fs::write(store.join("providers.json"), "same").expect("providers");
        assert!(!migrate_legacy_sorbet_data_directory(&store, &store).expect("same path"));
        assert_eq!(
            fs::read_to_string(store.join("providers.json")).expect("providers"),
            "same"
        );
    }
}
