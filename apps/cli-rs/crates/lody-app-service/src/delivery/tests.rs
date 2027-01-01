use super::*;
use alloc::{format, vec::Vec};
use lody_app_protocol::next::{InputId, MachineId, SessionId, Target, TurnId, WorkspaceId};

fn send(session: &str, id: &str) -> Submit {
    Submit {
        target: Target {
            workspace_id: WorkspaceId("w".into()),
            session_id: SessionId(session.into()),
            machine_id: MachineId("m".into()),
        },
        input_id: InputId(id.into()),
        text: format!("消息 {id}"),
        prompt: None,
        attachments: Vec::new(),
        quotes: Vec::new(),
        run_config: None,
        create_session: None,
        mode: SendMode::Send {},
    }
}

// A synthetic ordered recipient. An input ID reserves one immutable entry.
fn accept(history: &mut Vec<Submit>, input: &Submit) -> Receipt {
    match history
        .iter()
        .find(|entry| entry.input_id == input.input_id)
    {
        Some(entry) if entry != input => return Receipt::Rejected,
        Some(_) => {}
        None => history.push(input.clone()),
    }
    Receipt::SavedInOrder
}

#[test]
fn advance_receipt_enforces_monotonic_lattice_and_leaves_abandonment_to_callers() {
    use Receipt::*;

    let all = [Unknown, Accepted, SavedInOrder, Taken, Rejected, Abandoned];
    let allowed = [
        (Unknown, Accepted),
        (Unknown, SavedInOrder),
        (Unknown, Taken),
        (Unknown, Rejected),
        (Accepted, SavedInOrder),
        (Accepted, Taken),
        (Accepted, Rejected),
        (SavedInOrder, Taken),
    ];

    for current in all {
        for candidate in all {
            let expected = if allowed.contains(&(current, candidate)) {
                candidate
            } else {
                current
            };
            assert_eq!(
                advance_receipt(current, candidate),
                expected,
                "advance_receipt({current:?}, {candidate:?})"
            );
        }
    }
}

#[test]
fn offline_burst_survives_loss_before_or_after_commit() -> Result<(), &'static str> {
    for lost_reply in [false, true] {
        let mut history = Vec::new();
        let first = send("s", "i7");
        let mut delivery = Delivery::offered(first.clone(), 1);
        if lost_reply {
            accept(&mut history, &first);
        }
        delivery.observe(&first, Receipt::Unknown);
        assert!(!delivery.order_released());
        let read = delivery.begin_recovery().ok_or("no recovery lookup")?;
        assert!(delivery.begin_recovery().is_none());
        let Recovery::RetryAcceptance { input, attempt } =
            delivery.after_lookup(read, Lookup::UnobservedAtomic(&first))
        else {
            return Err("atomic recipient can accept the original");
        };
        let result = accept(&mut history, input);
        delivery.finish_retry(attempt, result);

        assert!(delivery.order_released());
        assert_eq!(delivery.receipt(), Receipt::SavedInOrder);
        let second = send("s", "i8");
        let third = send("s", "i9");
        accept(&mut history, &second);
        accept(&mut history, &third);
        accept(&mut history, &first);
        delivery.observe(&first, Receipt::Taken);
        delivery.observe(&first, Receipt::Accepted);
        delivery.observe(&first, Receipt::Unknown);
        assert_eq!(delivery.receipt(), Receipt::Taken);
        assert_eq!(history, [first, second, third]);
    }
    Ok(())
}

