use axum::{extract::Path, http::HeaderMap, response::IntoResponse};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use tracing::error;

use super::{
    get_base_midnight,
    predictions::{LiveStopTime, LiveVehicleAnchor, ScheduledStop, predict_trip_stop_times},
};
use crate::{
    database::Database,
    entity::util::versioned::Versioned,
    proto::gtfs_schedule::data::trip_key,
    server::{error::ApiError, request::JsonOrAccept},
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripStopTime {
    pub stop_id: String,
    pub stop_sequence: i32,
    pub arrival_time: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TripInfo {
    pub route: Vec<(f64, f64)>,
    pub stop_times: Vec<TripStopTime>,
    /// True when the trip has no static schedule entry and the response is
    /// built from realtime data only (missing shape + full stop list).
    pub partial: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TripStopTimes {
    pub stop_times: Vec<TripStopTime>,
}

struct TripShapeData {
    route: Vec<(f64, f64)>,
}

fn build_route_from_shapes(
    shape_rows: &[(Option<f64>, Option<f64>, Option<i32>)],
    scheduled: &[ScheduledStop],
) -> TripShapeData {
    let mut shape_points: Vec<_> = shape_rows
        .iter()
        .filter_map(|(lat, lon, sequence)| {
            Some(Coord {
                latitude: (*lat)?,
                longitude: (*lon)?,
                sequence: (*sequence)?,
            })
        })
        .collect();

    if shape_points.is_empty() {
        let route = scheduled
            .iter()
            .filter_map(|s| {
                Some(
                    Coord {
                        latitude: s.latitude?,
                        longitude: s.longitude?,
                        sequence: s.stop_sequence,
                    }
                    .as_tuple(),
                )
            })
            .collect();

        return TripShapeData { route };
    }

    shape_points.sort_by_key(|p| p.sequence);

    TripShapeData {
        route: shape_points.iter().map(Coord::as_tuple).collect(),
    }
}

async fn fetch_trip_shapes(
    trip_id: &str,
    pool: &PgPool,
) -> Result<Vec<(Option<f64>, Option<f64>, Option<i32>)>, sqlx::Error> {
    let rows = Database::logged(
        "get_trip_info_trip_shapes",
        sqlx::query!(
            "
            SELECT
                  gs.shape_pt_lat  AS \"lat!: Option<f64>\"
                , gs.shape_pt_lon  AS \"lon!: Option<f64>\"
                , gs.shape_pt_sequence AS \"sequence!: Option<i32>\"
            FROM gtfs_trips t
            LEFT JOIN gtfs_shapes gs ON gs.shape_id = t.shape_id
            WHERE t.trip_id = $1
            ORDER BY gs.shape_pt_sequence
            ",
            trip_id
        )
        .fetch_all(pool),
    )
    .await?;

    Ok(rows
        .into_iter()
        .map(|row| (row.lat, row.lon, row.sequence))
        .collect())
}

async fn fetch_scheduled_stops(
    trip_id: &str,
    pool: &PgPool,
) -> Result<Vec<ScheduledStop>, sqlx::Error> {
    let rows = Database::logged(
        "get_trip_info_scheduled",
        sqlx::query!(
            "
            SELECT
                  st.stop_id
                , st.stop_sequence
                , st.arrival_time_seconds
                , s.latitude
                , s.longitude
            FROM gtfs_stop_times st
            LEFT JOIN gtfs_stops s ON s.stop_id = st.stop_id
            WHERE st.trip_id = $1
            ORDER BY st.stop_sequence
            ",
            trip_id
        )
        .fetch_all(pool),
    )
    .await?;

    Ok(rows
        .into_iter()
        .map(|row| ScheduledStop {
            stop_id: row.stop_id,
            stop_sequence: row.stop_sequence,
            arrival_time_seconds: row.arrival_time_seconds.map(i64::from),
            latitude: row.latitude,
            longitude: row.longitude,
        })
        .collect())
}

struct LiveTripData {
    live: Vec<LiveStopTime>,
    vehicle: Option<LiveVehicleAnchor>,
}

async fn fetch_live_trip_data(trip_id: &str, pool: &PgPool) -> Result<LiveTripData, sqlx::Error> {
    let rows = Database::logged(
        "get_trip_info_live",
        sqlx::query!(
            "
            SELECT
                  lst.stop_sequence
                , lst.arrival_time
                , lst.arrival_delay
                , lv.next_stop_sequence
                , lv.next_stop_arrival_time
            FROM live_trip_stop_times lst
            LEFT JOIN live_vehicles lv ON lv.trip_id = lst.trip_id
            WHERE lst.trip_id = $1
            ORDER BY lst.stop_sequence
            ",
            trip_id
        )
        .fetch_all(pool),
    )
    .await?;

    if rows.is_empty() {
        let vehicle = Database::logged(
            "get_trip_info_live_vehicle",
            sqlx::query!(
                "SELECT next_stop_sequence, next_stop_arrival_time
                 FROM live_vehicles WHERE trip_id = $1 LIMIT 1",
                trip_id
            )
            .fetch_optional(pool),
        )
        .await?;

        return Ok(LiveTripData {
            live: Vec::new(),
            vehicle: vehicle.and_then(|row| {
                Some(LiveVehicleAnchor {
                    next_stop_sequence: row.next_stop_sequence?,
                    next_stop_arrival_time: row.next_stop_arrival_time.map(i64::from),
                })
            }),
        });
    }

    let vehicle = rows.iter().find_map(|row| {
        Some(LiveVehicleAnchor {
            next_stop_sequence: row.next_stop_sequence?,
            next_stop_arrival_time: row.next_stop_arrival_time.map(i64::from),
        })
    });

    let live = rows
        .into_iter()
        .map(|row| LiveStopTime {
            stop_sequence: row.stop_sequence,
            arrival_time: row.arrival_time.map(i64::from),
            arrival_delay: row.arrival_delay.map(i64::from),
        })
        .collect();

    Ok(LiveTripData { live, vehicle })
}

pub async fn get_trip_info(headers: HeaderMap, Path(trip_id): Path<String>) -> impl IntoResponse {
    match load_trip_info(&trip_id, TripParts::WithPath).await {
        Ok(info) => JsonOrAccept(Versioned::new(1, info), headers).into_response(),
        Err(error) => error.into_response(),
    }
}

/// The predicted stop times of a trip, without the path. Clients use this to
/// refresh a trip that they already show.
pub async fn get_trip_stop_times(
    headers: HeaderMap,
    Path(trip_id): Path<String>,
) -> impl IntoResponse {
    match load_trip_info(&trip_id, TripParts::StopTimes).await {
        Ok(info) => JsonOrAccept(
            Versioned::new(
                1,
                TripStopTimes {
                    stop_times: info.stop_times,
                },
            ),
            headers,
        )
        .into_response(),
        Err(error) => error.into_response(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TripParts {
    WithPath,
    StopTimes,
}

async fn load_trip_info(trip_id: &str, parts: TripParts) -> Result<TripInfo, ApiError> {
    let pool = Database::pool();

    let canonical = match resolve_static_trip_id(&trip_key(trip_id), &pool).await {
        Ok(Some(id)) => id,
        Ok(None) => {
            return match build_live_only_trip_info(trip_id, &pool).await {
                Ok(Some(info)) => Ok(info),
                Ok(None) => Err(ApiError::not_found("Trip not found")),
                Err(e) => {
                    error!(%e, ?trip_id, "Failed to build live-only trip info");
                    Err(ApiError::internal("Failed to get trip"))
                }
            };
        }
        Err(e) => {
            error!(%e, ?trip_id, "Failed to resolve trip_key");
            return Err(ApiError::internal("Failed to get trip"));
        }
    };

    let (trip_shapes, scheduled, live_data, global_base_midnight) = tokio::join!(
        async {
            match parts {
                TripParts::WithPath => fetch_trip_shapes(&canonical, &pool).await,
                TripParts::StopTimes => Ok(Vec::new()),
            }
        },
        fetch_scheduled_stops(&canonical, &pool),
        fetch_live_trip_data(trip_id, &pool),
        get_base_midnight(),
    );

    let trip_shapes = trip_shapes.map_err(|e| {
        error!(%e, ?trip_id, "Failed to get trip shapes");
        ApiError::internal("Failed to get trip")
    })?;

    if parts == TripParts::WithPath && trip_shapes.is_empty() {
        return Err(ApiError::not_found("Trip not found"));
    }

    let scheduled = scheduled.map_err(|e| {
        error!(%e, ?trip_id, "Failed to get scheduled stop times");
        ApiError::internal("Failed to get scheduled stop times")
    })?;

    let live_data = live_data.map_err(|e| {
        error!(%e, ?trip_id, "Failed to get live trip data");
        ApiError::internal("Failed to get live trip data")
    })?;

    let route = match parts {
        TripParts::WithPath => build_route_from_shapes(&trip_shapes, &scheduled).route,
        TripParts::StopTimes => Vec::new(),
    };

    let stop_times = predict_trip_stop_times(
        scheduled,
        &live_data.live,
        live_data.vehicle,
        global_base_midnight,
        trip_id,
    );

    Ok(TripInfo {
        route,
        stop_times,
        partial: false,
    })
}

async fn resolve_static_trip_id(
    trip_key: &str,
    pool: &PgPool,
) -> Result<Option<String>, sqlx::Error> {
    let row = Database::logged(
        "resolve_static_trip_id",
        sqlx::query!(
            "SELECT trip_id FROM gtfs_trips WHERE trip_key = $1 LIMIT 1",
            trip_key
        )
        .fetch_optional(pool),
    )
    .await?;

    Ok(row.map(|r| r.trip_id))
}

async fn build_live_only_trip_info(
    trip_id: &str,
    pool: &PgPool,
) -> Result<Option<TripInfo>, sqlx::Error> {
    let rows = Database::logged(
        "get_trip_info_live_only",
        sqlx::query!(
            "
            SELECT lst.stop_id, lst.stop_sequence, lst.arrival_time
            FROM live_trip_stop_times lst
            WHERE lst.trip_id = $1
            ORDER BY lst.stop_sequence
            ",
            trip_id
        )
        .fetch_all(pool),
    )
    .await?;

    if rows.is_empty() {
        return Ok(None);
    }

    let stop_times = rows
        .into_iter()
        .map(|r| TripStopTime {
            stop_id: r.stop_id,
            stop_sequence: r.stop_sequence,
            arrival_time: r.arrival_time.map(i64::from),
        })
        .collect::<Vec<_>>();

    Ok(Some(TripInfo {
        route: vec![],
        stop_times,
        partial: true,
    }))
}

struct Coord {
    latitude: f64,
    longitude: f64,
    sequence: i32,
}
impl Coord {
    pub const fn as_tuple(&self) -> (f64, f64) {
        (self.longitude, self.latitude)
    }
}
