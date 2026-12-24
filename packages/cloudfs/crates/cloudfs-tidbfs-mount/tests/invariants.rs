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

fn sample_request(
    profile: MountProfile,
    requested_mode: RequestedMountMode,
    local_overlay_root: Option<&Path>,
) -> MountRequest {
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
        local_overlay_root: local_overlay_root.map(Path::to_path_buf),
        actor_id: None,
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
        MountProfile::CodingWorkspace,
        RequestedMountMode::Auto,
        Some(Path::new("/var/tmp/lody-overlay")),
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

    // Invariant 1: secret token must never appear in argv or Debug logs.
    assert!(
        !spec.args.iter().any(|arg| arg.contains(secret_value)),
        "token leaked into process argv"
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
        spec.env_set.get(ENV_DRIVE9_API_KEY).map(String::as_str),
        Some(secret_value)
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
    let win_fuse_req = sample_request(MountProfile::ImmediateSync, RequestedMountMode::Fuse, None);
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
    let mac_auto_req = sample_request(MountProfile::ImmediateSync, RequestedMountMode::Auto, None);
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
        MountProfile::CodingWorkspace,
        RequestedMountMode::Auto,
        None,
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
        MountProfile::CodingWorkspace,
        RequestedMountMode::Auto,
        Some(Path::new("/tmp/overlay")),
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
