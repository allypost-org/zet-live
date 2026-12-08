use axum::{extract::Path, http::HeaderMap, response::IntoResponse};
use axum_extra::extract::Query;
use serde::{Deserialize, Serialize};
use tracing::error;

use super::_entity::map_stop::MapStop;
use crate::{
    database::Database,
    entity::util::versioned::Versioned,
    proto::gtfs_schedule::data::{Route, Shape, SimpleStop, Trip},
    server::{error::ApiError, request::JsonOrAccept},
};

mod departures;
mod predictions;
mod protobuf;
mod trip_info;

pub use departures::get_stop_departures;
pub use predictions::{compute_base_midnight, try_infer_base_midnight};
pub use trip_info::{get_trip_info, get_trip_stop_times};

async fn get_base_midnight() -> i64 {
    Database::logged(
        "get_base_midnight",
        sqlx::query_scalar!("SELECT base_midnight FROM live_feed_metadata WHERE id = 0")
            .fetch_optional(&Database::pool()),
    )
    .await
    .ok()
    .flatten()
    .unwrap_or_default()
}

pub async fn get_routes(headers: HeaderMap) -> impl IntoResponse {
    let routes = Database::logged(
        "get_routes",
        sqlx::query!(
            "
            SELECT *
            FROM gtfs_routes
            "
        )
        .fetch_all(&Database::pool()),
    )
    .await
    .map_or_default(|x| {
        x.into_iter()
            .map(|x| Route {
                id: x.route_id,
                agency_id: x.agency_id,
                short_name: x.route_short_name,
                long_name: x.route_long_name,
                desc: x.route_desc,
                url: x.route_url.and_then(|u| url::Url::parse(&u).ok()),
                color: x.route_color.unwrap_or_else(Route::default_route_color),
                text_color: x
                    .route_text_color
                    .unwrap_or_else(Route::default_route_text_color),
                route_type: x.route_type.and_then(|t| t.try_into().ok()),
                continuous_pickup: Default::default(),
                continuous_drop_off: Default::default(),
                network_id: None,
                sort_order: None,
            })
            .collect::<Vec<_>>()
    });

    JsonOrAccept(Versioned::new(1, routes), headers).into_response()
}

pub async fn get_route(headers: HeaderMap, Path(id): Path<String>) -> impl IntoResponse {
    let route = Database::logged(
        "get_route",
        sqlx::query!(
            "
                SELECT *
                FROM gtfs_routes
                WHERE route_id = $1
                ",
            id
        )
        .fetch_optional(&Database::pool()),
    )
    .await;

    match route {
        Ok(Some(route)) => {
            let route = Route {
                id: route.route_id,
                agency_id: route.agency_id,
                short_name: route.route_short_name,
                long_name: route.route_long_name,
                desc: route.route_desc,
                url: route.route_url.and_then(|u| url::Url::parse(&u).ok()),
                color: route.route_color.unwrap_or_else(Route::default_route_color),
                text_color: route
                    .route_text_color
                    .unwrap_or_else(Route::default_route_text_color),
                route_type: route.route_type.and_then(|t| t.try_into().ok()),
                continuous_pickup: Default::default(),
                continuous_drop_off: Default::default(),
                network_id: None,
                sort_order: None,
            };

            JsonOrAccept(Versioned::new(1, route), headers).into_response()
        }
        Ok(None) => ApiError::not_found("Route not found").into_response(),
        Err(e) => {
            error!(%e, ?id, "Failed to get route");
            ApiError::internal("Failed to get route").into_response()
        }
    }
}

pub async fn get_stops(headers: HeaderMap) -> impl IntoResponse {
    let stops = Database::logged(
        "get_stops",
        sqlx::query!(
            "
            SELECT
                  stop_id
                , stop_name
                , latitude
                , longitude
            FROM gtfs_stops
            "
        )
        .fetch_all(&Database::pool()),
    )
    .await
    .map_or_default(|x| {
        x.into_iter()
            .map(|x| SimpleStop {
                id: x.stop_id,
                name: x.stop_name.unwrap_or_default(),
                latitude: x.latitude.unwrap_or_default(),
                longitude: x.longitude.unwrap_or_default(),
            })
            .collect::<Vec<_>>()
    });

    JsonOrAccept(Versioned::new(1, stops), headers).into_response()
}

