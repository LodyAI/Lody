use crate::hub::{flock_key, value_to_wire};
use lody_ports::{AcpConfigOptionSummary, PortError, PortErrorKind, PortResult};
use loro_repo_types::FlockOp;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) const ACP_OPTION_POINTER: &str = "acpModelConfigOptions";
pub(crate) const ACP_OPTION_SHAPE: &str = "acpModelConfigOptionsShape";

fn acp_option_shape_id(options: &[AcpConfigOptionSummary]) -> PortResult<String> {
    // The summary struct follows the property order of TS normalizeConfigOptions.
    // Its two FNV-1a passes use JavaScript string lengths and UTF-16 code units.
    let text = serde_json::to_string(options)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    let units = text.encode_utf16();
    let mut a = 0x811c_9dc5_u32;
    let mut b = 0x0100_0193_u32 ^ units.clone().count() as u32;
    for unit in units {
        a = (a ^ u32::from(unit)).wrapping_mul(0x0100_0193);
        b = (b ^ u32::from(unit)).wrapping_mul(0x5bd1_e995);
    }
    Ok(format!("{a:08x}{b:08x}"))
}

fn acp_option_structure(options: &[AcpConfigOptionSummary]) -> Vec<Value> {
    options
        .iter()
        .map(|option| {
            let choices: Vec<_> = option
                .options
                .iter()
                .map(|choice| json!([choice.value, choice.name, choice.description, choice.group]))
                .collect();
            json!([
                option.id,
                option.name,
                option.description,
                option.category,
                option.option_type,
                choices
            ])
        })
        .collect()
}

pub(crate) fn acp_flock_put(key: &[&str], value: &Value) -> PortResult<FlockOp> {
    Ok(FlockOp::Put {
        key: flock_key(key),
        value: value_to_wire(value)?,
    })
}

pub(crate) fn plan_acp_option_writes(
    config_id: &str,
    source_version: &str,
    per_model: &BTreeMap<String, Vec<AcpConfigOptionSummary>>,
    mut pointers: BTreeMap<String, Value>,
    mut shapes: BTreeMap<String, Value>,
) -> PortResult<Vec<FlockOp>> {
    let mut by_structure = BTreeMap::new();
    for pointer in pointers.values() {
        let Some(shape_id) = pointer["shape"].as_str() else {
            continue;
        };
        // Re-probes must replace legacy positional references, whose content
        // could already have been overwritten by an unrelated model.
        if pointer["sourceVersion"] != source_version || shape_id.starts_with('s') {
            continue;
        }
        if let Some(shape) = shapes.get(shape_id)
            && let Ok(options) = serde_json::from_value::<Vec<AcpConfigOptionSummary>>(
                shape["configOptions"].clone(),
            )
        {
            by_structure
                .entry(Value::Array(acp_option_structure(&options)).to_string())
                .or_insert_with(|| shape_id.to_owned());
        }
    }

    let mut ops = Vec::new();
    for (model_id, options) in per_model {
        let structure = Value::Array(acp_option_structure(options)).to_string();
        let shape_id = if let Some(shared) = by_structure.get(&structure) {
            shared.clone()
        } else {
            let shape_value = json!({ "version": 1, "configOptions": options });
            let base_id = acp_option_shape_id(options)?;
            let mut shape_id = base_id.clone();
            let mut suffix = 1_u64;
            while shapes
                .get(&shape_id)
                .is_some_and(|existing| *existing != shape_value)
            {
                shape_id = format!("{base_id}-{suffix}");
                suffix += 1;
            }
            if !shapes.contains_key(&shape_id) {
                ops.push(acp_flock_put(
                    &[ACP_OPTION_SHAPE, config_id, &shape_id],
                    &shape_value,
                )?);
                shapes.insert(shape_id.clone(), shape_value);
            }
            by_structure.insert(structure, shape_id.clone());
            shape_id
        };
        let pointer = json!({ "version": 1, "sourceVersion": source_version, "shape": shape_id });
        if pointers.get(model_id) != Some(&pointer) {
            ops.push(acp_flock_put(
                &[ACP_OPTION_POINTER, config_id, model_id],
                &pointer,
            )?);
            pointers.insert(model_id.clone(), pointer);
        }
    }
    let referenced: BTreeSet<_> = pointers
        .values()
        .filter_map(|pointer| pointer["shape"].as_str())
        .collect();
    for shape_id in shapes.keys().filter(|id| !referenced.contains(id.as_str())) {
        ops.push(FlockOp::Delete {
            key: flock_key(&[ACP_OPTION_SHAPE, config_id, shape_id]),
        });
    }
    Ok(ops)
}
