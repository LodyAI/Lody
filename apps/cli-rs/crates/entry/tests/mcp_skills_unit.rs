use lody_entry::mcp_skills::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

fn help(args: Value) -> Value {
    let result = handle_lody_help_enhanced(&args);
    assert!(result.get("isError").is_none(), "{result}");
    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[test]
fn discovery_and_initialization_share_the_same_instructions_and_extension() {
    let discover = handle_server_discover(&json!({}));
    let init =
        dispatch(&json!({"id":7,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}))
            .unwrap();
    assert_eq!(init["id"], 7);
    assert_eq!(init["result"]["instructions"], server_instructions());
    assert_eq!(discover["instructions"], server_instructions());
    assert_eq!(discover["capabilities"], init["result"]["capabilities"]);
    assert_eq!(
        discover["capabilities"]["extensions"]["io.modelcontextprotocol/skills"],
        json!({})
    );
    assert_eq!(discover["supportedVersions"], json!(["2026-07-28"]));
    for request in [
        json!({"id":1,"method":"tools/call","params":{"name":"lody_upload"}}),
        json!({"method":"skills/list"}),
        json!({"id":2,"method":"unknown"}),
    ] {
        assert_eq!(dispatch(&request), None);
    }
}

#[test]
fn every_listed_resource_is_exactly_the_manifested_utf8_content() {
    let list = handle_skills_list(&json!({}));
    let resources = handle_resources_list();
    assert_eq!(list["ttlMs"], 300_000);
    assert_eq!(list["cacheScope"], "public");
    let skills = list["skills"].as_array().unwrap();
    assert_eq!(skills.len(), 3);
    let mut uris = BTreeSet::new();
    for (skill, name) in skills.iter().zip(["lody-automations", "genui", "lody"]) {
        let uri = format!("skill://{name}/SKILL.md");
        assert_eq!(skill["uri"], uri);
        assert!(server_instructions().contains(&uri));
        assert_eq!(skill["frontmatter"]["name"], name);
        assert_eq!(
            handle_skills_get(&json!({"uri":uri})).unwrap()["skill"],
            *skill
        );
        assert_eq!(
            handle_skills_get(&json!({"name":name})).unwrap(),
            handle_resources_read(skill).unwrap()
        );
        for file in skill["resources"].as_array().unwrap() {
            let path = file["uri"].as_str().unwrap();
            assert!(uris.insert(path));
            assert!(file.get("text").is_none());
            let result = handle_resources_read(file).unwrap();
            let content = &result["contents"][0];
            let text = content["text"].as_str().unwrap();
            assert_eq!(content["uri"], path);
            assert_eq!(file["size"], text.len());
            assert_eq!(
                file["digest"],
                format!("sha256:{}", hex::encode(Sha256::digest(text.as_bytes())))
            );
            if path.ends_with(".json") {
                let schema: Value = serde_json::from_str(text).unwrap();
                assert!(schema["$schema"].is_string());
            }
        }
    }
    let catalog = resources["resources"].as_array().unwrap();
    assert_eq!(catalog.len(), 24);
    assert_eq!(
        uris,
        catalog.iter().map(|r| r["uri"].as_str().unwrap()).collect()
    );
}

#[test]
fn unknown_cursors_and_unbundled_or_non_entry_uris_fail_closed() {
    assert_eq!(
        handle_skills_list(&json!({"cursor":""}))["error"]["code"],
        -32602
    );
    assert!(handle_skills_get(&json!({"name":"other"})).is_err());
    assert!(handle_skills_get(&json!({"uri":"skill://genui/references/svg.md"})).is_err());
    for uri in [
        "file:///etc/passwd",
        "skill://lody/../genui/SKILL.md",
        "skill://lody/%2e%2e/SKILL.md",
        "skill://other/SKILL.md",
    ] {
        let params = json!({"uri":uri});
        assert!(handle_skills_get(&params).is_err());
        assert!(handle_resources_read(&params).is_err());
        let reply = dispatch(&json!({"id":1,"method":"resources/read","params":params})).unwrap();
        assert_eq!(reply["error"]["code"], -32602);
        assert_eq!(reply["error"]["data"], params);
    }
}

#[test]
fn command_index_actions_and_legacy_fields_stay_separate() {
    let index = help(json!({}));
    assert_eq!(index["commands"].as_array().unwrap().len(), 22);
    for command in ["lody_session_create", "lody_session_chat"] {
        let summary = help(json!({"command":command}));
        assert_eq!(summary, help(json!({"command":command,"detail":"summary"})));
        assert_eq!(summary["sections"], json!(["batch", "legacy"]));
        let full = help(json!({"command":command,"detail":"full"}));
        assert!(
            !full["signature"]
                .as_str()
                .unwrap()
                .contains("timeoutSeconds")
        );
        let batch = help(json!({"command":command,"section":"batch"}));
        for field in ["items", "defaults"] {
            assert!(batch["signature"].as_str().unwrap().contains(field));
        }
        let legacy = help(json!({"command":command,"section":"legacy"}));
        assert!(
            legacy["description"]
                .as_str()
                .unwrap()
                .contains("wait=true")
        );
        assert!(
            legacy["signature"]
                .as_str()
                .unwrap()
                .contains("timeoutSeconds")
        );
    }
    let action = help(json!({"command":" lody_operation ","action":"get","detail":"full"}));
    assert_eq!(action["action"], "get");
    assert!(
        action["signature"]
            .as_str()
            .unwrap()
            .contains("operationId")
    );
    for args in [
        json!({"command":"bad"}),
        json!({"command":"lody_catalog","action":"bad"}),
        json!({"command":"lody_session_history","section":"batch"}),
        json!({"command":"lody_session_chat","detail":"full","section":"legacy"}),
        json!({"action":"get"}),
        json!({"command":" "}),
    ] {
        assert_eq!(handle_lody_help_enhanced(&args)["isError"], true);
    }
}

// Invoked only by mcp-contract-parity.test.mts. Keep Cargo-only tests independent
// of Node, installed adapters, TS build products and a running daemon.
#[test]
#[ignore = "requires the live TS oracle on stdin"]
fn compare_ts_responses() {
    let cases: Vec<Value> =
        serde_json::from_reader(std::io::stdin().lock()).expect("TS oracle cases");
    assert!(!cases.is_empty());
    for case in cases {
        let request = &case["request"];
        let mut actual = dispatch(request).expect("handled method");
        if request["method"] == "tools/call" && actual["result"]["isError"] != true {
            let text = &mut actual["result"]["content"][0]["text"];
            *text = serde_json::from_str(text.as_str().unwrap()).unwrap();
        }
        assert_eq!(actual, case["expected"], "request: {request}");
    }
}
