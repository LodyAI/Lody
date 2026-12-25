//! Small string helpers shared by runtime modules.

use serde_json::Value;

/// The trimmed value, or `None` when it is absent or blank.
pub(crate) fn non_empty_trimmed(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

/// Owned form of [`non_empty_trimmed`].
pub(crate) fn non_empty_trimmed_owned(raw: Option<&str>) -> Option<String> {
    non_empty_trimmed(raw).map(ToOwned::to_owned)
}

/// [`non_empty_trimmed`] of a JSON string; `None` for any other value.
pub(crate) fn non_empty_str(value: Option<&Value>) -> Option<&str> {
    non_empty_trimmed(value.and_then(Value::as_str))
}
