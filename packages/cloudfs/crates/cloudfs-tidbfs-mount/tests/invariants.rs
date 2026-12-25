#![forbid(unsafe_code)]

use cloudfs_core::{
    AccessMode, CloudFsError, FsCredential, MountMode, MountProfile, MountRequest,
    RequestedMountMode, SecretString, VolumePath, VolumeTarget,
};
use cloudfs_tidbfs_mount::{
    ENV_DRIVE9_API_KEY, ENV_DRIVE9_SERVER, HostOs, build_mount_command, build_unmount_command,
};
use std::path::Path;
use std::time::Duration;
use url::Url;

fn sample_request(profile: MountProfile, requested_mode: RequestedMountMode) -> MountRequest {
    let endpoint = Url::parse("https://aws-us-east-1.drive9.ai").expect("valid url");
    let target = VolumeTarget::tidbfs(
        "aws-us-east-1",
        endpoint,
        VolumePath::parse("projects/demo").expect("valid prefix"),
    )
    .expect("valid target");

    MountRequest {
        target,
        mountpoint: Path::new("/mnt/demo").to_path_buf(),
        profile,
        requested_mode,
        access: AccessMode::ReadWrite,
    }
}

#[test]
fn mount_command_isolates_credentials_and_pins_server_against_user_config() {
    let secret_value = "d9_scoped_secret_987654";
    let cred = FsCredential {
        token: SecretString::new(secret_value),
        expires_at_ms: None,
    };
    let req = sample_request(
        MountProfile::CodingWorkspace {
            local_overlay_root: Some(Path::new("/var/tmp/lody-overlay").to_path_buf()),
        },
        RequestedMountMode::Auto,
    );
    let isolated_home = Path::new("/var/tmp/lody-mount/home");

    let spec = build_mount_command(
        Path::new("/usr/local/bin/drive9"),
        &req,
        &cred,
        isolated_home,
        HostOs::Linux,
    )
    .expect("valid linux command spec");

    // Invariant 1: secret token must live in `secret_env` only, never in argv, plain env_set, or Debug output.
    assert!(
        !spec.args.iter().any(|arg| arg.contains(secret_value)),
        "token leaked into process argv"
    );
    assert!(
        !spec.env_set.contains_key(ENV_DRIVE9_API_KEY),
        "token must not be placed in unredacted env_set"
    );
    assert_eq!(
        spec.secret_env
            .get(ENV_DRIVE9_API_KEY)
            .map(SecretString::expose_secret),
        Some(secret_value)
    );
    assert!(
        !format!("{spec:?}").contains(secret_value),
        "token leaked into MountCommandSpec Debug formatting"
    );

    // Invariant 2: regional endpoint is pinned via --server AND user HOME is isolated so
    // an existing ~/.drive9/config can never redirect the token to another server.
    assert!(
        spec.args
            .windows(2)
            .any(|w| w[0] == "--server" && w[1] == "https://aws-us-east-1.drive9.ai")
    );
    assert_eq!(
        spec.env_set.get("HOME").map(String::as_str),
        Some("/var/tmp/lody-mount/home")
    );
    assert_eq!(
        spec.env_set.get(ENV_DRIVE9_SERVER).map(String::as_str),
        Some("https://aws-us-east-1.drive9.ai")
    );

    // Invariant 3: ambient user credentials are stripped from the child process.
    for stripped in [
        "DRIVE9_CONFIG",
        "DRIVE9_VAULT_TOKEN",
        "DRIVE9_PUBLIC_KEY",
        "DRIVE9_PRIVATE_KEY",
        "TI_FS_TOKEN",
    ] {
        assert!(spec.env_remove.iter().any(|k| k == stripped));
    }

    // Invariant 4: FUSE unmount enforces --require-drain in the same isolated HOME.
    let umount_spec = build_unmount_command(
        Path::new("/usr/local/bin/drive9"),
        Path::new("/mnt/demo"),
        true,
        Duration::from_secs(30),
        isolated_home,
        HostOs::Linux,
    );
    assert!(umount_spec.args.contains(&"--require-drain".to_owned()));
    assert_eq!(
        umount_spec.env_set.get("HOME").map(String::as_str),
        Some("/var/tmp/lody-mount/home")
    );
}

