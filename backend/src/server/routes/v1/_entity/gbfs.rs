/// A GBFS station: `gbfs_stations` left-joined with `gbfs_station_status`.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GbfsStation {
    pub station_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub lat: f64,
    pub lon: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub num_bikes_available: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub num_docks_available: Option<i32>,
    pub is_renting: bool,
    pub is_returning: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capacity: Option<i32>,
}
