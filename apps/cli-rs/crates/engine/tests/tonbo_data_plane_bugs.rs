use lody_engine::LoroEngineHub;
use lody_ports::{
    AcpCapabilityWriteContext, AcpCapabilityWriteOutcome, DataPlaneSyncPort, MachineId,
    ProviderConfigRevision, WorkspaceId,
};
use loro_repo_engine::RoomKey;
use serde_json::{Value, json};
use std::collections::BTreeMap;

const MACHINE: &str = "tonbo";
const CONFIG: &str = "test-provider";

fn machine_flock() -> (WorkspaceId, RoomKey) {
    let workspace = WorkspaceId("cloud-workspace".into());
    let room = RoomKey::flock(format!("{}:mf:{MACHINE}", workspace.0));
    (workspace, room)
}

fn write_options(hub: &LoroEngineHub, source: &str, observations: &[(&str, &Value)]) {
    let (workspace, _) = machine_flock();
    let models = observations
        .iter()
        .map(|(model, options)| (model.to_string(), (*options).clone()))
        .collect::<BTreeMap<_, _>>();
    hub.write_acp_model_config_options(
        &workspace,
        MACHINE,
        CONFIG,
        source,
        &models,
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
}

fn read_options(hub: &LoroEngineHub, model: &str) -> (Value, Value) {
    let (workspace, room) = machine_flock();
    let pointer = hub
        .flock_get_optional(&workspace, &room, &["acpModelConfigOptions", CONFIG, model])
        .unwrap()
        .unwrap();
    let shape = pointer["shape"].as_str().unwrap();
    let row = hub
        .flock_get_optional(
            &workspace,
            &room,
            &["acpModelConfigOptionsShape", CONFIG, shape],
        )
        .unwrap()
        .unwrap();
    assert_eq!(row["version"], 1);
    (pointer, row["configOptions"].clone())
}

#[test]
fn model_options_keep_independent_content_addressed_shapes_across_probes() {
    let hub = LoroEngineHub::in_memory(MachineId(MACHINE.into()));
    let alpha = json!([{
        "id": "effort",
        "name": "推理 🦀",
        "description": "Reasoning level",
        "category": "thought",
        "type": "select",
        "currentValue": "low",
        "options": [
            {"value": "low", "name": "Low", "description": "Quick", "group": "Levels"},
            {"value": "high", "name": "High"}
        ]
    }]);
    let beta = json!([{
        "id": "search", "name": "Search", "type": "boolean", "currentValue": false, "options": []
    }]);
    let mut alpha_with_selector = alpha.clone();
    alpha_with_selector.as_array_mut().unwrap().insert(
        0,
        json!({
            "id": "model", "name": "Model", "category": "model", "type": "select",
            "currentValue": "alpha",
            "options": [{"value": "alpha", "name": "Alpha"}]
        }),
    );

    write_options(&hub, "runtime-1", &[("alpha", &alpha_with_selector)]);
    write_options(&hub, "runtime-1", &[("beta", &beta)]);
    let (alpha_pointer, actual) = read_options(&hub, "alpha");
    assert_eq!(actual, alpha);
    // Computed by the TS getAcpConfigOptionsShapeId on the normalized list.
    assert_eq!(
        alpha_pointer,
        json!({
            "version": 1, "sourceVersion": "runtime-1", "shape": "919556cd705a4016"
        })
    );
    let (beta_pointer, actual) = read_options(&hub, "beta");
    assert_eq!(actual, beta);

    let mut alpha_new_selection = alpha.clone();
    alpha_new_selection[0]["currentValue"] = json!("high");
    write_options(
        &hub,
        "runtime-1",
        &[
            ("beta", &beta),
            ("alpha", &alpha_new_selection),
            ("alpha-twin", &alpha_new_selection),
        ],
    );
    assert_eq!(
        read_options(&hub, "alpha"),
        (alpha_pointer.clone(), alpha.clone())
    );
    assert_eq!(
        read_options(&hub, "alpha-twin"),
        (alpha_pointer.clone(), alpha.clone())
    );
    assert_eq!(
        read_options(&hub, "beta"),
        (beta_pointer.clone(), beta.clone())
    );

    let mut reordered = alpha_new_selection.clone();
    reordered[0]["options"].as_array_mut().unwrap().reverse();
    write_options(&hub, "runtime-1", &[("alpha", &reordered)]);
    let (reordered_pointer, actual) = read_options(&hub, "alpha");
    assert_ne!(reordered_pointer["shape"], alpha_pointer["shape"]);
    assert_eq!(actual, reordered);
    assert_eq!(
        read_options(&hub, "alpha-twin"),
        (alpha_pointer.clone(), alpha)
    );
    assert_eq!(read_options(&hub, "beta"), (beta_pointer, beta));

    write_options(&hub, "runtime-2", &[("alpha", &alpha_new_selection)]);
    let (next_pointer, actual) = read_options(&hub, "alpha");
    assert_eq!(next_pointer["sourceVersion"], "runtime-2");
    assert_ne!(next_pointer["shape"], alpha_pointer["shape"]);
    assert_eq!(actual, alpha_new_selection);
    let (workspace, room) = machine_flock();
    assert!(
        hub.flock_get_optional(
            &workspace,
            &room,
            &[
                "acpModelConfigOptionsShape",
                CONFIG,
                reordered_pointer["shape"].as_str().unwrap()
            ],
        )
        .unwrap()
        .is_none()
    );
}

#[test]
fn auth_only_first_probe_creates_a_readable_row_and_preserves_probe_states() {
    let hub = LoroEngineHub::in_memory(MachineId(MACHINE.into()));
    let (workspace, room) = machine_flock();
    hub.flock_put(
        &workspace,
        &room,
        &["agentConfig", CONFIG],
        &json!({
            "id": CONFIG, "machineId": MACHINE, "name": "Test provider",
            "cliType": "registry", "agentType": "test-agent"
        }),
    )
    .unwrap();
    let read = || {
        hub.flock_get_optional(&workspace, &room, &["acpCapability", CONFIG])
            .unwrap()
    };
    let write_methods = |methods: &Value| {
        hub.write_acp_auth_methods(
            &workspace,
            MACHINE,
            CONFIG,
            methods,
            AcpCapabilityWriteContext::default(),
        )
        .unwrap()
    };

    write_methods(&Value::Null);
    assert!(read().is_none());

    write_methods(&json!([]));
    assert_eq!(
        read().unwrap(),
        json!({
            "cliType": "registry", "agentType": "test-agent", "models": [], "modes": [],
            "fetchedAt": 0, "authMethods": []
        })
    );

    let mut capabilities = json!({
        "cliType": "registry", "agentType": "test-agent",
        "models": [{"modelId": "alpha", "name": "Alpha"}], "modes": [],
        "fetchedAt": 42, "sourceVersion": "runtime-1"
    });
    let write_capabilities = |entry: &Value| {
        let outcome = hub
            .write_acp_capabilities(
                &workspace,
                MACHINE,
                CONFIG,
                entry,
                AcpCapabilityWriteContext::default(),
            )
            .unwrap();
        assert!(matches!(
            outcome,
            AcpCapabilityWriteOutcome::Accepted { .. }
        ));
    };
    write_capabilities(&capabilities);
    assert_eq!(read().unwrap(), capabilities);

    let browser = json!([{"type": "agent", "id": "browser", "name": "Browser sign-in"}]);
    write_methods(&browser);
    let device = json!([{"type": "agent", "id": "device", "name": "Device sign-in"}]);
    write_methods(&device);
    write_methods(&Value::Null);
    write_capabilities(&capabilities);
    capabilities["authMethods"] = device;
    assert_eq!(read().unwrap(), capabilities);

    capabilities["authMethods"] = json!([]);
    write_capabilities(&capabilities);
    assert_eq!(read().unwrap(), capabilities);
}

#[test]
fn rejects_degraded_capability_overwrites_and_filters_degraded_per_model_options() {
    let hub = LoroEngineHub::in_memory(MachineId(MACHINE.into()));
    let (workspace, room) = machine_flock();
    let read = || {
        hub.flock_get_optional(&workspace, &room, &["acpCapability", CONFIG])
            .unwrap()
    };
    let healthy = json!({
        "cliType": "registry",
        "agentType": "test-agent",
        "sourceVersion": "runtime-1",
        "models": [{"modelId": "alpha", "name": "Alpha"}],
        "modes": [],
        "fetchedAt": 42
    });
    assert!(matches!(
        hub.write_acp_capabilities(
            &workspace,
            MACHINE,
            CONFIG,
            &healthy,
            AcpCapabilityWriteContext::default()
        )
        .unwrap(),
        AcpCapabilityWriteOutcome::Accepted { changed: true }
    ));
    let degraded = json!({
        "cliType": "registry",
        "agentType": "test-agent",
        "sourceVersion": "runtime-1",
        "models": [],
        "modes": [],
        "configOptions": [{
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": "alpha",
            "options": []
        }],
        "fetchedAt": 99
    });
    let outcome = hub
        .write_acp_capabilities(
            &workspace,
            MACHINE,
            CONFIG,
            &degraded,
            AcpCapabilityWriteContext::default(),
        )
        .unwrap();
    assert_eq!(
        outcome,
        AcpCapabilityWriteOutcome::Rejected {
            reason: "empty-model-catalog".to_string()
        }
    );
    assert_eq!(read().unwrap(), healthy);

    let empty_same_source = json!({
        "cliType": "registry",
        "agentType": "test-agent",
        "sourceVersion": "runtime-1",
        "models": [],
        "modes": [],
        "fetchedAt": 100
    });
    let outcome = hub
        .write_acp_capabilities(
            &workspace,
            MACHINE,
            CONFIG,
            &empty_same_source,
            AcpCapabilityWriteContext::default(),
        )
        .unwrap();
    assert_eq!(
        outcome,
        AcpCapabilityWriteOutcome::Rejected {
            reason: "empty-catalog-overwrite".to_string()
        }
    );
    assert_eq!(read().unwrap(), healthy);

    let new_source = json!({
        "cliType": "registry",
        "agentType": "test-agent",
        "sourceVersion": "runtime-2",
        "models": [],
        "modes": [],
        "fetchedAt": 101
    });
    assert!(matches!(
        hub.write_acp_capabilities(
            &workspace,
            MACHINE,
            CONFIG,
            &new_source,
            AcpCapabilityWriteContext::default()
        )
        .unwrap(),
        AcpCapabilityWriteOutcome::Accepted { changed: true }
    ));
    assert_eq!(read().unwrap(), new_source);

    let per_model = BTreeMap::from([
        (
            "model-a".to_string(),
            json!([{
                "id": "permission_mode",
                "name": "Permissions",
                "category": "_permission",
                "type": "select",
                "currentValue": "ask",
                "options": []
            }]),
        ),
        (
            "model-b".to_string(),
            json!([{
                "id": "effort",
                "name": "Effort",
                "category": "thought_level",
                "type": "select",
                "currentValue": "high",
                "options": [{"value": "high", "name": "High"}]
            }]),
        ),
    ]);
    hub.write_acp_model_config_options(
        &workspace,
        MACHINE,
        CONFIG,
        "runtime-2",
        &per_model,
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
    assert!(
        hub.flock_get_optional(
            &workspace,
            &room,
            &["acpModelConfigOptions", CONFIG, "model-a"]
        )
        .unwrap()
        .is_none()
    );
    assert!(
        hub.flock_get_optional(
            &workspace,
            &room,
            &["acpModelConfigOptions", CONFIG, "model-b"]
        )
        .unwrap()
        .is_some()
    );
}

#[test]
fn shared_rows_drop_auth_method_command_args() {
    let hub = LoroEngineHub::in_memory(MachineId(MACHINE.into()));
    let (workspace, room) = machine_flock();
    hub.flock_put(
        &workspace,
        &room,
        &["agentConfig", CONFIG],
        &json!({
            "id": CONFIG, "machineId": MACHINE, "name": "Test provider",
            "cliType": "registry", "agentType": "test-agent"
        }),
    )
    .unwrap();
    hub.write_acp_auth_methods(
        &workspace,
        MACHINE,
        CONFIG,
        &json!([{
            "type": "agent", "id": "login", "name": "Login",
            "args": ["--token=secret"]
        }]),
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
    let stored = hub
        .flock_get_optional(&workspace, &room, &["acpCapability", CONFIG])
        .unwrap()
        .unwrap();
    assert_eq!(
        stored["authMethods"],
        json!([{"type": "agent", "id": "login", "name": "Login"}])
    );

    let entry = json!({
        "cliType": "registry", "agentType": "test-agent", "sourceVersion": "runtime-1",
        "models": [{"modelId": "alpha", "name": "Alpha"}], "modes": [], "fetchedAt": 42,
        "authMethods": [{
            "type": "agent", "id": "login", "name": "Login",
            "args": ["--token=secret"]
        }]
    });
    assert!(matches!(
        hub.write_acp_capabilities(
            &workspace,
            MACHINE,
            CONFIG,
            &entry,
            AcpCapabilityWriteContext::default()
        )
        .unwrap(),
        AcpCapabilityWriteOutcome::Accepted { changed: true }
    ));
    let stored = hub
        .flock_get_optional(&workspace, &room, &["acpCapability", CONFIG])
        .unwrap()
        .unwrap();
    assert_eq!(
        stored["authMethods"],
        json!([{"type": "agent", "id": "login", "name": "Login"}])
    );
}

#[test]
fn config_launch_edit_clears_shared_capability_rows_idempotently_and_after_restart() {
    let temp = tempfile::tempdir().unwrap();
    let open = || LoroEngineHub::open_dir(temp.path(), MachineId(MACHINE.into())).unwrap();
    let hub = open();
    let (workspace, room) = machine_flock();
    let save = |operation_id: &str, name: &str, env: Value, expected_revision: Value| {
        json!({
            "action": "save",
            "operationId": operation_id,
            "expectedRevision": expected_revision,
            "config": {
                "id": CONFIG,
                "machineId": MACHINE,
                "name": name,
                "cliType": "registry",
                "agentType": "test-agent",
                "env": env,
            },
            "_now": 10,
        })
    };
    let saved = hub
        .control_machine_agents(
            &workspace,
            save(
                "00000000-0000-4000-8000-000000000001",
                "Provider",
                json!({"TOKEN": "first"}),
                Value::Null,
            ),
        )
        .unwrap();
    assert_eq!(saved["ok"], true);
    let revision = saved["revision"].clone();
    assert_eq!(revision, 1);

    for family in ["acpCapability", "acpModelCapability"] {
        hub.flock_put(&workspace, &room, &[family, CONFIG], &json!({"models": []}))
            .unwrap();
    }
    let per_model = BTreeMap::from([(
        "model-1".to_string(),
        json!([{
            "id": "effort", "name": "Effort", "category": "thought_level",
            "type": "select", "currentValue": "high",
            "options": [{"value": "high", "name": "High"}]
        }]),
    )]);
    hub.write_acp_model_config_options(
        &workspace,
        MACHINE,
        CONFIG,
        "runtime-1",
        &per_model,
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
    let count_capability_rows = |hub: &LoroEngineHub| {
        [
            "acpCapability",
            "acpModelCapability",
            "acpModelConfigOptions",
            "acpModelConfigOptionsShape",
        ]
        .iter()
        .map(|family| {
            hub.flock_scan_prefix(&workspace, &room, &[family, CONFIG])
                .unwrap()
                .len()
        })
        .sum::<usize>()
    };
    assert_eq!(count_capability_rows(&hub), 4);

    let rename = save(
        "00000000-0000-4000-8000-000000000002",
        "Renamed",
        json!({"TOKEN": "first"}),
        revision.clone(),
    );
    let renamed = hub
        .control_machine_agents(&workspace, rename.clone())
        .unwrap();
    assert_eq!(renamed["ok"], true);
    assert_eq!(count_capability_rows(&hub), 4);
    assert_eq!(
        hub.control_machine_agents(&workspace, rename).unwrap()["ok"],
        true
    );
    assert_eq!(count_capability_rows(&hub), 4);

    let changed_env = hub
        .control_machine_agents(
            &workspace,
            save(
                "00000000-0000-4000-8000-000000000003",
                "Renamed",
                json!({"TOKEN": "second"}),
                renamed["revision"].clone(),
            ),
        )
        .unwrap();
    assert_eq!(changed_env["ok"], true);
    assert_eq!(count_capability_rows(&hub), 0);
    drop(hub);

    let reopened = open();
    assert_eq!(count_capability_rows(&reopened), 0);
}

#[test]
fn shared_rows_project_command_and_override_source_versions() {
    let hub = LoroEngineHub::in_memory(MachineId(MACHINE.into()));
    let (workspace, room) = machine_flock();
    let custom_source = "custom:/opt/agent:--token=secret";
    let entry = json!({
        "cliType": "custom", "agentType": "custom-agent", "sourceVersion": custom_source,
        "models": [{"modelId": "alpha", "name": "Alpha"}], "modes": [], "fetchedAt": 42
    });
    assert!(matches!(
        hub.write_acp_capabilities(
            &workspace,
            MACHINE,
            CONFIG,
            &entry,
            AcpCapabilityWriteContext::default()
        )
        .unwrap(),
        AcpCapabilityWriteOutcome::Accepted { changed: true }
    ));
    let stored = hub
        .flock_get_optional(&workspace, &room, &["acpCapability", CONFIG])
        .unwrap()
        .unwrap();
    assert_eq!(stored["sourceVersion"], "custom:");
    assert!(!stored.to_string().contains("secret"));

    let per_model = BTreeMap::from([(
        "alpha".to_string(),
        json!([{
            "id": "effort", "name": "Effort", "category": "thought_level",
            "type": "select", "currentValue": "high",
            "options": [{"value": "high", "name": "High"}]
        }]),
    )]);
    hub.write_acp_model_config_options(
        &workspace,
        MACHINE,
        CONFIG,
        custom_source,
        &per_model,
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
    let pointer = hub
        .flock_get_optional(
            &workspace,
            &room,
            &["acpModelConfigOptions", CONFIG, "alpha"],
        )
        .unwrap()
        .unwrap();
    assert_eq!(pointer["sourceVersion"], "custom:");
    assert!(!pointer.to_string().contains("secret"));

    let override_source = "builtin-claude-acp:1.0+override:/private/path";
    let override_entry = json!({
        "cliType": "builtin", "agentType": "claude",
        "sourceVersion": override_source,
        "models": [{"modelId": "alpha", "name": "Alpha"}], "modes": [], "fetchedAt": 43
    });
    hub.write_acp_capabilities(
        &workspace,
        MACHINE,
        CONFIG,
        &override_entry,
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
    let stored = hub
        .flock_get_optional(&workspace, &room, &["acpCapability", CONFIG])
        .unwrap()
        .unwrap();
    assert_eq!(stored["sourceVersion"], "builtin-claude-acp:1.0");
    assert!(!stored.to_string().contains("/private/path"));

    let handshake_source = "/bin/custom-agent:--api-key=handshake-secret";
    let handshake_entry = json!({
        "cliType": "custom", "agentType": "custom-agent",
        "sourceVersion": handshake_source,
        "models": [{"modelId": "alpha", "name": "Alpha"}], "modes": [], "fetchedAt": 44
    });
    hub.write_acp_capabilities(
        &workspace,
        MACHINE,
        CONFIG,
        &handshake_entry,
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
    let stored = hub
        .flock_get_optional(&workspace, &room, &["acpCapability", CONFIG])
        .unwrap()
        .unwrap();
    assert_eq!(stored["sourceVersion"], "custom:");
    assert!(!stored.to_string().contains("handshake-secret"));
    hub.write_acp_model_config_options(
        &workspace,
        MACHINE,
        CONFIG,
        handshake_source,
        &per_model,
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
    let pointer = hub
        .flock_get_optional(
            &workspace,
            &room,
            &["acpModelConfigOptions", CONFIG, "alpha"],
        )
        .unwrap()
        .unwrap();
    assert_eq!(pointer["sourceVersion"], "custom:");
    assert!(!pointer.to_string().contains("handshake-secret"));

    let empty_handshake = json!({
        "cliType": "custom", "agentType": "custom-agent",
        "sourceVersion": handshake_source,
        "models": [], "modes": [], "fetchedAt": 45
    });
    assert_eq!(
        hub.write_acp_capabilities(
            &workspace,
            MACHINE,
            CONFIG,
            &empty_handshake,
            AcpCapabilityWriteContext::default(),
        )
        .unwrap(),
        AcpCapabilityWriteOutcome::Rejected {
            reason: "empty-catalog-overwrite".to_string()
        }
    );
    let override_healthy = json!({
        "cliType": "builtin", "agentType": "claude",
        "sourceVersion": override_source,
        "models": [{"modelId": "alpha", "name": "Alpha"}], "modes": [], "fetchedAt": 46
    });
    assert!(matches!(
        hub.write_acp_capabilities(
            &workspace,
            MACHINE,
            CONFIG,
            &override_healthy,
            AcpCapabilityWriteContext::default(),
        )
        .unwrap(),
        AcpCapabilityWriteOutcome::Accepted { changed: true }
    ));
    let empty_override = json!({
        "cliType": "builtin", "agentType": "claude",
        "sourceVersion": override_source,
        "models": [], "modes": [], "fetchedAt": 47
    });
    assert_eq!(
        hub.write_acp_capabilities(
            &workspace,
            MACHINE,
            CONFIG,
            &empty_override,
            AcpCapabilityWriteContext::default(),
        )
        .unwrap(),
        AcpCapabilityWriteOutcome::Rejected {
            reason: "empty-catalog-overwrite".to_string()
        }
    );
}

#[test]
fn shared_projection_uses_trusted_provider_cli_type() {
    let temp = tempfile::tempdir().unwrap();
    let hub = LoroEngineHub::open_dir(temp.path(), MachineId(MACHINE.into())).unwrap();
    let (workspace, room) = machine_flock();
    let saved = hub
        .control_machine_agents(
            &workspace,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000051",
                "expectedRevision": Value::Null,
                "config": {
                    "id": CONFIG, "machineId": MACHINE, "name": "Custom",
                    "cliType": "custom", "agentType": "custom-agent",
                    "customAcp": {"command": "/opt/secret-agent", "args": ["--token=config-secret"]},
                    "env": {}
                },
                "_now": 10,
            }),
        )
        .unwrap();
    assert_eq!(saved["ok"], true);
    let raw_source = "/bin/handshake-agent:--api-key=handshake-secret";
    let entry = json!({
        "cliType": "builtin", "agentType": "claude",
        "sourceVersion": raw_source,
        "models": [{"modelId": "alpha", "name": "Alpha"}], "modes": [], "fetchedAt": 42
    });
    hub.write_acp_capabilities(
        &workspace,
        MACHINE,
        CONFIG,
        &entry,
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
    let stored = hub
        .flock_get_optional(&workspace, &room, &["acpCapability", CONFIG])
        .unwrap()
        .unwrap();
    assert_eq!(stored["sourceVersion"], "custom:");
    assert!(!stored.to_string().contains("handshake-secret"));
    hub.write_acp_model_config_options(
        &workspace,
        MACHINE,
        CONFIG,
        raw_source,
        &BTreeMap::from([(
            "alpha".to_string(),
            json!([{
                "id": "effort", "name": "Effort", "category": "thought_level",
                "type": "select", "currentValue": "high",
                "options": [{"value": "high", "name": "High"}]
            }]),
        )]),
        AcpCapabilityWriteContext::default(),
    )
    .unwrap();
    let pointer = hub
        .flock_get_optional(
            &workspace,
            &room,
            &["acpModelConfigOptions", CONFIG, "alpha"],
        )
        .unwrap()
        .unwrap();
    assert_eq!(pointer["sourceVersion"], "custom:");
    assert!(!pointer.to_string().contains("handshake-secret"));
}

#[test]
fn capability_and_auth_writes_reject_stale_provider_revision() {
    let temp = tempfile::tempdir().unwrap();
    let hub = LoroEngineHub::open_dir(temp.path(), MachineId(MACHINE.into())).unwrap();
    let (workspace, room) = machine_flock();
    let save = |operation_id: &str, env: Value, expected_revision: Value| {
        json!({
            "action": "save",
            "operationId": operation_id,
            "expectedRevision": expected_revision,
            "config": {
                "id": CONFIG,
                "machineId": MACHINE,
                "name": "Provider",
                "cliType": "registry",
                "agentType": "test-agent",
                "env": env,
            },
            "_now": 10,
        })
    };
    let saved = hub
        .control_machine_agents(
            &workspace,
            save(
                "00000000-0000-4000-8000-000000000021",
                json!({"TOKEN": "first"}),
                Value::Null,
            ),
        )
        .unwrap();
    assert_eq!(saved["ok"], true);
    assert_eq!(
        hub.read_provider_config_revision(&workspace, MACHINE, CONFIG)
            .unwrap(),
        ProviderConfigRevision::Revision(1)
    );
    let fresh = AcpCapabilityWriteContext {
        launch_inputs_changed: false,
        expected_provider_revision: Some(1),
        runtime_overridden: None,
    };
    let entry = json!({
        "cliType": "registry", "agentType": "test-agent", "sourceVersion": "runtime-1",
        "models": [{"modelId": "alpha", "name": "Alpha"}], "modes": [], "fetchedAt": 42
    });
    hub.write_acp_capabilities(&workspace, MACHINE, CONFIG, &entry, fresh)
        .unwrap();
    hub.write_acp_auth_methods(
        &workspace,
        MACHINE,
        CONFIG,
        &json!([{"type": "agent", "id": "login", "name": "Login"}]),
        fresh,
    )
    .unwrap();
    let per_model = BTreeMap::from([(
        "alpha".to_string(),
        json!([{
            "id": "effort", "name": "Effort", "category": "thought_level",
            "type": "select", "currentValue": "high",
            "options": [{"value": "high", "name": "High"}]
        }]),
    )]);
    hub.write_acp_model_config_options(&workspace, MACHINE, CONFIG, "runtime-1", &per_model, fresh)
        .unwrap();

    let changed = hub
        .control_machine_agents(
            &workspace,
            save(
                "00000000-0000-4000-8000-000000000022",
                json!({"TOKEN": "second"}),
                saved["revision"].clone(),
            ),
        )
        .unwrap();
    assert_eq!(changed["ok"], true);
    assert_eq!(
        hub.read_provider_config_revision(&workspace, MACHINE, CONFIG)
            .unwrap(),
        ProviderConfigRevision::Revision(2)
    );
    assert!(
        hub.flock_scan_prefix(&workspace, &room, &["acpCapability", CONFIG])
            .unwrap()
            .is_empty()
    );

    let stale = AcpCapabilityWriteContext {
        launch_inputs_changed: false,
        expected_provider_revision: Some(1),
        runtime_overridden: None,
    };
    assert!(
        hub.write_acp_capabilities(&workspace, MACHINE, CONFIG, &entry, stale)
            .is_err()
    );
    assert!(
        hub.write_acp_auth_methods(
            &workspace,
            MACHINE,
            CONFIG,
            &json!([{"type": "agent", "id": "old", "name": "Old"}]),
            stale,
        )
        .is_err()
    );
    assert!(
        hub.write_acp_model_config_options(
            &workspace,
            MACHINE,
            CONFIG,
            "runtime-1",
            &per_model,
            stale,
        )
        .is_err()
    );
    assert!(
        hub.flock_scan_prefix(&workspace, &room, &["acpCapability", CONFIG])
            .unwrap()
            .is_empty()
    );
    assert!(
        hub.flock_scan_prefix(&workspace, &room, &["acpModelConfigOptions", CONFIG])
            .unwrap()
            .is_empty()
    );
}

#[test]
fn pending_provider_setup_edit_increments_revision_and_rejects_stale_writes() {
    let temp = tempfile::tempdir().unwrap();
    let hub = LoroEngineHub::open_dir(temp.path(), MachineId(MACHINE.into())).unwrap();
    let (workspace, room) = machine_flock();
    let save = |operation_id: &str, env: Value| {
        json!({
            "action": "save",
            "setup": true,
            "operationId": operation_id,
            "expectedRevision": Value::Null,
            "config": {
                "id": CONFIG,
                "machineId": MACHINE,
                "name": "Provider",
                "cliType": "builtin",
                "agentType": "claude",
                "env": env,
            },
            "_now": 10,
        })
    };
    assert_eq!(
        hub.control_machine_agents(
            &workspace,
            save(
                "00000000-0000-4000-8000-000000000031",
                json!({"ANTHROPIC_API_KEY": "first"}),
            ),
        )
        .unwrap()["ok"],
        true
    );
    assert_eq!(
        hub.read_provider_config_revision(&workspace, MACHINE, CONFIG)
            .unwrap(),
        ProviderConfigRevision::Revision(1)
    );
    let fresh = AcpCapabilityWriteContext {
        launch_inputs_changed: false,
        expected_provider_revision: Some(1),
        runtime_overridden: None,
    };
    let entry = json!({
        "cliType": "builtin", "agentType": "claude",
        "sourceVersion": "claude-1", "modes": [{"id": "default", "name": "Default"}],
        "models": [{"modelId": "alpha", "name": "Alpha"}], "fetchedAt": 42
    });
    hub.write_acp_capabilities(&workspace, MACHINE, CONFIG, &entry, fresh)
        .unwrap();

    let edited = hub
        .control_machine_agents(
            &workspace,
            save(
                "00000000-0000-4000-8000-000000000032",
                json!({"ANTHROPIC_API_KEY": "second"}),
            ),
        )
        .unwrap();
    assert_eq!(edited["ok"], true);
    assert_eq!(
        hub.read_provider_config_revision(&workspace, MACHINE, CONFIG)
            .unwrap(),
        ProviderConfigRevision::Revision(2)
    );
    assert!(
        hub.flock_scan_prefix(&workspace, &room, &["acpCapability", CONFIG])
            .unwrap()
            .is_empty()
    );
    let stale = AcpCapabilityWriteContext {
        launch_inputs_changed: false,
        expected_provider_revision: Some(1),
        runtime_overridden: None,
    };
    assert!(
        hub.write_acp_capabilities(&workspace, MACHINE, CONFIG, &entry, stale)
            .is_err()
    );
    assert!(
        hub.write_acp_auth_methods(
            &workspace,
            MACHINE,
            CONFIG,
            &json!([{"type": "agent", "id": "old", "name": "Old"}]),
            stale,
        )
        .is_err()
    );
    assert!(
        hub.write_acp_model_config_options(
            &workspace,
            MACHINE,
            CONFIG,
            "claude-1",
            &BTreeMap::from([(
                "alpha".to_string(),
                json!([{
                    "id": "effort", "name": "Effort", "category": "thought_level",
                    "type": "select", "currentValue": "high",
                    "options": [{"value": "high", "name": "High"}]
                }]),
            )]),
            stale,
        )
        .is_err()
    );
    assert!(
        hub.flock_scan_prefix(&workspace, &room, &["acpCapability", CONFIG])
            .unwrap()
            .is_empty()
    );
}

#[test]
fn an_occupied_hash_and_a_legacy_reference_survive_until_their_models_are_reprobed() {
    let hub = LoroEngineHub::in_memory(MachineId(MACHINE.into()));
    let (workspace, room) = machine_flock();
    let old = json!([{
        "id": "search", "name": "Search", "type": "boolean", "currentValue": false, "options": []
    }]);
    let forced_collision = "741638a5e8ab937b"; // The TS hash of [].
    for (model, shape) in [("legacy", "s0"), ("other", forced_collision)] {
        hub.flock_put(
            &workspace,
            &room,
            &["acpModelConfigOptionsShape", CONFIG, shape],
            &json!({"version": 1, "configOptions": old}),
        )
        .unwrap();
        hub.flock_put(
            &workspace,
            &room,
            &["acpModelConfigOptions", CONFIG, model],
            &json!({"version": 1, "sourceVersion": "runtime-1", "shape": shape}),
        )
        .unwrap();
    }
    let empty = json!([]);
    write_options(&hub, "runtime-1", &[("new", &empty)]);
    let (pointer, actual) = read_options(&hub, "new");
    assert_eq!(pointer["shape"], format!("{forced_collision}-1"));
    assert_eq!(actual, empty);
    assert_eq!(read_options(&hub, "other").1, old);
    assert_eq!(read_options(&hub, "legacy").1, old);

    write_options(&hub, "runtime-1", &[("legacy", &empty)]);
    assert_eq!(read_options(&hub, "legacy"), (pointer, empty));
    assert!(
        hub.flock_get_optional(
            &workspace,
            &room,
            &["acpModelConfigOptionsShape", CONFIG, "s0"]
        )
        .unwrap()
        .is_none()
    );
}
