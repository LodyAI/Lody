//! Decides what an import may change in a session that already has history
//! (TypeScript `session-data/history-import.ts`).

use super::ImportedReplay;
use super::hash::{self, HASH_VERSION, OLDEST_HASH_VERSION};
use serde_json::{Value, json};

/// Turn hashes of the last import, stored in the session document as `externalHistoryCursor`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ImportCursor {
    turn_hashes: Option<Vec<String>>,
    hash_version: Option<u64>,
    /// Hashes of the turns as they were stored, which may differ from the source's.
    stored_baseline: Option<String>,
}

fn strings(value: &Value) -> Option<Vec<String>> {
    value
        .as_array()?
        .iter()
        .map(|item| item.as_str().map(ToOwned::to_owned))
        .collect()
}

impl ImportCursor {
    pub(crate) fn read(stored: &Value) -> Self {
        Self {
            turn_hashes: strings(&stored["importedTurnHashes"]),
            hash_version: stored["hashVersion"].as_u64(),
            stored_baseline: stored["storedHistoryBaseline"]
                .as_str()
                .map(ToOwned::to_owned),
        }
    }

    /// The value to store once `stored` is the session's history after importing `replay`.
    pub(crate) fn after_import(replay: &ImportedReplay, stored: &[Value]) -> Value {
        let baseline = json!({
            "version": 1,
            "hashVersion": HASH_VERSION,
            "sourceDigest": hash::hash_text(&replay.turn_hashes.join("\n")),
            "turnHashes": stored.iter().map(hash::turn_hash).collect::<Vec<_>>(),
        });
        json!({
            "importedTurnHashes": replay.turn_hashes,
            "hashVersion": HASH_VERSION,
            "storedHistoryBaseline": baseline.to_string(),
        })
    }

    fn baseline(&self, source_hashes: &[String]) -> Option<Vec<String>> {
        if self.turn_hashes.as_deref() != Some(source_hashes) {
            return None;
        }
        let baseline: Value = serde_json::from_str(self.stored_baseline.as_deref()?).ok()?;
        let version = baseline["hashVersion"].as_u64();
        let hashes = strings(&baseline["turnHashes"])?;
        (baseline["version"] == 1
            && version.unwrap_or(OLDEST_HASH_VERSION)
                == self.hash_version.unwrap_or(OLDEST_HASH_VERSION)
            && baseline["sourceDigest"] == hash::hash_text(&source_hashes.join("\n"))
            && hashes.len() == source_hashes.len())
        .then_some(hashes)
    }
}

/// Everything known about the last import of a session, in the hash version it was made with.
pub(crate) struct LastImport {
    version: u64,
    /// Hashes of the source turns.
    source: Vec<String>,
    /// Hashes the same turns had once stored.
    stored: Vec<String>,
}

impl LastImport {
    /// `external_history` is the session's meta field of that name.
    pub(crate) fn read(external_history: &Value, cursor: &ImportCursor) -> Self {
        let (source, version) = match &cursor.turn_hashes {
            Some(hashes) => (hashes.clone(), cursor.hash_version),
            None => (
                strings(&external_history["importedTurnHashes"]).unwrap_or_default(),
                external_history["hashVersion"].as_u64(),
            ),
        };
        Self {
            version: version.unwrap_or(OLDEST_HASH_VERSION),
            stored: cursor.baseline(&source).unwrap_or_else(|| source.clone()),
            source,
        }
    }

    fn hashes(&self, turns: &[Value]) -> Result<Vec<String>, String> {
        turns
            .iter()
            .map(|turn| hash::turn_hash_for(turn, self.version))
            .collect()
    }

