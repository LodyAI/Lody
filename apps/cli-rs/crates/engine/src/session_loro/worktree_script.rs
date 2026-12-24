//! The `worktree_script` history entry of a legacy session doc. Its objects and lists are Loro
//! containers and each step's output is Text, the shape the TypeScript daemon writes, so a
//! growing output only adds what is new.

use super::{find_history_entry_index_and_map, json_to_loro_value};
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro::{LoroList, LoroMap, LoroText, ValueOrContainer};
use serde_json::{Map, Value};

fn internal(err: impl std::fmt::Display) -> PortError {
    PortError::new(PortErrorKind::Internal, err.to_string())
}

pub(super) fn upsert(
    history: &LoroList,
    entry: &Value,
    before_turn_id: Option<&str>,
) -> PortResult<()> {
    let (Some(fields), Some(id)) = (entry.as_object(), entry["id"].as_str()) else {
        return Err(internal(
            "worktree script entry must be an object with an id",
        ));
    };
    let map = match find_history_entry_index_and_map(history, id) {
        Some((_, map)) => map,
        None => {
            let index = before_turn_id
                .and_then(|turn| find_history_entry_index_and_map(history, turn))
                .map_or(history.len(), |(index, _)| index);
            history
                .insert_container(index, LoroMap::new())
                .map_err(internal)?
        }
    };
    write_map(&map, fields)
}

fn write_map(map: &LoroMap, fields: &Map<String, Value>) -> PortResult<()> {
    for (key, value) in fields {
        match value {
            Value::Object(nested) => write_map(&child_map(map, key)?, nested)?,
            Value::Array(items) => write_list(&child_list(map, key)?, items)?,
            Value::String(text) if key == "output" => write_text(&child_text(map, key)?, text)?,
            _ => {
                let value = json_to_loro_value(value);
                let unchanged = matches!(
                    map.get(key),
                    Some(ValueOrContainer::Value(current)) if current == value
                );
                if !unchanged {
                    map.insert(key, value).map_err(internal)?;
                }
            }
        }
    }
    Ok(())
}

/// Lists of this entry only grow, and hold objects.
fn write_list(list: &LoroList, items: &[Value]) -> PortResult<()> {
    for (index, item) in items.iter().enumerate() {
        let Value::Object(fields) = item else {
            continue;
        };
        let map = match list.get(index).map(ValueOrContainer::into_container) {
            Some(Ok(container)) => container
                .into_map()
                .map_err(|_| internal("worktree script list holds a non-object"))?,
            _ => list.push_container(LoroMap::new()).map_err(internal)?,
        };
        write_map(&map, fields)?;
    }
    Ok(())
}

fn child_map(map: &LoroMap, key: &str) -> PortResult<LoroMap> {
    match map.get(key).map(ValueOrContainer::into_container) {
        Some(Ok(container)) if container.as_map().is_some() => {
            container.into_map().map_err(|_| internal("not a map"))
        }
        _ => map.insert_container(key, LoroMap::new()).map_err(internal),
    }
}

fn child_list(map: &LoroMap, key: &str) -> PortResult<LoroList> {
    match map.get(key).map(ValueOrContainer::into_container) {
        Some(Ok(container)) if container.as_list().is_some() => {
            container.into_list().map_err(|_| internal("not a list"))
        }
        _ => map.insert_container(key, LoroList::new()).map_err(internal),
    }
}

fn child_text(map: &LoroMap, key: &str) -> PortResult<LoroText> {
    match map.get(key).map(ValueOrContainer::into_container) {
        Some(Ok(container)) if container.as_text().is_some() => {
            container.into_text().map_err(|_| internal("not a text"))
        }
        _ => map.insert_container(key, LoroText::new()).map_err(internal),
    }
}

fn write_text(text: &LoroText, next: &str) -> PortResult<()> {
    let current = text.to_string();
    if let Some(added) = next.strip_prefix(current.as_str()) {
        return if added.is_empty() {
            Ok(())
        } else {
            text.push_str(added).map_err(internal)
        };
    }
    // The start was cut off at the output limit; this happens once per step.
    text.delete(0, text.len_unicode()).map_err(internal)?;
    text.push_str(next).map_err(internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use loro::{ContainerTrait as _, LoroDoc, ToJson as _};
    use serde_json::json;

    fn entry(output: &str, status: &str) -> Value {
        json!({
            "id": "script-1",
            "role": "system",
            "items": [{
                "type": "worktree_script",
                "status": status,
                "steps": [{ "command": "pnpm install", "output": output }],
            }],
        })
    }

    fn output_of(history: &LoroList) -> LoroText {
        let mut container = history.get(0).unwrap().into_container().unwrap();
        for key in ["items", "steps"] {
            let list = container.into_map().unwrap().get(key).unwrap();
            let list = list.into_container().unwrap().into_list().unwrap();
            container = list.get(0).unwrap().into_container().unwrap();
        }
        let output = container.into_map().unwrap().get("output").unwrap();
        output.into_container().unwrap().into_text().unwrap()
    }

    #[test]
    fn output_grows_in_one_text_container_before_the_users_turn() {
        let doc = LoroDoc::new();
        let history = doc.get_list("history");
        let turn = history.push_container(LoroMap::new()).unwrap();
        turn.insert("id", "turn-1").unwrap();

        upsert(&history, &entry("one\n", "in_progress"), Some("turn-1")).unwrap();
        let output = output_of(&history);
        upsert(&history, &entry("one\ntwo\n", "completed"), Some("turn-1")).unwrap();
        assert_eq!(output.to_string(), "one\ntwo\n");
        assert_eq!(output_of(&history).id(), output.id());

        // The start of a long output is cut off at the limit.
        upsert(
            &history,
            &entry("two\nthree\n", "completed"),
            Some("turn-1"),
        )
        .unwrap();
        assert_eq!(
            history.get_deep_value().to_json_value(),
            json!([entry("two\nthree\n", "completed"), { "id": "turn-1" }])
        );
    }
}
