pub mod v1 {
    include!(concat!(env!("OUT_DIR"), "/zet.v1.rs"));
}

/// A timestamp field value. The range of `u32` ends in 2106.
pub fn unix_seconds(time: i64) -> u32 {
    u32::try_from(time).unwrap_or_default()
}
