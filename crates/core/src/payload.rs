use std::collections::BTreeMap;

use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PayloadRules {
    #[serde(default)]
    pub set: BTreeMap<String, Value>,
    #[serde(default)]
    pub remove: Vec<String>,
}

impl PayloadRules {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.set
                .keys()
                .chain(self.remove.iter())
                .all(|p| p.starts_with('/') && !p.contains("//")),
            "payload rules require nonempty JSON pointer paths"
        );
        Ok(())
    }

    // This is the final semantic operation in request construction.
    pub fn apply(&self, payload: &mut Value) -> Result<()> {
        self.validate()?;
        for (path, value) in &self.set {
            if let Some(target) = payload.pointer_mut(path) {
                *target = value.clone();
            } else if let Some((parent, key)) = path.rsplit_once('/') {
                let key = key.replace("~1", "/").replace("~0", "~");
                let target = payload.pointer_mut(parent).and_then(Value::as_object_mut);
                ensure!(
                    target.is_some(),
                    "payload rule parent does not exist: {parent}"
                );
                if let Some(target) = target {
                    target.insert(key, value.clone());
                }
            }
        }
        for path in &self.remove {
            if let Some((parent, key)) = path.rsplit_once('/') {
                if let Some(target) = payload.pointer_mut(parent).and_then(Value::as_object_mut) {
                    target.remove(&key.replace("~1", "/").replace("~0", "~"));
                } else if let Some(target) =
                    payload.pointer_mut(parent).and_then(Value::as_array_mut)
                {
                    if let Ok(index) = key.parse::<usize>() {
                        if index < target.len() {
                            target.remove(index);
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn explicit_values_and_removal_override_built_in_defaults() {
        let rules: PayloadRules = serde_json::from_value(
            json!({"set":{"/temperature":0,"/reasoning/effort":"low"},"remove":["/store"]}),
        )
        .unwrap();
        let mut payload = json!({"temperature":1,"reasoning":{"effort":"high"},"store":true});
        rules.apply(&mut payload).unwrap();
        assert_eq!(
            payload,
            json!({"temperature":0,"reasoning":{"effort":"low"}})
        );
    }
}
