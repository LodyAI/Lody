#[cfg(test)]
mod tests {
    use crate::daemon_autostart::{
        AutostartCommandRunner, AutostartDefinition, AutostartInspection, AutostartPlatform,
        AutostartRemoval, AutostartTarget, autostart_definition, inspect_daemon_autostart,
        register_daemon_autostart, resolve_autostart_program_path, unregister_daemon_autostart,
    };
    use lody_ports::{PortError, PortErrorKind, PortResult};
    use parking_lot::Mutex;
    use std::fs;
    use std::path::PathBuf;

    #[derive(Default)]
    struct RecordingRunner {
        calls: Mutex<Vec<(String, Vec<String>)>>,
        fail_on: Mutex<Option<String>>,
        stdout_override: Mutex<Option<String>>,
    }

    impl AutostartCommandRunner for RecordingRunner {
        fn run_checked(&self, command: &str, args: &[String]) -> PortResult<String> {
            self.calls.lock().push((command.to_string(), args.to_vec()));
            if self.fail_on.lock().as_deref() == Some(command) {
                return Err(PortError::new(PortErrorKind::Unavailable, "injected fail"));
            }
            Ok(self.stdout_override.lock().clone().unwrap_or_default())
        }
    }

    #[test]
    fn darwin_autostart_registers_inspects_preserves_modified_and_unregisters() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = AutostartTarget {
            service: PathBuf::from("/usr/local/bin/lody"),
            data_dir: dir.path().join("data"),
            platform: AutostartPlatform::Darwin,
            home: dir.path().to_path_buf(),
            systemd_directory: None,
            system: false,
            system_root: None,
            uid: 501,
        };
        let runner = RecordingRunner::default();
        let msg = register_daemon_autostart(&target, &runner).expect("register darwin");
        assert!(msg.contains("Login autostart registered:"));

        let AutostartDefinition::Launchd { file, label, .. } =
            autostart_definition(&target).expect("def")
        else {
            panic!("expected launchd definition");
        };
        assert!(file.exists());
        let content = fs::read_to_string(&file).expect("read plist");
        assert!(
            content.contains("<string>/usr/local/bin/lody</string><string>daemon-runner</string>")
        );
        assert!(content.contains("<key>RunAtLoad</key><true/>"));

        // Idempotent re-register succeeds when byte-identical.
        assert!(register_daemon_autostart(&target, &runner).is_ok());
        assert!(matches!(
            inspect_daemon_autostart(&target, &runner).expect("inspect"),
            AutostartInspection::Installed { .. }
        ));

        // User modification is preserved on both register and unregister.
        fs::write(&file, format!("{content}\n<!-- user edit -->")).expect("modify plist");
        assert!(register_daemon_autostart(&target, &runner).is_err());
        assert!(matches!(
            inspect_daemon_autostart(&target, &runner).expect("inspect modified"),
            AutostartInspection::Modified { .. }
        ));
        assert!(matches!(
            unregister_daemon_autostart(&target, &runner).expect("unregister modified"),
            AutostartRemoval::Preserved { .. }
        ));
        assert!(file.exists());

