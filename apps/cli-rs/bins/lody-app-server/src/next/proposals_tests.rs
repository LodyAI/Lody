use super::*;
use serde_json::json;

#[test]
fn validates_requests_and_rejects_forged_ownership_or_raw_payloads() {
    let valid_fp = "a".repeat(64);
    assert!(
        parse::<ProposalRequest>(json!({
            "op": "inspect",
            "sessionId": "s-1",
            "turnId": "t-1"
        }))
        .and_then(|r| validate_request(&r))
        .is_ok()
    );
    assert!(
        parse::<ProposalRequest>(json!({
            "op": "decide",
            "sessionId": "s-1",
            "turnId": "t-1",
            "itemId": "i-1",
            "proposalId": "p-1",
            "expectedFingerprint": valid_fp,
            "decision": "accept"
        }))
        .and_then(|r| validate_request(&r))
        .is_ok()
    );

    for bad in [
        json!({ "op": "inspect", "sessionId": "s-1", "turnId": "t-1", "workspaceId": "lw_evil" }),
        json!({ "op": "inspect", "sessionId": " s-1", "turnId": "t-1" }),
        json!({ "op": "inspect", "sessionId": "s-1", "turnId": "t\u{0000}1" }),
        json!({ "op": "inspect", "sessionId": "s-1", "turnId": "a".repeat(MAX_TURN_ID_BYTES + 1) }),
        json!({
            "op": "decide",
            "sessionId": "s-1",
            "turnId": "t-1",
            "itemId": "i-1",
            "proposalId": "p-1",
            "expectedFingerprint": "short",
            "decision": "accept"
        }),
        json!({
            "op": "decide",
            "sessionId": "s-1",
            "turnId": "t-1",
            "itemId": "i-1",
            "proposalId": "p-1",
            "expectedFingerprint": valid_fp,
            "decision": "accept",
            "command": { "name": "evil" }
        }),
    ] {
        let parsed = parse::<ProposalRequest>(bad);
        assert!(parsed.is_err() || validate_request(&parsed.expect("parsed")).is_err());
    }
}

#[test]
fn projects_plans_and_allowlisted_proposals_without_leaking_raw_command_or_prompt() {
    let entry = json!({
        "id": "turn-1",
        "role": "assistant",
        "items": [
            {
                "type": "proposed_plan",
                "turnId": "turn-1",
                "status": "completed",
                "isLatest": true,
                "markdown": "# Plan\nShip safely"
            },
            {
                "type": "system_notice",
                "itemId": "n-role",
                "name": "agent_role_proposal",
                "meta": {
                    "roleId": "role-1",
                    "requesterUserId": "u-owner",
                    "command": { "name": "Reviewer\nTitle", "secret": "drop-me" }
                }
            },
            {
                "type": "system_notice",
                "itemId": "n-sched",
                "name": "schedule_edit_proposal",
                "meta": {
                    "proposalId": "prop-2",
                    "scheduleId": "sched-9",
                    "baseActivityId": "act-3",
                    "patch": {
                        "title": "Daily digest",
                        "prompt": "HUGE RAW PROMPT MUST NOT LEAK",
                        "rule": { "kind": "cron" }
                    }
                }
            },
            {
                "type": "system_notice",
                "itemId": "n-other",
                "name": "task_proposal",
                "meta": { "proposalId": "hidden" }
            }
        ]
    });

    let sid = SessionId("s-1".to_owned());
    let res = inspect_entry(&entry, &sid, "turn-1", "u-owner").expect("inspect");
    assert!(!res.decide_supported);
    assert_eq!(res.decide_blocked_reason, DECIDE_BLOCKED_REASON);
    assert_eq!(res.plans.len(), 1);
    assert_eq!(res.plans[0].status, "completed");
    assert_eq!(res.plans[0].markdown, "# Plan\nShip safely");
    assert!(!res.plans[0].truncated);

    assert_eq!(res.proposals.len(), 2);
    let role = &res.proposals[0];
    assert_eq!(role.kind, "agent_role_proposal");
    assert_eq!(role.proposal_id.as_deref(), Some("role-1"));
    assert_eq!(role.requester_matches_caller, Some(true));
    assert_eq!(role.title.as_deref(), Some("Reviewer Title"));
    assert!(!role.decide_supported);
    assert!(is_hex64(&role.fingerprint));

    let edit = &res.proposals[1];
    assert_eq!(edit.kind, "schedule_edit_proposal");
    assert_eq!(edit.schedule_id.as_deref(), Some("sched-9"));
    assert_eq!(edit.base_activity_id.as_deref(), Some("act-3"));
    let summary = edit.patch_summary.as_ref().expect("patch summary");
    assert!(summary.has_title && summary.has_prompt && summary.has_rule);
    assert_eq!(summary.title.as_deref(), Some("Daily digest"));

    let serialized = serde_json::to_string(&res).expect("json");
    assert!(!serialized.contains("drop-me"));
    assert!(!serialized.contains("HUGE RAW PROMPT"));
    assert!(!serialized.contains("hidden"));

    // Foreign caller sees requester_matches_caller = Some(false) without leaking requester ID.
    let foreign = inspect_entry(&entry, &sid, "turn-1", "u-other").expect("foreign");
    assert_eq!(foreign.proposals[0].requester_matches_caller, Some(false));
    assert!(
        !serde_json::to_string(&foreign)
            .expect("json")
            .contains("u-owner")
    );
}

