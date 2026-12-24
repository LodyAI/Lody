#[cfg(test)]
mod tests {
    use crate::machine_metadata_prefs::{
        format_e2ee_device_label, parse_linux_os_release_pretty_name, parse_macos_product_version,
        publish_machine_device_note_once, publish_machine_dotlody_path,
    };
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, PortResult,
        RemoteRoomConnectionSyncStatus, WorkspaceId,
    };
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};

    type FlockRowKey = (String, String, Vec<String>);

    #[derive(Default)]
    struct MemoryFlockDataPlane {
        rows: Mutex<BTreeMap<FlockRowKey, Value>>,
        write_calls: Mutex<usize>,
        meta_synced: AtomicBool,
    }

    impl DataPlaneSyncPort for MemoryFlockDataPlane {
        fn export_room_delta(
            &self,
            _ws: &WorkspaceId,
            _room: &DataPlaneRoom,
            _since: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }

        fn import_room_delta(
            &self,
            _ws: &WorkspaceId,
            _room: &DataPlaneRoom,
            _delta: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn remote_room_connection_sync_status(
            &self,
            _ws: &WorkspaceId,
            room: &DataPlaneRoom,
        ) -> PortResult<RemoteRoomConnectionSyncStatus> {
            if matches!(room, DataPlaneRoom::Meta) && self.meta_synced.load(Ordering::SeqCst) {
                Ok(RemoteRoomConnectionSyncStatus::Synced { generation: 1 })
            } else {
                Ok(RemoteRoomConnectionSyncStatus::Unmanaged)
            }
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
    fn machine_dotlody_path_publishes_once_and_skips_redundant_writes() {
        let dp = MemoryFlockDataPlane::default();
        let ws = WorkspaceId("ws-1".to_string());
        let data_dir = Path::new("/tmp/lody-data");

        assert!(publish_machine_dotlody_path(&dp, &ws, "m1", data_dir).expect("first publish"));
        assert_eq!(*dp.write_calls.lock(), 1);
        assert!(
            !publish_machine_dotlody_path(&dp, &ws, "m1", data_dir).expect("idempotent second")
        );
        assert_eq!(*dp.write_calls.lock(), 1);

        let moved = Path::new("/tmp/lody-data-2");
        assert!(publish_machine_dotlody_path(&dp, &ws, "m1", moved).expect("update on change"));
        assert_eq!(*dp.write_calls.lock(), 2);
    }

    #[test]
    fn machine_device_note_waits_for_sync_checks_both_keys_and_writes_marker_only_after_delivery() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dp = MemoryFlockDataPlane::default();
        let ws = WorkspaceId("ws-enc".to_string());
        let device_id = "1a".repeat(32);

        // Before Meta is synced -> skips write and does NOT write marker.
        let mut delivered = 0usize;
        assert!(
            !publish_machine_device_note_once(
                &dp,
                &ws,
                dir.path(),
                &device_id,
                Some("build-01 · Ubuntu 24.04"),
                |_| delivered += 1,
            )
            .expect("unsynced skip")
        );
        assert_eq!(*dp.write_calls.lock(), 0);
        assert_eq!(delivered, 0);
        assert!(!dir.path().join("device-note").exists());

        // Once Meta is synced -> writes `["self", device_id]`, delivers, and records marker.
        dp.meta_synced.store(true, Ordering::SeqCst);
        assert!(
            publish_machine_device_note_once(
                &dp,
                &ws,
                dir.path(),
                &device_id,
                Some("build-01 · Ubuntu 24.04"),
                |_| delivered += 1,
            )
            .expect("synced publish")
        );
        assert_eq!(*dp.write_calls.lock(), 1);
        assert_eq!(delivered, 1);
        assert_eq!(
            fs::read_to_string(dir.path().join("device-note")).expect("read marker"),
            device_id
        );

        // Second call hits local marker -> no write.
        assert!(
            !publish_machine_device_note_once(
                &dp,
                &ws,
                dir.path(),
                &device_id,
                Some("build-01 · Ubuntu 24.04"),
                |_| delivered += 1,
            )
            .expect("marker short-circuit")
        );
        assert_eq!(*dp.write_calls.lock(), 1);

        // If an approver already wrote `["approved", other_device]` with a label, skip write
        // and still record marker so we don't overwrite or retry.
        let other_dir = tempfile::tempdir().expect("other tempdir");
        let other_device = "2b".repeat(32);
        dp.rows.lock().insert(
            (
                ws.0.clone(),
                format!("{}:dn", ws.0),
                vec!["approved".to_string(), other_device.clone()],
            ),
            json!({ "v": 1, "at": 1_760_000_000_000_u64, "label": "Approved Label" }),
        );
        assert!(
            !publish_machine_device_note_once(
                &dp,
                &ws,
                other_dir.path(),
                &other_device,
                Some("self-label"),
                |_| delivered += 1,
            )
            .expect("approved label skips self write")
        );
        assert_eq!(*dp.write_calls.lock(), 1);
        assert_eq!(delivered, 1);
        assert_eq!(
            fs::read_to_string(other_dir.path().join("device-note")).expect("marker recorded"),
            other_device
        );
    }

    #[test]
    fn device_label_parsers_handle_macos_plist_and_linux_os_release() {
        let plist =
            r#"<plist><dict><key>ProductVersion</key><string>15.4.1</string></dict></plist>"#;
        assert_eq!(
            parse_macos_product_version(plist).as_deref(),
            Some("15.4.1")
        );
        let os_release = "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\n";
        assert_eq!(
            parse_linux_os_release_pretty_name(os_release).as_deref(),
            Some("Ubuntu 24.04.1 LTS")
        );
        assert_eq!(
            format_e2ee_device_label(Some("MacBook-Pro"), Some("macOS"), Some("15.4.1")).as_deref(),
            Some("MacBook-Pro · macOS 15.4.1")
        );
    }
}
