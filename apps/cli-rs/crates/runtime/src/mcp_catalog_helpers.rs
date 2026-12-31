use crate::mcp_session_read_helpers::is_hex_id;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::NaiveDate;
use lody_app::{
    DEFAULT_MCP_CATALOG_LIMIT, McpCatalogOutcome, McpStructuredError, PortError, PortErrorKind,
    PortResult,
};
use lody_ports::encode_uri_component;
use lody_ports::format_iso_millis;
use lody_ports::is_sensitive_acp_config_id;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const MAX_QUOTA_WINDOWS: usize = 20;
const MIN_PREFIX_LENGTH: usize = 4;
const FULL_UUID_LENGTH: usize = 36;
const MAX_HINTS: usize = 5;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CatalogCursorV1 {
    pub(super) v: u8,
    pub(super) fingerprint: String,
    pub(super) after: String,
}

pub(super) fn ok_catalog_json(payload: Value) -> lody_app::AppResponse {
    lody_app::AppResponse::McpCatalog(McpCatalogOutcome::Json { payload })
}

pub(super) fn catalog_err(
    code: impl Into<String>,
    message: impl Into<String>,
    retryable: bool,
) -> lody_app::AppResponse {
    lody_app::AppResponse::McpCatalog(McpCatalogOutcome::Error {
        error: McpStructuredError::new(code, message, retryable),
    })
}

pub(super) fn matches_discovery_query(query: Option<&str>, fields: &[Option<&str>]) -> bool {
    let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let needle = q.to_ascii_lowercase();
    fields.iter().flatten().any(|val| {
        let trimmed = val.trim();
        !trimmed.is_empty() && trimmed.to_ascii_lowercase().contains(&needle)
    })
}

pub(super) fn compute_cursor_fingerprint(scope: &Value, filters: &Value) -> PortResult<String> {
    let encoded = serde_json::to_string(&json!([scope, filters]))
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))?;
    Ok(hex::encode(Sha256::digest(encoded.as_bytes())))
}

pub(super) fn decode_catalog_cursor(
    cursor: Option<&str>,
    fingerprint: &str,
) -> Result<Option<String>, McpStructuredError> {
    let Some(raw) = cursor else {
        return Ok(None);
    };
    let invalid = || {
        McpStructuredError::new(
            "CURSOR_INVALID",
            "CURSOR_INVALID: cursor is malformed or belongs to different filters or scope.",
            false,
        )
    };
    if raw.trim().is_empty() {
        return Err(invalid());
    }
    let bytes = URL_SAFE_NO_PAD.decode(raw).map_err(|_| invalid())?;
    let parsed: CatalogCursorV1 = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if parsed.v != 1 || parsed.fingerprint != fingerprint {
        return Err(invalid());
    }
    Ok(Some(parsed.after))
}

