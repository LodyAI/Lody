//! Session writers on two computers that share one machine ID.
#[cfg(test)]
mod cases {
    use super::super::*;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::MachineId;

    /// Peer ID that releases before per-hub peers derived from the machine ID.
    fn machine_derived_peer_id(machine_id: &str) -> u64 {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(b"lody/loro-session-peer/v1\0");
        hasher.update(machine_id.as_bytes());
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&hasher.finalize()[..8]);
        u64::from_le_bytes(bytes).max(1)
    }

    #[test]
    fn hubs_sharing_a_cloned_machine_id_converge_after_concurrent_session_writes() {
        use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort};

        let machine = MachineId("m_cloned".into());
        let ws = WorkspaceId("ws".into());
        let sid = "cloned";
        let room = DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        };
        let append = |hub: &LoroEngineHub, id: &str, peer: Option<u64>| {
            let (key, doc) = load_session_doc(hub, &ws, sid).unwrap();
            if let Some(peer) = peer {
                doc.set_peer_id(peer).unwrap();
            }
            let before = doc.oplog_vv();
            let entry = doc
                .get_list("history")
                .push_container(LoroMap::new())
                .unwrap();
            entry.insert("id", id).unwrap();
            commit_session_doc_delta(hub, &ws, &key, &doc, &before).unwrap();
        };
        let export = |hub: &LoroEngineHub| {
            let (_, doc) = load_session_doc(hub, &ws, sid).unwrap();
            STANDARD.encode(doc.export(ExportMode::all_updates()).unwrap())
        };
        let import = |hub: &LoroEngineHub, data_base64: String| {
            hub.import_room_delta(&ws, &room, DataPlaneDelta::DocUpdate { data_base64 })
                .unwrap();
        };
        let state = |hub: &LoroEngineHub| {
            let (_, doc) = load_session_doc(hub, &ws, sid).unwrap();
            (loro_to_json(&doc.get_deep_value()), doc.oplog_vv())
        };

        // The history both copies carry was written by a release that used the derived peer.
        let old = LoroEngineHub::in_memory(machine.clone());
        let old_peer = machine_derived_peer_id(&machine.0);
        append(&old, "before-clone", Some(old_peer));
        let snapshot = export(&old);

        let original = LoroEngineHub::in_memory(machine.clone());
        let clone = LoroEngineHub::in_memory(machine);
        import(&original, snapshot.clone());
        import(&clone, snapshot);
        append(&original, "original", None);
        append(&clone, "clone", None);
        append(&clone, "clone-again", None);

        let (from_original, from_clone) = (export(&original), export(&clone));
        import(&original, from_clone);
        import(&clone, from_original);

        let merged = state(&original);
        assert_eq!(merged, state(&clone));
        let mut ids: Vec<_> = merged.0["history"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["id"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        assert_eq!(ids, ["before-clone", "clone", "clone-again", "original"]);
        assert!(merged.1.get(&old_peer).is_some_and(|counter| *counter > 0));
    }
}
