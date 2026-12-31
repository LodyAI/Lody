//! Session automation policy settings read/write helpers and conditional compare-and-swap.

use super::{SqliteAutomationStore, automation_identity_json};
use crate::map_sql_err;
use lody_ports::{
    AutomationWorkspaceScope, PortError, PortErrorKind, PortResult, SessionId, UserId,
};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Map, Value, json};

struct SessionPolicySpec {
    field: &'static str,
    policy_name: &'static str,
    events: &'static [&'static str],
    action: &'static str,
    allow_capacity: bool,
    max_corr: i64,
}

const SESSION_POLICY_SPECS: [SessionPolicySpec; 4] = [
    SessionPolicySpec {
        field: "archiveAfterMerge",
        policy_name: "archive-after-merge",
        events: &["github.pr.merged", "session.archive.enabled_with_merged_pr"],
        action: "session.archive",
        allow_capacity: false,
        max_corr: 8,
    },
    SessionPolicySpec {
        field: "recoverCapacity",
        policy_name: "recover-capacity",
        events: &["provider.quota.exhausted", "provider.model.overloaded"],
        action: "agent.invoke",
        allow_capacity: true,
        max_corr: 8,
    },
    SessionPolicySpec {
        field: "compactWhenIdle",
        policy_name: "compact-idle",
        events: &["session.turn.finalized"],
        action: "session.compact",
        allow_capacity: false,
        max_corr: 8,
    },
    SessionPolicySpec {
        field: "autoDeliver",
        policy_name: "auto-deliver",
        events: &["session.delivery.step"],
        action: "agent.invoke",
        allow_capacity: false,
        max_corr: 64,
    },
];

fn session_policy_rule_id(session_id: &str, policy_name: &str) -> String {
    automation_identity_json(&[
        json!("session-policy"),
        json!(session_id),
        json!(policy_name),
    ])
}

fn query_rule_payload_conn(conn: &Connection, rule_id: &str) -> PortResult<Option<String>> {
    conn.query_row(
        "SELECT payload FROM rules WHERE id = ?1",
        params![rule_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(map_sql_err)
}

const MAX_SAFE_REVISION: u64 = (1 << 53) - 1;

fn policy_revision(rule: &Value) -> PortResult<u64> {
    rule.get("revision")
        .and_then(Value::as_u64)
        .filter(|revision| (1..=MAX_SAFE_REVISION).contains(revision))
        .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "invalid session policy revision"))
}

pub(super) fn read_session_settings_conn(conn: &Connection, session_id: &str) -> PortResult<Value> {
    read_settings(conn, session_id, false)
}

pub(super) fn read_session_settings_with_revisions_tx(
    tx: &Transaction<'_>,
    session_id: &str,
) -> PortResult<Value> {
    read_settings(tx, session_id, true)
}

fn read_settings(conn: &Connection, session_id: &str, versioned: bool) -> PortResult<Value> {
    let mut out = Map::new();
    let mut revisions = Map::new();
    for spec in &SESSION_POLICY_SPECS {
        let rule_id = session_policy_rule_id(session_id, spec.policy_name);
        let parsed = query_rule_payload_conn(conn, &rule_id)?
            .as_deref()
            .map(serde_json::from_str::<Value>)
            .transpose()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        if versioned && matches!(spec.field, "recoverCapacity" | "archiveAfterMerge") {
            let revision = parsed
                .as_ref()
                .map(policy_revision)
                .transpose()?
                .unwrap_or(0);
            revisions.insert(spec.field.into(), json!(revision));
        }
        let parsed = parsed.unwrap_or(Value::Null);
        let enabled = parsed
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !enabled {
            out.insert(spec.field.to_string(), Value::Bool(false));
            continue;
        }
        let options = parsed
            .pointer("/handler/options")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if spec.field == "compactWhenIdle" || spec.field == "autoDeliver" {
            out.insert(spec.field.to_string(), options);
        } else {
            out.insert(spec.field.to_string(), Value::Bool(true));
        }
    }
    if versioned {
        out.insert("revisions".into(), Value::Object(revisions));
    }
    Ok(Value::Object(out))
}