pub(super) fn encode_catalog_cursor(fingerprint: &str, after: &str) -> PortResult<String> {
    let cursor = CatalogCursorV1 {
        v: 1,
        fingerprint: fingerprint.to_string(),
        after: after.to_string(),
    };
    let bytes = serde_json::to_vec(&cursor)
        .map_err(|err| PortError::from_source(PortErrorKind::Internal, err.to_string(), err))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub(super) struct DiscoveryPageResult<T> {
    pub(super) items: Vec<T>,
    pub(super) has_more: bool,
    pub(super) next_cursor: Option<String>,
}

pub(super) fn discovery_page<T, F>(
    rows: Vec<T>,
    limit: Option<usize>,
    cursor: Option<&str>,
    scope: &Value,
    filters: &Value,
    key_fn: F,
) -> PortResult<Result<DiscoveryPageResult<T>, McpStructuredError>>
where
    F: Fn(&T) -> String,
{
    let fingerprint = compute_cursor_fingerprint(scope, filters)?;
    let after = match decode_catalog_cursor(cursor, &fingerprint) {
        Ok(after) => after,
        Err(err) => return Ok(Err(err)),
    };
    let mut keyed: Vec<(String, T)> = rows.into_iter().map(|row| (key_fn(&row), row)).collect();
    keyed.sort_by(|a, b| a.0.cmp(&b.0));
    if let Some(after_key) = after {
        keyed.retain(|(k, _)| k > &after_key);
    }
    let page_limit = limit.unwrap_or(DEFAULT_MCP_CATALOG_LIMIT);
    let has_more = keyed.len() > page_limit;
    let mut page_items: Vec<(String, T)> = keyed.into_iter().take(page_limit).collect();
    let next_cursor = if has_more && let Some((last_key, _)) = page_items.last() {
        Some(encode_catalog_cursor(&fingerprint, last_key)?)
    } else {
        None
    };
    let items = page_items.drain(..).map(|(_, row)| row).collect();
    Ok(Ok(DiscoveryPageResult {
        items,
        has_more,
        next_cursor,
    }))
}

pub(super) fn row_sort_key(kind_or_resource: &str, machine_id: Option<&str>, id: &str) -> String {
    serde_json::to_string(&(kind_or_resource, machine_id.unwrap_or(""), id))
        .unwrap_or_else(|_| format!("{kind_or_resource}\0{}\0{id}", machine_id.unwrap_or("")))
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = char::from(*bytes.get(i + 1)?).to_digit(16)?;
            let lo = char::from(*bytes.get(i + 2)?).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Parses `today-<encodeURIComponent(userId)>-<YYYY-MM-DD>` strictly.
pub(super) fn parse_today_doc_id(doc_id: &str) -> Option<(String, String)> {
    let rest = doc_id.strip_prefix("today-")?;
    if rest.len() < 12 {
        return None;
    }
    let split_idx = rest.len() - 10;
    if rest.as_bytes().get(split_idx - 1) != Some(&b'-') {
        return None;
    }
    let date_str = &rest[split_idx..];
    if NaiveDate::parse_from_str(date_str, "%Y-%m-%d").is_err() {
        return None;
    }
    let encoded_user = &rest[..split_idx - 1];
    let user_id = percent_decode_utf8(encoded_user)?;
    if user_id.is_empty() || encode_uri_component(&user_id) != encoded_user {
        return None;
    }
    Some((user_id, date_str.to_string()))
}

#[derive(Debug, Clone)]
pub(super) struct HintCandidate {
    pub(super) id: String,
    pub(super) name: Option<String>,
    pub(super) slug: Option<String>,
    pub(super) alias: Option<String>,
}

fn hint_to_json(cand: &HintCandidate) -> Value {
    let mut map = Map::new();
    map.insert("id".to_string(), json!(cand.id));
    if cand.id.len() > 12 {
        map.insert("shortId".to_string(), json!(&cand.id[..8]));
    }
    if let Some(ref name) = cand.name {
        map.insert("name".to_string(), json!(name));
    }
    if let Some(ref slug) = cand.slug {
        map.insert("slug".to_string(), json!(slug));
    }
    if let Some(ref alias) = cand.alias {
        map.insert("alias".to_string(), json!(alias));
    }
    Value::Object(map)
}

fn strip_at(raw: &str) -> &str {
    raw.trim().trim_start_matches('@')
}

fn edit_distance(a: &str, b: &str, max_dist: usize) -> Option<usize> {
    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();
    if a_chars.len().abs_diff(b_chars.len()) > max_dist {
        return None;
    }
    let mut prev: Vec<usize> = (0..=b_chars.len()).collect();
    for (i, &ac) in a_chars.iter().enumerate() {
        let mut curr = vec![i + 1];
        let mut row_min = i + 1;
        for (j, &bc) in b_chars.iter().enumerate() {
            let cost = usize::from(ac != bc);
            let v = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
            curr.push(v);
            row_min = row_min.min(v);
        }
        if row_min > max_dist {
            return None;
        }
        prev = curr;
    }
    let dist = prev[b_chars.len()];
    (dist <= max_dist).then_some(dist)
}

/// TS `normalizeAgentRoleMentionSlug`: one shared implementation so catalog selectors and
/// Role proposals agree on slugs.
pub(super) fn normalize_role_slug(raw: &str) -> String {
    lody_app::normalize_agent_role_mention_slug(raw)
}

fn same_label(field: Option<&str>, tok: &str, lt: &str, st: &str) -> bool {
    let Some(f) = field.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    f == tok
        || f.to_ascii_lowercase() == lt
        || (!st.is_empty() && normalize_role_slug(f).to_ascii_lowercase() == st)
}

fn score_candidate(query: &str, cand: &HintCandidate) -> Option<u32> {
    let tok = strip_at(query);
    if tok.is_empty() {
        return None;
    }
    let lq = tok.to_ascii_lowercase();
    let sq = normalize_role_slug(tok).to_ascii_lowercase();
    let mut best: Option<u32> = None;
    let mut hit = |score: u32| {
        best = Some(best.map_or(score, |cur| cur.min(score)));
    };

    let short_id = (cand.id.len() >= 8).then(|| cand.id[..8].to_string());
    let slug_stripped = cand.slug.as_deref().map(strip_at);
    let fields = [
        Some(cand.id.as_str()),
        short_id.as_deref(),
        slug_stripped,
        cand.alias.as_deref(),
        cand.name.as_deref(),
    ];
    for field in fields.into_iter().flatten() {
        let lf = field.to_ascii_lowercase();
        if same_label(Some(field), tok, &lq, &sq) {
            hit(0);
        } else if lf.starts_with(&lq) || (lq.len() >= MIN_PREFIX_LENGTH && lq.starts_with(&lf)) {
            hit(5);
        } else {
            if lq.chars().count() >= 3 && lf.contains(&lq) {
                hit(15);
            }
            let min_len = lq.chars().count().min(lf.chars().count());
            let max_d = 4.min(2.max(min_len / 4));
            if let Some(d) = edit_distance(&lq, &lf, max_d) {
                hit(10 + (d as u32) * 10);
            }
        }
    }
    if is_hex_id(tok) && is_hex_id(&cand.id) {
        let cq: String = lq.chars().filter(|c| *c != '-').collect();
        let ct: String = cand
            .id
            .to_ascii_lowercase()
            .chars()
            .filter(|c| *c != '-')
            .collect();
        let target = if cq.len() < ct.len() && cq.len() >= 6 {
            &ct[..cq.len()]
        } else {
            ct.as_str()
        };
        let max_d = 4.min(2.max((cq.len() * 15) / 100));
        if let Some(d) = edit_distance(&cq, target, max_d) {
            hit(5 + (d as u32) * 10);
        }
    }
    best
}

pub(super) fn format_did_you_mean_suffix(query: &str, candidates: &[HintCandidate]) -> String {
    if candidates.is_empty() {
        return String::new();
    }
    let mut scored: Vec<(u32, &HintCandidate)> = candidates
        .iter()
        .filter_map(|c| score_candidate(query, c).map(|s| (s, c)))
        .collect();
    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.id.cmp(&b.1.id)));
    let picked: Vec<Value> = if !scored.is_empty() {
        scored
            .into_iter()
            .take(MAX_HINTS)
            .map(|(_, c)| hint_to_json(c))
            .collect()
    } else if candidates.len() <= MAX_HINTS {
        candidates.iter().map(hint_to_json).collect()
    } else {
        Vec::new()
    };
    if picked.is_empty() {
        String::new()
    } else {
        format!(
            " Did you mean: {}",
            serde_json::to_string(&picked).unwrap_or_else(|_| "[]".to_string())
        )
    }
}

