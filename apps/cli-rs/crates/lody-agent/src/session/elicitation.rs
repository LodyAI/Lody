//! AskUserQuestion `elicitation/create` bridging matching TS
//! `packages/shared/src/acp/ask-user-question.ts` and `agent-client.ts:966-1050,1591-1605`.
//!
//! Only supported `mode: "form"` question elicitations are bridged into the existing
//! `PermissionRequest` / `ReplyPermission` pipeline; `url`-mode and non-question forms
//! are declined.

use crate::quirks::ProviderId;
use crate::quirks::claude::build_question_elicitation_meta;
use lody_ports::AcpProtocolVersion;
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

#[derive(Debug, Clone)]
pub(crate) struct ElicitationChoiceField {
    key: String,
    choices: Vec<(String, String)>,
    multi_select: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct AskUserQuestionElicitation {
    pub(crate) meta: Value,
    pub(crate) field_keys: Vec<String>,
    pub(crate) custom_field_keys: Vec<Option<String>>,
    pub(crate) mapped_fields: Option<(Vec<ElicitationChoiceField>, bool)>,
    pub(crate) auto_resolution_ms: Option<i64>,
}

fn is_enum_option(value: &Value) -> bool {
    value
        .as_object()
        .is_some_and(|o| o.get("const").and_then(Value::as_str).is_some())
}

fn get_enum_option_source(prop: &Map<String, Value>) -> Option<&Vec<Value>> {
    if let Some(arr) = prop.get("oneOf").and_then(Value::as_array) {
        return Some(arr);
    }
    if let Some(arr) = prop.get("enum").and_then(Value::as_array) {
        return Some(arr);
    }
    if let Some(items) = prop.get("items").and_then(Value::as_object) {
        if let Some(arr) = items.get("anyOf").and_then(Value::as_array) {
            return Some(arr);
        }
        if let Some(arr) = items.get("enum").and_then(Value::as_array) {
            return Some(arr);
        }
    }
    None
}

fn is_question_property(prop: &Value) -> bool {
    prop.as_object()
        .is_some_and(|obj| get_enum_option_source(obj).is_some())
}

fn is_free_text_property(prop: Option<&Value>) -> bool {
    let Some(obj) = prop.and_then(Value::as_object) else {
        return false;
    };
    obj.get("type").and_then(Value::as_str) == Some("string")
        && !obj.get("oneOf").is_some_and(Value::is_array)
        && !obj.get("enum").is_some_and(Value::is_array)
}

fn is_multi_select_property(prop: &Map<String, Value>) -> bool {
    prop.get("type").and_then(Value::as_str) == Some("array")
        || prop.get("items").is_some_and(Value::is_object)
}

fn get_lody_meta(meta: Option<&Value>) -> Option<&Map<String, Value>> {
    meta?.as_object()?.get("lody")?.as_object()
}

fn get_lody_elicitation_meta(meta: Option<&Value>) -> Option<&Map<String, Value>> {
    let obj = meta?.as_object()?;
    let elic = obj
        .get("ai.lody/elicitation")
        .or_else(|| get_lody_meta(meta)?.get("elicitation"))?
        .as_object()?;
    (elic.get("version").and_then(Value::as_u64) == Some(1)).then_some(elic)
}

fn parse_elicitation_options(source: &[Value]) -> Vec<Value> {
    let mut options = Vec::new();
    for entry in source {
        if let Some(label) = entry.as_str() {
            options.push(json!({ "label": label }));
            continue;
        }
        if !is_enum_option(entry) {
            continue;
        }
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let Some(label) = obj.get("const").and_then(Value::as_str) else {
            continue;
        };
        let title = obj.get("title").and_then(Value::as_str).unwrap_or("");
        let separator = format!("{label} — ");
        let description = obj
            .get("description")
            .and_then(Value::as_str)
            .filter(|d| !d.trim().is_empty())
            .or_else(|| {
                if !title.is_empty() && title != label {
                    Some(title.strip_prefix(&separator).unwrap_or(title))
                } else {
                    None
                }
            });
        let preview = get_lody_elicitation_meta(obj.get("_meta"))
            .and_then(|m| m.get("preview"))
            .and_then(Value::as_str);
        let mut opt = Map::new();
        opt.insert("label".to_owned(), json!(label));
        if let Some(desc) = description {
            opt.insert("description".to_owned(), json!(desc));
        }
        if let Some(prev) = preview {
            opt.insert("preview".to_owned(), json!(prev));
        }
        options.push(Value::Object(opt));
    }
    options
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn sort_entries_by_order<'a>(
    entries: &mut Vec<(&'a String, &'a Value)>,
    property_order: &[String],
) {
    if property_order.is_empty() {
        return;
    }
    let pos = |key: &str| {
        property_order
            .iter()
            .position(|k| k == key)
            .unwrap_or(usize::MAX)
    };
    entries.sort_by_key(|(k, _)| pos(k.as_str()));
}

fn skip_json_ws(b: &[u8], i: &mut usize) {
    while *i < b.len() && matches!(b[*i], b' ' | b'\t' | b'\r' | b'\n') {
        *i += 1;
    }
}

fn parse_json_string_token(b: &[u8], i: &mut usize) -> Option<String> {
    if b.get(*i) != Some(&b'"') {
        return None;
    }
    let start = *i;
    *i += 1;
    while *i < b.len() {
        match b[*i] {
            b'\\' => *i = (*i + 2).min(b.len()),
            b'"' => {
                *i += 1;
                let s = std::str::from_utf8(&b[start..*i]).ok()?;
                let decoded = serde_json::from_str::<String>(s).ok()?;
                return Some(decoded);
            }
            _ => *i += 1,
        }
    }
    None
}

fn skip_json_value(b: &[u8], i: &mut usize) -> Option<()> {
    skip_json_ws(b, i);
    match *b.get(*i)? {
        b'"' => {
            parse_json_string_token(b, i)?;
        }
        b'{' | b'[' => {
            let open = b[*i];
            let close = if open == b'{' { b'}' } else { b']' };
            *i += 1;
            let mut depth = 1usize;
            while *i < b.len() && depth > 0 {
                skip_json_ws(b, i);
                match *b.get(*i)? {
                    b'"' => {
                        parse_json_string_token(b, i)?;
                    }
                    ch if ch == open => {
                        depth += 1;
                        *i += 1;
                    }
                    ch if ch == close => {
                        depth -= 1;
                        *i += 1;
                    }
                    _ => *i += 1,
                }
            }
            if depth != 0 {
                return None;
            }
        }
        _ => {
            while *i < b.len()
                && !matches!(b[*i], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n')
            {
                *i += 1;
            }
        }
    }
    Some(())
}

fn find_direct_object_key_offset(b: &[u8], obj_start: usize, target: &str) -> Option<usize> {
    let mut i = obj_start;
    skip_json_ws(b, &mut i);
    if b.get(i) != Some(&b'{') {
        return None;
    }
    i += 1;
    loop {
        skip_json_ws(b, &mut i);
        if b.get(i) == Some(&b'}') {
            return None;
        }
        let key = parse_json_string_token(b, &mut i)?;
        skip_json_ws(b, &mut i);
        if b.get(i) != Some(&b':') {
            return None;
        }
        i += 1;
        skip_json_ws(b, &mut i);
        if key == target {
            return Some(i);
        }
        skip_json_value(b, &mut i)?;
        skip_json_ws(b, &mut i);
        match b.get(i)? {
            b',' => i += 1,
            b'}' => return None,
            _ => return None,
        }
    }
}

/// Extracts the direct key order of `params.requestedSchema.properties` from a raw JSON
/// `elicitation/create` line without enabling `serde_json/preserve_order` globally.
pub(crate) fn extract_requested_schema_property_order(raw_json: &str) -> Vec<String> {
    let b = raw_json.as_bytes();
    let Some(params_pos) = find_direct_object_key_offset(b, 0, "params") else {
        return Vec::new();
    };
    let Some(schema_pos) = find_direct_object_key_offset(b, params_pos, "requestedSchema") else {
        return Vec::new();
    };
    let Some(props_pos) = find_direct_object_key_offset(b, schema_pos, "properties") else {
        return Vec::new();
    };
    let mut i = props_pos;
    skip_json_ws(b, &mut i);
    if b.get(i) != Some(&b'{') {
        return Vec::new();
    }
    i += 1;
    let mut keys = Vec::new();
    loop {
        skip_json_ws(b, &mut i);
        if b.get(i) == Some(&b'}') {
            break;
        }
        let Some(key) = parse_json_string_token(b, &mut i) else {
            return Vec::new();
        };
        keys.push(key);
        skip_json_ws(b, &mut i);
        if b.get(i) != Some(&b':') {
            return Vec::new();
        }
        i += 1;
        if skip_json_value(b, &mut i).is_none() {
            return Vec::new();
        }
        skip_json_ws(b, &mut i);
        match b.get(i) {
            Some(b',') => i += 1,
            Some(b'}') => break,
            _ => return Vec::new(),
        }
    }
    keys
}

fn parse_droid_elicitation(
    schema: &Map<String, Value>,
    property_order: &[String],
) -> Option<AskUserQuestionElicitation> {
    let properties = schema.get("properties")?.as_object()?;
    let required = schema.get("required")?.as_array()?;
    let mut entries: Vec<_> = properties
        .iter()
        .filter(|(k, _)| k.strip_prefix("question_").is_some_and(is_digits))
        .collect();
    sort_entries_by_order(&mut entries, property_order);
    if entries.is_empty() || required.len() != entries.len() {
        return None;
    }
    if entries
        .iter()
        .any(|(k, _)| !required.iter().any(|r| r.as_str() == Some(k.as_str())))
    {
        return None;
    }
    let mut consumed = BTreeSet::new();
    let mut questions = Vec::new();
    let mut fields = Vec::new();
    for (key, prop_val) in entries {
        let prop = prop_val.as_object()?;
        let title = prop.get("title").and_then(Value::as_str)?;
        let desc = prop
            .get("description")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())?;
        consumed.insert(key.clone());
        let source = get_enum_option_source(prop);
        let multi_select = prop.get("type").and_then(Value::as_str) == Some("array");
        let Some(source) = source else {
            if prop.get("type").and_then(Value::as_str) != Some("string") {
                return None;
            }
            questions.push(json!({
                "id": key,
                "header": title,
                "question": desc,
                "options": [],
                "multiSelect": false,
                "allowCustomAnswer": true,
            }));
            fields.push(ElicitationChoiceField {
                key: key.clone(),
                choices: Vec::new(),
                multi_select: false,
            });
            continue;
        };
        let other_key = format!("{key}_other");
        let shape_ok = if multi_select {
            prop.get("items")
                .and_then(Value::as_object)
                .and_then(|i| i.get("anyOf"))
                .is_some_and(Value::is_array)
        } else {
            prop.get("type").and_then(Value::as_str) == Some("string")
                && prop.get("oneOf").is_some_and(Value::is_array)
        };
        if !shape_ok || !is_free_text_property(properties.get(&other_key)) {
            return None;
        }
        let mut choices = Vec::new();
        let mut labels = BTreeSet::new();
        let mut values = BTreeSet::new();
        let mut other_count = 0usize;
        for entry in source {
            if !is_enum_option(entry) {
                return None;
            }
            let obj = entry.as_object()?;
            let val = obj.get("const").and_then(Value::as_str)?;
            let lbl = obj
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())?;
            if val == "other" {
                other_count += 1;
                continue;
            }
            if !val.strip_prefix("option_").is_some_and(is_digits) {
                return None;
            }
            if !labels.insert(lbl.to_owned()) || !values.insert(val.to_owned()) {
                return None;
            }
            choices.push((lbl.to_owned(), val.to_owned()));
        }
        if other_count != 1 || choices.is_empty() {
            return None;
        }
        consumed.insert(other_key);
        let opts: Vec<_> = choices
            .iter()
            .map(|(lbl, _)| json!({ "label": lbl }))
            .collect();
        questions.push(json!({
            "id": key,
            "header": title,
            "question": desc,
            "options": opts,
            "multiSelect": multi_select,
            "allowCustomAnswer": true,
        }));
        fields.push(ElicitationChoiceField {
            key: key.clone(),
            choices,
            multi_select,
        });
    }
    if properties.keys().any(|k| !consumed.contains(k)) {
        return None;
    }
    let field_keys = fields.iter().map(|f| f.key.clone()).collect();
    Some(AskUserQuestionElicitation {
        meta: json!({
            "source": "lody",
            "version": 1,
            "allowCustomAnswer": true,
            "questions": questions,
        }),
        field_keys,
        custom_field_keys: Vec::new(),
        mapped_fields: Some((fields, true)),
        auto_resolution_ms: None,
    })
}