fn query_activation_sequence_tx(tx: &Transaction<'_>) -> PortResult<i64> {
    tx.query_row("SELECT COALESCE(MAX(sequence), 0) FROM events", [], |r| {
        r.get(0)
    })
    .map_err(map_sql_err)
}

#[allow(clippy::too_many_arguments)]
fn write_policy_rule_tx(
    tx: &Transaction<'_>,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    user_id: &UserId,
    spec: &SessionPolicySpec,
    rule_id: &str,
    val: &Value,
    prior_raw: Option<&str>,
    activation_sequence: i64,
    now_ms: i64,
) -> PortResult<()> {
    let prior_doc = prior_raw.and_then(|s| serde_json::from_str::<Value>(s).ok());
    let prior_rev = prior_doc
        .as_ref()
        .and_then(|v| v.get("revision").and_then(Value::as_u64))
        .unwrap_or(0);
    let revision = prior_rev.checked_add(1).ok_or_else(|| {
        PortError::new(PortErrorKind::Conflict, "session policy revision exhausted")
    })?;
    let created_at = prior_doc
        .as_ref()
        .and_then(|v| v.get("createdAt").and_then(Value::as_i64))
        .unwrap_or(now_ms);
    let enabled = val != &Value::Bool(false);
    let options = if val.is_object() {
        val.clone()
    } else {
        json!({})
    };
    let rule_doc = json!({
        "id": rule_id,
        "revision": revision,
        "name": spec.policy_name,
        "ownerUserId": user_id.0,
        "ownerMachineId": scope.machine_id.0,
        "activationSequence": activation_sequence,
        "scope": {
            "workspaceId": scope.workspace_id.0,
            "sessionId": session_id.0
        },
        "selector": { "types": spec.events },
        "enabled": enabled,
        "handler": {
            "kind": "policy",
            "policy": spec.policy_name,
            "options": options
        },
        "grants": {
            "actions": [spec.action],
            "sessionIds": [session_id.0],
            "bindingIds": [],
            "agentRoleIds": [],
            "allowLinkedSession": false,
            "allowCapacityAttempt": spec.allow_capacity
        },
        "budget": {
            "maxActionsPerEvent": 1,
            "maxInvocationsPerCorrelation": spec.max_corr,
            "maxPendingActions": 128,
            "maxDepth": 8
        },
        "createdAt": created_at,
        "updatedAt": now_ms
    });
    tx.execute(
        "INSERT OR REPLACE INTO rules (id, payload) VALUES (?1, ?2)",
        params![rule_id, rule_doc.to_string()],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

fn write_session_settings_tx(
    tx: &Transaction<'_>,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    user_id: &UserId,
    settings_obj: &Map<String, Value>,
    now_ms: i64,
) -> PortResult<()> {
    let activation_sequence = query_activation_sequence_tx(tx)?;
    for spec in &SESSION_POLICY_SPECS {
        let Some(val) = settings_obj.get(spec.field) else {
            continue;
        };
        let rule_id = session_policy_rule_id(&session_id.0, spec.policy_name);
        let prior_raw = query_rule_payload_conn(tx, &rule_id)?;
        write_policy_rule_tx(
            tx,
            scope,
            session_id,
            user_id,
            spec,
            &rule_id,
            val,
            prior_raw.as_deref(),
            activation_sequence,
            now_ms,
        )?;
    }
    Ok(())
}

fn validate_bool_toggle_pair(
    settings: &Value,
    expected: &Value,
) -> PortResult<(&'static SessionPolicySpec, bool, bool)> {
    let invalid = |msg: &str| PortError::new(PortErrorKind::InvalidInput, msg);
    let Some(settings_obj) = settings.as_object() else {
        return Err(invalid("settings must be a JSON object"));
    };
    let Some(expected_obj) = expected.as_object() else {
        return Err(invalid("expected must be a JSON object"));
    };
    if settings_obj.len() != 1 || expected_obj.len() != 1 {
        return Err(invalid(
            "settings and expected must each contain exactly one key",
        ));
    }
    let Some((key, next_val)) = settings_obj.iter().next() else {
        return Err(invalid("settings must contain one key"));
    };
    if !matches!(key.as_str(), "recoverCapacity" | "archiveAfterMerge") {
        return Err(invalid("unsupported conditional session setting key"));
    }
    let Some(expected_val) = expected_obj.get(key) else {
        return Err(invalid("settings and expected must target the same key"));
    };
    let (Some(desired_bool), Some(expected_bool)) = (next_val.as_bool(), expected_val.as_bool())
    else {
        return Err(invalid("settings and expected values must be booleans"));
    };
    if desired_bool == expected_bool {
        return Err(invalid("settings value must oppose expected value"));
    }
    let Some(spec) = SESSION_POLICY_SPECS.iter().find(|s| s.field == key) else {
        return Err(invalid("unsupported conditional session setting key"));
    };
    Ok((spec, expected_bool, desired_bool))
}

/// Validates an existing target policy rule row before a conditional toggle so
/// corrupt, tampered, or cross-owner rows fail closed instead of being overwritten.
fn validate_existing_policy_rule(
    raw: &str,
    rule_id: &str,
    spec: &SessionPolicySpec,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    user_id: &UserId,
) -> PortResult<(bool, u64)> {
    let invalid = |msg: &str| PortError::new(PortErrorKind::Conflict, msg);
    let denied = || {
        PortError::new(
            PortErrorKind::Forbidden,
            "session setting rule owner or binding mismatch",
        )
    };
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|_| invalid("session setting rule payload is invalid JSON"))?;
    if !parsed.is_object() {
        return Err(invalid(
            "session setting rule payload must be a JSON object",
        ));
    }
    if parsed.get("ownerUserId").and_then(Value::as_str) != Some(user_id.0.as_str())
        || parsed.get("ownerMachineId").and_then(Value::as_str) != Some(scope.machine_id.0.as_str())
        || parsed.pointer("/scope/workspaceId").and_then(Value::as_str)
            != Some(scope.workspace_id.0.as_str())
        || parsed.pointer("/scope/sessionId").and_then(Value::as_str) != Some(session_id.0.as_str())
    {
        return Err(denied());
    }
    let single_str_array = |path: &str, expected: &str| {
        parsed
            .pointer(path)
            .and_then(Value::as_array)
            .is_some_and(|items| items.len() == 1 && items[0].as_str() == Some(expected))
    };
    if parsed.get("id").and_then(Value::as_str) != Some(rule_id)
        || parsed.get("name").and_then(Value::as_str) != Some(spec.policy_name)
        || parsed.pointer("/handler/kind").and_then(Value::as_str) != Some("policy")
        || parsed.pointer("/handler/policy").and_then(Value::as_str) != Some(spec.policy_name)
        || !single_str_array("/grants/sessionIds", &session_id.0)
        || !single_str_array("/grants/actions", spec.action)
    {
        return Err(denied());
    }
    let revision = policy_revision(&parsed)?;
    let enabled = parsed
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| invalid("session setting rule enabled flag must be a boolean"))?;
    Ok((enabled, revision))
}