pub(super) fn prefix_matches_indices<'a, F>(len: usize, id_fn: F, selector: &str) -> Vec<usize>
where
    F: Fn(usize) -> &'a str,
{
    if selector.len() < MIN_PREFIX_LENGTH
        || selector.len() >= FULL_UUID_LENGTH
        || !selector
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Vec::new();
    }
    let exact: Vec<usize> = (0..len)
        .filter(|&idx| id_fn(idx).starts_with(selector))
        .collect();
    if !exact.is_empty() {
        return exact;
    }
    if is_hex_id(selector) {
        let lower = selector.to_ascii_lowercase();
        return (0..len)
            .filter(|&idx| id_fn(idx).to_ascii_lowercase().starts_with(&lower))
            .collect();
    }
    Vec::new()
}

pub(super) fn resolve_named_or_prefixed_index<'a, FId, FName>(
    selector: &str,
    len: usize,
    id_fn: FId,
    name_fn: FName,
    ambiguous_code: &str,
    label: &str,
) -> Result<Option<usize>, McpStructuredError>
where
    FId: Fn(usize) -> &'a str,
    FName: Fn(usize) -> &'a str,
{
    let sel = selector.trim();
    if sel.is_empty() {
        return Ok(None);
    }
    if let Some(idx) = (0..len).find(|&idx| id_fn(idx) == sel) {
        return Ok(Some(idx));
    }
    let exact_name: Vec<usize> = (0..len).filter(|&idx| name_fn(idx).trim() == sel).collect();
    let name_hits = if !exact_name.is_empty() {
        exact_name
    } else {
        let lower = sel.to_ascii_lowercase();
        (0..len)
            .filter(|&idx| name_fn(idx).trim().to_ascii_lowercase() == lower)
            .collect()
    };
    for group in [name_hits, prefix_matches_indices(len, &id_fn, sel)] {
        if group.is_empty() {
            continue;
        }
        if group.len() == 1 {
            return Ok(Some(group[0]));
        }
        let cands: Vec<Value> = group
            .iter()
            .take(MAX_HINTS)
            .map(|&idx| {
                hint_to_json(&HintCandidate {
                    id: id_fn(idx).to_string(),
                    name: Some(name_fn(idx).to_string()),
                    slug: None,
                    alias: None,
                })
            })
            .collect();
        return Err(McpStructuredError::new(
            ambiguous_code,
            format!(
                "{label} selector {sel} matches multiple items: {}",
                serde_json::to_string(&cands).unwrap_or_else(|_| "[]".to_string())
            ),
            false,
        ));
    }
    Ok(None)
}

fn runtime_override_source_version_suffix(runtime_overrides: Option<&Value>) -> Option<String> {
    let overrides = runtime_overrides.and_then(Value::as_object)?;
    if overrides.is_empty() {
        return None;
    }
    let mut keys: Vec<&String> = overrides.keys().collect();
    keys.sort();
    let mut map = Map::new();
    for k in keys {
        map.insert(k.clone(), overrides[k].clone());
    }
    let serialized = serde_json::to_string(&Value::Object(map)).ok()?;
    let digest = hex::encode(Sha256::digest(serialized.as_bytes()));
    Some(format!("+override:{}", &digest[..12]))
}

pub(super) fn readable_acp_capability_for_config<'a>(
    entry: Option<&'a Value>,
    cli_type: &str,
    agent_type: &str,
    runtime_overrides: Option<&Value>,
) -> Option<&'a Value> {
    let cap = entry?;
    let obj = cap.as_object()?;
    if obj.get("cliType").and_then(Value::as_str) != Some(cli_type)
        || obj.get("agentType").and_then(Value::as_str) != Some(agent_type)
    {
        return None;
    }
    let source_version = obj.get("sourceVersion").and_then(Value::as_str);
    if let Some(suffix) = runtime_override_source_version_suffix(runtime_overrides) {
        if source_version.is_some_and(|sv| sv.ends_with(&suffix)) {
            return Some(cap);
        }
        return None;
    }
    if cli_type == "builtin"
        && agent_type == "pi"
        && source_version.is_some_and(|sv| sv.contains("+override:"))
    {
        return None;
    }
    Some(cap)
}