#[test]
fn bounds_plan_bytes_and_changes_fingerprint_when_outcome_updates() {
    let huge = "中".repeat(MAX_PLAN_BYTES);
    let make_entry = |outcome: Option<&str>| {
        json!({
            "id": "turn-2",
            "role": "assistant",
            "items": [
                {
                    "type": "proposed_plan",
                    "turnId": "turn-2",
                    "status": "completed",
                    "isLatest": true,
                    "markdown": huge
                },
                {
                    "type": "system_notice",
                    "itemId": "n-1",
                    "name": "schedule_proposal",
                    "meta": {
                        "proposalId": "p-1",
                        "outcome": outcome,
                        "proposal": { "title": "Weekly", "rule": { "kind": "interval" } }
                    }
                }
            ]
        })
    };

    let sid = SessionId("s-1".to_owned());
    let before = inspect_entry(&make_entry(None), &sid, "turn-2", "u-1").expect("before");
    let after = inspect_entry(&make_entry(Some("created")), &sid, "turn-2", "u-1").expect("after");
    assert!(before.plans[0].truncated);
    assert!(before.plans[0].markdown.len() <= MAX_PLAN_BYTES);
    assert_ne!(
        before.proposals[0].fingerprint,
        after.proposals[0].fingerprint
    );
    assert_eq!(after.proposals[0].outcome.as_deref(), Some("created"));
}

#[test]
fn synthetic_item_id_preserves_legacy_short_ids_and_hashes_long_turn_ids_within_128_bytes() {
    let short = synthetic_item_id("turn-1", 3);
    assert_eq!(short, "idx:turn-1:3");
    assert!(validate_id(&short, MAX_ITEM_ID_BYTES).is_ok());

    let long_turn = "t".repeat(MAX_TURN_ID_BYTES);
    let hashed = synthetic_item_id(&long_turn, 7);
    assert!(hashed.starts_with("idxh:"));
    assert!(hashed.ends_with(":7"));
    assert!(hashed.len() <= MAX_ITEM_ID_BYTES);
    assert!(validate_id(&hashed, MAX_ITEM_ID_BYTES).is_ok());
    assert_eq!(hashed, synthetic_item_id(&long_turn, 7));
    assert_ne!(hashed, synthetic_item_id(&long_turn, 8));

    let entry = json!({
        "id": long_turn,
        "role": "assistant",
        "items": [{
            "type": "system_notice",
            "name": "schedule_proposal",
            "meta": {
                "proposalId": "p-long",
                "proposal": { "title": "Long turn" }
            }
        }]
    });
    let res = inspect_entry(&entry, &SessionId("s-1".to_owned()), &long_turn, "u-1")
        .expect("long turn inspect");
    assert_eq!(res.proposals.len(), 1);
    assert_eq!(res.proposals[0].item_id, synthetic_item_id(&long_turn, 0));
    assert!(res.proposals[0].item_id.len() <= MAX_ITEM_ID_BYTES);
    assert!(encoded_len(&res, MESSAGE_BYTES).is_ok());
}

