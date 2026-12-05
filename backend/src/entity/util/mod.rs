pub mod mixed_value;
pub mod versioned;

/// Reduces a coordinate or distance for a response. The error of a coordinate in
/// Zagreb is less than 0.25 m.
// These values cannot overflow `f32`. Only precision is lost.
#[allow(clippy::cast_possible_truncation)]
pub const fn to_f32(value: f64) -> f32 {
    value as f32
}