fn parse_antigravity_elicitation(
    schema: &Map<String, Value>,
    property_order: &[String],
) -> Option<AskUserQuestionElicitation> {
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        return None;
    }
    let properties = schema.get("properties")?.as_object()?;
    let mut entries: Vec<_> = properties
        .iter()
        .filter(|(k, _)| {
            k.strip_prefix('q')
                .is_some_and(|rest| !rest.starts_with('0') && is_digits(rest))
        })
        .collect();
    sort_entries_by_order(&mut entries, property_order);
    if entries.is_empty() {
        return None;
    }
    let mut consumed = BTreeSet::new();
    let mut questions = Vec::new();
    let mut fields = Vec::new();
    for (key, prop_val) in entries {
        let prop = prop_val.as_object()?;
        let title = prop
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())?;
        let multi_select = prop.get("type").and_then(Value::as_str) == Some("array");
        let source = get_enum_option_source(prop).filter(|s| !s.is_empty())?;
        let other_key = format!("{key}_other");
        let shape_ok = if multi_select {
            prop.get("items")
                .and_then(Value::as_object)
                .and_then(|i| i.get("anyOf"))
                .is_some_and(Value::is_array)
        } else {
            prop.get("type").and_then(Value::as_str) == Some("string")
                && prop.get("oneOf").is_some_and(Value::is_array)
        };
        if !shape_ok || !is_free_text_property(properties.get(&other_key)) {
            return None;
        }
        let mut choices = Vec::new();
        let mut labels = BTreeSet::new();
        for (idx, entry) in source.iter().enumerate() {
            if !is_enum_option(entry) {
                return None;
            }
            let obj = entry.as_object()?;
            let expected = (idx + 1).to_string();
            if obj.get("const").and_then(Value::as_str) != Some(expected.as_str()) {
                return None;
            }
            let lbl = obj
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())?;
            if !labels.insert(lbl.to_owned()) {
                return None;
            }
            choices.push((lbl.to_owned(), expected));
        }
        consumed.insert(key.clone());
        consumed.insert(other_key);
        let opts: Vec<_> = choices
            .iter()
            .map(|(lbl, _)| json!({ "label": lbl }))
            .collect();
        questions.push(json!({
            "id": key,
            "header": "",
            "question": title,
            "options": opts,
            "multiSelect": multi_select,
            "allowCustomAnswer": true,
        }));
        fields.push(ElicitationChoiceField {
            key: key.clone(),
            choices,
            multi_select,
        });
    }
    if properties.keys().any(|k| !consumed.contains(k)) {
        return None;
    }
    let field_keys = fields.iter().map(|f| f.key.clone()).collect();
    Some(AskUserQuestionElicitation {
        meta: json!({
            "source": "lody",
            "version": 1,
            "allowCustomAnswer": true,
            "questions": questions,
        }),
        field_keys,
        custom_field_keys: Vec::new(),
        mapped_fields: Some((fields, false)),
        auto_resolution_ms: None,
    })
}