fn summarize_run_config_capabilities(capability: Option<&Value>) -> Value {
    let Some(cap) = capability.and_then(Value::as_object) else {
        return json!({
            "modes": [],
            "configOptions": [],
            "models": [],
        });
    };

    let mut modes_by_id: BTreeMap<String, Value> = BTreeMap::new();
    let mut modes_order: Vec<String> = Vec::new();
    if let Some(modes) = cap.get("modes").and_then(Value::as_array) {
        for mode in modes {
            let Some(m) = mode.as_object() else {
                continue;
            };
            let Some(id) = m.get("id").and_then(Value::as_str) else {
                continue;
            };
            let Some(name) = m.get("name").and_then(Value::as_str) else {
                continue;
            };
            let mut row = Map::new();
            row.insert("id".to_string(), json!(id));
            row.insert("name".to_string(), json!(name));
            if let Some(desc) = m
                .get("description")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                row.insert("description".to_string(), json!(desc));
            }
            if !modes_by_id.contains_key(id) {
                modes_order.push(id.to_string());
            }
            modes_by_id.insert(id.to_string(), Value::Object(row));
        }
    }

    let mut config_options = Vec::new();
    let mut model_option_choices: Option<Vec<Value>> = None;
    if let Some(options) = cap.get("configOptions").and_then(Value::as_array) {
        for option in options {
            let Some(opt) = option.as_object() else {
                continue;
            };
            let Some(id) = opt.get("id").and_then(Value::as_str) else {
                continue;
            };
            if is_sensitive_acp_config_id(id) {
                continue;
            }
            let Some(name) = opt.get("name").and_then(Value::as_str) else {
                continue;
            };
            let Some(opt_type) = opt.get("type").and_then(Value::as_str) else {
                continue;
            };
            let category = opt.get("category").and_then(Value::as_str);
            let mut choices_out = Vec::new();
            if let Some(choices) = opt.get("options").and_then(Value::as_array) {
                for choice in choices {
                    let Some(c) = choice.as_object() else {
                        continue;
                    };
                    let Some(val) = c.get("value") else {
                        continue;
                    };
                    let Some(cname) = c.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    let mut crow = Map::new();
                    crow.insert("value".to_string(), val.clone());
                    crow.insert("name".to_string(), json!(cname));
                    if let Some(desc) = c
                        .get("description")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        crow.insert("description".to_string(), json!(desc));
                    }
                    choices_out.push(Value::Object(crow));

                    if category == Some("mode")
                        && opt_type == "select"
                        && let Some(val_str) = val.as_str()
                    {
                        let mut mrow = Map::new();
                        mrow.insert("id".to_string(), json!(val_str));
                        mrow.insert("name".to_string(), json!(cname));
                        if let Some(desc) = c
                            .get("description")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            mrow.insert("description".to_string(), json!(desc));
                        }
                        if !modes_by_id.contains_key(val_str) {
                            modes_order.push(val_str.to_string());
                        }
                        modes_by_id.insert(val_str.to_string(), Value::Object(mrow));
                    }
                }
            }
            if category == Some("model") && opt_type == "select" && model_option_choices.is_none() {
                model_option_choices = Some(choices_out.clone());
            }
            let mut orow = Map::new();
            orow.insert("id".to_string(), json!(id));
            orow.insert("name".to_string(), json!(name));
            if let Some(desc) = opt
                .get("description")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                orow.insert("description".to_string(), json!(desc));
            }
            if let Some(cat) = category.filter(|s| !s.is_empty()) {
                orow.insert("category".to_string(), json!(cat));
            }
            orow.insert("type".to_string(), json!(opt_type));
            orow.insert("options".to_string(), Value::Array(choices_out));
            config_options.push(Value::Object(orow));
        }
    }

    let modes: Vec<Value> = modes_order
        .into_iter()
        .filter_map(|id| modes_by_id.remove(&id))
        .collect();

    let models: Vec<Value> = if let Some(choices) = model_option_choices {
        choices
            .into_iter()
            .filter_map(|c| {
                let obj = c.as_object()?;
                let id = obj.get("value")?.as_str()?;
                let name = obj.get("name")?.as_str()?;
                let mut mrow = Map::new();
                mrow.insert("id".to_string(), json!(id));
                mrow.insert("name".to_string(), json!(name));
                if let Some(desc) = obj.get("description") {
                    mrow.insert("description".to_string(), desc.clone());
                }
                Some(Value::Object(mrow))
            })
            .collect()
    } else {
        cap.get("models")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|model| {
                let m = model.as_object()?;
                let id = m.get("modelId").and_then(Value::as_str)?;
                let name = m.get("name").and_then(Value::as_str)?;
                let mut mrow = Map::new();
                mrow.insert("id".to_string(), json!(id));
                mrow.insert("name".to_string(), json!(name));
                if let Some(desc) = m
                    .get("description")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    mrow.insert("description".to_string(), json!(desc));
                }
                if let Some(efforts) = m
                    .get("reasoningEffortValues")
                    .or_else(|| m.get("supportedReasoningEfforts"))
                    .filter(|v| v.is_array())
                {
                    mrow.insert("reasoningEffortValues".to_string(), efforts.clone());
                }
                Some(Value::Object(mrow))
            })
            .collect()
    };

    json!({
        "modes": modes,
        "configOptions": config_options,
        "models": models,
    })
}

