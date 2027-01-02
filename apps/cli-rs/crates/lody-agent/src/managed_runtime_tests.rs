use super::*;

fn linux_host(arch: &'static str, is_musl: bool) -> HostTarget<'static> {
    HostTarget {
        platform: "linux",
        arch,
        is_musl,
    }
}

#[test]
fn resolves_musl_archives_for_claude_code_and_rejects_antigravity_on_linux_musl() {
    let claude_manifest: MultiPlatformManifest =
        serde_json::from_str(CLAUDE_MANIFEST_JSON).unwrap();
    let agy_manifest: MultiPlatformManifest =
        serde_json::from_str(ANTIGRAVITY_MANIFEST_JSON).unwrap();

    for (agent, arch, expected_key, expected_file) in [
        (
            "claude",
            "x64",
            "linux-x64-musl",
            claude_manifest.artifacts["linux-x64-musl"]
                .file_name
                .as_str(),
        ),
        (
            "claude-code",
            "arm64",
            "linux-arm64-musl",
            claude_manifest.artifacts["linux-arm64-musl"]
                .file_name
                .as_str(),
        ),
    ] {
        let resolved = resolve_archive_with_host(agent, linux_host(arch, true))
            .expect("known agent")
            .expect("musl archive present");
        assert_eq!(resolved.platform_arch, expected_key);
        assert_eq!(resolved.file_name, expected_file);
    }

    // Antigravity dropped upstream Linux musl artifacts and must report unsupported-platform
    // instead of falling back to glibc.
    assert_eq!(
        agy_manifest.artifacts.keys().cloned().collect::<Vec<_>>(),
        vec![
            "darwin-arm64",
            "linux-arm64",
            "linux-x64",
            "win32-arm64",
            "win32-x64",
        ]
    );
    let temp = tempfile::tempdir().unwrap();
    let registry = InFlightRegistry::default();
    for (arch, expected_key) in [("x64", "linux-x64-musl"), ("arm64", "linux-arm64-musl")] {
        let unsupported = resolve_archive_with_host("antigravity", linux_host(arch, true))
            .expect("known agent")
            .expect_err("musl must not fall back to glibc");
        assert_eq!(unsupported, expected_key);

        let status = query_acp_binary_status_with_host(
            &registry,
            temp.path(),
            "antigravity",
            linux_host(arch, true),
        );
        assert_eq!(status.status, "unsupported-platform");
        assert_eq!(status.platform_arch.as_deref(), Some(expected_key));
    }

    // macOS Intel is retired and has no pinned Antigravity archive.
    let intel_unsupported = resolve_archive_with_host(
        "antigravity",
        HostTarget {
            platform: "darwin",
            arch: "x64",
            is_musl: false,
        },
    )
    .expect("known agent")
    .expect_err("darwin-x64 must be unsupported");
    assert_eq!(intel_unsupported, "darwin-x64");

    // Non-musl Linux keeps glibc archive keys.
    let claude_glibc = resolve_archive_with_host("claude-code", linux_host("x64", false))
        .unwrap()
        .unwrap();
    assert_eq!(claude_glibc.platform_arch, "linux-x64");
    assert_eq!(
        claude_glibc.file_name,
        claude_manifest.artifacts["linux-x64"].file_name
    );

    for (host, expected_key) in [
        (
            HostTarget {
                platform: "darwin",
                arch: "arm64",
                is_musl: false,
            },
            "darwin-arm64",
        ),
        (linux_host("x64", false), "linux-x64"),
        (linux_host("arm64", false), "linux-arm64"),
        (
            HostTarget {
                platform: "win32",
                arch: "x64",
                is_musl: false,
            },
            "win32-x64",
        ),
        (
            HostTarget {
                platform: "win32",
                arch: "arm64",
                is_musl: false,
            },
            "win32-arm64",
        ),
    ] {
        let resolved = resolve_archive_with_host("antigravity", host)
            .unwrap()
            .unwrap();
        assert_eq!(resolved.platform_arch, expected_key);
        assert_eq!(
            resolved.file_name,
            agy_manifest.artifacts[expected_key].file_name
        );
    }

    // Other runtimes are unaffected by musl host detection.
    for (agent, expected_platform) in [
        ("codex", "linux-x64"),
        ("grok", "linux-x64"),
        ("grok-build", "linux-arm64"),
        ("devin", "linux-x64"),
        ("pi", "node"),
        ("kimi", "node"),
        ("kimi-code", "node"),
    ] {
        let arch = if agent == "grok-build" {
            "arm64"
        } else {
            "x64"
        };
        let resolved = resolve_archive_with_host(agent, linux_host(arch, true))
            .unwrap()
            .unwrap();
        assert_eq!(
            resolved.platform_arch, expected_platform,
            "{agent} must not append -musl"
        );
    }

    // Non-Linux hosts never select -musl even if is_musl flag were set.
    for (platform, arch, expected) in [
        ("darwin", "arm64", "darwin-arm64"),
        ("darwin", "x64", "darwin-x64"),
        ("win32", "x64", "win32-x64"),
        ("win32", "arm64", "win32-arm64"),
    ] {
        let resolved = resolve_archive_with_host(
            "claude-code",
            HostTarget {
                platform,
                arch,
                is_musl: true,
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(resolved.platform_arch, expected);
    }
}

#[test]
fn missing_manifest_entry_or_unsupported_platform_returns_unsupported_without_glibc_fallback() {
    let partial_manifest = r#"{
        "version": "9.9.9",
        "artifacts": {
            "linux-x64": {
                "fileName": "claude-linux-x64.tar.zst",
                "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "size": 1234
            }
        }
    }"#;
    let missing_musl = resolve_multi_platform_archive(
        "claude-code",
        partial_manifest,
        "claude",
        1,
        linux_host("x64", true),
    )
    .expect("valid manifest json")
    .expect_err("musl must not fall back to glibc linux-x64");
    assert_eq!(missing_musl, "linux-x64-musl");

    // Unsupported OS/arch report `<platform>-<arch>` without `-musl` suffix, matching TS.
    for (agent, host, expected) in [
        (
            "claude-code",
            HostTarget {
                platform: "freebsd",
                arch: "x64",
                is_musl: true,
            },
            "freebsd-x64",
        ),
        ("claude-code", linux_host("riscv64", true), "linux-riscv64"),
        ("pi", linux_host("riscv64", true), "linux-riscv64"),
    ] {
        let err_plat = resolve_archive_with_host(agent, host)
            .unwrap()
            .expect_err("expected unsupported platform");
        assert_eq!(err_plat, expected);
    }

    // `kimi-code` remains platform-independent (`node`) across unsupported hosts, matching TS.
    let kimi = resolve_archive_with_host(
        "kimi-code",
        HostTarget {
            platform: "freebsd",
            arch: "riscv64",
            is_musl: false,
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(kimi.platform_arch, "node");
}

#[test]
fn detects_linux_musl_from_proc_maps_and_rootfs_without_false_positives() {
    let temp = tempfile::tempdir().unwrap();

    // 1. Dynamic musl binary via /proc/self/maps.
    let musl_maps = "7f000000-7f001000 r-xp 00000000 08:01 123 /lib/ld-musl-x86_64.so.1\n";
    assert!(detect_linux_musl(
        Some(musl_maps),
        temp.path(),
        "x64",
        false
    ));

    // 2. Alpine with gcompat maps both ld-musl and ld-linux -> still musl.
    let gcompat_maps = concat!(
        "7f000000-7f001000 r-xp 00000000 08:01 123 /lib/ld-musl-x86_64.so.1\n",
        "7f002000-7f003000 r-xp 00000000 08:01 124 /lib/ld-linux-x86-64.so.2\n",
    );
    assert!(detect_linux_musl(
        Some(gcompat_maps),
        temp.path(),
        "x64",
        false
    ));

    // 3. Dynamic glibc binary (including upgraded `(deleted)` suffix) -> not musl.
    let glibc_maps =
        "7f000000-7f001000 r-xp 00000000 08:01 123 /lib/x86_64-linux-gnu/libc.so.6 (deleted)\n";
    assert!(!detect_linux_musl(
        Some(glibc_maps),
        temp.path(),
        "x64",
        true
    ));

    // 4. Static musl-compiled binary on Ubuntu glibc with `apt install musl` present -> glibc.
    let ubuntu_root = temp.path().join("ubuntu-with-musl-pkg");
    fs::create_dir_all(ubuntu_root.join("lib/x86_64-linux-gnu")).unwrap();
    fs::create_dir_all(ubuntu_root.join("lib64")).unwrap();
    fs::write(ubuntu_root.join("lib/x86_64-linux-gnu/libc.so.6"), b"").unwrap();
    fs::write(ubuntu_root.join("lib64/ld-linux-x86-64.so.2"), b"").unwrap();
    fs::write(ubuntu_root.join("lib/ld-musl-x86_64.so.1"), b"").unwrap();
    assert!(!detect_linux_musl(Some(""), &ubuntu_root, "x64", true));

    // 5. Static binary on Alpine rootfs (even with gcompat ld-linux) -> musl.
    let alpine_root = temp.path().join("alpine");
    fs::create_dir_all(alpine_root.join("etc")).unwrap();
    fs::create_dir_all(alpine_root.join("lib64")).unwrap();
    fs::write(alpine_root.join("etc/alpine-release"), b"3.20.0\n").unwrap();
    fs::write(alpine_root.join("lib64/ld-linux-x86-64.so.2"), b"").unwrap();
    assert!(detect_linux_musl(None, &alpine_root, "x64", false));

    // 6. Minimal musl rootfs without /etc/alpine-release -> musl.
    let minimal_musl = temp.path().join("minimal-musl");
    fs::create_dir_all(minimal_musl.join("lib")).unwrap();
    fs::write(minimal_musl.join("lib/ld-musl-aarch64.so.1"), b"").unwrap();
    assert!(detect_linux_musl(None, &minimal_musl, "arm64", false));

    // 7. Empty rootfs + no proc_maps falls back to compile-time target_env.
    let empty_root = temp.path().join("empty");
    fs::create_dir_all(&empty_root).unwrap();
    assert!(detect_linux_musl(None, &empty_root, "x64", true));
    assert!(!detect_linux_musl(None, &empty_root, "x64", false));
}

#[test]
fn status_and_offline_install_use_musl_cache_slot_without_glibc_cross_contamination() {
    let temp = tempfile::tempdir().unwrap();
    let install_root = temp.path().join("agent-binaries");
    let manifest: MultiPlatformManifest = serde_json::from_str(CLAUDE_MANIFEST_JSON).unwrap();
    let glibc_entry = &manifest.artifacts["linux-x64"];
    let musl_entry = &manifest.artifacts["linux-x64-musl"];

    // Seed only a glibc `linux-x64` installation under install_root.
    let glibc_dir = install_root
        .join("claude-code")
        .join(&manifest.version)
        .join("linux-x64");
    fs::create_dir_all(&glibc_dir).unwrap();
    fs::write(glibc_dir.join("claude"), b"glibc-bin").unwrap();
    fs::write(glibc_dir.join(COMPLETE_MARKER), b"").unwrap();
    fs::write(
        glibc_dir.join("metadata.json"),
        serde_json::to_vec(&InstallMetadataV1 {
            schema_version: 1,
            runtime_name: "claude-code".to_string(),
            runtime_version: manifest.version.clone(),
            platform_arch: "linux-x64".to_string(),
            command: "claude".to_string(),
            min_node_version: None,
            archive_sha256: glibc_entry.sha256.clone(),
            archive_size: glibc_entry.size,
            installed_at: "2026-01-01T00:00:00Z".to_string(),
        })
        .unwrap(),
    )
    .unwrap();

    // A musl host must NOT reuse the glibc installation.
    let reg = InFlightRegistry::default();
    let musl_status =
        query_acp_binary_status_with_host(&reg, &install_root, "claude", linux_host("x64", true));
    assert_eq!(musl_status.status, "not-installed");
    assert_eq!(musl_status.platform_arch.as_deref(), Some("linux-x64-musl"));

    // Offline bundle lookup on musl must demand `linux-x64-musl/<fileName>`.
    let bundle_dir = temp.path().join("offline-bundle");
    let outcome = install_acp_binary_deduped_with_host(
        &reg,
        &ManagedArtifactSource::OfflineBundle {
            bundle_dir: bundle_dir.clone(),
        },
        &install_root,
        None,
        "claude",
        linux_host("x64", true),
        None,
        &|_| {},
    );
    assert!(!outcome.success);
    let err = outcome.error.expect("offline bundle error");
    assert!(err.contains("linux-x64-musl"), "{err}");
    assert!(err.contains(&musl_entry.file_name), "{err}");

    // Seeding `linux-x64-musl` resolves cleanly to the musl command.
    let musl_dir = install_root
        .join("claude-code")
        .join(&manifest.version)
        .join("linux-x64-musl");
    fs::create_dir_all(&musl_dir).unwrap();
    fs::write(musl_dir.join("claude"), b"musl-bin").unwrap();
    fs::write(musl_dir.join(COMPLETE_MARKER), b"").unwrap();
    fs::write(
        musl_dir.join("metadata.json"),
        serde_json::to_vec(&InstallMetadataV1 {
            schema_version: 1,
            runtime_name: "claude-code".to_string(),
            runtime_version: manifest.version.clone(),
            platform_arch: "linux-x64-musl".to_string(),
            command: "claude".to_string(),
            min_node_version: None,
            archive_sha256: musl_entry.sha256.clone(),
            archive_size: musl_entry.size,
            installed_at: "2026-01-01T00:00:00Z".to_string(),
        })
        .unwrap(),
    )
    .unwrap();

    let musl_installed =
        query_acp_binary_status_with_host(&reg, &install_root, "claude", linux_host("x64", true));
    assert_eq!(musl_installed.status, "installed");
    assert_eq!(
        musl_installed.platform_arch.as_deref(),
        Some("linux-x64-musl")
    );
    assert_eq!(
        musl_installed.command.as_deref(),
        Some(musl_dir.join("claude").to_string_lossy().as_ref())
    );

    // Unsupported platform emits `unsupported-platform` and fails install explicitly.
    let events = Mutex::new(Vec::new());
    let unsupported_out = install_acp_binary_deduped_with_host(
        &reg,
        &ManagedArtifactSource::Disabled,
        &install_root,
        None,
        "claude",
        linux_host("riscv64", true),
        None,
        &|ev| events.lock().expect("events lock").push(ev),
    );
    assert!(!unsupported_out.success);
    let events = events.into_inner().expect("events inner");
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].status, "unsupported-platform");
    assert_eq!(events[0].platform_arch.as_deref(), Some("linux-riscv64"));
}

#[test]
fn managed_runtime_update_tracks_available_in_flight_failed_and_preserves_installed_fallback() {
    let manifest: MultiPlatformManifest =
        serde_json::from_str(CLAUDE_MANIFEST_JSON).expect("parse claude manifest");
    let host = linux_host("x64", false);
    let temp = tempfile::tempdir().expect("tempdir");
    let install_root = temp.path().join("agent-binaries");
    let reg = InFlightRegistry::default();

    // 1. Not installed -> runtime_update is available for target version.
    let missing = query_acp_binary_status_with_host(&reg, &install_root, "claude", host);
    assert_eq!(missing.status, "not-installed");
    let ru = missing
        .runtime_update
        .expect("not-installed reports runtime_update");
    assert_eq!(ru.target_version, manifest.version);
    assert_eq!(ru.phase, "available");
    assert_eq!(ru.percent, None);

    // 2. Seed an older reusable version: installed stays on the old version, update is available.
    let old_version = "0.0.1-prev";
    let old_dir = install_root
        .join("claude-code")
        .join(old_version)
        .join("linux-x64");
    fs::create_dir_all(&old_dir).unwrap();
    fs::write(old_dir.join("claude"), b"old-claude-bin").unwrap();
    fs::write(old_dir.join(COMPLETE_MARKER), b"").unwrap();
    fs::write(
        old_dir.join("metadata.json"),
        serde_json::to_vec(&InstallMetadataV1 {
            schema_version: 1,
            runtime_name: "claude-code".to_string(),
            runtime_version: old_version.to_string(),
            platform_arch: "linux-x64".to_string(),
            command: "claude".to_string(),
            min_node_version: None,
            archive_sha256: "0".repeat(64),
            archive_size: 14,
            installed_at: "2026-01-01T00:00:00Z".to_string(),
        })
        .unwrap(),
    )
    .unwrap();

    let with_old = query_acp_binary_status_with_host(&reg, &install_root, "claude", host);
    assert_eq!(with_old.status, "installed");
    assert_eq!(with_old.version.as_deref(), Some(old_version));
    let old_cmd = old_dir.join("claude").to_string_lossy().into_owned();
    assert_eq!(with_old.command.as_deref(), Some(old_cmd.as_str()));
    let ru = with_old
        .runtime_update
        .expect("outdated installed reports runtime_update");
    assert_eq!(ru.target_version, manifest.version);
    assert_eq!(ru.phase, "available");

    // 3. Failed install leaves the installed old version working and reports phase = "failed".
    let failed = install_acp_binary_deduped_with_host(
        &reg,
        &ManagedArtifactSource::OfflineBundle {
            bundle_dir: temp.path().join("missing-bundle"),
        },
        &install_root,
        None,
        "claude",
        host,
        None,
        &|_| {},
    );
    assert!(!failed.success);
    assert!(old_dir.join("claude").exists());

    let after_fail = query_acp_binary_status_with_host(&reg, &install_root, "claude", host);
    assert_eq!(after_fail.status, "installed");
    assert_eq!(after_fail.version.as_deref(), Some(old_version));
    assert_eq!(after_fail.command.as_deref(), Some(old_cmd.as_str()));
    let ru = after_fail
        .runtime_update
        .expect("failed install keeps runtime_update");
    assert_eq!(ru.target_version, manifest.version);
    assert_eq!(ru.phase, "failed");

    // 4. Active in-flight update reports live phase and percent.
    let key = format!("claude-code:{}:linux-x64", manifest.version);
    let slot = Arc::new((
        Mutex::new(InFlightState {
            done: false,
            outcome: None,
            listeners: Vec::new(),
            phase: "downloading".to_string(),
            percent: Some(42),
        }),
        Condvar::new(),
    ));
    reg.entries
        .lock()
        .expect("entries")
        .insert(key.clone(), slot);
    let in_flight = query_acp_binary_status_with_host(&reg, &install_root, "claude", host);
    assert_eq!(in_flight.status, "installed");
    assert_eq!(in_flight.version.as_deref(), Some(old_version));
    let ru = in_flight
        .runtime_update
        .expect("in-flight update reports runtime_update");
    assert_eq!(ru.target_version, manifest.version);
    assert_eq!(ru.phase, "downloading");
    assert_eq!(ru.percent, Some(42));
    reg.entries.lock().expect("entries").remove(&key);

    // 5. Once current target version is installed, runtime_update is None.
    let entry = manifest
        .artifacts
        .get("linux-x64")
        .expect("linux-x64 entry");
    let cur_dir = install_root
        .join("claude-code")
        .join(&manifest.version)
        .join("linux-x64");
    fs::create_dir_all(&cur_dir).unwrap();
    fs::write(cur_dir.join("claude"), b"new-claude-bin").unwrap();
    fs::write(cur_dir.join(COMPLETE_MARKER), b"").unwrap();
    fs::write(
        cur_dir.join("metadata.json"),
        serde_json::to_vec(&InstallMetadataV1 {
            schema_version: 1,
            runtime_name: "claude-code".to_string(),
            runtime_version: manifest.version.clone(),
            platform_arch: "linux-x64".to_string(),
            command: "claude".to_string(),
            min_node_version: None,
            archive_sha256: entry.sha256.clone(),
            archive_size: entry.size,
            installed_at: "2026-01-02T00:00:00Z".to_string(),
        })
        .unwrap(),
    )
    .unwrap();
    let up_to_date = query_acp_binary_status_with_host(&reg, &install_root, "claude", host);
    assert_eq!(up_to_date.status, "installed");
    assert_eq!(
        up_to_date.version.as_deref(),
        Some(manifest.version.as_str())
    );
    assert_eq!(up_to_date.runtime_update, None);

    // 6. Unsupported platform has no runtime_update.
    let unsupported = query_acp_binary_status_with_host(
        &reg,
        &install_root,
        "claude",
        linux_host("riscv64", true),
    );
    assert_eq!(unsupported.status, "unsupported-platform");
    assert_eq!(unsupported.runtime_update, None);
}

fn seed_claude_install(
    install_root: &Path,
    version: &str,
    platform_arch: &str,
    installed_at: &str,
    sha256: &str,
    size: u64,
) -> PathBuf {
    let dir = install_root
        .join("claude-code")
        .join(version)
        .join(platform_arch);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("claude"), b"bin").unwrap();
    fs::write(dir.join(COMPLETE_MARKER), b"").unwrap();
    fs::write(
        dir.join("metadata.json"),
        serde_json::to_vec(&InstallMetadataV1 {
            schema_version: 1,
            runtime_name: "claude-code".to_string(),
            runtime_version: version.to_string(),
            platform_arch: platform_arch.to_string(),
            command: "claude".to_string(),
            min_node_version: None,
            archive_sha256: sha256.to_string(),
            archive_size: size,
            installed_at: installed_at.to_string(),
        })
        .unwrap(),
    )
    .unwrap();
    dir
}

#[test]
fn list_available_updates_returns_only_installed_stale_runtimes() {
    let temp = tempfile::tempdir().unwrap();
    let install_root = temp.path().join("runtimes");
    let host = linux_host("x64", false);

    // Nothing installed -> no updates.
    assert!(list_available_updates_with_host(&install_root, host).is_empty());

    // Install an older claude-code version -> reported as available update.
    let manifest: MultiPlatformManifest = serde_json::from_str(CLAUDE_MANIFEST_JSON).unwrap();
    let entry = &manifest.artifacts["linux-x64"];
    seed_claude_install(
        &install_root,
        "0.0.1-old",
        "linux-x64",
        "2026-01-01T00:00:00Z",
        "0000000000000000000000000000000000000000000000000000000000000001",
        3,
    );
    let updates = list_available_updates_with_host(&install_root, host);
    assert_eq!(
        updates,
        vec![("claude-code".to_string(), manifest.version.clone())]
    );

    // Once target version is installed -> no longer listed.
    seed_claude_install(
        &install_root,
        &manifest.version,
        "linux-x64",
        "2026-01-02T00:00:00Z",
        &entry.sha256,
        entry.size,
    );
    assert!(list_available_updates_with_host(&install_root, host).is_empty());
}

#[test]
fn prune_superseded_versions_keeps_target_fallback_repair_and_corrupt_dirs() {
    let temp = tempfile::tempdir().unwrap();
    let install_root = temp.path().join("runtimes");
    let host = linux_host("x64", false);
    let manifest: MultiPlatformManifest = serde_json::from_str(CLAUDE_MANIFEST_JSON).unwrap();
    let entry = &manifest.artifacts["linux-x64"];

    // Target (current), newest previous (fallback), and an older superseded version.
    seed_claude_install(
        &install_root,
        &manifest.version,
        "linux-x64",
        "2026-01-03T00:00:00Z",
        &entry.sha256,
        entry.size,
    );
    seed_claude_install(
        &install_root,
        "0.0.2-prev",
        "linux-x64",
        "2026-01-02T00:00:00Z",
        "0000000000000000000000000000000000000000000000000000000000000002",
        3,
    );
    seed_claude_install(
        &install_root,
        "0.0.1-oldest",
        "linux-x64",
        "2026-01-01T00:00:00Z",
        "0000000000000000000000000000000000000000000000000000000000000001",
        3,
    );

    // A version dir containing a `.gen-*` repair tree must not be pruned.
    let repair_ver = install_root.join("claude-code").join("0.0.0-repair");
    fs::create_dir_all(repair_ver.join("linux-x64.gen-abc")).unwrap();

    // A corrupt/unreadable version dir without valid metadata must not be pruned.
    let corrupt_ver = install_root.join("claude-code").join("0.0.0-corrupt");
    fs::create_dir_all(corrupt_ver.join("linux-x64")).unwrap();
    fs::write(corrupt_ver.join("linux-x64").join("metadata.json"), b"{").unwrap();

    prune_superseded_versions_with_host(&install_root, "claude-code", host);

    let root = install_root.join("claude-code");
    assert!(root.join(&manifest.version).exists(), "target must remain");
    assert!(
        root.join("0.0.2-prev").exists(),
        "most-recent fallback must remain to protect running sessions"
    );
    assert!(
        !root.join("0.0.1-oldest").exists(),
        "older superseded valid version must be pruned"
    );
    assert!(repair_ver.exists(), "repair tree must not be pruned");
    assert!(corrupt_ver.exists(), "corrupt dir must not be pruned");
}

#[test]
fn install_cancellable_aborts_immediately_when_cancelled_and_preserves_existing() {
    let temp = tempfile::tempdir().unwrap();
    let install_root = temp.path().join("runtimes");
    let host = linux_host("x64", false);
    seed_claude_install(
        &install_root,
        "0.0.1-old",
        "linux-x64",
        "2026-01-01T00:00:00Z",
        "0000000000000000000000000000000000000000000000000000000000000001",
        3,
    );

    let reg = InFlightRegistry::default();
    let cancel = std::sync::atomic::AtomicBool::new(true);
    let outcome = install_acp_binary_deduped_with_host(
        &reg,
        &ManagedArtifactSource::Disabled,
        &install_root,
        None,
        "claude-code",
        host,
        Some(&cancel),
        &|_| {},
    );
    assert!(!outcome.success);
    assert!(
        install_root.join("claude-code").join("0.0.1-old").exists(),
        "existing installation must remain intact after cancelled update"
    );
}

#[cfg(unix)]
#[test]
fn detect_node_version_for_env_uses_login_shell_path_when_system_path_lacks_node() {
    let temp = tempfile::tempdir().unwrap();
    let empty_sys_bin = temp.path().join("sys-bin");
    let shell_bin = temp.path().join("shell-bin");
    fs::create_dir_all(&empty_sys_bin).unwrap();
    fs::create_dir_all(&shell_bin).unwrap();

    let fake_node = shell_bin.join("node");
    write_executable_script(&fake_node, "echo v22.19.0");

    let mut base_env = BTreeMap::new();
    base_env.insert("PATH".to_string(), empty_sys_bin.display().to_string());

    // System PATH without node returns None (and does not poison later calls).
    assert_eq!(detect_node_version_for_env(&base_env, None), None);

    // Login-shell PATH with a new enough node resolves its version.
    let mut shell_env = BTreeMap::new();
    shell_env.insert("PATH".to_string(), shell_bin.display().to_string());
    assert_eq!(
        detect_node_version_for_env(&base_env, Some(&shell_env)),
        Some("22.19.0".to_string())
    );
}

#[cfg(unix)]
fn write_executable_script(path: &Path, body: &str) {
    // Write and chmod inside a waited-on child so the test process never holds
    // a writable fd that a parallel fork() could inherit and trigger ETXTBSY on Linux.
    let mut child = Command::new("/bin/sh")
        .args([
            "-c",
            "PATH=/usr/bin:/bin:$PATH; cat > \"$1.tmp\" && chmod 0755 \"$1.tmp\" && mv -f \"$1.tmp\" \"$1\"",
            "sh",
        ])
        .arg(path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn script writer");
    {
        let mut stdin = child.stdin.take().expect("script writer stdin");
        stdin
            .write_all(format!("#!/bin/sh\n{body}\n").as_bytes())
            .expect("write script body");
    }
    let output = child.wait_with_output().expect("wait script writer");
    assert!(
        output.status.success(),
        "script writer failed for {}: {}",
        path.display(),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(unix)]
fn shim_path_with_system_bins(shim_bin: &Path) -> String {
    format!("{}:/usr/bin:/bin", shim_bin.display())
}

#[cfg(unix)]
fn read_pid_file(pid_file: &Path, label: &str) -> u32 {
    fs::read_to_string(pid_file)
        .unwrap_or_else(|e| panic!("read {label} pid file {}: {e}", pid_file.display()))
        .trim()
        .parse()
        .unwrap_or_else(|e| panic!("parse {label} pid from {}: {e}", pid_file.display()))
}

#[cfg(unix)]
fn assert_pid_reaped_immediately(pid: u32, label: &str) {
    let raw_pid = rustix::process::Pid::from_raw(i32::try_from(pid).expect("pid fits i32"))
        .expect("non-zero pid");
    assert_eq!(
        rustix::process::test_kill_process(raw_pid),
        Err(rustix::io::Errno::SRCH),
        "{label} child {pid} must be killed and reaped (no zombie)"
    );
}

#[cfg(unix)]
fn assert_pid_and_pgid_gone_bounded(pgid: u32, extra_pid: Option<u32>) {
    let extra_raw = extra_pid
        .map(|p| rustix::process::Pid::from_raw(i32::try_from(p).expect("pid fits i32")).unwrap());
    let mut pgid_dead = false;
    let mut extra_dead = extra_raw.is_none();
    for _ in 0..100 {
        pgid_dead = !crate::session::process::pgid_alive(pgid);
        extra_dead = match extra_raw {
            Some(raw) => rustix::process::test_kill_process(raw) == Err(rustix::io::Errno::SRCH),
            None => true,
        };
        if pgid_dead && extra_dead {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        pgid_dead,
        "timed-out node probe process group {pgid} must have no surviving grandchildren"
    );
    if let Some(pid) = extra_pid {
        assert!(
            extra_dead,
            "timed-out node probe grandchild {pid} must be killed"
        );
    }
}

#[cfg(unix)]
#[test]
#[allow(clippy::disallowed_methods)]
fn detect_node_version_for_env_times_out_and_reaps_hanging_node_shim() {
    let temp = tempfile::tempdir().unwrap();
    let shim_bin = temp.path().join("shim-bin");
    fs::create_dir_all(&shim_bin).unwrap();
    let pid_file = temp.path().join("hang.pid");
    let fake_node = shim_bin.join("node");
    write_executable_script(
        &fake_node,
        &format!("printf '%s\\n' \"$$\" > '{}'\nsleep 60", pid_file.display()),
    );

    let mut base_env = BTreeMap::new();
    base_env.insert("PATH".to_string(), shim_path_with_system_bins(&shim_bin));

    let started = std::time::Instant::now();
    let result = detect_node_version_for_env_with_timeout_and_ready_file(
        &base_env,
        None,
        Duration::from_millis(300),
        Some(&pid_file),
    );
    let elapsed = started.elapsed();

    assert_eq!(result, None);
    assert!(
        elapsed >= Duration::from_millis(250),
        "expected real timeout (not early exit): {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(8),
        "hanging node probe took too long: {elapsed:?}"
    );
    let pid = read_pid_file(&pid_file, "hanging node shim");
    assert_pid_reaped_immediately(pid, "hanging node shim");
    assert_pid_and_pgid_gone_bounded(pid, None);
}

#[cfg(unix)]
#[test]
#[allow(clippy::disallowed_methods)]
fn detect_node_version_for_env_reaps_shim_that_closes_stdout_without_exiting() {
    let temp = tempfile::tempdir().unwrap();
    let shim_bin = temp.path().join("shim-bin");
    fs::create_dir_all(&shim_bin).unwrap();
    let pid_file = temp.path().join("closed.pid");
    let fake_node = shim_bin.join("node");
    write_executable_script(
        &fake_node,
        &format!(
            "printf '%s\\n' \"$$\" > '{}'\nexec >/dev/null\nsleep 60",
            pid_file.display()
        ),
    );

    let mut base_env = BTreeMap::new();
    base_env.insert("PATH".to_string(), shim_path_with_system_bins(&shim_bin));

    let started = std::time::Instant::now();
    let result = detect_node_version_for_env_with_timeout(&base_env, None, Duration::from_secs(10));
    let elapsed = started.elapsed();

    assert_eq!(result, None);
    assert!(
        elapsed >= Duration::from_millis(200),
        "expected exit-grace timeout (not early exit): {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(8),
        "closed-stdout shim waited past exit grace: {elapsed:?}"
    );
    let pid = read_pid_file(&pid_file, "closed-stdout node shim");
    assert_pid_reaped_immediately(pid, "closed-stdout node shim");
    assert_pid_and_pgid_gone_bounded(pid, None);
}

#[cfg(unix)]
#[test]
#[allow(clippy::disallowed_methods)]
fn detect_node_version_for_env_times_out_and_kills_grandchild_holding_stdout_open() {
    let temp = tempfile::tempdir().unwrap();
    let shim_bin = temp.path().join("shim-bin");
    fs::create_dir_all(&shim_bin).unwrap();
    let parent_pid_file = temp.path().join("parent.pid");
    let grandchild_pid_file = temp.path().join("grandchild.pid");
    let fake_node = shim_bin.join("node");
    write_executable_script(
        &fake_node,
        &format!(
            "printf '%s\\n' \"$$\" > '{}'\nsleep 60 &\nprintf '%s\\n' \"$!\" > '{}'\nprintf 'v24.22.1\\n'\nexit 0",
            parent_pid_file.display(),
            grandchild_pid_file.display()
        ),
    );

    let mut base_env = BTreeMap::new();
    base_env.insert("PATH".to_string(), shim_path_with_system_bins(&shim_bin));

    let started = std::time::Instant::now();
    let result = detect_node_version_for_env_with_timeout_and_ready_file(
        &base_env,
        None,
        Duration::from_millis(300),
        Some(&grandchild_pid_file),
    );
    let elapsed = started.elapsed();

    assert_eq!(result, None);
    assert!(
        elapsed >= Duration::from_millis(250),
        "expected reader to block on grandchild stdout until timeout: {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(8),
        "grandchild-holding-stdout probe hung past timeout: {elapsed:?}"
    );
    let parent_pid = read_pid_file(&parent_pid_file, "exited parent shim");
    let grandchild_pid = read_pid_file(&grandchild_pid_file, "grandchild sleep");
    assert_pid_reaped_immediately(parent_pid, "exited parent shim");
    assert_pid_and_pgid_gone_bounded(parent_pid, Some(grandchild_pid));
}

#[cfg(unix)]
#[test]
fn detect_node_version_for_env_returns_parsed_semver_for_fast_node() {
    let temp = tempfile::tempdir().unwrap();
    let shim_bin = temp.path().join("shim-bin");
    fs::create_dir_all(&shim_bin).unwrap();
    let fake_node = shim_bin.join("node");
    write_executable_script(&fake_node, "echo v24.22.1");

    let mut base_env = BTreeMap::new();
    base_env.insert("PATH".to_string(), shim_bin.display().to_string());

    assert_eq!(
        detect_node_version_for_env(&base_env, None),
        Some("24.22.1".to_string())
    );
    assert_eq!(parse_semver_triple("24.22.1"), Some((24, 22, 1)));

    write_executable_script(&fake_node, "exit 1");
    assert_eq!(detect_node_version_for_env(&base_env, None), None);
}