pub async fn get_stop(headers: HeaderMap, Path(id): Path<String>) -> impl IntoResponse {
    let stop = Database::logged(
        "get_stop",
        sqlx::query!(
            "
            SELECT
                  stop_id
                , stop_name
                , latitude
                , longitude
            FROM gtfs_stops
            WHERE stop_id = $1
            ",
            id
        )
        .fetch_optional(&Database::pool()),
    )
    .await;

    match stop {
        Ok(Some(stop)) => {
            let stop = SimpleStop {
                id: stop.stop_id,
                name: stop.stop_name.unwrap_or_default(),
                latitude: stop.latitude.unwrap_or_default(),
                longitude: stop.longitude.unwrap_or_default(),
            };

            JsonOrAccept(Versioned::new(1, stop), headers).into_response()
        }
        Ok(None) => ApiError::not_found("Stop not found").into_response(),
        Err(e) => {
            error!(%e, ?id, "Failed to get stop");
            ApiError::internal("Failed to get stop").into_response()
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SimpleStopsResponse<'a> {
    simple_stops: &'a [MapStop],
}

pub async fn get_simple_stops(headers: HeaderMap) -> impl IntoResponse {
    let simple_stops = crate::server::routes::v1::SIMPLE_STOPS.read().await;
    JsonOrAccept(
        Versioned::new(
            1,
            SimpleStopsResponse {
                simple_stops: &simple_stops,
            },
        ),
        headers,
    )
    .into_response()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StopTripsResponse {
    stop_trips: Vec<String>,
    arrival_times: Vec<StopArrivalTime>,
}

#[derive(Deserialize)]
pub struct GetStopTripsQuery {
    #[serde(default)]
    pub stop: Vec<String>,
}
pub async fn get_stop_trips(
    headers: HeaderMap,
    Query(query): Query<GetStopTripsQuery>,
) -> impl IntoResponse {
    if query.stop.is_empty() {
        return JsonOrAccept(
            Versioned::new(
                1,
                StopTripsResponse {
                    stop_trips: Vec::new(),
                    arrival_times: Vec::new(),
                },
            ),
            headers,
        )
        .into_response();
    }

    let now = jiff::Timestamp::now().as_second();
    let live = match departures::fetch_live_arrivals(&query.stop, now).await {
        Ok(live) => live,
        Err(e) => {
            error!(%e, "Failed to get stop trips");
            return ApiError::internal("Failed to get stop trips").into_response();
        }
    };

    let arrival_times = live
        .arrivals
        .into_iter()
        .map(|a| StopArrivalTime {
            trip_id: a.trip_id,
            vehicle_id: a.vehicle_id,
            route_id: a.route_id,
            stop_id: a.stop_id,
            arrival_time: a.predicted,
        })
        .collect::<Vec<_>>();

    let stop_trips = live.trip_ids.into_iter().collect::<Vec<_>>();

    JsonOrAccept(
        Versioned::new(
            1,
            StopTripsResponse {
                stop_trips,
                arrival_times,
            },
        ),
        headers,
    )
    .into_response()
}

pub async fn get_trips(headers: HeaderMap) -> impl IntoResponse {
    let trips = Database::logged(
        "get_trips",
        sqlx::query!(
            "
            SELECT
                trip_id
                , route_id
                , service_id
                , trip_headsign
                , trip_short_name
                , direction_id
                , block_id
                , shape_id
                , wheelchair_boarding
                , bikes_allowed
            FROM gtfs_trips
            "
        )
        .fetch_all(&Database::pool()),
    )
    .await
    .map_or_default(|rows| {
        rows.into_iter()
            .filter_map(|row| {
                Some(Trip {
                    id: row.trip_id,
                    route_id: row.route_id?,
                    service_id: row.service_id?,
                    headsign: row.trip_headsign,
                    short_name: row.trip_short_name,
                    direction_id: row.direction_id.and_then(|d| d.try_into().ok()),
                    block_id: row.block_id,
                    shape_id: row.shape_id,
                    wheelchair_boarding: row
                        .wheelchair_boarding
                        .and_then(|d| d.try_into().ok())
                        .unwrap_or_default(),
                    bikes_allowed: row
                        .bikes_allowed
                        .and_then(|d| d.try_into().ok())
                        .unwrap_or_default(),
                    stop_ids: vec![],
                })
            })
            .collect::<Vec<_>>()
    });

    JsonOrAccept(Versioned::new(1, trips), headers).into_response()
}

pub async fn get_trip(headers: HeaderMap, Path(id): Path<String>) -> impl IntoResponse {
    let trip = Database::logged(
        "get_trip",
        sqlx::query!(
            "
            SELECT
                trip_id
                , route_id
                , service_id
                , trip_headsign
                , trip_short_name
                , direction_id
                , block_id
                , shape_id
                , wheelchair_boarding
                , bikes_allowed
            FROM gtfs_trips
            WHERE trip_id = $1
            ",
            id
        )
        .fetch_optional(&Database::pool()),
    )
    .await;

    let trip = match trip {
        Ok(trip) => trip,
        Err(e) => {
            error!(%e, ?id, "Failed to get trip");
            return ApiError::internal("Failed to get trip").into_response();
        }
    };

    let trip = trip.and_then(|trip| {
        Some(Trip {
            id: trip.trip_id,
            route_id: trip.route_id?,
            service_id: trip.service_id?,
            headsign: trip.trip_headsign,
            short_name: trip.trip_short_name,
            direction_id: trip.direction_id.and_then(|d| d.try_into().ok()),
            block_id: trip.block_id,
            shape_id: trip.shape_id,
            wheelchair_boarding: trip
                .wheelchair_boarding
                .and_then(|d| d.try_into().ok())
                .unwrap_or_default(),
            bikes_allowed: trip
                .bikes_allowed
                .and_then(|d| d.try_into().ok())
                .unwrap_or_default(),
            stop_ids: vec![],
        })
    });

    JsonOrAccept(Versioned::new(1, trip), headers).into_response()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StopArrivalTime {
    trip_id: String,
    vehicle_id: String,
    route_id: String,
    stop_id: String,
    arrival_time: Option<i64>,
}

pub async fn get_shapes(headers: HeaderMap) -> impl IntoResponse {
    let shapes = Database::logged(
        "get_shapes",
        sqlx::query_as!(
            Shape,
            r#"SELECT
                shape_id as "id",
                shape_pt_lat as "latitude",
                shape_pt_lon as "longitude",
                shape_pt_sequence as "sequence: i32",
                shape_dist_traveled as "distance"
            FROM gtfs_shapes"#
        )
        .fetch_all(&Database::pool()),
    )
    .await
    .unwrap_or_default();

    JsonOrAccept(Versioned::new(1, shapes), headers).into_response()
}

pub async fn get_shape(headers: HeaderMap, Path(id): Path<String>) -> impl IntoResponse {
    let points = Database::logged(
        "get_shape",
        sqlx::query_as!(
            Shape,
            r#"SELECT
                shape_id as "id",
                shape_pt_lat as "latitude",
                shape_pt_lon as "longitude",
                shape_pt_sequence as "sequence: i32",
                shape_dist_traveled as "distance"
            FROM gtfs_shapes
            WHERE shape_id = $1
            ORDER BY shape_pt_sequence"#,
            id
        )
        .fetch_all(&Database::pool()),
    )
    .await;

    match points {
        Ok(points) if points.is_empty() => ApiError::not_found("Shape not found").into_response(),
        Ok(points) => JsonOrAccept(Versioned::new(1, points), headers).into_response(),
        Err(e) => {
            error!(%e, "Failed to get shape");
            ApiError::internal("Failed to get shape").into_response()
        }
    }
}

/// Serializes as an array of `[longitude, latitude]` points.
#[derive(Serialize)]
struct TripPath(Vec<(f64, f64)>);

pub async fn get_shape_for_trip(headers: HeaderMap, Path(id): Path<String>) -> impl IntoResponse {
    let trip = Database::logged(
        "get_shape_for_trip_trip",
        sqlx::query!("SELECT shape_id FROM gtfs_trips WHERE trip_id = $1", id)
            .fetch_optional(&Database::pool()),
    )
    .await;

    let trip = match trip {
        Ok(Some(trip)) => trip,
        Ok(None) => return ApiError::not_found("Trip not found").into_response(),
        Err(e) => {
            error!(%e, ?id, "Failed to get trip");
            return ApiError::internal("Failed to get trip").into_response();
        }
    };

    let Some(shape_id) = trip.shape_id else {
        return ApiError::not_found("Trip has no shape").into_response();
    };

    let shapes = Database::logged(
        "get_shape_for_trip_points",
        sqlx::query!(
            "
            SELECT
                shape_pt_lat
                , shape_pt_lon
            FROM gtfs_shapes
            WHERE shape_id = $1
            ORDER BY shape_pt_sequence
            ",
            shape_id
        )
        .fetch_all(&Database::pool()),
    )
    .await;

    let shapes = match shapes {
        Ok(shapes) => shapes,
        Err(e) => {
            error!(%e, "Failed to get shape");
            return ApiError::internal("Failed to get shape").into_response();
        }
    };

    JsonOrAccept(
        Versioned::new(
            1,
            TripPath(
                shapes
                    .iter()
                    .map(|x| (x.shape_pt_lon, x.shape_pt_lat))
                    .collect(),
            ),
        ),
        headers,
    )
    .into_response()
}