pub(super) struct DiscoveryAgentSummaryInput<'a> {
    pub(super) id: &'a str,
    pub(super) name: &'a str,
    pub(super) machine_id: &'a str,
    pub(super) description: Option<&'a str>,
    pub(super) cli_type: &'a str,
    pub(super) agent_type: &'a str,
    pub(super) capability: Option<&'a Value>,
    pub(super) availability: Value,
}

pub(super) fn summarize_discovery_agent(input: DiscoveryAgentSummaryInput<'_>) -> Value {
    let mut row = Map::new();
    row.insert("id".to_string(), json!(input.id));
    row.insert("name".to_string(), json!(input.name));
    row.insert("machineId".to_string(), json!(input.machine_id));
    if let Some(desc) = input.description.map(str::trim).filter(|s| !s.is_empty()) {
        row.insert("description".to_string(), json!(desc));
    }
    row.insert("cliType".to_string(), json!(input.cli_type));
    row.insert("agentType".to_string(), json!(input.agent_type));
    row.insert(
        "runConfig".to_string(),
        summarize_run_config_capabilities(input.capability),
    );
    row.insert("availability".to_string(), input.availability);
    row.insert(
        "capabilityStatus".to_string(),
        json!(if input.capability.is_some() {
            "reported"
        } else {
            "unknown"
        }),
    );
    Value::Object(row)
}

#[derive(Debug, Clone)]
pub(super) struct ParsedRateLimitEntry {
    pub(super) agent_config_id: Option<String>,
    pub(super) value: Value,
}

pub(super) fn agent_config_quota_reset_at(
    rate_limits: &[ParsedRateLimitEntry],
    agent_config_id: &str,
    now_ms: i64,
) -> Option<String> {
    let mut latest: Option<i64> = None;
    for entry in rate_limits {
        if entry.agent_config_id.as_deref() != Some(agent_config_id) {
            continue;
        }
        let Some(obj) = entry.value.as_object() else {
            continue;
        };
        if obj
            .get("scope")
            .and_then(|s| s.get("providerId"))
            .and_then(Value::as_str)
            .is_none()
        {
            continue;
        }
        let Some(windows) = obj.get("windows").and_then(Value::as_array) else {
            continue;
        };
        for win in windows {
            let Some(used) = win.get("usedPercent").and_then(Value::as_f64) else {
                continue;
            };
            if !used.is_finite() || used < 100.0 {
                continue;
            }
            let Some(reset_sec) = win.get("resetsAtEpochSeconds").and_then(Value::as_f64) else {
                continue;
            };
            if !reset_sec.is_finite() {
                continue;
            }
            let reset_ms = (reset_sec * 1000.0) as i64;
            if reset_ms > now_ms {
                latest = Some(latest.map_or(reset_ms, |cur| cur.max(reset_ms)));
            }
        }
    }
    latest.map(format_iso_millis)
}

pub(super) fn summarize_machine_quota(
    rate_limits: &[ParsedRateLimitEntry],
    now_ms: i64,
) -> Vec<Value> {
    let mut windows_out: Vec<(f64, Value)> = Vec::new();
    for entry in rate_limits {
        let Some(obj) = entry.value.as_object() else {
            continue;
        };
        let Some(scope) = obj.get("scope").and_then(Value::as_object) else {
            continue;
        };
        let Some(provider_id) = scope.get("providerId").and_then(Value::as_str) else {
            continue;
        };
        let model_id = scope.get("modelId").and_then(Value::as_str);
        let limit_name = obj.get("limitName").and_then(Value::as_str);
        let Some(windows) = obj.get("windows").and_then(Value::as_array) else {
            continue;
        };
        for win in windows {
            let Some(used) = win.get("usedPercent").and_then(Value::as_f64) else {
                continue;
            };
            if !used.is_finite() {
                continue;
            }
            let reset_ms_opt = win
                .get("resetsAtEpochSeconds")
                .and_then(Value::as_f64)
                .filter(|s| s.is_finite())
                .map(|s| (s * 1000.0) as i64);
            if let Some(reset_ms) = reset_ms_opt
                && reset_ms <= now_ms
            {
                continue;
            }
            let exhausted = used >= 100.0;
            let mut item = Map::new();
            item.insert("provider".to_string(), json!(provider_id));
            if let Some(m) = model_id {
                item.insert("model".to_string(), json!(m));
            }
            if let Some(ref cid) = entry.agent_config_id {
                item.insert("agentConfigId".to_string(), json!(cid));
            }
            if let Some(lname) = limit_name {
                item.insert("limit".to_string(), json!(lname));
            }
            if let Some(label) = win.get("label").and_then(Value::as_str) {
                item.insert("label".to_string(), json!(label));
            }
            item.insert("usedPercent".to_string(), json!(used));
            item.insert("exhausted".to_string(), json!(exhausted));
            if let Some(reset_ms) = reset_ms_opt {
                let iso = format_iso_millis(reset_ms);
                item.insert("resetsAt".to_string(), json!(iso));
                if exhausted {
                    item.insert("unavailableUntil".to_string(), json!(iso));
                }
            }
            windows_out.push((used, Value::Object(item)));
        }
    }
    windows_out.sort_by(|a, b| b.0.total_cmp(&a.0));
    windows_out
        .into_iter()
        .take(MAX_QUOTA_WINDOWS)
        .map(|(_, val)| val)
        .collect()
}