#[test]
fn mount_command_enforces_os_and_mode_compatibility() {
    let cred = FsCredential {
        token: SecretString::new("tok"),
        expires_at_ms: None,
    };
    let isolated_home = Path::new("/tmp/isolated-home");

    // Windows + explicit Fuse must fail closed with Unsupported.
    let win_fuse_req = sample_request(MountProfile::ImmediateSync, RequestedMountMode::Fuse);
    let err = build_mount_command(
        Path::new("drive9.exe"),
        &win_fuse_req,
        &cred,
        isolated_home,
        HostOs::Windows,
    )
    .expect_err("Windows FUSE must be rejected");
    assert!(matches!(err, CloudFsError::Unsupported { .. }));

    // macOS Auto resolves to WebDAV in foreground without FUSE-only flags.
    let mac_auto_req = sample_request(MountProfile::ImmediateSync, RequestedMountMode::Auto);
    let mac_spec = build_mount_command(
        Path::new("/usr/local/bin/drive9"),
        &mac_auto_req,
        &cred,
        isolated_home,
        HostOs::MacOs,
    )
    .expect("macOS auto spec");
    assert_eq!(mac_spec.resolved_mode, MountMode::WebDav);
    assert!(mac_spec.args.contains(&"--mode=auto".to_owned()));
    assert!(mac_spec.args.contains(&"--foreground".to_owned()));
    assert!(!mac_spec.args.iter().any(|a| a.starts_with("--durability")));
    assert!(!mac_spec.args.iter().any(|a| a.starts_with("--profile")));
    assert!(!mac_spec.args.contains(&"--local-root".to_owned()));

    // Linux CodingWorkspace FUSE requires local_overlay_root and fails closed without it.
    let linux_missing_overlay = sample_request(
        MountProfile::CodingWorkspace {
            local_overlay_root: None,
        },
        RequestedMountMode::Auto,
    );
    assert!(matches!(
        build_mount_command(
            Path::new("/usr/local/bin/drive9"),
            &linux_missing_overlay,
            &cred,
            isolated_home,
            HostOs::Linux,
        ),
        Err(CloudFsError::InvalidArgument { .. })
    ));

    // Linux CodingWorkspace FUSE with overlay emits the full supervised FUSE flags.
    let linux_ok = sample_request(
        MountProfile::CodingWorkspace {
            local_overlay_root: Some(Path::new("/tmp/overlay").to_path_buf()),
        },
        RequestedMountMode::Auto,
    );
    let linux_spec = build_mount_command(
        Path::new("/usr/local/bin/drive9"),
        &linux_ok,
        &cred,
        isolated_home,
        HostOs::Linux,
    )
    .expect("linux coding workspace spec");
    assert_eq!(linux_spec.resolved_mode, MountMode::Fuse);
    assert!(linux_spec.args.contains(&"--mode=fuse".to_owned()));
    assert!(
        linux_spec
            .args
            .contains(&"--supervise-foreground".to_owned())
    );
    assert!(
        linux_spec
            .args
            .contains(&"--profile=coding-agent".to_owned())
    );
    assert!(linux_spec.args.contains(&"--local-root".to_owned()));
    assert!(linux_spec.args.contains(&":/projects/demo".to_owned()));
}