#[test]
fn no_replay_for_non_send_modes_missing_proof_or_changed_frozen_record() -> Result<(), &'static str>
{
    let mut steer = send("s", "i7");
    steer.mode = SendMode::Steer {
        expected_turn_id: TurnId("t7".into()),
    };
    let mut queued = send("s", "i7");
    queued.mode = SendMode::Queue {};
    let mut interrupt = send("s", "i7");
    interrupt.mode = SendMode::InterruptAndSend {
        expected_turn_id: TurnId("t7".into()),
    };
    let original = send("s", "i7");
    let mut changed = original.clone();
    changed.text.push('!');
    let moved = send("other", "i7");
    for (submitted, stored) in [
        (&steer, &steer),
        (&queued, &queued),
        (&interrupt, &interrupt),
        (&original, &changed),
        (&original, &moved),
    ] {
        let mut delivery = Delivery::offered(submitted.clone(), 2);
        for result in [
            Lookup::Observed(Receipt::Unknown),
            Lookup::UnobservedAtomic(stored),
        ] {
            let read = delivery.begin_recovery().ok_or("expected lookup")?;
            assert!(matches!(
                delivery.after_lookup(read, result),
                Recovery::ReconcileOnly
            ));
        }
        assert!(delivery.begin_recovery().is_none());
        assert!(!delivery.order_released());
        assert_eq!(delivery.receipt(), Receipt::Unknown);
    }
    // Authoritative receipt still releases order for non-retryable modes.
    for mode in [queued.mode, interrupt.mode] {
        let input = Submit {
            mode,
            ..send("s", "i8")
        };
        let mut delivery = Delivery::offered(input.clone(), 1);
        delivery.observe(&input, Receipt::SavedInOrder);
        assert!(delivery.order_released());
        assert!(delivery.begin_recovery().is_none());
    }
    Ok(())
}

#[test]
fn waiting_for_a_receipt_only_holds_dependent_successors() -> Result<(), &'static str> {
    let input = send("a", "i7");
    let mut a = Delivery::offered(input.clone(), 1);
    let read = a.begin_recovery().ok_or("expected recovery")?;
    let other = send("b", "b1");
    a.observe(&other, Receipt::Taken);
    assert!(!a.order_released());
    let mut b = Delivery::offered(other.clone(), 1);
    b.observe(&other, Receipt::Accepted);
    assert!(!b.order_released());
    b.observe(&other, Receipt::Taken);
    assert!(b.order_released());

    a.observe(&input, Receipt::Rejected);
    assert!(a.order_released());
    assert!(matches!(
        a.after_lookup(read, Lookup::UnobservedAtomic(&input)),
        Recovery::ReconcileOnly
    ));
    let mut history = Vec::new();
    if a.order_released() {
        accept(&mut history, &send("a", "i8"));
    }
    assert_eq!(history, [send("a", "i8")]);
    Ok(())
}

#[test]
fn cancellation_blocks_stale_retries_without_claiming_abandonment() -> Result<(), &'static str> {
    let input = send("a", "i7");
    let mut old = Delivery::offered(input.clone(), 3);
    let stale = old.begin_recovery().ok_or("expected old lookup")?;
    let mut delivery = Delivery::offered(input.clone(), 3);
    let canceled = delivery.begin_recovery().ok_or("expected lookup")?;
    let proof = || Lookup::UnobservedAtomic(&input);
    assert!(matches!(
        delivery.after_lookup(stale, proof()),
        Recovery::ReconcileOnly
    ));
    delivery.cancel_recovery();
    assert!(!delivery.order_released());
    let active = delivery.begin_recovery().ok_or("expected fresh lookup")?;
    assert!(matches!(
        delivery.after_lookup(canceled, proof()),
        Recovery::ReconcileOnly
    ));
    let Recovery::RetryAcceptance { attempt, .. } = delivery.after_lookup(active, proof()) else {
        return Err("canceled lookup superseded a healthy one");
    };
    assert!(delivery.begin_recovery().is_none());
    delivery.observe(&input, Receipt::Abandoned);
    assert!(delivery.order_released());
    assert_eq!(delivery.receipt(), Receipt::Unknown);
    delivery.finish_retry(attempt, Receipt::Taken);
    assert!(delivery.abandoned());
    assert_eq!(delivery.receipt(), Receipt::Taken);
    assert!(delivery.begin_recovery().is_none());
    Ok(())
}