    /// Nothing changed in the session since the import.
    pub(crate) fn is_unchanged(&self, current: &[Value]) -> Result<bool, String> {
        Ok(self.hashes(current)? == self.stored)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Refresh {
    /// Append the replay's turns from this index; nothing when it is the replay's length.
    AppendFrom(usize),
    Conflict(&'static str),
}

pub(crate) fn plan_refresh(
    last: &LastImport,
    replay: &ImportedReplay,
    current: &[Value],
) -> Result<Refresh, String> {
    let replayed = last.hashes(&replay.turns)?;
    if !replayed.starts_with(&last.source) {
        return Ok(Refresh::Conflict("prefix_mismatch"));
    }
    let current = last.hashes(current)?;
    let imported = last.source.len();
    let intact = current.len() >= imported
        && current[..imported] == last.stored[..]
        && replayed[imported..].starts_with(&current[imported..]);
    Ok(if intact {
        Refresh::AppendFrom(current.len())
    } else {
        Refresh::Conflict("local_history_has_untracked_suffix")
    })
}

/// Why a conflicted session's history may not be replaced by `replay`.
pub(crate) fn replace_blocker(last: &LastImport, replay: &ImportedReplay) -> Option<&'static str> {
    if replay.incomplete {
        Some(
            "Cannot replace history because the latest source replay contains unsupported or malformed notifications.",
        )
    } else if replay.turns.is_empty() {
        Some("Cannot replace history because the latest source replay produced no turns.")
    } else if replay.turns.len() < last.source.len() {
        Some(
            "Cannot replace history because the latest source replay is shorter than the last imported cursor.",
        )
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(text: &str) -> Value {
        json!({ "role": "user", "items": [{ "type": "text", "text": text }] })
    }

    fn turns(texts: &str) -> Vec<Value> {
        texts.split_whitespace().map(turn).collect()
    }

    fn replay(texts: &str) -> ImportedReplay {
        let turns = turns(texts);
        let turn_hashes: Vec<String> = turns.iter().map(hash::turn_hash).collect();
        ImportedReplay {
            replay_digest: hash::hash_text(&turn_hashes.join("\n")),
            turns,
            turn_hashes,
            incomplete: false,
            runtime_config: None,
        }
    }

    fn after(texts: &str) -> LastImport {
        let imported = replay(texts);
        let cursor = ImportCursor::after_import(&imported, &imported.turns);
        LastImport::read(&json!({}), &ImportCursor::read(&cursor))
    }

    #[test]
    fn only_turns_added_at_the_source_are_appended() {
        let plan =
            |source, stored| plan_refresh(&after("a b"), &replay(source), &turns(stored)).unwrap();
        assert_eq!(plan("a b", "a b"), Refresh::AppendFrom(2));
        assert_eq!(plan("a b c d", "a b"), Refresh::AppendFrom(2));
        assert_eq!(plan("a b c d", "a b c"), Refresh::AppendFrom(3));
        assert_eq!(plan("a x c", "a b"), Refresh::Conflict("prefix_mismatch"));
        let edited = Refresh::Conflict("local_history_has_untracked_suffix");
        assert_eq!(plan("a b c", "a x"), edited);
        assert_eq!(plan("a b c", "a"), edited);
        assert_eq!(plan("a b c", "a b sent-from-lody"), edited);
        assert_eq!(plan("a b", "a b sent-from-lody"), edited);
    }

    #[test]
    fn an_import_from_before_hash_versions_is_still_recognised() {
        let tool = json!({
            "role": "assistant",
            "items": [{ "type": "tool_call", "toolCallId": "t", "status": "completed" }],
        });
        let cursor = json!({ "importedTurnHashes": [hash::turn_hash_for(&tool, 1).unwrap()] });
        let last = LastImport::read(&json!({ "hashVersion": 2 }), &ImportCursor::read(&cursor));
        let mut next = replay("later");
        next.turns.insert(0, tool.clone());
        let plan = plan_refresh(&last, &next, std::slice::from_ref(&tool)).unwrap();
        assert_eq!(plan, Refresh::AppendFrom(1));
        assert!(last.is_unchanged(&[tool]).unwrap());
    }

    #[test]
    fn a_shorter_or_damaged_source_never_replaces_history() {
        let last = after("a b");
        assert_eq!(replace_blocker(&last, &replay("a x c")), None);
        assert!(
            replace_blocker(&last, &replay("a"))
                .unwrap()
                .contains("shorter")
        );
        assert!(
            replace_blocker(&last, &replay(""))
                .unwrap()
                .contains("no turns")
        );
        let damaged = ImportedReplay {
            incomplete: true,
            ..replay("a b c")
        };
        assert!(
            replace_blocker(&last, &damaged)
                .unwrap()
                .contains("malformed")
        );
    }
}