#[derive(Debug, Clone)]
pub(super) struct ParsedRoleTarget {
    pub(super) machine_id: String,
    pub(super) agent_config_id: String,
    pub(super) run_config: Value,
    pub(super) alias: Option<String>,
}

#[derive(Debug, Clone)]
pub(super) struct ParsedAgentRole {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) emoji: String,
    pub(super) description: String,
    pub(super) visibility: String,
    pub(super) owner_user_id: String,
    pub(super) revision: u64,
    pub(super) prompt_prefix: Option<String>,
    pub(super) targets: Vec<ParsedRoleTarget>,
}

pub(super) fn sanitize_role_run_config(raw: Option<&Value>) -> Value {
    let Some(obj) = raw.and_then(Value::as_object) else {
        return json!({});
    };
    let mut out = Map::new();
    if let Some(mem) = obj.get("memory").filter(|v| v.is_object()) {
        out.insert("memory".to_string(), mem.clone());
    }
    if let Some(mode_id) = obj
        .get("modeId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        out.insert("modeId".to_string(), json!(mode_id));
    }
    if let Some(model_id) = obj
        .get("modelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        out.insert("modelId".to_string(), json!(model_id));
    }
    if let Some(vals) = obj.get("configOptionValues").and_then(Value::as_object) {
        let mut clean = Map::new();
        for (k, v) in vals {
            if !is_sensitive_acp_config_id(k) && (v.is_string() || v.is_boolean()) {
                clean.insert(k.clone(), v.clone());
            }
        }
        if !clean.is_empty() {
            out.insert("configOptionValues".to_string(), Value::Object(clean));
        }
    }
    Value::Object(out)
}

pub(super) fn parse_agent_role(fallback_id: &str, raw: &Value) -> Option<ParsedAgentRole> {
    let obj = raw.as_object()?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_id)
        .to_string();
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let visibility = obj
        .get("visibility")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| matches!(*v, "workspace" | "private"))?
        .to_string();
    let owner_user_id = obj
        .get("ownerUserId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let machine_id = obj
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let agent_config_id = obj
        .get("agentConfigId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let description = obj
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let revision = obj.get("revision").and_then(Value::as_u64).unwrap_or(1);
    let emoji = obj
        .get("emoji")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("🪼")
        .to_string();
    let prompt_prefix = obj
        .get("promptPrefix")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);

    let mut targets = Vec::new();
    let mut seen_machines = BTreeSet::new();
    seen_machines.insert(machine_id.clone());
    targets.push(ParsedRoleTarget {
        machine_id,
        agent_config_id,
        run_config: sanitize_role_run_config(obj.get("runConfig")),
        alias: obj
            .get("alias")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
    });

    if let Some(extra) = obj.get("additionalTargets").and_then(Value::as_array) {
        for item in extra {
            let Some(t) = item.as_object() else {
                continue;
            };
            let Some(mid) = t
                .get("machineId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if !seen_machines.insert(mid.to_string()) {
                continue;
            }
            let Some(cid) = t
                .get("agentConfigId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            targets.push(ParsedRoleTarget {
                machine_id: mid.to_string(),
                agent_config_id: cid.to_string(),
                run_config: sanitize_role_run_config(t.get("runConfig")),
                alias: t
                    .get("alias")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned),
            });
        }
    }

    Some(ParsedAgentRole {
        id,
        name,
        emoji,
        description,
        visibility,
        owner_user_id,
        revision,
        prompt_prefix,
        targets,
    })
}

pub(super) fn can_read_agent_role(role: &ParsedAgentRole, user_id: &str) -> bool {
    role.visibility == "workspace"
        || (role.visibility == "private" && role.owner_user_id == user_id)
}

