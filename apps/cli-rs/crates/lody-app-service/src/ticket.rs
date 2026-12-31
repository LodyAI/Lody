//! Single-use input and stop ticket state shared across desktop cloud and mobile hosts.

use alloc::{borrow::ToOwned, collections::VecDeque, string::String};

use lody_app_protocol::next::Error;

/// Maximum UTF-8 byte length allowed for submitted input text.
pub const MAX_INPUT_TEXT_BYTES: usize = 8_192;
/// Maximum number of `(target, input_id)` attempts retained for receipt checks.
pub const MAX_ATTEMPT_RING: usize = 32;

/// Issued capabilities returned after evaluating current send/stop availability.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    pub input_id: Option<String>,
    pub stop_id: Option<String>,
    pub active_turn_id: Option<String>,
}

/// Host-agnostic single-use input and stop ticket ledger for one session.
#[derive(Debug, Default)]
pub struct InputTicket {
    submit: Option<String>,
    stop: Option<(String, String)>,
    attempts: VecDeque<(String, String)>,
}

/// Reject empty/whitespace-only text or payloads exceeding `MAX_INPUT_TEXT_BYTES`.
pub fn validate_text(text: &str) -> Result<(), Error> {
    if text.len() > MAX_INPUT_TEXT_BYTES || text.trim().is_empty() {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

impl InputTicket {
    pub fn new() -> Self {
        Self::default()
    }

    /// Clear active grants while retaining the attempt ring across reopened observations.
    pub fn retire(&mut self) {
        self.submit = None;
        self.stop = None;
    }

    /// Clear grants and attempt history on full session close.
    pub fn clear(&mut self) {
        self.submit = None;
        self.stop = None;
        self.attempts.clear();
    }

    /// Refresh issued capabilities from current availability.
    ///
    /// `allow_when_active` is explicit per host contract: desktop cloud allows
    /// submitting while a turn is active (`true`), while mobile requires an
    /// idle turn (`false`).
    pub fn offer(
        &mut self,
        can_send: bool,
        active_turn: Option<String>,
        allow_when_active: bool,
        mut make_id: impl FnMut() -> String,
    ) -> Offer {
        if can_send && (allow_when_active || active_turn.is_none()) {
            self.submit.get_or_insert_with(&mut make_id);
        } else {
            self.submit = None;
        }
        if self.stop.as_ref().map(|(_, turn)| turn) != active_turn.as_ref() {
            self.stop = active_turn.map(|turn| (make_id(), turn));
        }
        Offer {
            input_id: self.submit.clone(),
            stop_id: self.stop.as_ref().map(|(id, _)| id.clone()),
            active_turn_id: self.stop.as_ref().map(|(_, turn)| turn.clone()),
        }
    }

    /// Validate text, consume the matching single-use input ID, and record the attempt.
    pub fn take_submit(&mut self, target: &str, id: &str, text: &str) -> Result<(), Error> {
        validate_text(text)?;
        if self.submit.as_deref() != Some(id) {
            return Err(Error::Stale);
        }
        self.submit = None;
        if self.attempts.len() >= MAX_ATTEMPT_RING {
            self.attempts.pop_front();
        }
        self.attempts.push_back((target.to_owned(), id.to_owned()));
        Ok(())
    }

    /// Return whether `(target, id)` is still retained in the bounded attempt ring.
    pub fn has_attempt(&self, target: &str, id: &str) -> bool {
        self.attempts
            .iter()
            .any(|(prior_target, prior_id)| prior_target == target && prior_id == id)
    }

    /// Consume the active stop grant matching `stop_id` and return its captured turn ID.
    pub fn take_stop_by_id(&mut self, stop_id: &str) -> Result<String, Error> {
        if self.stop.as_ref().map(|(id, _)| id.as_str()) != Some(stop_id) {
            return Err(Error::Stale);
        }
        self.stop.take().map(|(_, turn)| turn).ok_or(Error::Stale)
    }

    /// Consume the active stop grant only if it matches `expected_turn`.
    pub fn take_stop_for_turn(&mut self, expected_turn: &str) -> Result<(), Error> {
        if self.stop.as_ref().map(|(_, turn)| turn.as_str()) != Some(expected_turn) {
            return Err(Error::Stale);
        }
        self.stop = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::format;

    fn seq_ids() -> impl FnMut() -> String {
        let mut next = 0_u32;
        move || {
            next += 1;
            format!("id-{next}")
        }
    }

    #[test]
    fn validate_text_enforces_utf8_byte_and_whitespace_limits() {
        assert_eq!(validate_text(""), Err(Error::InvalidRequest));
        assert_eq!(validate_text(" \n\t\r "), Err(Error::InvalidRequest));
        assert_eq!(validate_text("a"), Ok(()));

        // 8,192 ASCII bytes accepted; 8,193 rejected.
        assert_eq!(validate_text(&"a".repeat(MAX_INPUT_TEXT_BYTES)), Ok(()));
        assert_eq!(
            validate_text(&"a".repeat(MAX_INPUT_TEXT_BYTES + 1)),
            Err(Error::InvalidRequest)
        );

        // 3-byte UTF-8 character: 2,730 * 3 = 8,190 (+ 2 ASCII = 8,192) accepted; 2,731 * 3 = 8,193 rejected.
        let exact_utf8 = format!("{}ab", "中".repeat(2_730));
        assert_eq!(exact_utf8.len(), MAX_INPUT_TEXT_BYTES);
        assert_eq!(validate_text(&exact_utf8), Ok(()));
        let over_utf8 = "中".repeat(2_731);
        assert_eq!(over_utf8.len(), MAX_INPUT_TEXT_BYTES + 1);
        assert_eq!(validate_text(&over_utf8), Err(Error::InvalidRequest));
    }

    #[test]
    fn offer_reuses_submit_and_stop_ids_and_respects_allow_when_active() {
        let mut make_id = seq_ids();
        let mut ticket = InputTicket::new();

        // Mobile mode: active turn suppresses submit grant.
        let active_mobile = ticket.offer(true, Some("turn-1".into()), false, &mut make_id);
        assert_eq!(active_mobile.input_id, None);
        assert_eq!(active_mobile.stop_id.as_deref(), Some("id-1"));
        assert_eq!(active_mobile.active_turn_id.as_deref(), Some("turn-1"));

        // Re-offering the same active turn keeps the same stop_id.
        let repeated_mobile = ticket.offer(true, Some("turn-1".into()), false, &mut make_id);
        assert_eq!(repeated_mobile, active_mobile);

        // Desktop cloud mode: active turn keeps submit grant when can_send is true.
        let active_cloud = ticket.offer(true, Some("turn-1".into()), true, &mut make_id);
        assert_eq!(active_cloud.input_id.as_deref(), Some("id-2"));
        assert_eq!(active_cloud.stop_id.as_deref(), Some("id-1"));
        assert_eq!(active_cloud.active_turn_id.as_deref(), Some("turn-1"));

        // Re-offering with can_send = false revokes submit but keeps stop for unchanged turn.
        let paused = ticket.offer(false, Some("turn-1".into()), true, &mut make_id);
        assert_eq!(paused.input_id, None);
        assert_eq!(paused.stop_id.as_deref(), Some("id-1"));
        assert_eq!(paused.active_turn_id.as_deref(), Some("turn-1"));

        // Turning idle clears stop grant.
        let idle = ticket.offer(true, None, false, &mut make_id);
        assert_eq!(idle.input_id.as_deref(), Some("id-3"));
        assert_eq!(idle.stop_id, None);
        assert_eq!(idle.active_turn_id, None);
    }

    #[test]
    fn take_submit_is_one_shot_and_invalid_text_does_not_consume_grant() {
        let mut make_id = seq_ids();
        let mut ticket = InputTicket::new();
        let offered = ticket.offer(true, None, false, &mut make_id);
        let id = offered.input_id.as_deref().unwrap_or("");

        // Wrong text fails without consuming the ticket or recording an attempt.
        assert_eq!(
            ticket.take_submit("target-a", id, "   "),
            Err(Error::InvalidRequest)
        );
        assert!(!ticket.has_attempt("target-a", id));

        // Wrong ID fails without consuming the ticket.
        assert_eq!(
            ticket.take_submit("target-a", "wrong-id", "hello"),
            Err(Error::Stale)
        );
        assert!(!ticket.has_attempt("target-a", id));

        // Matching submit succeeds once and records the attempt for that target only.
        assert_eq!(ticket.take_submit("target-a", id, "hello"), Ok(()));
        assert!(ticket.has_attempt("target-a", id));
        assert!(!ticket.has_attempt("target-b", id));

        // Replay is rejected.
        assert_eq!(
            ticket.take_submit("target-a", id, "hello"),
            Err(Error::Stale)
        );
    }

    #[test]
    fn attempt_ring_evicts_oldest_entries_at_capacity() {
        let mut make_id = seq_ids();
        let mut ticket = InputTicket::new();

        for i in 1..=MAX_ATTEMPT_RING {
            let offered = ticket.offer(true, None, false, &mut make_id);
            let id = offered.input_id.unwrap_or_default();
            assert_eq!(id, format!("id-{i}"));
            assert_eq!(ticket.take_submit("target", &id, "msg"), Ok(()));
        }
        assert!(ticket.has_attempt("target", "id-1"));
        assert!(ticket.has_attempt("target", &format!("id-{MAX_ATTEMPT_RING}")));

        // 33rd submission evicts id-1 and retains id-2..=id-33.
        let overflow = ticket.offer(true, None, false, &mut make_id);
        let overflow_id = overflow.input_id.unwrap_or_default();
        assert_eq!(ticket.take_submit("target", &overflow_id, "msg"), Ok(()));
        assert!(!ticket.has_attempt("target", "id-1"));
        assert!(ticket.has_attempt("target", "id-2"));
        assert!(ticket.has_attempt("target", &overflow_id));
    }

    #[test]
    fn retire_clears_grants_but_preserves_attempts_while_clear_resets_everything() {
        let mut make_id = seq_ids();
        let mut ticket = InputTicket::new();

        let first = ticket.offer(true, None, false, &mut make_id);
        let first_id = first.input_id.unwrap_or_default();
        assert_eq!(ticket.take_submit("target-a", &first_id, "once"), Ok(()));

        let next = ticket.offer(true, Some("turn-9".into()), true, &mut make_id);
        let next_input = next.input_id.unwrap_or_default();
        let next_stop = next.stop_id.unwrap_or_default();

        ticket.retire();
        assert_eq!(
            ticket.take_submit("target-a", &next_input, "after"),
            Err(Error::Stale)
        );
        assert_eq!(ticket.take_stop_by_id(&next_stop), Err(Error::Stale));
        assert_eq!(ticket.take_stop_for_turn("turn-9"), Err(Error::Stale));
        // Attempt history survives observation retirement.
        assert!(ticket.has_attempt("target-a", &first_id));

        // Full session close clears attempts too.
        ticket.clear();
        assert!(!ticket.has_attempt("target-a", &first_id));
    }

    #[test]
    fn stop_tokens_match_by_id_and_by_turn_and_are_single_use() {
        let mut make_id = seq_ids();
        let mut ticket = InputTicket::new();

        let first = ticket.offer(false, Some("turn-1".into()), false, &mut make_id);
        let first_stop = first.stop_id.unwrap_or_default();

        // Active turn change invalidates prior stop_id.
        let second = ticket.offer(false, Some("turn-2".into()), false, &mut make_id);
        let second_stop = second.stop_id.unwrap_or_default();
        assert_eq!(ticket.take_stop_by_id(&first_stop), Err(Error::Stale));
        assert_eq!(ticket.take_stop_for_turn("turn-1"), Err(Error::Stale));

        // Wrong ID/turn do not consume the active stop grant.
        assert_eq!(ticket.take_stop_by_id("unknown"), Err(Error::Stale));
        assert_eq!(ticket.take_stop_for_turn("unknown"), Err(Error::Stale));

        // Mobile path consumes by stop_id and returns expected turn ID.
        assert_eq!(
            ticket.take_stop_by_id(&second_stop),
            Ok(String::from("turn-2"))
        );
        assert_eq!(ticket.take_stop_by_id(&second_stop), Err(Error::Stale));
        assert_eq!(ticket.take_stop_for_turn("turn-2"), Err(Error::Stale));

        // Desktop cloud path consumes by expected turn ID.
        let _third = ticket.offer(false, Some("turn-3".into()), true, &mut make_id);
        assert_eq!(ticket.take_stop_for_turn("turn-3"), Ok(()));
        assert_eq!(ticket.take_stop_for_turn("turn-3"), Err(Error::Stale));
    }
}