#[test]
fn paginates_16x16k_plans_and_proposals_within_message_bytes_without_dropping_items() {
    let sixteen_k = "a".repeat(MAX_PLAN_BYTES);
    let mut items = Vec::new();
    for i in 0..16 {
        items.push(json!({
            "type": "proposed_plan",
            "turnId": format!("plan-{i}"),
            "status": "completed",
            "isLatest": i == 15,
            "markdown": sixteen_k
        }));
    }
    for i in 0..18 {
        items.push(json!({
            "type": "system_notice",
            "itemId": format!("prop-{i}"),
            "name": "schedule_proposal",
            "meta": {
                "proposalId": format!("pid-{i}"),
                "proposal": { "title": format!("Title {i}") }
            }
        }));
    }
    // Include one malformed allowlisted proposal so skipped_malformed is surfaced.
    items.push(json!({
        "type": "system_notice",
        "itemId": "bad-meta",
        "name": "schedule_proposal"
    }));
    let entry = json!({
        "id": "turn-huge",
        "role": "assistant",
        "items": items
    });
    let sid = SessionId("s-1".to_owned());

    let mut seen_plans = Vec::new();
    let mut seen_props = Vec::new();
    let mut skipped_total = 0u32;
    let mut cursor: Option<String> = None;
    let mut pages = 0usize;
    loop {
        pages += 1;
        assert!(pages <= 20, "pagination did not converge");
        let page = inspect_entry_page(&entry, &sid, "turn-huge", "u-1", cursor.as_deref())
            .expect("page ok");
        assert!(
            encoded_len(&page, MESSAGE_BYTES).is_ok(),
            "page exceeded MESSAGE_BYTES"
        );
        if page.next_cursor.is_some() {
            assert!(page.plans_truncated || page.proposals_truncated);
        }
        seen_plans.extend(page.plans.iter().map(|p| p.turn_id.clone()));
        seen_props.extend(page.proposals.iter().map(|p| p.item_id.clone()));
        skipped_total += page.skipped_malformed;
        cursor = page.next_cursor;
        if cursor.is_none() {
            assert!(!page.plans_truncated && !page.proposals_truncated);
            break;
        }
    }

    assert!(pages > 1);
    assert_eq!(
        seen_plans,
        (0..16).map(|i| format!("plan-{i}")).collect::<Vec<_>>()
    );
    assert_eq!(
        seen_props,
        (0..18).map(|i| format!("prop-{i}")).collect::<Vec<_>>()
    );
    assert_eq!(skipped_total, 1);

    // Cross-turn or forged cursor fails closed.
    let first = inspect_entry_page(&entry, &sid, "turn-huge", "u-1", None).expect("first");
    let tok = first.next_cursor.expect("cursor");
    assert!(matches!(
        inspect_entry_page(
            &entry,
            &SessionId("s-other".to_owned()),
            "turn-huge",
            "u-1",
            Some(&tok)
        ),
        Err(Error::Stale)
    ));
    assert!(matches!(
        inspect_entry_page(&entry, &sid, "turn-huge", "u-1", Some("bad-cursor")),
        Err(Error::InvalidRequest)
    ));
}
