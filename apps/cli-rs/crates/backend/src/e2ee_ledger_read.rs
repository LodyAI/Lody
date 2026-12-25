//! Tells an unanswered ledger read from a refused one, by the same rules as Node's
//! `ledgerReadFailure` (`specs/e2ee/execution-freshness-outage.md`).

use crate::convex_client::ConvexEnvelope;
use crate::e2ee_backend::E2eeLedgerTipDto;
use loro_e2ee::BackendError;

/// Why a page of the latest ledger could not be used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LedgerReadFailure {
    /// No answer: it says nothing about access.
    Unanswered,
    /// The ledger grew between two pages of one read.
    HeadAdvanced,
    /// A refusal, or a reply that cannot be used.
    Refused,
}

/// What the server said during one ledger read.
#[derive(Clone, Debug, Default)]
pub(crate) struct LedgerReadReport {
    /// The latest ledger tip the server stated. It is unverified.
    pub(crate) checkpoint: Option<E2eeLedgerTipDto>,
    pub(crate) failure: Option<LedgerReadFailure>,
}

/// A failed control-plane call with the reason that decides outage or refusal.
#[derive(Debug)]
pub(crate) struct LedgerReadError {
    pub(crate) error: BackendError,
    pub(crate) failure: LedgerReadFailure,
}

impl LedgerReadError {
    pub(crate) fn unanswered(error: BackendError) -> Self {
        Self {
            error,
            failure: LedgerReadFailure::Unanswered,
        }
    }
}

impl From<BackendError> for LedgerReadError {
    fn from(error: BackendError) -> Self {
        Self {
            error,
            failure: LedgerReadFailure::Refused,
        }
    }
}

/// Classifies a failed reply that arrived with `status`. `interrupted` means its body was cut
/// off. Explicit refusals win over upstream failures; an unknown reply is a refusal.
pub(crate) fn classify_ledger_read_reply(
    status: u16,
    body: &str,
    interrupted: bool,
) -> LedgerReadFailure {
    let envelope = matches!(status, 200 | 560)
        .then(|| serde_json::from_str::<ConvexEnvelope>(body).ok())
        .flatten();
    let structured = envelope.as_ref().is_some_and(|env| {
        env.error_data.is_some() || env.error_code.is_some() || env.code.is_some()
    });
    let text = envelope
        .as_ref()
        .map_or(body, |env| env.error_message.as_deref().unwrap_or_default())
        .to_ascii_lowercase();
    let mut words = text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_');
    if structured || words.clone().any(is_e2ee_code) {
        return LedgerReadFailure::Refused;
    }
    let unanswered = match status {
        408 | 429 | 500.. => true,
        400..=499 => false,
        _ if words.any(is_refusal_word) => false,
        // Convex answers an unstructured internal error with HTTP 200.
        _ => interrupted || (envelope.is_some() && text.contains("server error")),
    };
    if unanswered {
        LedgerReadFailure::Unanswered
    } else {
        LedgerReadFailure::Refused
    }
}

fn is_e2ee_code(word: &str) -> bool {
    word.strip_prefix("e2ee_").is_some_and(|rest| {
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
    })
}

fn is_refusal_word(word: &str) -> bool {
    matches!(
        word,
        "unauthorized" | "unauthorised" | "forbidden" | "revoked" | "removed"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[track_caller]
    fn assert_reply(expected: LedgerReadFailure, status: u16, body: &str, interrupted: bool) {
        assert_eq!(
            classify_ledger_read_reply(status, body, interrupted),
            expected,
            "HTTP {status}: {body}"
        );
    }

    #[test]
    fn a_reply_without_an_access_decision_is_an_outage() {
        use LedgerReadFailure::Unanswered;
        for status in [408, 429, 500, 502, 503, 560] {
            assert_reply(Unanswered, status, "upstream failed", false);
        }
        assert_reply(
            Unanswered,
            503,
            "<html>403 Forbidden by proxy</html>",
            false,
        );
        assert_reply(Unanswered, 200, "", true);
        assert_reply(
            Unanswered,
            200,
            r#"{"status":"error","errorMessage":"[Request ID: 1] Server Error"}"#,
            false,
        );
    }

    #[test]
    fn a_refusal_or_an_unusable_reply_is_not_an_outage() {
        use LedgerReadFailure::Refused;
        for status in [400, 401, 403, 404, 409] {
            assert_reply(Refused, status, "", false);
            assert_reply(Refused, status, "", true);
        }
        assert_reply(Refused, 503, "Error: e2ee_device_revoked", false);
        assert_reply(
            Refused,
            560,
            r#"{"status":"error","errorMessage":"no","errorData":{"code":"NOPE"}}"#,
            false,
        );
        assert_reply(
            Refused,
            200,
            r#"{"status":"error","errorMessage":"Server Error: access revoked"}"#,
            false,
        );
        assert_reply(Refused, 200, "not json", false);
        assert_reply(Refused, 200, r#"{"status":"success","value":{}}"#, false);
    }
}