pub(super) fn find_agent_role_run_config_issue(
    run_config: &Value,
    capability: &Value,
) -> Option<&'static str> {
    let rc = run_config.as_object()?;
    if let Some(mode_id) = rc.get("modeId").and_then(Value::as_str) {
        let cap_opts = capability.get("configOptions").and_then(Value::as_array);
        let mode_opt = cap_opts.and_then(|arr| {
            arr.iter()
                .find(|o| o.get("category").and_then(Value::as_str) == Some("mode"))
        });
        let (lists_modes, mode_ok) = if let Some(opt) = mode_opt {
            let choices = opt.get("options").and_then(Value::as_array);
            (
                choices.is_some_and(|c| !c.is_empty()),
                choices.is_some_and(|c| {
                    c.iter()
                        .any(|item| item.get("value").and_then(Value::as_str) == Some(mode_id))
                }),
            )
        } else {
            let modes = capability.get("modes").and_then(Value::as_array);
            (
                modes.is_some_and(|m| !m.is_empty()),
                modes.is_some_and(|m| {
                    m.iter()
                        .any(|item| item.get("id").and_then(Value::as_str) == Some(mode_id))
                }),
            )
        };
        if lists_modes && !mode_ok {
            return Some("mode_unavailable");
        }
    }
    if let Some(vals) = rc.get("configOptionValues").and_then(Value::as_object)
        && let Some(cap_opts) = capability.get("configOptions").and_then(Value::as_array)
    {
        for opt in cap_opts {
            if opt.get("category").and_then(Value::as_str) != Some("_permission") {
                continue;
            }
            let Some(opt_id) = opt.get("id").and_then(Value::as_str) else {
                continue;
            };
            let Some(val) = vals.get(opt_id) else {
                continue;
            };
            let Some(choices) = opt
                .get("options")
                .and_then(Value::as_array)
                .filter(|c| !c.is_empty())
            else {
                continue;
            };
            if !choices.iter().any(|c| c.get("value") == Some(val)) {
                return Some("mode_unavailable");
            }
        }
    }
    None
}

pub(super) fn parse_role_bracket_mention(raw: &str) -> Option<(String, Option<String>)> {
    let trimmed = raw.trim();
    let inner = trimmed
        .strip_prefix("[Agent Role:")?
        .strip_suffix(']')?
        .trim();
    let open = inner.rfind('(')?;
    let close = inner.rfind(')')?;
    if close <= open {
        return None;
    }
    let body = &inner[open + 1..close];
    let mut role_id = None;
    let mut machine_id = None;
    for part in body.split(',') {
        let p = part.trim();
        if let Some(val) = p.strip_prefix("agentRoleId:") {
            let v = val.trim();
            if !v.is_empty() {
                role_id = Some(v.to_string());
            }
        } else if let Some(val) = p.strip_prefix("agentRoleMachineId:") {
            let v = val.trim();
            if !v.is_empty() {
                machine_id = Some(v.to_string());
            }
        }
    }
    role_id.map(|rid| (rid, machine_id))
}