#[cfg(unix)]
#[tokio::test]
async fn mount_manager_handles_startup_failure_and_retains_ownership_on_failed_unmount() {
    use cloudfs_core::{MountHealth, MountManager, StaticCredentialProvider};
    use cloudfs_tidbfs_mount::{TiDbFsMountConfig, TiDbFsMountManager};
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    use tempfile::TempDir;

    let tmp = TempDir::new().expect("tempdir");
    let fail_mount_flag = tmp.path().join("fail-mount");
    let fail_umount_flag = tmp.path().join("fail-umount");
    let fake_bin = tmp.path().join("fake-drive9.sh");

    let script = format!(
        r#"#!/bin/sh
case " $* " in
  *" mount "*)
    if [ -f "{fail_mount}" ]; then
      echo "simulated mount failure" >&2
      exit 1
    fi
    trap 'exit 0' TERM INT
    while true; do sleep 1; done
    ;;
  *" umount "*)
    if [ -f "{fail_umount}" ]; then
      echo "drain incomplete" >&2
      exit 1
    fi
    exit 0
    ;;
esac
exit 0
"#,
        fail_mount = fail_mount_flag.display(),
        fail_umount = fail_umount_flag.display(),
    );
    std::fs::write(&fake_bin, script).expect("write script");
    std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).expect("chmod +x");

    let mountpoint = tmp.path().join("mnt");
    let make_req = || MountRequest {
        target: VolumeTarget::tidbfs(
            "aws-us-east-1",
            Url::parse("https://aws-us-east-1.drive9.ai").expect("url"),
            VolumePath::root(),
        )
        .expect("target"),
        mountpoint: mountpoint.clone(),
        profile: MountProfile::ImmediateSync,
        requested_mode: RequestedMountMode::Auto,
        access: AccessMode::ReadWrite,
    };

    // 1. Immediate startup exit surfaces stderr diagnostics and fails closed.
    //    `mount()` returns as soon as the child exits, so a generous upper bound avoids
    //    machine-load sensitivity without adding runtime delay.
    let mut fail_cfg = TiDbFsMountConfig::new(&fake_bin, tmp.path().join("scratch-fail"));
    fail_cfg.startup_probe_delay = Duration::from_secs(5);
    let fail_manager =
        TiDbFsMountManager::new(Arc::new(StaticCredentialProvider::new("tok")), fail_cfg);
    std::fs::write(&fail_mount_flag, b"1").expect("arm mount fail");
    let err = fail_manager
        .mount(make_req())
        .await
        .expect_err("immediate exit must fail");
    assert!(
        matches!(err, CloudFsError::Unavailable { ref message } if message.contains("simulated mount failure"))
    );
    std::fs::remove_file(&fail_mount_flag).expect("disarm mount fail");

    // 2. Healthy mount reports Active; failed unmount retains ownership for retry.
    let mut cfg = TiDbFsMountConfig::new(&fake_bin, tmp.path().join("scratch"));
    cfg.startup_probe_delay = Duration::from_millis(100);
    let manager = TiDbFsMountManager::new(Arc::new(StaticCredentialProvider::new("tok")), cfg);
    let mounted = manager.mount(make_req()).await.expect("mount succeeds");
    assert_eq!(
        manager.status(&mounted.id).await.expect("status").health,
        MountHealth::Active
    );

    std::fs::write(&fail_umount_flag, b"1").expect("arm umount fail");
    let umount_err = manager
        .unmount(&mounted.id)
        .await
        .expect_err("failed umount must surface error");
    assert!(matches!(umount_err, CloudFsError::Unavailable { .. }));
    // Ownership MUST remain intact so callers can inspect/retry without losing dirty writes.
    assert_eq!(
        manager
            .status(&mounted.id)
            .await
            .expect("mount still tracked")
            .health,
        MountHealth::Active
    );

    // 3. Disarming umount failure allows clean shutdown and removes ownership.
    std::fs::remove_file(&fail_umount_flag).expect("disarm umount fail");
    manager.shutdown_all().await;
    assert!(
        manager
            .status(&mounted.id)
            .await
            .expect_err("unmounted")
            .is_not_found()
    );
}
