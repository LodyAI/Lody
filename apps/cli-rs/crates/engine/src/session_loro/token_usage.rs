use serde_json::{Map, Value, json};

#[derive(Debug, Clone, PartialEq)]
struct TurnTokenUsage {
    input_tokens: u64,
    output_tokens: u64,
    cache_read_input_tokens: u64,
    cache_creation_input_tokens: u64,
    reasoning_output_tokens: u64,
    cost_usd: CostUsd,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum CostUsd {
    Absent,
    Unknown,
    Known(f64),
}

impl TurnTokenUsage {
    fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_input_tokens)
            .saturating_add(self.cache_creation_input_tokens)
            .saturating_add(self.reasoning_output_tokens)
    }

    fn from_stored(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let read_count = |key: &str| obj.get(key).and_then(Value::as_u64);
        let cost_usd = match obj.get("costUSD") {
            None => CostUsd::Absent,
            Some(Value::Null) => CostUsd::Unknown,
            Some(Value::Number(n)) => {
                let f = n.as_f64()?;
                if f.is_finite() && f >= 0.0 {
                    CostUsd::Known(f)
                } else {
                    return None;
                }
            }
            Some(_) => return None,
        };
        Some(Self {
            input_tokens: read_count("inputTokens")?,
            output_tokens: read_count("outputTokens")?,
            cache_read_input_tokens: read_count("cacheReadInputTokens")?,
            cache_creation_input_tokens: read_count("cacheCreationInputTokens")?,
            reasoning_output_tokens: read_count("reasoningOutputTokens")?,
            cost_usd,
        })
    }

    fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("inputTokens".to_owned(), json!(self.input_tokens));
        map.insert("outputTokens".to_owned(), json!(self.output_tokens));
        map.insert(
            "cacheReadInputTokens".to_owned(),
            json!(self.cache_read_input_tokens),
        );
        map.insert(
            "cacheCreationInputTokens".to_owned(),
            json!(self.cache_creation_input_tokens),
        );
        map.insert(
            "reasoningOutputTokens".to_owned(),
            json!(self.reasoning_output_tokens),
        );
        match self.cost_usd {
            CostUsd::Absent => {}
            CostUsd::Unknown => {
                map.insert("costUSD".to_owned(), Value::Null);
            }
            CostUsd::Known(v) => {
                map.insert("costUSD".to_owned(), json!(v));
            }
        }
        Value::Object(map)
    }
}

/// Exact port of `addSessionTurnTokenUsage` + `addSessionTurnCost` in
/// `packages/shared/src/session-data/token-usage.ts`.
pub(crate) fn add_session_turn_token_usage(base: Option<&Value>, delta: &Value) -> Option<Value> {
    let delta = TurnTokenUsage::from_stored(delta)?;
    let parsed_base = base.and_then(TurnTokenUsage::from_stored);
    let cost_usd = match &parsed_base {
        None => delta.cost_usd,
        Some(b) => match (b.cost_usd, delta.cost_usd) {
            (CostUsd::Absent, CostUsd::Absent) => CostUsd::Absent,
            (CostUsd::Absent, CostUsd::Unknown) => CostUsd::Unknown,
            (CostUsd::Absent, CostUsd::Known(d)) => {
                if b.total_tokens() > 0 {
                    CostUsd::Unknown
                } else {
                    CostUsd::Known(d)
                }
            }
            (CostUsd::Unknown, _) | (_, CostUsd::Absent | CostUsd::Unknown) => CostUsd::Unknown,
            (CostUsd::Known(bc), CostUsd::Known(dc)) => CostUsd::Known(bc + dc),
        },
    };
    let (in_b, out_b, cr_b, cc_b, ro_b) = match parsed_base {
        Some(b) => (
            b.input_tokens,
            b.output_tokens,
            b.cache_read_input_tokens,
            b.cache_creation_input_tokens,
            b.reasoning_output_tokens,
        ),
        None => (0, 0, 0, 0, 0),
    };
    Some(
        TurnTokenUsage {
            input_tokens: in_b.saturating_add(delta.input_tokens),
            output_tokens: out_b.saturating_add(delta.output_tokens),
            cache_read_input_tokens: cr_b.saturating_add(delta.cache_read_input_tokens),
            cache_creation_input_tokens: cc_b.saturating_add(delta.cache_creation_input_tokens),
            reasoning_output_tokens: ro_b.saturating_add(delta.reasoning_output_tokens),
            cost_usd,
        }
        .to_json(),
    )
}
