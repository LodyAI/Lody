#[cfg(test)]
mod tests {
    use crate::machine_metadata_prefs::{
        desktop_usage_choice_with_env, format_e2ee_device_label, parse_darwin_product_version,
        parse_linux_pretty_name, publish_machine_device_note_once, publish_machine_dotlody_path,
        usage_sharing_path, usage_sharing_revision_with_env, write_usage_sharing,
    };
    use lody_app::WorkspaceId;
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, PortResult,
    };
    use parking_lot::Mutex;
    use serde_json::Value;
    use std::collections::BTreeMap;
    use std::fs;

    type FlockRowKey = (String, String, Vec<String>);

    #[derive(Default)]
    struct MemoryFlockDataPlane {
        rows: Mutex<BTreeMap<FlockRowKey, Value>>,
        write_calls: Mutex<usize>,
    }

    impl DataPlaneSyncPort for MemoryFlockDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }

        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn flock_scan_prefix(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            prefix: &[&str],
        ) -> PortResult<Vec<(Vec<String>, Value)>> {
            let DataPlaneRoom::FlockDoc { flock_doc_id } = room else {
                return Ok(Vec::new());
            };
            let pfx: Vec<String> = prefix.iter().map(|s| (*s).to_string()).collect();
            Ok(self
                .rows
                .lock()
                .iter()
                .filter(|((w, doc, k), _)| w == &ws.0 && doc == flock_doc_id && k.starts_with(&pfx))
                .map(|((_, _, k), v)| (k.clone(), v.clone()))
                .collect())
        }

        fn flock_put_batch(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            entries: &[(&[&str], &Value)],
        ) -> PortResult<()> {
            let DataPlaneRoom::FlockDoc { flock_doc_id } = room else {
                return Ok(());
            };
            *self.write_calls.lock() += 1;
            let mut rows = self.rows.lock();
            for (k, v) in entries {
                let key: Vec<String> = k.iter().map(|s| (*s).to_string()).collect();
                rows.insert((ws.0.clone(), flock_doc_id.clone(), key), (*v).clone());
            }
            Ok(())
        }
    }

    #[test]
    fn usage_sharing_preference_matches_ts_file_format_and_env_overrides() {
        let dir = tempfile::tempdir().expect("tempdir");

        // Absent file -> default revision, undecided desktop choice.
        assert_eq!(
            usage_sharing_revision_with_env(dir.path(), false, false).as_deref(),
            Some("default")
        );
        assert_eq!(
            usage_sharing_revision_with_env(dir.path(), true, false),
            None
        );
        assert_eq!(desktop_usage_choice_with_env(dir.path(), false), None);

        // Enable -> writes `on:<uuid>` and reports enabled.
        write_usage_sharing(dir.path(), true).expect("write enabled");
        let raw = fs::read_to_string(usage_sharing_path(dir.path())).expect("read pref");
        assert!(raw.starts_with("on:"));
        assert_eq!(raw.len(), 3 + 36);
        assert_eq!(desktop_usage_choice_with_env(dir.path(), false), Some(true));
        assert_eq!(
            usage_sharing_revision_with_env(dir.path(), true, false).as_deref(),
            Some(raw.as_str())
        );

        // Env disable overrides stored `on:<uuid>`.
        assert_eq!(desktop_usage_choice_with_env(dir.path(), true), Some(false));
        assert_eq!(
            usage_sharing_revision_with_env(dir.path(), false, true),
            None
        );

        // Disable -> writes `off`.
        write_usage_sharing(dir.path(), false).expect("write disabled");
        assert_eq!(
            fs::read_to_string(usage_sharing_path(dir.path())).expect("read off"),
            "off"
        );
        assert_eq!(
            desktop_usage_choice_with_env(dir.path(), false),
            Some(false)
        );
    }

    #[test]
    fn machine_dotlody_path_publishes_once_and_skips_redundant_writes() {
        let dp = MemoryFlockDataPlane::default();
        let ws = WorkspaceId("ws-1".to_string());
        let data_dir = std::path::Path::new("/home/u/.lody");

        assert!(publish_machine_dotlody_path(&dp, &ws, "m1", data_dir).expect("first publish"));
        assert_eq!(*dp.write_calls.lock(), 1);
        // Second call with same path is a no-op.
        assert!(!publish_machine_dotlody_path(&dp, &ws, "m1", data_dir).expect("idempotent"));
        assert_eq!(*dp.write_calls.lock(), 1);

        let stored = dp
            .rows
            .lock()
            .get(&(
                "ws-1".to_string(),
                "ws-1:mf:m1".to_string(),
                vec!["dotlodyPath".to_string()],
            ))
            .cloned();
        assert_eq!(stored, Some(Value::String("/home/u/.lody".to_string())));
    }

    #[test]
    fn machine_device_note_writes_once_to_dn_flock_and_sets_local_marker() {
        let dp = MemoryFlockDataPlane::default();
        let dir = tempfile::tempdir().expect("tempdir");
        let ws = WorkspaceId("ws-e2ee".to_string());

        let wrote = publish_machine_device_note_once(
            &dp,
            &ws,
            dir.path(),
            "dev-1",
            Some("build-01 · Ubuntu 24.04.1 LTS"),
        )
        .expect("write note");
        assert!(wrote);
        assert_eq!(*dp.write_calls.lock(), 1);
        assert_eq!(
            fs::read_to_string(dir.path().join("device-note")).expect("read marker"),
            "dev-1"
        );

        let stored = dp
            .rows
            .lock()
            .get(&(
                "ws-e2ee".to_string(),
                "ws-e2ee:dn".to_string(),
                vec!["self".to_string(), "dev-1".to_string()],
            ))
            .cloned();
        assert_eq!(
            stored,
            Some(serde_json::json!({ "v": 1, "label": "build-01 · Ubuntu 24.04.1 LTS" }))
        );

        // Subsequent start sees local marker and performs zero flock reads/writes.
        let wrote_again = publish_machine_device_note_once(
            &dp,
            &ws,
            dir.path(),
            "dev-1",
            Some("build-01 · Ubuntu 24.04.1 LTS"),
        )
        .expect("skip second");
        assert!(!wrote_again);
        assert_eq!(*dp.write_calls.lock(), 1);
    }

    #[test]
    fn device_label_parsers_handle_macos_plist_and_linux_os_release() {
        let plist = "<dict><key>ProductVersion</key>\n<string>26.1</string></dict>";
        assert_eq!(parse_darwin_product_version(plist).as_deref(), Some("26.1"));
        assert_eq!(
            format_e2ee_device_label(Some("MacBook-Pro"), Some("macOS"), Some("26.1")).as_deref(),
            Some("MacBook-Pro · macOS 26.1")
        );

        let os_release = "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\n";
        assert_eq!(
            parse_linux_pretty_name(os_release).as_deref(),
            Some("Ubuntu 24.04.1 LTS")
        );
    }
}