pub(super) fn configure_session_settings_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    user_id: &UserId,
    settings: &Value,
    now_ms: i64,
) -> PortResult<Value> {
    let Some(settings_obj) = settings.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "settings must be a JSON object",
        ));
    };
    let conn_arc = store.connection_for(scope)?;
    let mut conn = conn_arc.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    write_session_settings_tx(&tx, scope, session_id, user_id, settings_obj, now_ms)?;
    tx.commit().map_err(map_sql_err)?;
    read_session_settings_conn(&conn, &session_id.0)
}

/// Atomically validates and toggles `recoverCapacity` or `archiveAfterMerge`
/// against only the target `rules` row inside one `IMMEDIATE` transaction.
#[allow(clippy::too_many_arguments)]
pub(super) fn configure_session_settings_if_impl(
    store: &SqliteAutomationStore,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    user_id: &UserId,
    settings: &Value,
    expected: &Value,
    expected_revision: u64,
    now_ms: i64,
) -> PortResult<Value> {
    let (spec, expected_enabled, desired_enabled) = validate_bool_toggle_pair(settings, expected)?;
    if expected_revision > MAX_SAFE_REVISION {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid expected revision",
        ));
    }
    let rule_id = session_policy_rule_id(&session_id.0, spec.policy_name);
    let conn_arc = store.connection_for(scope)?;
    let mut conn = conn_arc.lock();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(map_sql_err)?;
    let prior_raw = query_rule_payload_conn(&tx, &rule_id)?;
    let (actual_enabled, revision) = match prior_raw.as_deref() {
        Some(raw) => {
            validate_existing_policy_rule(raw, &rule_id, spec, scope, session_id, user_id)?
        }
        None => (false, 0),
    };
    if actual_enabled != expected_enabled
        || revision != expected_revision
        || revision == MAX_SAFE_REVISION
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!("session setting {} changed", spec.field),
        ));
    }
    let activation_sequence = query_activation_sequence_tx(&tx)?;
    let next_val = Value::Bool(desired_enabled);
    write_policy_rule_tx(
        &tx,
        scope,
        session_id,
        user_id,
        spec,
        &rule_id,
        &next_val,
        prior_raw.as_deref(),
        activation_sequence,
        now_ms,
    )?;
    let updated = read_session_settings_with_revisions_tx(&tx, &session_id.0)?;
    tx.commit().map_err(map_sql_err)?;
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SqliteDataLayout;
    use lody_ports::{AutomationStorePort, MachineId, WorkspaceId};

    fn test_scope() -> AutomationWorkspaceScope {
        AutomationWorkspaceScope {
            machine_id: MachineId("m1".to_string()),
            workspace_id: WorkspaceId("w1".to_string()),
        }
    }

    fn read_rule_doc(
        store: &SqliteAutomationStore,
        scope: &AutomationWorkspaceScope,
        session_id: &str,
        policy_name: &str,
    ) -> Option<Value> {
        let conn_arc = store.connection_for(scope).expect("conn");
        let conn = conn_arc.lock();
        let rule_id = session_policy_rule_id(session_id, policy_name);
        let raw: Option<String> = conn
            .query_row(
                "SELECT payload FROM rules WHERE id = ?1",
                params![&rule_id],
                |r| r.get(0),
            )
            .optional()
            .expect("query rule");
        raw.map(|s| serde_json::from_str(&s).expect("parse rule json"))
    }

    fn count_rules(store: &SqliteAutomationStore, scope: &AutomationWorkspaceScope) -> i64 {
        let conn_arc = store.connection_for(scope).expect("conn");
        let conn = conn_arc.lock();
        conn.query_row("SELECT COUNT(*) FROM rules", [], |r| r.get(0))
            .expect("count rules")
    }

    #[test]
    fn configure_session_settings_if_saves_conflicts_preserves_and_persists() {
        let temp = tempfile::tempdir().expect("tempdir");
        let scope = test_scope();
        let sid = SessionId("s-cas".to_string());
        let uid = UserId("u-1".to_string());
        let make_store = || {
            SqliteAutomationStore::new(SqliteDataLayout::with_machine_id(
                temp.path(),
                "m1".to_string(),
            ))
        };

        let store = make_store();

        // Reject invalid payloads before writing anything.
        for (settings, expected) in [
            (json!(true), json!({"recoverCapacity": false})),
            (json!({}), json!({})),
            (
                json!({"recoverCapacity": true, "archiveAfterMerge": true}),
                json!({"recoverCapacity": false, "archiveAfterMerge": false}),
            ),
            (
                json!({"recoverCapacity": true}),
                json!({"archiveAfterMerge": false}),
            ),
            (json!({"unknownFlag": true}), json!({"unknownFlag": false})),
            (
                json!({"compactWhenIdle": { "idleMs": 1 }}),
                json!({"compactWhenIdle": false}),
            ),
            (json!({"autoDeliver": true}), json!({"autoDeliver": false})),
            (
                json!({"recoverCapacity": "true"}),
                json!({"recoverCapacity": false}),
            ),
            (
                json!({"recoverCapacity": true}),
                json!({"recoverCapacity": true}),
            ),
            (
                json!({"archiveAfterMerge": false}),
                json!({"archiveAfterMerge": false}),
            ),
        ] {
            let err = store
                .configure_session_settings_if(&scope, &sid, &uid, &settings, &expected, 0, 100)
                .expect_err("invalid single-field CAS must fail");
            assert_eq!(err.kind, PortErrorKind::InvalidInput);
        }
        assert_eq!(count_rules(&store, &scope), 0);

        // Stale expectation on absent rule fails with Conflict and writes nothing.
        let err = store
            .configure_session_settings_if(
                &scope,
                &sid,
                &uid,
                &json!({"recoverCapacity": false}),
                &json!({"recoverCapacity": true}),
                0,
                110,
            )
            .expect_err("stale default must conflict");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(count_rules(&store, &scope), 0);

        // Seed unrelated settings to verify conditional updates preserve them.
        store
            .configure_session_settings(
                &scope,
                &sid,
                &uid,
                &json!({
                    "archiveAfterMerge": true,
                    "compactWhenIdle": { "idleMs": 120_000 },
                    "autoDeliver": { "max": 2 }
                }),
                120,
            )
            .expect("seed settings");

        // Window A enables recoverCapacity from default false -> true.
        let enabled = store
            .configure_session_settings_if(
                &scope,
                &sid,
                &uid,
                &json!({"recoverCapacity": true}),
                &json!({"recoverCapacity": false}),
                0,
                200,
            )
            .expect("enable recoverCapacity");
        assert_eq!(
            enabled,
            json!({
                "archiveAfterMerge": true,
                "recoverCapacity": true,
                "compactWhenIdle": { "idleMs": 120_000 },
                "autoDeliver": { "max": 2 },
                "revisions": {"recoverCapacity": 1, "archiveAfterMerge": 1}
            })
        );
        let rule_v1 = read_rule_doc(&store, &scope, &sid.0, "recover-capacity").expect("rule v1");
        assert_eq!(rule_v1["revision"], json!(1));
        assert_eq!(rule_v1["enabled"], json!(true));
        assert_eq!(rule_v1["updatedAt"], json!(200));

        // Window A and Window B both observed true; A wins, B conflicts with zero side effects.
        let after_a = store
            .configure_session_settings_if(
                &scope,
                &sid,
                &uid,
                &json!({"recoverCapacity": false}),
                &json!({"recoverCapacity": true}),
                1,
                300,
            )
            .expect("window A toggle");
        assert_eq!(after_a["recoverCapacity"], json!(false));

        let stale_b = store
            .configure_session_settings_if(
                &scope,
                &sid,
                &uid,
                &json!({"recoverCapacity": false}),
                &json!({"recoverCapacity": true}),
                1,
                400,
            )
            .expect_err("window B stale write must conflict");
        assert_eq!(stale_b.kind, PortErrorKind::Conflict);

        let rule_after_b =
            read_rule_doc(&store, &scope, &sid.0, "recover-capacity").expect("rule v2");
        assert_eq!(rule_after_b["revision"], json!(2));
        assert_eq!(rule_after_b["enabled"], json!(false));
        assert_eq!(rule_after_b["updatedAt"], json!(300));
        assert_eq!(rule_after_b["createdAt"], json!(200));

        let default_err = lody_ports::UnavailableAutomationStore
            .configure_session_settings_if(
                &scope,
                &sid,
                &uid,
                &json!({"recoverCapacity": true}),
                &json!({"recoverCapacity": false}),
                2,
                410,
            )
            .expect_err("default trait impl must deny");
        assert_eq!(default_err.kind, PortErrorKind::Unavailable);

        // Reopen store from disk and verify persisted state and unrelated fields.
        drop(store);
        let reopened = make_store();
        // The initial false -> true -> false sequence must not let a window
        // holding the initial revision turn recovery on again, even after restart.
        let versioned = reopened
            .read_session_settings_with_revisions(&scope, &sid)
            .unwrap();
        assert_eq!(
            versioned["revisions"],
            json!({"recoverCapacity": 2, "archiveAfterMerge": 1})
        );
        let stale = reopened
            .configure_session_settings_if(
                &scope,
                &sid,
                &uid,
                &json!({"recoverCapacity": true}),
                &json!({"recoverCapacity": false}),
                0,
                420,
            )
            .unwrap_err();
        assert_eq!(stale.kind, PortErrorKind::Conflict);
        assert_eq!(
            reopened
                .read_session_settings_with_revisions(&scope, &sid)
                .unwrap(),
            versioned
        );
        assert_eq!(
            read_rule_doc(&reopened, &scope, &sid.0, "recover-capacity").unwrap(),
            rule_after_b
        );
        assert_eq!(
            reopened
                .read_session_settings(&scope, &sid)
                .expect("read after restart"),
            json!({
                "archiveAfterMerge": true,
                "recoverCapacity": false,
                "compactWhenIdle": { "idleMs": 120_000 },
                "autoDeliver": { "max": 2 }
            })
        );
    }

    #[test]
    fn configure_session_settings_if_fails_closed_on_corrupt_or_mismatched_rule() {
        let temp = tempfile::tempdir().expect("tempdir");
        let scope = test_scope();
        let sid = SessionId("s-bad-rule".to_string());
        let uid = UserId("u-1".to_string());
        let store = SqliteAutomationStore::new(SqliteDataLayout::with_machine_id(
            temp.path(),
            "m1".to_string(),
        ));
        store
            .configure_session_settings(
                &scope,
                &sid,
                &uid,
                &json!({ "recoverCapacity": true, "archiveAfterMerge": true }),
                100,
            )
            .expect("seed valid rules");
        let valid_raw = read_rule_doc(&store, &scope, &sid.0, "recover-capacity").expect("rule");
        let rule_id = session_policy_rule_id(&sid.0, "recover-capacity");
        let write_raw = |raw: &str| {
            let conn_arc = store.connection_for(&scope).expect("conn");
            let conn = conn_arc.lock();
            conn.execute(
                "UPDATE rules SET payload = ?1 WHERE id = ?2",
                params![raw, &rule_id],
            )
            .expect("tamper rule");
        };

        let mut missing_enabled = valid_raw.clone();
        missing_enabled
            .as_object_mut()
            .expect("obj")
            .remove("enabled");
        let mut string_enabled = valid_raw.clone();
        string_enabled["enabled"] = json!("true");
        let mut wrong_owner = valid_raw.clone();
        wrong_owner["ownerUserId"] = json!("u-other");
        let mut wrong_machine = valid_raw.clone();
        wrong_machine["ownerMachineId"] = json!("m-other");
        let mut wrong_scope = valid_raw.clone();
        wrong_scope["scope"]["sessionId"] = json!("s-other");
        let mut wrong_policy = valid_raw.clone();
        wrong_policy["handler"]["policy"] = json!("archive-after-merge");
        let mut wrong_grants = valid_raw.clone();
        wrong_grants["grants"]["sessionIds"] = json!([sid.0, "s-other"]);
        let mut zero_rev = valid_raw.clone();
        zero_rev["revision"] = json!(0);
        let mut string_rev = valid_raw.clone();
        string_rev["revision"] = json!("1");
        let mut max_rev = valid_raw;
        max_rev["revision"] = json!(u64::MAX);

        for (payload, expected_kind) in [
            ("{not-json".to_string(), PortErrorKind::Conflict),
            (missing_enabled.to_string(), PortErrorKind::Conflict),
            (string_enabled.to_string(), PortErrorKind::Conflict),
            (wrong_owner.to_string(), PortErrorKind::Forbidden),
            (wrong_machine.to_string(), PortErrorKind::Forbidden),
            (wrong_scope.to_string(), PortErrorKind::Forbidden),
            (wrong_policy.to_string(), PortErrorKind::Forbidden),
            (wrong_grants.to_string(), PortErrorKind::Forbidden),
            (zero_rev.to_string(), PortErrorKind::Conflict),
            (string_rev.to_string(), PortErrorKind::Conflict),
            (max_rev.to_string(), PortErrorKind::Conflict),
        ] {
            write_raw(&payload);
            let err = store
                .configure_session_settings_if(
                    &scope,
                    &sid,
                    &uid,
                    &json!({ "recoverCapacity": false }),
                    &json!({ "recoverCapacity": true }),
                    1,
                    200,
                )
                .expect_err("corrupt or mismatched rule must fail closed");
            assert_eq!(err.kind, expected_kind);
            let conn_arc = store.connection_for(&scope).expect("conn");
            let conn = conn_arc.lock();
            let stored = query_rule_payload_conn(&conn, &rule_id)
                .expect("read back")
                .expect("row still present");
            assert_eq!(stored, payload, "failing CAS must never overwrite row");
        }
        assert_eq!(
            store
                .read_session_settings(&scope, &sid)
                .expect("unrelated setting still readable")["archiveAfterMerge"],
            json!(true)
        );
    }
}
