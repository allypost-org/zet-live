use serde::{Serialize, Serializer};

/// A stop of a live trip, as shown on the map.
#[derive(Debug, Clone, PartialEq)]
pub struct MapStop {
    pub id: String,
    pub name: String,
    pub latitude: f32,
    pub longitude: f32,
    pub parent_station: Option<String>,
    pub bearing: Option<u16>,
}

/// Serializes as a positional array. The order must match `simpleStops` in the
/// frontend `v1MessageSchema`.
impl Serialize for MapStop {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        (
            &self.id,
            &self.name,
            self.latitude,
            self.longitude,
            &self.parent_station,
            self.bearing,
        )
            .serialize(serializer)
    }
}
