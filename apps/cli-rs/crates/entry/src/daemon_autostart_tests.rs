#[cfg(test)]
mod tests {
    use crate::daemon_autostart::{
        AutostartCommandRunner, AutostartDefinition, AutostartInspection, AutostartPlatform,
        AutostartRemoval, AutostartTarget, autostart_definition, inspect_daemon_autostart,
        register_daemon_autostart, unregister_daemon_autostart,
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
        assert_eq!(plan_runner, crate::DispatchPlan::RunDaemonRunner);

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

        let plan_uninstall = crate::parse_cli_args(&["daemon", "uninstall"].map(str::to_string))
            .expect("daemon uninstall");
        assert_eq!(
            plan_uninstall,
            crate::DispatchPlan::DaemonAutostart {
                action: crate::DaemonAutostartAction::Uninstall,
                service_path: None,
                json: false,
            }
        );
    }
}