pub(super) fn resolve_agent_role_selector(
    selector: &str,
    readable_roles: &[ParsedAgentRole],
    machine_names: &BTreeMap<String, String>,
    authorized_machines: &BTreeSet<String>,
) -> Result<(String, Option<String>), McpStructuredError> {
    let trimmed = selector.trim();
    let (norm_role, inline_machine) = if let Some((rid, mid)) = parse_role_bracket_mention(trimmed)
    {
        (rid, mid)
    } else if let Some(at_idx) = trimmed.find('@')
        && at_idx > 0
        && !trimmed[at_idx + 1..].trim().is_empty()
    {
        (
            trimmed[..at_idx].trim().to_string(),
            Some(trimmed[at_idx + 1..].trim().to_string()),
        )
    } else {
        (trimmed.to_string(), None)
    };

    let role_hint = |r: &ParsedAgentRole| HintCandidate {
        id: r.id.clone(),
        name: Some(r.name.clone()),
        slug: Some(format!("@{}", normalize_role_slug(&r.name))),
        alias: None,
    };

    let mut matched_idx = readable_roles.iter().position(|r| r.id == norm_role);
    let mut implied_machine: Option<String> = None;

    if matched_idx.is_none() {
        let tok = strip_at(&norm_role);
        let lt = tok.to_ascii_lowercase();
        let st = normalize_role_slug(tok).to_ascii_lowercase();

        let mut target_hits: Vec<(usize, String)> = Vec::new();
        for (idx, role) in readable_roles.iter().enumerate() {
            let multi = role.targets.len() > 1;
            for target in &role.targets {
                if !authorized_machines.contains(&target.machine_id) {
                    continue;
                }
                let mname = machine_names
                    .get(&target.machine_id)
                    .map(String::as_str)
                    .unwrap_or(&target.machine_id);
                let target_slug = if multi {
                    let base = target
                        .alias
                        .as_deref()
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("{} {mname}", role.name));
                    let s = normalize_role_slug(&base);
                    if s.is_empty() {
                        normalize_role_slug(&role.name)
                    } else {
                        s
                    }
                } else {
                    normalize_role_slug(&role.name)
                };
                if same_label(target.alias.as_deref(), tok, &lt, &st)
                    || (multi && same_label(Some(&target_slug), tok, &lt, &st))
                {
                    target_hits.push((idx, target.machine_id.clone()));
                }
            }
        }

        let name_hits: Vec<usize> = readable_roles
            .iter()
            .enumerate()
            .filter(|(_, r)| {
                let slug = normalize_role_slug(&r.name);
                same_label(Some(&r.name), tok, &lt, &st) || same_label(Some(&slug), tok, &lt, &st)
            })
            .map(|(idx, _)| idx)
            .collect();

        let mut distinct_ids = BTreeSet::new();
        for &idx in &name_hits {
            distinct_ids.insert(&readable_roles[idx].id);
        }
        for &(idx, _) in &target_hits {
            distinct_ids.insert(&readable_roles[idx].id);
        }
        if distinct_ids.len() > 1 || name_hits.len() > 1 || target_hits.len() > 1 {
            let mut ambig_indices = Vec::new();
            let mut seen = BTreeSet::new();
            for idx in name_hits
                .iter()
                .copied()
                .chain(target_hits.iter().map(|(i, _)| *i))
            {
                if seen.insert(idx) {
                    ambig_indices.push(idx);
                }
            }
            let cands: Vec<Value> = ambig_indices
                .into_iter()
                .take(MAX_HINTS)
                .map(|idx| hint_to_json(&role_hint(&readable_roles[idx])))
                .collect();
            return Err(McpStructuredError::new(
                "AGENT_ROLE_AMBIGUOUS",
                format!(
                    "Agent Role selector {selector} matches multiple Roles: {}",
                    serde_json::to_string(&cands).unwrap_or_else(|_| "[]".to_string())
                ),
                false,
            ));
        }
        if target_hits.len() == 1 && (name_hits.is_empty() || name_hits[0] == target_hits[0].0) {
            matched_idx = Some(target_hits[0].0);
            implied_machine = Some(target_hits[0].1.clone());
        } else if name_hits.len() == 1 {
            matched_idx = Some(name_hits[0]);
        } else {
            let pre =
                prefix_matches_indices(readable_roles.len(), |i| &readable_roles[i].id, &norm_role);
            if pre.len() == 1 {
                matched_idx = Some(pre[0]);
            } else if pre.len() > 1 {
                let cands: Vec<Value> = pre
                    .into_iter()
                    .take(MAX_HINTS)
                    .map(|idx| hint_to_json(&role_hint(&readable_roles[idx])))
                    .collect();
                return Err(McpStructuredError::new(
                    "AGENT_ROLE_AMBIGUOUS",
                    format!(
                        "Agent Role id prefix {norm_role} matches multiple Roles: {}",
                        serde_json::to_string(&cands).unwrap_or_else(|_| "[]".to_string())
                    ),
                    false,
                ));
            }
        }
    }

    let Some(idx) = matched_idx else {
        let hints: Vec<HintCandidate> = readable_roles.iter().map(role_hint).collect();
        let suffix = format_did_you_mean_suffix(&norm_role, &hints);
        return Err(McpStructuredError::new(
            "RESOURCE_NOT_FOUND",
            format!("RESOURCE_NOT_FOUND: resource does not exist or is not readable.{suffix}"),
            false,
        ));
    };

    let role = &readable_roles[idx];
    let preferred_machine = match (inline_machine, implied_machine) {
        (Some(inline), implied) => {
            let resolved_inline = role
                .targets
                .iter()
                .find(|t| t.machine_id == inline)
                .or_else(|| {
                    let tok = strip_at(&inline);
                    let lt = tok.to_ascii_lowercase();
                    let matches: Vec<&ParsedRoleTarget> = role
                        .targets
                        .iter()
                        .filter(|t| {
                            authorized_machines.contains(&t.machine_id)
                                && (same_label(t.alias.as_deref(), tok, &lt, "")
                                    || same_label(
                                        machine_names.get(&t.machine_id).map(String::as_str),
                                        tok,
                                        &lt,
                                        "",
                                    ))
                        })
                        .collect();
                    (matches.len() == 1).then_some(matches[0])
                })
                .map(|t| t.machine_id.clone());
            match (resolved_inline, implied) {
                (Some(r), Some(imp)) if r != imp => {
                    return Err(McpStructuredError::new(
                        "RESOURCE_NOT_FOUND",
                        "RESOURCE_NOT_FOUND: resource does not exist or is not readable.",
                        false,
                    ));
                }
                (Some(r), _) => Some(r),
                (None, _) => {
                    return Err(McpStructuredError::new(
                        "RESOURCE_NOT_FOUND",
                        "RESOURCE_NOT_FOUND: resource does not exist or is not readable.",
                        false,
                    ));
                }
            }
        }
        (None, implied) => implied,
    };

    Ok((role.id.clone(), preferred_machine))
}

#[cfg(test)]
mod run_config_issue_tests {
    use super::*;

    #[test]
    fn find_agent_role_run_config_issue_ignores_models_and_flags_retired_modes() {
        let cap = json!({
            "modes": [{ "id": "mode-new" }],
            "models": [{ "modelId": "model-new" }],
            "configOptions": [{
                "id": "permission_mode",
                "category": "_permission",
                "options": [{ "value": "ask" }]
            }]
        });
        assert_eq!(
            find_agent_role_run_config_issue(&json!({ "modelId": "model-old" }), &cap),
            None
        );
        assert_eq!(
            find_agent_role_run_config_issue(&json!({ "modeId": "mode-old" }), &cap),
            Some("mode_unavailable")
        );
        assert_eq!(
            find_agent_role_run_config_issue(
                &json!({ "configOptionValues": { "permission_mode": "yolo" } }),
                &cap
            ),
            Some("mode_unavailable")
        );
        let no_modes_cap = json!({
            "modes": [],
            "models": [{ "modelId": "model-new" }]
        });
        assert_eq!(
            find_agent_role_run_config_issue(&json!({ "modeId": "mode-old" }), &no_modes_cap),
            None
        );
    }
}