#[test]
fn abandonment_wins_over_a_delayed_authorization_to_retry() -> Result<(), &'static str> {
    let input = send("s", "i7");
    let mut delivery = Delivery::offered(input.clone(), 2);
    let read = delivery.begin_recovery().ok_or("expected lookup")?;
    delivery.observe(&input, Receipt::Abandoned);
    assert!(matches!(
        delivery.after_lookup(read, Lookup::UnobservedAtomic(&input)),
        Recovery::ReconcileOnly
    ));
    assert!(delivery.begin_recovery().is_none());
    assert!(delivery.order_released());
    assert_eq!(delivery.receipt(), Receipt::Unknown);
    Ok(())
}

#[test]
fn accepted_but_unconfirmed_input_can_converge_without_another_offer() -> Result<(), &'static str> {
    let input = send("a", "i7");
    let mut owner = Delivery::offered(input.clone(), 2);
    owner.observe(&input, Receipt::Accepted);
    let first = owner.begin_recovery().ok_or("lookup before handoff")?;
    assert!(matches!(
        owner.after_lookup(first, Lookup::UnobservedAtomic(&input)),
        Recovery::ReconcileOnly
    ));
    assert_eq!(owner.receipt(), Receipt::Accepted);
    assert!(!owner.order_released());
    let second = owner.begin_recovery().ok_or("follow-up lookup")?;
    assert!(matches!(
        owner.after_lookup(second, Lookup::Observed(Receipt::Taken)),
        Recovery::ReconcileOnly
    ));
    assert!(owner.order_released());
    assert!(owner.begin_recovery().is_none());
    Ok(())
}

#[test]
fn unsupported_write_options_cannot_be_downgraded_to_plain_text()
-> Result<(), lody_app_protocol::next::Error> {
    use lody_app_protocol::next::{Call, Error, MESSAGE_BYTES, Request, decode, encode};
    use serde_json::{Value, json};

    let input = send("a", "i7");
    let mut command = Call {
        id: 41,
        request: Request::Submit(input.clone()),
    };
    for mode in [
        SendMode::Send {},
        SendMode::Queue {},
        SendMode::Steer {
            expected_turn_id: TurnId("t3".into()),
        },
        SendMode::InterruptAndSend {
            expected_turn_id: TurnId("t3".into()),
        },
    ] {
        command.request = Request::Submit(Submit {
            mode,
            ..input.clone()
        });
        let bytes = encode(&command, MESSAGE_BYTES)?;
        assert_eq!(decode::<Call>(&bytes, MESSAGE_BYTES)?, command);
        for (key, value) in [
            ("attachments", json!(["file-id"])),
            ("mode", json!("unknownMode")),
            ("userId", json!("other")),
        ] {
            let mut invalid: Value = decode(&bytes, MESSAGE_BYTES)?;
            invalid["params"][key] = value;
            assert_eq!(
                decode::<Call>(&encode(&invalid, MESSAGE_BYTES)?, MESSAGE_BYTES),
                Err(Error::InvalidRequest)
            );
        }
    }
    let mut wrong: Value = decode(&encode(&command, MESSAGE_BYTES)?, MESSAGE_BYTES)?;
    wrong["params"]["mode"] = json!("send");
    assert_eq!(
        decode::<Call>(&encode(&wrong, MESSAGE_BYTES)?, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
    wrong["params"]["mode"] = json!("queue");
    assert_eq!(
        decode::<Call>(&encode(&wrong, MESSAGE_BYTES)?, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
    let mut missing_turn: Value = decode(&encode(&command, MESSAGE_BYTES)?, MESSAGE_BYTES)?;
    missing_turn
        .pointer_mut("/params")
        .and_then(Value::as_object_mut)
        .ok_or(Error::InvalidRequest)?
        .remove("expectedTurnId");
    assert_eq!(
        decode::<Call>(&encode(&missing_turn, MESSAGE_BYTES)?, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
    Ok(())
}
