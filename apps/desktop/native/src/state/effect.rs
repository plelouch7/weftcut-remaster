//! Per-layer effect instances. Rust stores the ordered instances + animatable
//! params; the TS renderer (effectRegistry.ts) owns the catalog of which filters
//! exist and how to build them. The two join on `kind`. See docs/adr/0027 and
//! docs/render.md.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::state::animated::Animated;
use crate::state::ids::EffectId;

/// One effect in a layer's chain. `kind` is the TS-catalog join key; Rust does
/// not validate it. v1 params are scalar `Animated<f64>` only.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Effect {
    pub id: EffectId,
    pub kind: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub params: BTreeMap<String, Animated<f64>>,
    /// A `lut` effect's file, by its name in the project's `LUTs/`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lut: Option<String>,
    /// A `remove_background` effect's file, by its name in the project's `Mattes/`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matte: Option<String>,
}

fn default_true() -> bool {
    true
}

/// Partial update for `update_effect`. Absent fields are left unchanged.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct EffectPatch {
    pub enabled: Option<bool>,
    pub params: Option<BTreeMap<String, Animated<f64>>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The keyframed wire shape of a param is pinned by the TS fixture in
    /// `state::tests::ts_fixture_deserialises_and_round_trips`.
    #[test]
    fn effect_without_enabled_or_params_reads_as_enabled_with_no_params() {
        let e: Effect = serde_json::from_value(serde_json::json!({
            "id": "00000000-0000-0000-0000-000000000021",
            "kind": "blur",
        }))
        .expect("an effect naming only id and kind deserializes");
        assert_eq!(e.kind, "blur");
        assert!(e.enabled);
        assert!(e.params.is_empty());
    }

    /// A dropped field would lose the project's LUT or matte on the way through Rust.
    #[test]
    fn an_effect_keeps_its_files_and_others_gain_none() {
        let wire = serde_json::json!({
            "id": "00000000-0000-0000-0000-000000000021",
            "kind": "lut", "enabled": true, "params": {}, "lut": "look-0a1b2c3d.cube", "matte": "0123456789abcdef.matte",
        });
        let e: Effect = serde_json::from_value(wire.clone()).expect("a lut effect deserializes");
        assert_eq!(serde_json::to_value(&e).unwrap(), wire);
        let plain = serde_json::to_value(&Effect {
            lut: None,
            matte: None,
            ..e
        })
        .unwrap();
        assert!(plain.get("lut").is_none() && plain.get("matte").is_none());
    }
}
