//! Exact coordinate remainders and per-instance time mapping (TS wire twin).
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "FractionWire")]
pub struct Fraction {
    pub num: i64,
    pub den: i64,
}
#[derive(Deserialize)]
struct FractionWire {
    num: i64,
    den: i64,
}
impl TryFrom<FractionWire> for Fraction {
    type Error = String;
    fn try_from(v: FractionWire) -> Result<Self, Self::Error> {
        weftcut_eval::time_mapping::Exact::from_wire(v.num, v.den)
            .map_err(|e| format!("invalid exact time: {e:?}"))?;
        Ok(Self {
            num: v.num,
            den: v.den,
        })
    }
}
impl Fraction {
    pub fn value(self) -> f64 {
        self.num as f64 / self.den as f64
    }
}

/// One corner of a variable-speed map: `c_us` of content has played `t_us`
/// after the first knot.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CurveKnot {
    pub t_us: i64,
    pub c_us: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum TimeMap {
    Affine {
        #[serde(deserialize_with = "positive_rate")]
        rate: Fraction,
    },
    /// Variable speed (ADR 0201): straight between knots, extended past either
    /// end at that end's speed. `offset_us` is the clip's start on their clock.
    Curve {
        offset_us: i64,
        #[serde(deserialize_with = "rising_knots")]
        knots: Vec<CurveKnot>,
    },
}
/// The straight line through the piece of `knots` that holds `at`, read along
/// `from` and answered along `to`.
fn along(
    knots: &[CurveKnot],
    at: f64,
    from: fn(&CurveKnot) -> i64,
    to: fn(&CurveKnot) -> i64,
) -> f64 {
    let i = knots[1..knots.len() - 1].partition_point(|k| from(k) as f64 <= at);
    let (a, b) = (&knots[i], &knots[i + 1]);
    to(a) as f64 + (at - from(a) as f64) * (to(b) - to(a)) as f64 / (from(b) - from(a)) as f64
}
impl TimeMap {
    /// Content played in the clip's first `local_us`; negative before its start.
    fn elapsed(&self, local_us: f64) -> f64 {
        match self {
            Self::Affine { rate } => local_us * rate.value(),
            Self::Curve { offset_us, knots } => {
                let content = |t| along(knots, t, |k| k.t_us, |k| k.c_us);
                content(*offset_us as f64 + local_us) - content(*offset_us as f64)
            }
        }
    }
    /// Inverse of `elapsed`.
    fn local(&self, content_us: f64) -> f64 {
        match self {
            Self::Affine { rate } => content_us / rate.value(),
            Self::Curve { offset_us, knots } => {
                let origin = along(knots, *offset_us as f64, |k| k.t_us, |k| k.c_us);
                along(knots, origin + content_us, |k| k.c_us, |k| k.t_us) - *offset_us as f64
            }
        }
    }
}
fn rising_knots<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<CurveKnot>, D::Error> {
    let knots = Vec::<CurveKnot>::deserialize(d)?;
    let rising = |w: &[CurveKnot]| w[0].t_us < w[1].t_us && w[0].c_us < w[1].c_us;
    if knots.len() < 2 || !knots.windows(2).all(rising) {
        return Err(serde::de::Error::custom(
            "a speed curve needs two or more rising knots",
        ));
    }
    Ok(knots)
}
fn positive_rate<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Fraction, D::Error> {
    let r = Fraction::deserialize(d)?;
    if r.num <= 0 {
        return Err(serde::de::Error::custom("rate must be positive"));
    }
    Ok(r)
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Phase {
    #[serde(rename = "in")]
    pub in_: Fraction,
    pub out: Fraction,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ContentWindow {
    pub in_us: i64,
    pub out_us: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum FrameInterpolation {
    FrameSampling,
    FrameBlending,
    OpticalFlow,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct TimingFields {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_map: Option<TimeMap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_phase: Option<Phase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_window: Option<ContentWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fade_phase: Option<Phase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_pitch: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_interpolation: Option<FrameInterpolation>,
}
impl TimingFields {
    /// The clip's one playback rate; for a variable-speed clip the average over
    /// its whole curve. Map a time with `content_time` / `local_between`.
    pub fn rate(&self) -> f64 {
        self.exact_rate().value()
    }
    pub fn exact_rate(&self) -> Fraction {
        match &self.time_map {
            Some(TimeMap::Affine { rate }) => *rate,
            Some(TimeMap::Curve { knots, .. }) => {
                let (a, b) = (knots[0], knots[knots.len() - 1]);
                let (mut num, mut den) = (b.c_us - a.c_us, b.t_us - a.t_us);
                while den != 0 {
                    (num, den) = (den, num % den);
                }
                Fraction {
                    num: (b.c_us - a.c_us) / num,
                    den: (b.t_us - a.t_us) / num,
                }
            }
            None => Fraction { num: 1, den: 1 },
        }
    }
    /// The curve of a variable-speed clip.
    pub fn curve(&self) -> Option<&TimeMap> {
        self.time_map
            .as_ref()
            .filter(|m| matches!(m, TimeMap::Curve { .. }))
    }
    /// Whether the clip's sound differs from its media played straight.
    pub fn is_retimed(&self) -> bool {
        self.curve().is_some() || self.rate() != 1.0 || self.source_phase.is_some()
    }
    /// Timeline µs between two source times of a clip whose window starts at
    /// `origin_us`.
    pub fn local_between(&self, origin_us: i64, from_us: f64, to_us: f64) -> f64 {
        let Some(map) = &self.time_map else {
            return to_us - from_us;
        };
        if let TimeMap::Affine { .. } = map {
            return map.local(to_us - from_us);
        }
        let origin = self.content_time(origin_us, 0.0);
        map.local(to_us - origin) - map.local(from_us - origin)
    }
    pub fn content_time(&self, origin_us: i64, local_us: f64) -> f64 {
        let origin = self.content_window.as_ref().map_or(origin_us, |w| w.in_us);
        origin as f64
            + self.source_phase.as_ref().map_or(0.0, |p| p.in_.value())
            + self
                .time_map
                .as_ref()
                .map_or(local_us, |m| m.elapsed(local_us))
    }
    pub fn source_end(&self, end_us: i64) -> f64 {
        self.content_window.as_ref().map_or(end_us, |w| w.out_us) as f64
            + self.source_phase.as_ref().map_or(0.0, |p| p.out.value())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ramp(offset_us: i64) -> TimingFields {
        serde_json::from_value(serde_json::json!({ "time_map": {
            "kind": "Curve", "offset_us": offset_us,
            "knots": [{ "t_us": 0, "c_us": 0 }, { "t_us": 1000, "c_us": 1000 }, { "t_us": 2000, "c_us": 4000 }],
        } }))
        .unwrap()
    }

    #[test]
    fn a_curve_maps_both_ways_and_past_its_ends() {
        let t = ramp(500);
        assert_eq!(t.content_time(100, 0.0), 100.0);
        assert_eq!(t.content_time(100, 1000.0), 100.0 + 2000.0);
        assert_eq!(t.content_time(100, 2500.0), 100.0 + 6500.0);
        assert_eq!(t.content_time(100, -1000.0), 100.0 - 1000.0);
        for local in [-300.0, 0.0, 499.0, 501.0, 1700.0, 9000.0] {
            let content = t.content_time(100, local);
            assert!((t.local_between(100, 100.0, content) - local).abs() < 1e-6);
        }
        assert_eq!(t.exact_rate(), Fraction { num: 2, den: 1 });
        assert!(t.is_retimed());
    }

    #[test]
    fn a_curve_that_stands_still_or_turns_back_is_refused() {
        for c_us in [0, -5] {
            assert!(serde_json::from_value::<TimeMap>(serde_json::json!({
                "kind": "Curve", "offset_us": 0,
                "knots": [{ "t_us": 0, "c_us": 0 }, { "t_us": 10, "c_us": c_us }],
            }))
            .is_err());
        }
    }
}