pub(crate) fn parse_ask_user_question_elicitation(
    params: &Value,
    provider: ProviderId,
    property_order: &[String],
) -> Option<AskUserQuestionElicitation> {
    let req = params.as_object()?;
    if req.get("mode").and_then(Value::as_str) != Some("form") {
        return None;
    }
    let schema = req.get("requestedSchema")?.as_object()?;
    let properties = schema.get("properties")?.as_object()?;
    let request_meta = get_lody_elicitation_meta(req.get("_meta"));
    if provider == ProviderId::Antigravity && request_meta.is_none() {
        return parse_antigravity_elicitation(schema, property_order);
    }
    if req.get("message").and_then(Value::as_str) == Some("Droid needs your answers to continue.")
        && request_meta.is_none()
    {
        return parse_droid_elicitation(schema, property_order);
    }

    let mut custom_fields: std::collections::BTreeMap<String, String> =
        std::collections::BTreeMap::new();
    let mut note_fields: std::collections::BTreeMap<String, String> =
        std::collections::BTreeMap::new();
    let mut associated = BTreeSet::new();
    let required = schema.get("required").and_then(Value::as_array);
    for (key, prop) in properties {
        let Some(prop_obj) = prop.as_object() else {
            continue;
        };
        if let Some(raw_elic) = get_lody_meta(prop_obj.get("_meta"))
            .and_then(|l| l.get("elicitation"))
            .and_then(Value::as_object)
            && raw_elic.contains_key("noteFor")
            && raw_elic.get("version").and_then(Value::as_u64) != Some(1)
        {
            return None;
        }
        let Some(meta) = get_lody_elicitation_meta(prop_obj.get("_meta")) else {
            continue;
        };
        let note_for = meta.get("noteFor");
        let custom_for = meta.get("customAnswerFor");
        if note_for.is_none() && custom_for.is_none() {
            continue;
        }
        if note_for.is_some() && custom_for.is_some() {
            return None;
        }
        let target = note_for.or(custom_for).and_then(Value::as_str)?;
        if target.trim().is_empty()
            || key.trim().is_empty()
            || key == target
            || !is_free_text_property(Some(prop))
        {
            return None;
        }
        let map = if note_for.is_some() {
            if required.is_some_and(|arr| arr.iter().any(|r| r.as_str() == Some(key.as_str()))) {
                return None;
            }
            &mut note_fields
        } else {
            &mut custom_fields
        };
        if map.contains_key(target) {
            return None;
        }
        map.insert(target.to_owned(), key.clone());
        associated.insert(key.clone());
    }

    let is_lody_form = request_meta.is_some() || !associated.is_empty();
    let mut question_entries: Vec<_> = properties
        .iter()
        .filter(|(key, prop)| {
            prop.is_object()
                && !associated.contains(key.as_str())
                && (is_question_property(prop)
                    || (is_lody_form && is_free_text_property(Some(prop))))
        })
        .collect();
    sort_entries_by_order(&mut question_entries, property_order);
    if question_entries.is_empty() {
        return None;
    }
    let question_ids: BTreeSet<&str> = question_entries.iter().map(|(k, _)| k.as_str()).collect();
    if custom_fields
        .keys()
        .chain(note_fields.keys())
        .any(|t| !question_ids.contains(t.as_str()))
    {
        return None;
    }
    if !associated.is_empty() && question_entries.iter().any(|(k, _)| k.trim().is_empty()) {
        return None;
    }

    let single_question = question_entries.len() == 1;
    let allow_custom = if is_lody_form {
        question_entries.iter().any(|(k, p)| {
            p.as_object()
                .is_some_and(|o| get_enum_option_source(o).is_none())
                || custom_fields.contains_key(k.as_str())
        })
    } else {
        properties.values().any(|p| is_free_text_property(Some(p)))
    };
    let message = req.get("message").and_then(Value::as_str).unwrap_or("");
    let mut questions = Vec::new();
    let mut field_keys = Vec::new();
    let mut custom_field_keys = Vec::new();
    for (key, prop_val) in question_entries {
        let Some(prop) = prop_val.as_object() else {
            continue;
        };
        let source = get_enum_option_source(prop);
        let header = prop.get("title").and_then(Value::as_str).unwrap_or("");
        let description = prop
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("");
        let question = if single_question && !is_lody_form {
            if !message.is_empty() {
                message
            } else if !description.is_empty() {
                description
            } else {
                header
            }
        } else if !description.is_empty() {
            description
        } else if !message.is_empty() {
            message
        } else {
            header
        };
        let mut q = Map::new();
        if is_lody_form {
            q.insert("id".to_owned(), json!(key));
        }
        q.insert("question".to_owned(), json!(question));
        q.insert("header".to_owned(), json!(header));
        q.insert(
            "options".to_owned(),
            json!(
                source
                    .map(|s| parse_elicitation_options(s))
                    .unwrap_or_default()
            ),
        );
        q.insert(
            "multiSelect".to_owned(),
            json!(is_multi_select_property(prop)),
        );
        if is_lody_form {
            q.insert(
                "allowCustomAnswer".to_owned(),
                json!(source.is_none() || custom_fields.contains_key(key.as_str())),
            );
            if get_lody_elicitation_meta(prop.get("_meta"))
                .and_then(|m| m.get("secret"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                q.insert("isSecret".to_owned(), json!(true));
            }
        }
        if let Some(note_field_id) = note_fields.get(key.as_str())
            && let Some(note_prop) = properties.get(note_field_id).and_then(Value::as_object)
        {
            let mut note = Map::new();
            note.insert("fieldId".to_owned(), json!(note_field_id));
            if let Some(t) = note_prop.get("title").and_then(Value::as_str) {
                note.insert("title".to_owned(), json!(t));
            }
            if let Some(d) = note_prop.get("description").and_then(Value::as_str) {
                note.insert("description".to_owned(), json!(d));
            }
            if get_lody_elicitation_meta(note_prop.get("_meta"))
                .and_then(|m| m.get("secret"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                note.insert("isSecret".to_owned(), json!(true));
            }
            q.insert("note".to_owned(), Value::Object(note));
        }
        questions.push(Value::Object(q));
        field_keys.push(key.clone());
        custom_field_keys.push(custom_fields.get(key.as_str()).cloned());
    }
    if questions.is_empty() {
        return None;
    }
    let auto_resolution_ms = if is_lody_form {
        request_meta
            .and_then(|m| m.get("autoResolveAfterSeconds"))
            .and_then(|v| v.as_f64())
            .filter(|s| s.is_finite())
            .map(|s| (s.max(0.0) * 1000.0) as i64)
    } else {
        None
    };
    Some(AskUserQuestionElicitation {
        meta: json!({
            "source": if is_lody_form { "lody" } else { "claude" },
            "version": 1,
            "allowCustomAnswer": allow_custom,
            "questions": questions,
        }),
        field_keys,
        custom_field_keys: if is_lody_form {
            custom_field_keys
        } else {
            Vec::new()
        },
        mapped_fields: None,
        auto_resolution_ms,
    })
}

pub(crate) fn build_bridged_permission_fields(
    request_id: &str,
    params: &Value,
    elicitation: &AskUserQuestionElicitation,
    protocol_version: AcpProtocolVersion,
    provider: ProviderId,
    now_ms: u64,
) -> (String, String, Vec<Value>, Value) {
    let tool_call_id = params
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(request_id)
        .to_owned();
    let title = elicitation
        .meta
        .pointer("/questions/0/question")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("Answer question")
        .to_owned();
    let options = vec![
        json!({ "kind": "allow_once", "name": "Submit answers", "optionId": "answer" }),
        json!({ "kind": "reject_once", "name": "Cancel", "optionId": "cancel" }),
    ];
    let auto_resolve_at_ms = elicitation
        .auto_resolution_ms
        .filter(|_| now_ms > 0)
        .map(|ms| now_ms.saturating_add(ms.max(0) as u64));
    let questions = elicitation
        .meta
        .get("questions")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let allow_custom = elicitation
        .meta
        .get("allowCustomAnswer")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut meta = build_question_elicitation_meta(
        protocol_version,
        provider,
        &questions,
        allow_custom,
        auto_resolve_at_ms,
    );
    if auto_resolve_at_ms.is_none()
        && let Some(ms) = elicitation.auto_resolution_ms.filter(|&ms| ms >= 0)
        && let Some(lody_elic) = meta
            .pointer_mut("/lody/elicitation")
            .and_then(Value::as_object_mut)
    {
        lody_elic.insert("autoResolveAfterSeconds".to_owned(), json!(ms / 1_000));
    }
    (tool_call_id, title, options, meta)
}

fn question_answer_key(questions: &[Value], index: usize, include_id: bool) -> String {
    let q = &questions[index];
    if include_id
        && let Some(id) = q.get("id").and_then(Value::as_str)
        && !id.trim().is_empty()
    {
        return id.to_owned();
    }
    if let Some(text) = q.get("question").and_then(Value::as_str)
        && !text.trim().is_empty()
    {
        return text.to_owned();
    }
    if let Some(header) = q.get("header").and_then(Value::as_str)
        && !header.trim().is_empty()
    {
        return header.to_owned();
    }
    format!("question_{index}")
}

fn extract_answers_from_outcome(
    meta: &Value,
    outcome_meta: Option<&Value>,
) -> Option<Map<String, Value>> {
    let om = outcome_meta?.as_object()?;
    let questions = meta.get("questions")?.as_array()?;
    let (source, answers_obj) = if let Some(a) = om
        .get("lody")
        .and_then(Value::as_object)
        .and_then(|l| l.get("elicitation"))
        .and_then(Value::as_object)
        .filter(|e| e.get("version").and_then(Value::as_u64) == Some(1))
        .and_then(|e| e.get("answers"))
        .and_then(Value::as_object)
    {
        ("lody", a)
    } else if let Some(a) = om
        .get("codex")
        .and_then(Value::as_object)
        .and_then(|c| c.get("requestUserInput"))
        .and_then(Value::as_object)
        .and_then(|r| r.get("answers"))
        .and_then(Value::as_object)
    {
        ("codex", a)
    } else {
        let a = om
            .get("claudeCode")
            .and_then(Value::as_object)
            .and_then(|c| c.get("askUserQuestion"))
            .and_then(Value::as_object)
            .and_then(|r| r.get("answers"))
            .and_then(Value::as_object)?;
        ("claude", a)
    };

    let mut result = Map::new();
    for (idx, q) in questions.iter().enumerate() {
        if source == "lody"
            && let Some(field_id) = q.pointer("/note/fieldId").and_then(Value::as_str)
            && let Some(note) = answers_obj.get(field_id).and_then(Value::as_str)
            && !note.trim().is_empty()
        {
            result.insert(field_id.to_owned(), json!(note));
        }
        let key = question_answer_key(questions, idx, true);
        let lookup_key = if source == "claude" {
            question_answer_key(questions, idx, false)
        } else {
            key.clone()
        };
        let Some(raw) = answers_obj.get(&lookup_key) else {
            continue;
        };
        if source == "codex" {
            let Some(inner) = raw
                .as_object()
                .and_then(|o| o.get("answers"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            let vals: Vec<String> = inner
                .iter()
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect();
            if vals.is_empty() {
                continue;
            }
            if q.get("multiSelect").and_then(Value::as_bool) == Some(true) {
                result.insert(key, json!(vals));
            } else {
                result.insert(key, json!(vals[0]));
            }
        } else if let Some(s) = raw.as_str() {
            result.insert(key, json!(s));
        } else if let Some(arr) = raw.as_array() {
            let vals: Vec<String> = arr
                .iter()
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect();
            result.insert(key, json!(vals));
        }
    }
    (!result.is_empty()).then_some(result)
}

fn build_mapped_response(
    fields: &[ElicitationChoiceField],
    answers: &Map<String, Value>,
    include_other_option: bool,
) -> Value {
    let mut content = Map::new();
    for field in fields {
        let Some(answer) = answers.get(&field.key) else {
            return json!({ "action": "cancel" });
        };
        if field.choices.is_empty() {
            let Some(s) = answer.as_str().filter(|s| !s.trim().is_empty()) else {
                return json!({ "action": "cancel" });
            };
            content.insert(field.key.clone(), json!(s));
            continue;
        }
        let values: Vec<&str> = if let Some(s) = answer.as_str() {
            vec![s]
        } else if let Some(arr) = answer.as_array() {
            arr.iter().filter_map(Value::as_str).collect()
        } else {
            return json!({ "action": "cancel" });
        };
        let unique: BTreeSet<&str> = values.iter().copied().collect();
        if (!field.multi_select && values.len() != 1)
            || values.is_empty()
            || unique.len() != values.len()
        {
            return json!({ "action": "cancel" });
        }
        let mut selected = Vec::new();
        let mut custom: Option<&str> = None;
        for value in values {
            if value.trim().is_empty() {
                return json!({ "action": "cancel" });
            }
            if let Some((_, wire_val)) = field.choices.iter().find(|(lbl, _)| lbl == value) {
                selected.push(wire_val.as_str());
            } else {
                if custom.is_some() {
                    return json!({ "action": "cancel" });
                }
                custom = Some(value);
                if include_other_option {
                    selected.push("other");
                }
            }
        }
        if !selected.is_empty() {
            let val = if field.multi_select {
                json!(selected)
            } else {
                json!(selected[0])
            };
            content.insert(field.key.clone(), val);
        }
        if let Some(c) = custom {
            content.insert(format!("{}_other", field.key), json!(c));
        }
    }
    json!({ "action": "accept", "content": Value::Object(content) })
}

pub(crate) fn build_ask_user_question_elicitation_response(
    elicitation: &AskUserQuestionElicitation,
    outcome: &Value,
) -> Value {
    if outcome.get("outcome").and_then(Value::as_str) != Some("selected")
        || outcome.get("optionId").and_then(Value::as_str) == Some("cancel")
    {
        return json!({ "action": "cancel" });
    }
    let Some(answers) = extract_answers_from_outcome(&elicitation.meta, outcome.get("_meta"))
    else {
        return if elicitation.mapped_fields.is_some() {
            json!({ "action": "cancel" })
        } else {
            json!({ "action": "accept", "content": {} })
        };
    };
    if let Some((ref fields, include_other)) = elicitation.mapped_fields {
        return build_mapped_response(fields, &answers, include_other);
    }
    let Some(questions) = elicitation.meta.get("questions").and_then(Value::as_array) else {
        return json!({ "action": "accept", "content": {} });
    };
    let mut content = Map::new();
    for (idx, q) in questions.iter().enumerate() {
        if let Some(note_field_id) = q.pointer("/note/fieldId").and_then(Value::as_str)
            && let Some(note) = answers.get(note_field_id).and_then(Value::as_str)
        {
            content.insert(note_field_id.to_owned(), json!(note));
        }
        let Some(field_key) = elicitation.field_keys.get(idx) else {
            continue;
        };
        let key = question_answer_key(questions, idx, true);
        let Some(value) = answers.get(&key) else {
            continue;
        };
        let custom_key = elicitation
            .custom_field_keys
            .get(idx)
            .and_then(Option::as_deref);
        let is_custom = value.as_str().is_some_and(|s| {
            let opts = q.get("options").and_then(Value::as_array);
            opts.is_some_and(|o| !o.is_empty())
                && !opts.is_some_and(|o| {
                    o.iter()
                        .any(|opt| opt.get("label").and_then(Value::as_str) == Some(s))
                })
        });
        let target_key = if is_custom {
            custom_key.unwrap_or(field_key.as_str())
        } else {
            field_key.as_str()
        };
        content.insert(target_key.to_owned(), value.clone());
    }
    json!({ "action": "accept", "content": Value::Object(content) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_core_lody_form_and_maps_answers_notes_and_custom_back() {
        let params = json!({
            "mode": "form",
            "toolCallId": "tc-q1",
            "message": "Need input",
            "_meta": { "ai.lody/elicitation": { "version": 1, "autoResolveAfterSeconds": 120 } },
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "choice": {
                        "type": "string",
                        "title": "Mode",
                        "description": "Which mode?",
                        "oneOf": [
                            { "const": "Fast", "title": "Fast — Quick run" },
                            { "const": "Full", "title": "Full" }
                        ]
                    },
                    "choice_other": {
                        "type": "string",
                        "_meta": { "lody": { "elicitation": { "version": 1, "customAnswerFor": "choice" } } }
                    },
                    "choice_note": {
                        "type": "string",
                        "title": "Context",
                        "_meta": { "lody": { "elicitation": { "version": 1, "noteFor": "choice" } } }
                    }
                }
            }
        });
        let elic = parse_ask_user_question_elicitation(&params, ProviderId::Claude, &[])
            .expect("core form must parse");
        assert_eq!(elic.auto_resolution_ms, Some(120_000));
        let (tc_id, title, options, meta) = build_bridged_permission_fields(
            "req-1",
            &params,
            &elic,
            AcpProtocolVersion::V2,
            ProviderId::Claude,
            1_000_000,
        );
        assert_eq!(tc_id, "tc-q1");
        assert_eq!(title, "Which mode?");
        assert_eq!(options[0]["optionId"], "answer");
        assert_eq!(options[1]["optionId"], "cancel");
        assert_eq!(
            meta["ai.lody/elicitation"]["autoResolveAtEpochSeconds"],
            1120
        );

        // Custom answer + note route to customAnswerFor and noteFor schema keys.
        let reply = build_ask_user_question_elicitation_response(
            &elic,
            &json!({
                "outcome": "selected",
                "optionId": "answer",
                "_meta": {
                    "lody": {
                        "elicitation": {
                            "version": 1,
                            "answers": {
                                "choice": "Turbo",
                                "choice_note": "CI only"
                            }
                        }
                    }
                }
            }),
        );
        assert_eq!(
            reply,
            json!({
                "action": "accept",
                "content": { "choice_other": "Turbo", "choice_note": "CI only" }
            })
        );

        // Cancel maps to action: cancel.
        assert_eq!(
            build_ask_user_question_elicitation_response(&elic, &json!({ "outcome": "cancelled" })),
            json!({ "action": "cancel" })
        );
    }

    #[test]
    fn declines_url_and_non_question_forms() {
        assert!(
            parse_ask_user_question_elicitation(
                &json!({ "mode": "url", "url": "https://example.com" }),
                ProviderId::Claude,
                &[],
            )
            .is_none()
        );
        assert!(
            parse_ask_user_question_elicitation(
                &json!({
                    "mode": "form",
                    "requestedSchema": {
                        "type": "object",
                        "properties": { "name": { "type": "string" } }
                    }
                }),
                ProviderId::Claude,
                &[],
            )
            .is_none()
        );
    }
}