        // Restore exact owned content -> unregister removes plist and invokes launchctl bootout.
        fs::write(&file, &content).expect("restore plist");
        let removed = unregister_daemon_autostart(&target, &runner).expect("unregister owned");
        assert!(matches!(removed, AutostartRemoval::Removed { .. }));
        assert!(!file.exists());
        let calls = runner.calls.lock().clone();
        assert_eq!(
            calls,
            vec![(
                "launchctl".to_string(),
                vec!["bootout".to_string(), format!("gui/501/{label}")]
            )]
        );
        assert!(matches!(
            unregister_daemon_autostart(&target, &runner).expect("unregister absent"),
            AutostartRemoval::Absent { .. }
        ));
    }

    #[test]
    fn linux_systemd_autostart_escapes_percent_runs_systemctl_and_handles_warnings_on_remove() {
        let dir = tempfile::tempdir().expect("tempdir");
        let systemd_dir = dir.path().join("systemd-user");
        let target = AutostartTarget {
            service: PathBuf::from("/opt/lody%1/lody"),
            data_dir: dir.path().join("data%dir"),
            platform: AutostartPlatform::Linux,
            home: dir.path().to_path_buf(),
            systemd_directory: Some(systemd_dir),
            system: false,
            system_root: None,
            uid: 1000,
        };
        let runner = RecordingRunner::default();
        let msg = register_daemon_autostart(&target, &runner).expect("register linux");
        assert!(msg.contains("Headless persistence after logout requires user lingering."));

        let AutostartDefinition::Systemd { file, name, .. } =
            autostart_definition(&target).expect("def")
        else {
            panic!("expected systemd definition");
        };
        let content = fs::read_to_string(&file).expect("read unit");
        assert!(content.contains("ExecStart=\"/opt/lody%%1/lody\" daemon-runner"));
        assert!(content.contains("data%%dir"));
        assert!(content.contains("WantedBy=default.target"));

        let calls = runner.calls.lock().clone();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0].0, "systemctl");
        assert_eq!(calls[1].1, vec!["--user", "daemon-reload"]);
        assert_eq!(
            calls[2].1,
            vec!["--user", "enable", &format!("{name}.service")]
        );

        // Even if systemctl fails during uninstall, the owned unit file is still removed with warnings.
        *runner.fail_on.lock() = Some("systemctl".to_string());
        let removal = unregister_daemon_autostart(&target, &runner).expect("unregister linux");
        match removal {
            AutostartRemoval::Removed { warnings, .. } => assert_eq!(warnings.len(), 2),
            other => panic!("expected Removed with warnings, got {other:?}"),
        }
        assert!(!file.exists());
    }

    #[test]
    fn autostart_rejects_control_characters_and_parses_cli_commands() {
        let target = AutostartTarget {
            service: PathBuf::from("/usr/bin/lody\nrm"),
            data_dir: PathBuf::from("/tmp/data"),
            platform: AutostartPlatform::Linux,
            home: PathBuf::from("/home/u"),
            systemd_directory: None,
            system: false,
            system_root: None,
            uid: 1000,
        };
        assert!(autostart_definition(&target).is_err());

        let plan_runner =
            crate::parse_cli_args(&["daemon-runner"].map(str::to_string)).expect("daemon-runner");
        assert_eq!(
            plan_runner,
            crate::DispatchPlan::RunDaemonRunner {
                resume: true,
                paired_workspace: None
            }
        );

        let plan_install = crate::parse_cli_args(
            &["daemon", "autostart", "install", "--json"].map(str::to_string),
        )
        .expect("autostart install");
        assert_eq!(
            plan_install,
            crate::DispatchPlan::DaemonAutostart {
                action: crate::DaemonAutostartAction::Install,
                service_path: None,
                json: true,
            }
        );

        assert!(
            crate::parse_cli_args(&["daemon", "install"].map(str::to_string)).is_err(),
            "daemon install must not be aliased to autostart install"
        );
        assert!(
            crate::parse_cli_args(&["daemon", "uninstall"].map(str::to_string)).is_err(),
            "daemon uninstall must not be aliased to autostart uninstall"
        );
    }

    #[cfg(unix)]
    #[test]
    fn existing_parent_directory_preserves_permissions_and_program_path_prefers_stable_entry() {
        use std::os::unix::fs::{PermissionsExt as _, symlink};

        let tmp = tempfile::tempdir().expect("tempdir");
        let existing_dir = tmp.path().join("systemd-user");
        fs::create_dir_all(&existing_dir).expect("create existing dir");
        fs::set_permissions(&existing_dir, fs::Permissions::from_mode(0o755))
            .expect("set 0755 on existing dir");

        let target = AutostartTarget {
            service: PathBuf::from("/usr/local/bin/lody"),
            data_dir: tmp.path().join("data"),
            platform: AutostartPlatform::Linux,
            home: tmp.path().to_path_buf(),
            systemd_directory: Some(existing_dir.clone()),
            system: false,
            system_root: None,
            uid: 1000,
        };
        let runner = RecordingRunner::default();
        let res = register_daemon_autostart(&target, &runner).expect("register");
        assert!(!res.is_empty());

        let mode = fs::metadata(&existing_dir)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(
            mode, 0o755,
            "existing parent directory mode must not change"
        );

        // Program path resolution: managed `<data_dir>/rust/bin/lody` symlink beats versioned release exe.
        let data_dir = tmp.path().join("data");
        let release_bin = data_dir
            .join("rust")
            .join("releases")
            .join("abc123")
            .join("lody");
        fs::create_dir_all(release_bin.parent().expect("parent")).expect("create release dir");
        fs::write(&release_bin, b"#!/bin/sh\n").expect("write release bin");
        let managed_bin = data_dir.join("rust").join("bin").join("lody");
        fs::create_dir_all(managed_bin.parent().expect("parent")).expect("create bin dir");
        symlink(&release_bin, &managed_bin).expect("symlink managed bin");

        assert_eq!(
            resolve_autostart_program_path(&data_dir, None, &release_bin),
            managed_bin
        );

        // Outside managed releases, an absolute argv0 symlink pointing to current_exe is preserved.
        let alt_link = tmp.path().join("usr-local-bin-lody");
        symlink(&release_bin, &alt_link).expect("symlink alt");
        let other_data = tmp.path().join("other-data");
        assert_eq!(
            resolve_autostart_program_path(&other_data, Some(&alt_link), &release_bin),
            alt_link
        );
    }
}
