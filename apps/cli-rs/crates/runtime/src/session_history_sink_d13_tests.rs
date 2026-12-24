#[cfg(test)]
mod cases {
    use super::super::*;
    use std::path::PathBuf;

    /// Reopens a data directory whose previous engine was just released, waiting for the directory
    /// lock. A dropped engine keeps it until its background tasks let go, and a child that a parallel
    /// test is spawning holds a copy of the descriptor until it execs. Neither can signal the test.
    async fn reopen_hub(
        data_dir: impl AsRef<std::path::Path>,
        machine_id: lody_ports::MachineId,
    ) -> Arc<lody_engine::LoroEngineHub> {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                match lody_engine::LoroEngineHub::open_dir(data_dir.as_ref(), machine_id.clone()) {
                    Err(err) if err.message().contains("in use by another engine") => {
                        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                    }
                    opened => return opened.expect("open engine"),
                }
            }
        })
        .await
        .expect("data directory lock released")
    }

    fn test_meta(mid: &str, cfg_id: Option<&str>, cli: &str, agent: &str) -> LoroMetaSessionInfo {
        LoroMetaSessionInfo {
            session_id: "s1".to_string(),
            machine_id: mid.to_string(),
            owner_user_id: None,
            agent_config_id: cfg_id.map(ToOwned::to_owned),
            cli_type: cli.to_string(),
            agent_type: agent.to_string(),
            project_kind: None,
            local_project_id: None,
            local_project_path: None,
            use_worktree: false,
            is_worktree: false,
            project_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: None,
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
            acp_session_id: None,
            history_backend: None,
            message_queue_updated_at: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        }
    }

    fn test_turn(
        agent_config_id: Option<&str>,
        cli_type: Option<&str>,
        agent_type: Option<&str>,
    ) -> LoroPendingUserTurn {
        LoroPendingUserTurn {
            turn_id: "t1".to_string(),
            user_id: None,
            prompt: "hi".to_string(),
            input_blocks: Vec::new(),
            mcp_server_ids: Vec::new(),
            agent_config_id: agent_config_id.map(ToOwned::to_owned),
            cli_type: cli_type.map(ToOwned::to_owned),
            agent_type: agent_type.map(ToOwned::to_owned),
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        }
    }

    #[tokio::test]
    async fn resolve_loro_turn_config_uses_ts_or_rust_private_store_and_migrates_meta_without_resurrection()
     {
        use lody_ports::{ErrorCode, MachineId};
        use sha2::{Digest, Sha256};

        let temp = tempfile::tempdir().expect("temp dir");
        let ws = WorkspaceId("ws_d13".to_string());
        let mid = MachineId("m_d13".to_string());
        let open = || reopen_hub(temp.path(), mid.clone());

        // 1. Pre-existing legacy Meta cfg-alternate survives first control_machine_agents save("cfg-parity-v2") + reopen.
        let hub = open().await;
        // The first Machine Flock sync has completed.
        lody_ports::DataPlaneSyncPort::mark_remote_room_bootstrapped(
            &*hub,
            &ws,
            &lody_ports::DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
            },
        )
        .expect("mark first sync");
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "agent-cfg-alternate"], &json!(true)),
                (
                    &["m", "agent-cfg-alternate"],
                    &json!({
                        "id": "cfg-alternate",
                        "machineId": mid.0,
                        "name": "Alternate",
                        "cliType": "custom",
                        "agentType": "custom-alt",
                        "customAcp": { "command": "/bin/alt-acp", "args": ["--alt"] },
                        "env": { "ALT_TOKEN": "alt-secret" },
                    }),
                ),
            ],
        )
        .expect("seed legacy meta cfg-alternate");

        let save_op = |op_id: &str, cfg: Value, setup: bool| {
            let mut req = json!({
                "action": "save",
                "expectedRevision": Value::Null,
                "operationId": op_id,
                "config": cfg,
            });
            if setup {
                req["setup"] = json!(true);
            }
            req
        };

        assert_eq!(
            hub.control_machine_agents(
                &ws,
                save_op(
                    "00000000-0000-4000-8000-000000000001",
                    json!({
                        "id": "cfg-parity-v2",
                        "machineId": mid.0,
                        "name": "Parity V2",
                        "cliType": "custom",
                        "agentType": "custom-a",
                        "customAcp": { "command": "/bin/custom-acp", "args": ["--stdio"] },
                        "env": { "CUSTOM_TOKEN": "synthetic-secret" },
                    }),
                    false,
                ),
            )
            .expect("save cfg-parity-v2")["ok"],
            true
        );

        let shared_row = hub
            .flock_get_value(
                &ws,
                &DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
                },
                &["agentConfig", "cfg-parity-v2"],
            )
            .expect("read shared flock row")
            .expect("display row exists");
        assert!(shared_row.get("customAcp").is_none());
        assert_eq!(shared_row["env"], json!({}));

        // Save and delete a config while leaving stale legacy Meta row -> must never resurrect.
        let del_save = hub
            .control_machine_agents(
                &ws,
                save_op(
                    "00000000-0000-4000-8000-000000000002",
                    json!({
                        "id": "deleted-cfg",
                        "machineId": mid.0,
                        "name": "Deleted",
                        "cliType": "custom",
                        "agentType": "custom-deleted",
                        "customAcp": { "command": "/bin/old-acp", "args": [] },
                        "env": { "OLD": "secret" },
                    }),
                    false,
                ),
            )
            .expect("save deleted-cfg");
        assert_eq!(
            hub.control_machine_agents(
                &ws,
                json!({
                    "action": "delete",
                    "id": "deleted-cfg",
                    "expectedRevision": del_save["revision"],
                    "operationId": "00000000-0000-4000-8000-000000000003",
                }),
            )
            .expect("delete deleted-cfg")["ok"],
            true
        );
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "agent-deleted-cfg"], &json!(true)),
                (
                    &["m", "agent-deleted-cfg"],
                    &json!({
                        "id": "deleted-cfg",
                        "machineId": mid.0,
                        "name": "Deleted Legacy",
                        "cliType": "custom",
                        "agentType": "custom-deleted",
                        "customAcp": { "command": "/bin/resurrected", "args": [] },
                        "env": {},
                    }),
                ),
            ],
        )
        .expect("seed stale legacy meta row");

        assert_eq!(
            hub.control_machine_agents(
                &ws,
                save_op(
                    "00000000-0000-4000-8000-000000000004",
                    json!({
                        "id": "setup-1",
                        "machineId": mid.0,
                        "name": "Pending Setup",
                        "cliType": "builtin",
                        "agentType": "deepseek",
                        "env": { "API_KEY": "synthetic" },
                    }),
                    true,
                ),
            )
            .expect("save setup-1")["ok"],
            true
        );
        hub.suspend_storage().await.expect("suspend hub");
        drop(hub);

        let reopened = open().await;
        let dp: Arc<dyn DataPlaneSyncPort> = reopened.clone();

        // Both migrated cfg-alternate and newly saved cfg-parity-v2 launch after reopen.
        let alt = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("cfg-alternate"), "custom", "custom-alt"),
            &test_turn(None, None, None),
        )
        .await
        .expect("migrated legacy Meta cfg-alternate still resolves");
        assert_eq!(
            alt.custom_acp.as_ref().map(|c| &c.command),
            Some(&PathBuf::from("/bin/alt-acp"))
        );
        assert_eq!(
            alt.env.get("ALT_TOKEN").map(String::as_str),
            Some("alt-secret")
        );

        let resolved = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("cfg-parity-v2"), "custom", "custom-a"),
            &test_turn(None, None, None),
        )
        .await
        .expect("explicit cfg-parity-v2 resolves after reopen");
        assert_eq!(
            resolved.custom_acp.as_ref().map(|c| (&c.command, &c.args)),
            Some((
                &PathBuf::from("/bin/custom-acp"),
                &vec!["--stdio".to_string()]
            ))
        );
        assert_eq!(
            resolved.env.get("CUSTOM_TOKEN").map(String::as_str),
            Some("synthetic-secret")
        );

        // #4295 per-turn explicit agentConfigId overrides meta.agentConfigId.
        let turn_override = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("cfg-parity-v2"), "custom", "custom-a"),
            &test_turn(Some("cfg-alternate"), Some("custom"), Some("custom-alt")),
        )
        .await
        .expect("per-turn explicit agentConfigId wins over session meta");
        assert_eq!(turn_override.id, "cfg-alternate");

        let sole = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, None, "custom", "custom-a"),
            &test_turn(None, None, None),
        )
        .await
        .expect("sole custom-a candidate resolves when agentConfigId is unset");
        assert_eq!(sole.id, "cfg-parity-v2");

        let deleted_err = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("deleted-cfg"), "custom", "custom-deleted"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("deleted config must not resurrect from legacy meta");
        assert_eq!(deleted_err.code(), ErrorCode::NotFound);

        let setup_err = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("setup-1"), "builtin", "deepseek"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("incomplete providerSetup must not launch");
        assert_eq!(setup_err.code(), ErrorCode::NotFound);

        let setup_implicit_err = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, None, "builtin", "deepseek"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("incomplete providerSetup must not satisfy implicit lookup");
        assert_eq!(setup_implicit_err.code(), ErrorCode::NotFound);

        // Second same-type config makes implicit lookup Conflict; per-turn explicit ID still selects it.
        assert_eq!(
            reopened
                .control_machine_agents(
                    &ws,
                    save_op(
                        "00000000-0000-4000-8000-000000000005",
                        json!({
                            "id": "custom-2",
                            "machineId": mid.0,
                            "name": "Custom Two",
                            "cliType": "custom",
                            "agentType": "custom-a",
                            "customAcp": { "command": "/bin/custom-acp-2", "args": [] },
                            "env": {},
                        }),
                        false,
                    ),
                )
                .expect("save custom-2")["ok"],
            true
        );
        let ambiguous_err = resolve_loro_turn_config(
            &dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, None, "custom", "custom-a"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("multiple same-type candidates must fail without explicit agentConfigId");
        assert_eq!(ambiguous_err.code(), ErrorCode::Conflict);

        drop(dp);
        reopened.suspend_storage().await.expect("suspend reopened");
        drop(reopened);

        // 2. Write a TS-formatted unmigrated file (version:1, migrated:false) while Flock has a full legacy config.
        let ts_store_path = temp.path().join("agent-configs").join(format!(
            "{}.json",
            hex::encode(Sha256::digest(json!([ws.0, mid.0]).to_string().as_bytes()))
        ));
        let await_hash = "d".repeat(64);
        let approved_hash = "e".repeat(64);
        std::fs::write(
            &ts_store_path,
            serde_json::to_vec(&json!({
                "version": 1,
                "migrated": false,
                "sequence": 3,
                "rows": [],
                "pendingReview": [
                    {
                        "key": ["agentConfig", "review-cfg"],
                        "value": {
                            "id": "review-cfg",
                            "machineId": mid.0,
                            "name": "Pending Review",
                            "cliType": "custom",
                            "agentType": "custom-ts",
                            "customAcp": { "command": "/bin/review-acp" },
                            "env": {},
                        }
                    }
                ],
                "revisions": { "review-cfg": 2 },
                "deleted": ["ts-deleted"],
                "awaiting": {
                    (&await_hash): { "kind": "mcp", "id": "srv-ts", "hash": await_hash }
                },
                "approved": {
                    (&approved_hash): { "kind": "mcp", "id": "srv-ts-ok", "approvedAt": 42 }
                },
                "operations": [{ "id": "op-ts-1", "result": { "ok": true } }],
            }))
            .unwrap(),
        )
        .unwrap();

        let ts_hub = open().await;
        ts_hub
            .flock_put_batch(
                &ws,
                &DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
                },
                &[(
                    &["agentConfig", "ts-cfg"],
                    &json!({
                        "id": "ts-cfg",
                        "machineId": mid.0,
                        "name": "TS Unmigrated Flock",
                        "cliType": "custom",
                        "agentType": "custom-ts",
                        "customAcp": { "command": "/bin/ts-acp", "args": ["--ts"] },
                        "env": { "TS_SECRET": "from-flock-before-sync" },
                    }),
                )],
            )
            .expect("seed full Flock row while migrated:false");

        let ts_dp: Arc<dyn DataPlaneSyncPort> = ts_hub.clone();
        let ts_resolved = resolve_loro_turn_config(
            &ts_dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("ts-cfg"), "custom", "custom-ts"),
            &test_turn(None, None, None),
        )
        .await
        .expect("valid migrated:false file falls back to Flock full row");
        assert_eq!(
            ts_resolved.custom_acp.as_ref().map(|c| &c.command),
            Some(&PathBuf::from("/bin/ts-acp"))
        );
        assert_eq!(
            ts_resolved.env.get("TS_SECRET").map(String::as_str),
            Some("from-flock-before-sync")
        );

        let review_err = resolve_loro_turn_config(
            &ts_dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("review-cfg"), "custom", "custom-ts"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("pendingReview config must not launch");
        assert_eq!(review_err.code(), ErrorCode::NotFound);

        lody_ports::DataPlaneSyncPort::mark_remote_room_bootstrapped(
            &*ts_hub,
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
            },
        )
        .expect("mark first sync");
        // Calling `list` completes migration -> migrated:true, preserving awaiting/approved/operations/pendingReview.
        let list_res = ts_hub
            .control_machine_agents(&ws, json!({ "action": "list" }))
            .expect("list completes migration");
        assert_eq!(list_res["ok"], true);
        let migrated_json: Value =
            serde_json::from_slice(&std::fs::read(&ts_store_path).unwrap()).unwrap();
        assert_eq!(migrated_json["migrated"], true);
        assert_eq!(migrated_json["operations"][0]["id"], "op-ts-1");
        assert_eq!(migrated_json["awaiting"][&await_hash]["id"], "srv-ts");
        assert_eq!(migrated_json["approved"][&approved_hash]["id"], "srv-ts-ok");

        // After migration, ts-cfg still resolves after reopen from the private store.
        drop(ts_dp);
        ts_hub.suspend_storage().await.expect("suspend ts_hub");
        drop(ts_hub);
        let ts_reopened_hub = open().await;
        let ts_reopened: Arc<dyn DataPlaneSyncPort> = ts_reopened_hub.clone();
        let post_mig = resolve_loro_turn_config(
            &ts_reopened,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("ts-cfg"), "custom", "custom-ts"),
            &test_turn(None, None, None),
        )
        .await
        .expect("post-migration reopened private store resolves ts-cfg");
        assert_eq!(
            post_mig.env.get("TS_SECRET").map(String::as_str),
            Some("from-flock-before-sync")
        );

        // 3. Corrupted private store JSON and wrong version both fail closed with Unavailable (no Flock fallback).
        drop(ts_reopened);
        ts_reopened_hub
            .suspend_storage()
            .await
            .expect("suspend ts_reopened");
        drop(ts_reopened_hub);
        std::fs::write(&ts_store_path, b"{not-json").unwrap();
        let damaged_dp: Arc<dyn DataPlaneSyncPort> = open().await;
        let damaged_err = resolve_loro_turn_config(
            &damaged_dp,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("ts-cfg"), "custom", "custom-ts"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("damaged private store must fail closed");
        assert_eq!(damaged_err.kind, PortErrorKind::Unavailable);
    }

    #[tokio::test]
    async fn resolve_loro_turn_config_read_agent_config_replaces_or_removes_without_flock_resurrection()
     {
        use lody_ports::{DataPlaneSyncResult, ErrorCode};

        struct DisplayVsAuthoritativeDp {
            machine_id: String,
        }

        impl DataPlaneSyncPort for DisplayVsAuthoritativeDp {
            fn export_room_delta(
                &self,
                ws: &WorkspaceId,
                room: &DataPlaneRoom,
                _: Option<&str>,
            ) -> PortResult<DataPlaneSyncResult> {
                let payload = match room {
                    DataPlaneRoom::FlockDoc { flock_doc_id }
                        if flock_doc_id == &format!("{}:mf:{}", ws.0, self.machine_id) =>
                    {
                        let live_key = serde_json::to_string(&["agentConfig", "live-id"]).unwrap();
                        let review_key =
                            serde_json::to_string(&["agentConfig", "review-id"]).unwrap();
                        let setup_key =
                            serde_json::to_string(&["providerSetup", "setup-id"]).unwrap();
                        Some(DataPlaneDelta::FlockJson {
                            bundle: json!({
                                "entries": {
                                    (live_key): {
                                        "d": {
                                            "id": "live-id",
                                            "machineId": self.machine_id,
                                            "name": "Live Display",
                                            "cliType": "custom",
                                            "agentType": "custom-x",
                                            "env": {},
                                        }
                                    },
                                    (review_key): {
                                        "d": {
                                            "id": "review-id",
                                            "machineId": self.machine_id,
                                            "name": "Needs Review",
                                            "cliType": "custom",
                                            "agentType": "custom-x",
                                            "needsReview": true,
                                            "customAcp": { "command": "/bin/should-not-run" },
                                            "env": {},
                                        }
                                    },
                                    (setup_key): {
                                        "d": {
                                            "config": {
                                                "id": "setup-id",
                                                "machineId": self.machine_id,
                                                "name": "Incomplete Setup",
                                                "cliType": "custom",
                                                "agentType": "custom-x",
                                                "env": {},
                                            }
                                        }
                                    }
                                }
                            }),
                        })
                    }
                    DataPlaneRoom::Meta => {
                        let e_key = serde_json::to_string(&["e", "agent-deleted-id"]).unwrap();
                        let m_key = serde_json::to_string(&["m", "agent-deleted-id"]).unwrap();
                        Some(DataPlaneDelta::FlockJson {
                            bundle: json!({
                                "entries": {
                                    (e_key): { "d": true },
                                    (m_key): {
                                        "d": {
                                            "id": "deleted-id",
                                            "machineId": self.machine_id,
                                            "name": "Stale Legacy",
                                            "cliType": "custom",
                                            "agentType": "custom-x",
                                            "customAcp": { "command": "/bin/stale", "args": [] },
                                            "env": {},
                                        }
                                    }
                                }
                            }),
                        })
                    }
                    _ => None,
                };
                Ok(DataPlaneSyncResult {
                    server_version: None,
                    payload,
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

            fn flock_get_value(
                &self,
                _: &WorkspaceId,
                _: &DataPlaneRoom,
                key: &[&str],
            ) -> PortResult<Option<Value>> {
                if key == ["agentConfig", "deleted-id"] {
                    return Ok(Some(json!({
                        "id": "deleted-id",
                        "machineId": self.machine_id,
                        "name": "Stale Shared",
                        "cliType": "custom",
                        "agentType": "custom-x",
                        "env": {},
                    })));
                }
                Ok(None)
            }

            fn read_agent_config(
                &self,
                _: &WorkspaceId,
                machine_id: &str,
                config_id: &str,
            ) -> PortResult<Option<Value>> {
                if machine_id == self.machine_id && config_id == "live-id" {
                    return Ok(Some(json!({
                        "id": "live-id",
                        "machineId": self.machine_id,
                        "name": "Live Authoritative",
                        "cliType": "custom",
                        "agentType": "custom-x",
                        "customAcp": { "command": "/bin/real-acp", "args": ["--flag"] },
                        "env": { "REAL_KEY": "real-val" },
                    })));
                }
                Ok(None)
            }
        }

        let ws = WorkspaceId("ws_stub".to_string());
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(DisplayVsAuthoritativeDp {
            machine_id: "m_stub".to_string(),
        });

        let deleted_err = resolve_loro_turn_config(
            &dp,
            "m_stub",
            &ws,
            &test_meta("m_stub", Some("deleted-id"), "custom", "custom-x"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("explicit deleted ID returning None from read_agent_config must fail NotFound");
        assert_eq!(deleted_err.code(), ErrorCode::NotFound);

        let implicit = resolve_loro_turn_config(
            &dp,
            "m_stub",
            &ws,
            &test_meta("m_stub", None, "custom", "custom-x"),
            &test_turn(None, None, None),
        )
        .await
        .expect("stale deleted-id/needsReview removed and live-id upgraded via read_agent_config");
        assert_eq!(implicit.id, "live-id");
        assert_eq!(
            implicit.custom_acp.as_ref().map(|c| (&c.command, &c.args)),
            Some((&PathBuf::from("/bin/real-acp"), &vec!["--flag".to_string()]))
        );
        assert_eq!(
            implicit.env.get("REAL_KEY").map(String::as_str),
            Some("real-val")
        );
    }

    #[tokio::test]
    async fn resolve_loro_turn_config_unmigrated_v1_enumeration_matrix() {
        use lody_ports::{ErrorCode, MachineId};
        use sha2::{Digest, Sha256};

        let temp = tempfile::tempdir().unwrap();
        let ws = WorkspaceId("ws-unmigrated-matrix".to_string());
        let mid = MachineId("m-matrix".to_string());
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
        };
        let store_path = temp.path().join("agent-configs").join(format!(
            "{}.json",
            hex::encode(Sha256::digest(json!([ws.0, mid.0]).to_string().as_bytes()))
        ));
        std::fs::create_dir_all(store_path.parent().unwrap()).unwrap();
        let open = || reopen_hub(temp.path(), mid.clone());

        let write_unmigrated = |rows: Value, deleted: Value, pending_review: Value| {
            std::fs::write(
                &store_path,
                serde_json::to_vec(&json!({
                    "version": 1,
                    "migrated": false,
                    "sequence": 1,
                    "rows": rows,
                    "revisions": {},
                    "deleted": deleted,
                    "pendingReview": pending_review,
                    "awaiting": {},
                    "approved": {},
                    "operations": [],
                }))
                .unwrap(),
            )
            .unwrap();
        };

        // Case 1: Legal empty v1 (migrated:false, rows:[]) with no shared Flock -> NotFound.
        write_unmigrated(json!([]), json!([]), json!([]));
        let hub_empty = open().await;
        let dp_empty: Arc<dyn DataPlaneSyncPort> = hub_empty.clone();
        assert_eq!(
            resolve_loro_turn_config(
                &dp_empty,
                &mid.0,
                &ws,
                &test_meta(&mid.0, None, "custom", "custom-matrix"),
                &test_turn(None, None, None),
            )
            .await
            .expect_err("empty unmigrated store with empty Flock must fail NotFound")
            .code(),
            ErrorCode::NotFound
        );
        drop(dp_empty);
        hub_empty.suspend_storage().await.unwrap();
        drop(hub_empty);

        // Case 2: Only private A in unmigrated v1 rows -> explicit A AND default both resolve A!
        let cfg_a = json!({
            "id": "cfg-a",
            "machineId": mid.0,
            "name": "Private A",
            "cliType": "custom",
            "agentType": "custom-matrix",
            "customAcp": { "command": "/bin/acp-a", "args": [] },
            "env": { "KEY_A": "private-a" },
        });
        write_unmigrated(
            json!([
                { "key": ["agentConfig", "cfg-a"], "value": cfg_a },
                {
                    "key": ["providerSetup", "setup-ignore"],
                    "value": {
                        "status": "queued",
                        "attempt": 1,
                        "config": {
                            "id": "setup-ignore",
                            "machineId": mid.0,
                            "name": "Setup Only",
                            "cliType": "custom",
                            "agentType": "custom-matrix",
                            "customAcp": { "command": "/bin/setup-only" },
                            "env": {},
                        }
                    }
                }
            ]),
            json!([]),
            json!([]),
        );
        let hub_a = open().await;
        let dp_a: Arc<dyn DataPlaneSyncPort> = hub_a.clone();
        let explicit_a = resolve_loro_turn_config(
            &dp_a,
            &mid.0,
            &ws,
            &test_meta(&mid.0, Some("cfg-a"), "custom", "custom-matrix"),
            &test_turn(None, None, None),
        )
        .await
        .expect("explicit private A in unmigrated v1 resolves");
        assert_eq!(explicit_a.id, "cfg-a");
        assert_eq!(
            explicit_a.env.get("KEY_A").map(String::as_str),
            Some("private-a")
        );
        let default_a = resolve_loro_turn_config(
            &dp_a,
            &mid.0,
            &ws,
            &test_meta(&mid.0, None, "custom", "custom-matrix"),
            &test_turn(None, None, None),
        )
        .await
        .expect("sole private A in unmigrated v1 resolves on default selection");
        assert_eq!(default_a.id, "cfg-a");
        assert_eq!(
            default_a.custom_acp.as_ref().map(|c| &c.command),
            Some(&PathBuf::from("/bin/acp-a"))
        );
        drop(dp_a);
        hub_a.suspend_storage().await.unwrap();
        drop(hub_a);

        // Case 3: Private A + Shared B (same type) -> explicit A & B work; default is Conflict (ambiguous) and never migrates!
        let hub = open().await;
        hub.flock_put_batch(
            &ws,
            &mf_room,
            &[(
                &["agentConfig", "cfg-b"],
                &json!({
                    "id": "cfg-b",
                    "machineId": mid.0,
                    "name": "Shared B",
                    "cliType": "custom",
                    "agentType": "custom-matrix",
                    "customAcp": { "command": "/bin/acp-b", "args": [] },
                    "env": { "KEY_B": "shared-b" },
                }),
            )],
        )
        .unwrap();
        let dp_ab: Arc<dyn DataPlaneSyncPort> = hub.clone();
        assert_eq!(
            resolve_loro_turn_config(
                &dp_ab,
                &mid.0,
                &ws,
                &test_meta(&mid.0, Some("cfg-a"), "custom", "custom-matrix"),
                &test_turn(None, None, None),
            )
            .await
            .unwrap()
            .id,
            "cfg-a"
        );
        assert_eq!(
            resolve_loro_turn_config(
                &dp_ab,
                &mid.0,
                &ws,
                &test_meta(&mid.0, Some("cfg-b"), "custom", "custom-matrix"),
                &test_turn(None, None, None),
            )
            .await
            .unwrap()
            .id,
            "cfg-b"
        );
        let conflict_err = resolve_loro_turn_config(
            &dp_ab,
            &mid.0,
            &ws,
            &test_meta(&mid.0, None, "custom", "custom-matrix"),
            &test_turn(None, None, None),
        )
        .await
        .expect_err("private A + same-type shared B must reject default selection as Conflict");
        assert_eq!(conflict_err.code(), ErrorCode::Conflict);
        let still_unmigrated: Value =
            serde_json::from_slice(&std::fs::read(&store_path).unwrap()).unwrap();
        assert_eq!(still_unmigrated["migrated"], false);

        // Case 4: Same ID collision (shared cfg-b overwritten by private cfg-b) resolves uniquely when cfg-a is absent/deleted.
        hub.flock_put_batch(
            &ws,
            &mf_room,
            &[(
                &["agentConfig", "cfg-a"],
                &json!({
                    "id": "cfg-a",
                    "machineId": mid.0,
                    "name": "Shared Stale A",
                    "cliType": "custom",
                    "agentType": "custom-matrix",
                    "customAcp": { "command": "/bin/shared-stale-a" },
                    "env": {},
                }),
            )],
        )
        .unwrap();
        write_unmigrated(
            json!([
                {
                    "key": ["agentConfig", "cfg-b"],
                    "value": {
                        "id": "cfg-b",
                        "machineId": mid.0,
                        "name": "Private Override B",
                        "cliType": "custom",
                        "agentType": "custom-matrix",
                        "customAcp": { "command": "/bin/private-b" },
                        "env": {},
                    }
                }
            ]),
            json!(["cfg-a"]),
            json!([]),
        );
        drop(dp_ab);
        hub.suspend_storage().await.unwrap();
        drop(hub);
        let hub_collision = open().await;
        let dp_collision: Arc<dyn DataPlaneSyncPort> = hub_collision.clone();
        assert_eq!(
            resolve_loro_turn_config(
                &dp_collision,
                &mid.0,
                &ws,
                &test_meta(&mid.0, Some("cfg-a"), "custom", "custom-matrix"),
                &test_turn(None, None, None),
            )
            .await
            .expect_err("deleted cfg-a in unmigrated store must not resurrect from Flock")
            .code(),
            ErrorCode::NotFound
        );
        let only_b = resolve_loro_turn_config(
            &dp_collision,
            &mid.0,
            &ws,
            &test_meta(&mid.0, None, "custom", "custom-matrix"),
            &test_turn(None, None, None),
        )
        .await
        .expect("same-ID private B overrides shared B without ambiguity");
        assert_eq!(only_b.id, "cfg-b");
        assert_eq!(
            only_b.custom_acp.as_ref().map(|c| &c.command),
            Some(&PathBuf::from("/bin/private-b"))
        );
        drop(dp_collision);
        hub_collision.suspend_storage().await.unwrap();
        drop(hub_collision);

        // Case 5: Re-seed A+B, migrate via `list`, reopen -> exact same explicit ok + default Conflict behavior!
        write_unmigrated(
            json!([{ "key": ["agentConfig", "cfg-a"], "value": cfg_a }]),
            json!([]),
            json!([]),
        );
        let hub_before_mig = open().await;
        hub_before_mig
            .control_machine_agents(&ws, json!({ "action": "list" }))
            .unwrap();
        hub_before_mig.suspend_storage().await.unwrap();
        drop(hub_before_mig);
        let dp_after_mig: Arc<dyn DataPlaneSyncPort> = open().await;
        assert_eq!(
            resolve_loro_turn_config(
                &dp_after_mig,
                &mid.0,
                &ws,
                &test_meta(&mid.0, Some("cfg-a"), "custom", "custom-matrix"),
                &test_turn(None, None, None),
            )
            .await
            .unwrap()
            .id,
            "cfg-a"
        );
        assert_eq!(
            resolve_loro_turn_config(
                &dp_after_mig,
                &mid.0,
                &ws,
                &test_meta(&mid.0, Some("cfg-b"), "custom", "custom-matrix"),
                &test_turn(None, None, None),
            )
            .await
            .unwrap()
            .id,
            "cfg-b"
        );
        assert_eq!(
            resolve_loro_turn_config(
                &dp_after_mig,
                &mid.0,
                &ws,
                &test_meta(&mid.0, None, "custom", "custom-matrix"),
                &test_turn(None, None, None),
            )
            .await
            .expect_err("post-migration default selection still rejects A+B with Conflict")
            .code(),
            ErrorCode::Conflict
        );
    }

    #[tokio::test]
    async fn loro_history_sink_write_failure_blocks_handled_settlement_and_surfaces_in_finalization()
     {
        use crate::finalize_runner::{
            FinalizationHooks, FinalizationRunnerInput, FinalizationStageBudgets,
            run_finalization_pipeline,
        };
        use crate::session_history_sink::{LoroHistorySink, SessionHistorySink};
        use lody_engine::LoroEngineHub;
        use lody_kernel::{FinalizationContext, TurnOutcome, TurnTerminalReason};
        use lody_ports::{
            ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneSyncResult, DiffCaptureScope,
            DiffStorePort, LoroSessionDocMutation, MachineId, PortError, PortErrorKind, PortResult,
            SessionId, TurnDiffSummary, TurnId, VirtualClock,
        };
        use parking_lot::{Mutex, RwLock};
        use std::collections::BTreeMap;
        use std::path::Path;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        struct CountingPushSink(AtomicUsize);
        impl DataPlanePushSink for CountingPushSink {
            fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
            fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
        }

        struct FailingRoostDataPlane {
            inner: Arc<LoroEngineHub>,
            fail_doc_writes: AtomicBool,
        }
        impl DataPlaneSyncPort for FailingRoostDataPlane {
            fn export_room_delta(
                &self,
                ws: &WorkspaceId,
                room: &DataPlaneRoom,
                from_version: Option<&str>,
            ) -> PortResult<DataPlaneSyncResult> {
                self.inner.export_room_delta(ws, room, from_version)
            }
            fn import_room_delta(
                &self,
                ws: &WorkspaceId,
                room: &DataPlaneRoom,
                delta: DataPlaneDelta,
            ) -> PortResult<Option<String>> {
                self.inner.import_room_delta(ws, room, delta)
            }
            fn mutate_loro_session_doc(
                &self,
                ws: &WorkspaceId,
                sid: &str,
                is_roost: bool,
                mutation: &LoroSessionDocMutation,
            ) -> PortResult<Option<String>> {
                if self.fail_doc_writes.load(Ordering::SeqCst) {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        "injected roost storage write failure",
                    ));
                }
                self.inner
                    .mutate_loro_session_doc(ws, sid, is_roost, mutation)
            }
            fn roost_upsert_raw_entry(
                &self,
                ws: &WorkspaceId,
                sid: &str,
                entry: &Value,
            ) -> PortResult<()> {
                if self.fail_doc_writes.load(Ordering::SeqCst) {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        "injected roost raw upsert failure",
                    ));
                }
                self.inner.roost_upsert_raw_entry(ws, sid, entry)
            }
            fn update_loro_session_meta_fields(
                &self,
                ws: &WorkspaceId,
                sid: &str,
                fields: &BTreeMap<String, Value>,
            ) -> PortResult<()> {
                self.inner.update_loro_session_meta_fields(ws, sid, fields)
            }
            fn read_session_meta_fields_map(
                &self,
                ws: &WorkspaceId,
                sid: &str,
            ) -> PortResult<Option<serde_json::Map<String, Value>>> {
                self.inner.read_session_meta_fields_map(ws, sid)
            }
            fn roost_read_raw_entries(
                &self,
                ws: &WorkspaceId,
                sid: &str,
            ) -> PortResult<Vec<Value>> {
                self.inner.roost_read_raw_entries(ws, sid)
            }
        }

        struct NoopDiff;
        impl DiffStorePort for NoopDiff {
            fn capture_turn_snapshot(
                &self,
                _: &WorkspaceId,
                sid: &SessionId,
                tid: &TurnId,
                _: &Path,
                _: &DiffCaptureScope,
                _: i64,
            ) -> PortResult<TurnDiffSummary> {
                Ok(TurnDiffSummary {
                    session_id: sid.clone(),
                    turn_id: tid.clone(),
                    files: Vec::new(),
                })
            }
            fn read_turn_diff(
                &self,
                _: &WorkspaceId,
                _: &SessionId,
                _: &TurnId,
                _: i64,
            ) -> PortResult<Option<TurnDiffSummary>> {
                Ok(None)
            }
        }

        let hub = LoroEngineHub::in_memory(MachineId("m_sink_fail".to_string()));
        let ws = WorkspaceId("ws-sink-fail".to_string());
        let sid = "sess-sink-fail";
        let room = format!("session-{sid}");
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", &room][..], &json!(true)),
                (&["m", &room, "machineId"][..], &json!("m_sink_fail")),
                (&["m", &room, "historyBackend"][..], &json!("roost")),
            ],
        )
        .expect("seed meta");
        hub.roost_append_raw_entry(
            &ws,
            sid,
            &json!({
                "id": "turn-fail-1",
                "role": "user",
                "status": "processing",
                "items": [{ "type": "text", "text": "hi" }],
            }),
        )
        .expect("seed user turn");
        hub.roost_append_raw_entry(
            &ws,
            sid,
            &json!({
                "id": "assistant-turn-fail-1",
                "userTurnId": "turn-fail-1",
                "role": "assistant",
                "finished": false,
                "items": [],
            }),
        )
        .expect("seed assistant turn");

        let dp = Arc::new(FailingRoostDataPlane {
            inner: Arc::clone(&hub),
            fail_doc_writes: AtomicBool::new(true),
        });
        let push_counter = Arc::new(CountingPushSink(AtomicUsize::new(0)));
        let roost_cb_count = Arc::new(AtomicUsize::new(0));
        let roost_cb_flag = Arc::clone(&roost_cb_count);
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(5_000));
        let sink = LoroHistorySink {
            data_plane: Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>,
            push_sink: Arc::new(RwLock::new(Some(
                Arc::clone(&push_counter) as Arc<dyn DataPlanePushSink>
            ))),
            roost_mutated: Arc::new(RwLock::new(Some(Arc::new(move |_, _| {
                roost_cb_flag.fetch_add(1, Ordering::SeqCst);
            })))),
            clock: Arc::clone(&clock),
            workspace_id: ws.clone(),
            session_id: sid.to_string(),
            is_roost: true,
            writer: None,
            unconfirmed_write_error: Arc::new(Mutex::new(None)),
            pending_tool_details: Arc::new(Mutex::new(Default::default())),
            worktree: None,
            data_dir: None,
        };

        // Failed assistant output write must record unconfirmed error and skip false room notifications.
        sink.append_assistant_text("turn-fail-1", "assistant-turn-fail-1", "important reply")
            .await;
        assert!(sink.has_unconfirmed_write_error());
        assert!(!sink.flush().await);
        assert_eq!(push_counter.0.load(Ordering::SeqCst), 0);
        assert_eq!(roost_cb_count.load(Ordering::SeqCst), 0);

        // Even if subsequent writes succeed, a turn with lost assistant output must NOT be marked handled.
        dp.fail_doc_writes.store(false, Ordering::SeqCst);
        let diff_store: Arc<dyn DiffStorePort> = Arc::new(NoopDiff);
        let report = run_finalization_pipeline(
            FinalizationRunnerInput {
                workspace_id: &ws,
                session_id: sid,
                turn_id: "turn-fail-1",
                assistant_id: "assistant-turn-fail-1",
                outcome: TurnOutcome::Completed,
                reason: &TurnTerminalReason::Completed,
                finalization_ctx: FinalizationContext {
                    has_visible_output: true,
                    prompt_started: true,
                    has_pending_permissions: false,
                    has_native_background_work: false,
                    has_worktree_or_project: false,
                    is_delegated_child: false,
                    is_encrypted_workspace: false,
                    cancel_outcome_already_persisted: false,
                },
                error_text: None,
                error_failure: None,
                workdir: None,
                diff_scope: DiffCaptureScope::UncommittedOnly,
                diff_store: &diff_store,
                clock: &clock,
                sink: &sink,
                cancel_signal: None,
                phase_before: "settling",
                phase_after: "idle",
                budgets: FinalizationStageBudgets::default(),
            },
            FinalizationHooks::default(),
        )
        .await;
        assert!(
            report.history_persist_failed,
            "finalization report must surface history persistence failure"
        );
        let entries = hub.roost_read_raw_entries(&ws, sid).expect("read entries");
        let user_row = entries
            .iter()
            .find(|e| e["id"] == "turn-fail-1")
            .expect("user row");
        assert_ne!(
            user_row["status"], "handled",
            "user turn must not be marked handled when assistant reply write failed"
        );
        let meta = hub
            .read_session_meta_entry(&ws, sid)
            .expect("read meta")
            .expect("meta exists");
        assert_ne!(
            meta.last_handled_user_msg_id.as_deref(),
            Some("turn-fail-1"),
            "meta lastHandledUserMsgId must not advance when output write failed"
        );

        // Failed record_chat_failed_notice on Roost must return false and not invoke roost_mutated.
        dp.fail_doc_writes.store(true, Ordering::SeqCst);
        let cb_before = roost_cb_count.load(Ordering::SeqCst);
        let notice_ok = sink
            .record_chat_failed_notice(
                "turn-fail-1",
                "assistant-turn-fail-1",
                "notice-fail-1",
                "chat_failed",
                "err",
                None,
            )
            .await;
        assert!(!notice_ok);
        assert_eq!(roost_cb_count.load(Ordering::SeqCst), cb_before);
    }

    #[tokio::test]
    async fn apply_turn_config_options_and_startup_config_preserve_dependency_order() {
        use lody_ports::{PermissionDecision, PortResult, SteerVerdict};
        use std::collections::BTreeMap;

        struct RecordingPort {
            calls: Mutex<Vec<(String, Value)>>,
            reject_effort: bool,
        }
        impl AcpSessionPort for RecordingPort {
            fn acp_session_id(&self) -> &str {
                "acp-order"
            }
            fn set_config_option(&self, config_id: &str, value: &Value) -> PortResult<()> {
                if self.reject_effort && config_id == "reasoning_effort" {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "unsupported effort",
                    ));
                }
                self.calls
                    .lock()
                    .push((config_id.to_string(), value.clone()));
                Ok(())
            }
            fn send_prompt(&self, _prompt_text: &str) -> PortResult<()> {
                Ok(())
            }
            fn steer(&self, _prompt_text: &str) -> PortResult<SteerVerdict> {
                Ok(SteerVerdict::NotApplied)
            }
            fn reply_permission(&self, _decision: &PermissionDecision) -> PortResult<()> {
                Ok(())
            }
            fn cancel_turn(&self) -> PortResult<()> {
                Ok(())
            }
            fn terminate(&self) -> PortResult<()> {
                Ok(())
            }
        }

        let mut opts = BTreeMap::new();
        opts.insert("reasoning_effort".to_string(), json!("high"));
        opts.insert("fast_mode".to_string(), json!(true));
        opts.insert("ultracode".to_string(), json!("enabled"));
        opts.insert("agent_preset".to_string(), json!("minimal"));
        let turn = LoroPendingUserTurn {
            turn_id: "t1".to_string(),
            user_id: None,
            prompt: "hi".to_string(),
            input_blocks: vec![],
            mcp_server_ids: vec![],
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: Some("workspace-write".to_string()),
            model_id: Some("deepseek-reasoner".to_string()),
            config_option_values: opts,
            status: "pending".to_string(),
        };

        let startup = session_startup_config_from_turn(&turn).expect("startup config");
        assert_eq!(startup.model_id.as_deref(), Some("deepseek-reasoner"));
        assert_eq!(startup.mode_id.as_deref(), Some("workspace-write"));
        assert_eq!(
            startup.config_option_values.get("agent_preset"),
            Some(&json!("minimal"))
        );

        let rec = Arc::new(RecordingPort {
            calls: Mutex::new(Vec::new()),
            reject_effort: false,
        });
        let port: Arc<dyn AcpSessionPort> = Arc::clone(&rec) as Arc<dyn AcpSessionPort>;
        let rejected =
            crate::turn_robustness::apply_turn_config_options_with_warnings(&port, &turn).await;
        assert!(rejected.is_empty());

        let calls = rec.calls.lock().clone();
        assert_eq!(
            calls,
            vec![
                ("agent_preset".to_string(), json!("minimal")),
                ("model".to_string(), json!("deepseek-reasoner")),
                ("mode".to_string(), json!("workspace-write")),
                ("ultracode".to_string(), json!("enabled")),
                ("fast_mode".to_string(), json!(true)),
                ("reasoning_effort".to_string(), json!("high")),
            ]
        );

        let failing_port: Arc<dyn AcpSessionPort> = Arc::new(RecordingPort {
            calls: Mutex::new(Vec::new()),
            reject_effort: true,
        });
        let rejected =
            crate::turn_robustness::apply_turn_config_options_with_warnings(&failing_port, &turn)
                .await;
        assert_eq!(rejected, vec!["reasoning_effort".to_string()]);
    }

    #[tokio::test]
    async fn tool_call_content_chunks_coalesce_and_bound_history_writes() {
        struct CountingPushSink {
            rooms: Mutex<Vec<DataPlaneRoom>>,
        }
        impl DataPlanePushSink for CountingPushSink {
            fn notify_room_updated(&self, _workspace_id: &str, room: DataPlaneRoom) {
                self.rooms.lock().push(room);
            }
            fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
        }

        let dir = tempfile::tempdir().unwrap();
        let hub =
            lody_engine::LoroEngineHub::open_dir(dir.path(), lody_ports::MachineId("m-1".into()))
                .unwrap();
        let dp: Arc<dyn DataPlaneSyncPort> = hub;
        let clock: Arc<dyn ClockPort> = Arc::new(lody_ports::VirtualClock::new(1_700_000_000_000));
        let ws = WorkspaceId("ws-tool-coalesce".to_string());
        let sid = "s-tool-coalesce";
        let asst_id = "asst-tool-coalesce";

        dp.mutate_loro_session_doc(
            &ws,
            sid,
            false,
            &LoroSessionDocMutation::EnsureAssistantTurn {
                assistant_id: asst_id.to_string(),
                user_turn_id: "u-1".to_string(),
                timestamp: "2026-12-23T00:00:00Z".to_string(),
                started_at: 1_700_000_000_000,
                model_info: None,
            },
        )
        .unwrap();

        let push = Arc::new(CountingPushSink {
            rooms: Mutex::new(Vec::new()),
        });
        let sink = LoroHistorySink {
            data_plane: Arc::clone(&dp),
            push_sink: Arc::new(RwLock::new(Some(
                Arc::clone(&push) as Arc<dyn DataPlanePushSink>
            ))),
            roost_mutated: Arc::new(RwLock::new(None)),
            clock: Arc::clone(&clock),
            workspace_id: ws.clone(),
            session_id: sid.to_string(),
            is_roost: false,
            writer: None,
            unconfirmed_write_error: Arc::new(Mutex::new(None)),
            pending_tool_details: Arc::new(Mutex::new(Default::default())),
            worktree: None,
            data_dir: None,
        };

        // Stream 200 growing content snapshots (~100 KiB final text) with periodic flushes every 10 chunks.
        let mut blocks = Vec::new();
        let mut thought_buf = String::new();
        let mut text_buf = String::new();
        let pad = "x".repeat(500);
        for i in 0..200 {
            let chunk = format!("chunk-{i:03}:{pad}\n");
            blocks.push(json!({
                "type": "content",
                "content": { "type": "text", "text": chunk }
            }));
            sink.upsert_tool_detail(
                "u-1",
                asst_id,
                ToolCallDetailInput {
                    tool_call_id: "tc-stream".to_string(),
                    title: Some("Build".to_string()),
                    status: "in_progress".to_string(),
                    kind: None,
                    raw_input: None,
                    raw_output: None,
                    content: Some(Value::Array(blocks.clone())),
                    meta: None,
                    locations: Vec::new(),
                    tool_name: None,
                    now_ms: 1_700_000_000_000 + i as u64,
                },
            )
            .await;
            if i % 10 == 9 {
                flush_text_thought_buffers(&sink, "u-1", asst_id, &mut thought_buf, &mut text_buf)
                    .await;
            }
        }
        // Final terminal update without explicit content must preserve all 200 streamed chunks.
        sink.upsert_tool_detail(
            "u-1",
            asst_id,
            ToolCallDetailInput {
                tool_call_id: "tc-stream".to_string(),
                title: Some("Build".to_string()),
                status: "completed".to_string(),
                kind: None,
                raw_input: None,
                raw_output: None,
                content: None,
                meta: None,
                locations: Vec::new(),
                tool_name: None,
                now_ms: 1_700_000_001_000,
            },
        )
        .await;

        let doc_writes = push.rooms.lock().len();
        assert!(
            doc_writes <= 15,
            "expected bounded history writes for 200 streamed chunks, got {doc_writes}"
        );

        let entries = dp.read_loro_session_history_entries(&ws, sid).unwrap();
        let items = entries[0]["items"].as_array().unwrap();
        let tc = items
            .iter()
            .find(|it| it.get("toolCallId").and_then(Value::as_str) == Some("tc-stream"))
            .expect("tool_call present");
        assert_eq!(tc.get("status").and_then(Value::as_str), Some("completed"));
        let stored_blocks = tc
            .get("content")
            .and_then(Value::as_array)
            .expect("content array present");
        assert_eq!(stored_blocks.len(), 200, "all 200 chunks must be stored");
        assert!(
            stored_blocks[0]["content"]["text"]
                .as_str()
                .unwrap()
                .starts_with("chunk-000:")
        );
        assert!(
            stored_blocks[199]["content"]["text"]
                .as_str()
                .unwrap()
                .starts_with("chunk-199:")
        );
    }

    #[tokio::test]
    async fn mark_turn_seen_persists_read_true_and_notifies_doc_room_before_processing() {
        use lody_engine::LoroEngineHub;
        use lody_ports::MachineId;

        struct RecordingPushSink {
            rooms: Mutex<Vec<DataPlaneRoom>>,
        }
        impl DataPlanePushSink for RecordingPushSink {
            fn notify_room_updated(&self, _workspace_id: &str, room: DataPlaneRoom) {
                self.rooms.lock().push(room);
            }
            fn push_session_presence(
                &self,
                _workspace_id: &str,
                _session_id: &str,
                _status: Option<Value>,
            ) {
            }
        }

        let hub = LoroEngineHub::in_memory(MachineId("m-seen".to_string()));
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
        let ws = WorkspaceId("local".to_string());
        let clock: Arc<dyn ClockPort> = Arc::new(lody_ports::VirtualClock::new(2_000));

        for is_roost in [false, true] {
            let sid = if is_roost {
                "sess-seen-roost"
            } else {
                "sess-seen-loro"
            };
            let turn_id = "turn-seen-1";
            if is_roost {
                dp.roost_upsert_raw_entry(
                    &ws,
                    sid,
                    &json!({
                        "id": turn_id,
                        "role": "user",
                        "status": "pending",
                        "read": false,
                        "items": [{ "type": "text", "text": "hello" }]
                    }),
                )
                .unwrap();
            } else {
                dp.mutate_loro_session_doc(
                    &ws,
                    sid,
                    false,
                    &LoroSessionDocMutation::AppendUserTurn {
                        turn_id: turn_id.to_string(),
                        user_id: "u1".to_string(),
                        author: None,
                        status: "pending".to_string(),
                        timestamp: "2026-12-12T00:00:00Z".to_string(),
                        text: "hello".to_string(),
                        items: Some(vec![json!({ "type": "text", "text": "hello" })]),
                        input_config: json!({ "prompt": "hello" }),
                    },
                )
                .unwrap();
            }

            let push = Arc::new(RecordingPushSink {
                rooms: Mutex::new(Vec::new()),
            });
            let sink = LoroHistorySink {
                data_plane: Arc::clone(&dp),
                push_sink: Arc::new(RwLock::new(Some(
                    Arc::clone(&push) as Arc<dyn DataPlanePushSink>
                ))),
                roost_mutated: Arc::new(RwLock::new(None)),
                clock: Arc::clone(&clock),
                workspace_id: ws.clone(),
                session_id: sid.to_string(),
                is_roost,
                writer: None,
                unconfirmed_write_error: Arc::new(Mutex::new(None)),
                pending_tool_details: Arc::new(Mutex::new(Default::default())),
                worktree: None,
                data_dir: None,
            };

            sink.mark_turn_seen(turn_id).await;

            let entries = if is_roost {
                dp.roost_read_raw_entries(&ws, sid).unwrap()
            } else {
                dp.read_loro_session_history_entries(&ws, sid).unwrap()
            };
            let user_row = entries
                .iter()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(turn_id))
                .expect("user row present");
            assert_eq!(user_row.get("status"), Some(&json!("seen")));
            assert_eq!(user_row.get("read"), Some(&json!(true)));
            assert!(
                push.rooms.lock().iter().any(|r| matches!(
                    r,
                    DataPlaneRoom::Doc { doc_id } if doc_id == &format!("session-{sid}")
                )),
                "mark_turn_seen must immediately notify doc room push sink"
            );
        }
    }
}
