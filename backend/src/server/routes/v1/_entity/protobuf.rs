use prost::Message;

use super::{gbfs::GbfsStation, map_stop::MapStop, vehicle::Vehicle};
use crate::{
    entity::util::{to_f32, versioned::Versioned},
    proto::{
        api::{unix_seconds, v1},
        gtfs_schedule::data::{Route, Shape, SimpleStop, Trip},
    },
    server::request::IntoProtobuf,
};

/// The protobuf package name carries the version, so the message has no envelope.
impl<T> IntoProtobuf for Versioned<T>
where
    T: IntoProtobuf,
{
    fn into_protobuf(self) -> Vec<u8> {
        self.data.into_protobuf()
    }
}

impl From<Route> for v1::Route {
    fn from(route: Route) -> Self {
        Self {
            id: route.id,
            agency_id: route.agency_id,
            short_name: route.short_name,
            long_name: route.long_name,
            desc: route.desc,
            r#type: route.route_type.map(Into::into),
            url: route.url.map(Into::into),
            color: route.color,
            text_color: route.text_color,
        }
    }
}

impl IntoProtobuf for Route {
    fn into_protobuf(self) -> Vec<u8> {
        v1::Route::from(self).encode_to_vec()
    }
}

impl IntoProtobuf for Vec<Route> {
    fn into_protobuf(self) -> Vec<u8> {
        v1::RouteList {
            routes: self.into_iter().map(Into::into).collect(),
        }
        .encode_to_vec()
    }
}

impl From<SimpleStop> for v1::Stop {
    fn from(stop: SimpleStop) -> Self {
        Self {
            id: stop.id,
            name: stop.name,
            latitude: to_f32(stop.latitude),
            longitude: to_f32(stop.longitude),
        }
    }
}

impl IntoProtobuf for SimpleStop {
    fn into_protobuf(self) -> Vec<u8> {
        v1::Stop::from(self).encode_to_vec()
    }
}

impl IntoProtobuf for Vec<SimpleStop> {
    fn into_protobuf(self) -> Vec<u8> {
        v1::StopList {
            stops: self.into_iter().map(Into::into).collect(),
        }
        .encode_to_vec()
    }
}

impl From<&MapStop> for v1::MapStop {
    fn from(stop: &MapStop) -> Self {
        Self {
            id: stop.id.clone(),
            name: stop.name.clone(),
            latitude: stop.latitude,
            longitude: stop.longitude,
            parent_station: stop.parent_station.clone(),
            bearing: stop.bearing.map(u32::from),
        }
    }
}

impl From<Trip> for v1::Trip {
    fn from(trip: Trip) -> Self {
        Self {
            id: trip.id,
            route_id: trip.route_id,
            service_id: trip.service_id,
            headsign: trip.headsign,
            short_name: trip.short_name,
            direction: trip.direction_id.map(Into::into),
            block_id: trip.block_id,
            shape_id: trip.shape_id,
            wheelchair_boarding: trip.wheelchair_boarding.into(),
            bikes_allowed: trip.bikes_allowed.into(),
        }
    }
}

impl IntoProtobuf for Option<Trip> {
    fn into_protobuf(self) -> Vec<u8> {
        v1::TripResponse {
            trip: self.map(Into::into),
        }
        .encode_to_vec()
    }
}

impl IntoProtobuf for Vec<Trip> {
    fn into_protobuf(self) -> Vec<u8> {
        v1::TripList {
            trips: self.into_iter().map(Into::into).collect(),
        }
        .encode_to_vec()
    }
}

impl From<Shape> for v1::ShapePoint {
    fn from(point: Shape) -> Self {
        Self {
            shape_id: point.id,
            latitude: to_f32(point.latitude),
            longitude: to_f32(point.longitude),
            sequence: point.sequence.cast_unsigned(),
            distance: point.distance.map(to_f32),
        }
    }
}

impl IntoProtobuf for Vec<Shape> {
    fn into_protobuf(self) -> Vec<u8> {
        v1::ShapePointList {
            points: self.into_iter().map(Into::into).collect(),
        }
        .encode_to_vec()
    }
}

impl From<Vehicle> for v1::Vehicle {
    fn from(vehicle: Vehicle) -> Self {
        Self {
            id: vehicle.id,
            route_id: vehicle.route_id,
            trip_id: vehicle.trip_id,
            route_long_name: vehicle.route_long_name,
            trip_headsign: vehicle.trip_headsign,
            latitude: to_f32(vehicle.latitude),
            longitude: to_f32(vehicle.longitude),
            bearing: vehicle.bearing.map(u32::from),
            prev_latitude: vehicle.prev_latitude.map(to_f32),
            prev_longitude: vehicle.prev_longitude.map(to_f32),
            next_stop_id: vehicle.next_stop_id,
            next_stop_sequence: vehicle.next_stop_sequence,
            next_stop_arrival_delay: vehicle.next_stop_arrival_delay,
            next_stop_arrival_time: vehicle.next_stop_arrival_time.map(unix_seconds),
            path: vehicle
                .path
                .into_iter()
                .map(|point| v1::Coordinate {
                    longitude: to_f32(point.lng),
                    latitude: to_f32(point.lat),
                })
                .collect(),
        }
    }
}

impl IntoProtobuf for Vec<Vehicle> {
    fn into_protobuf(self) -> Vec<u8> {
        v1::VehicleList {
            vehicles: self.into_iter().map(Into::into).collect(),
        }
        .encode_to_vec()
    }
}

impl From<GbfsStation> for v1::GbfsStation {
    fn from(station: GbfsStation) -> Self {
        Self {
            id: station.station_id,
            name: station.name,
            latitude: to_f32(station.lat),
            longitude: to_f32(station.lon),
            num_bikes_available: station.num_bikes_available,
            num_docks_available: station.num_docks_available,
            is_renting: station.is_renting,
            is_returning: station.is_returning,
            capacity: station.capacity,
        }
    }
}

impl IntoProtobuf for Vec<GbfsStation> {
    fn into_protobuf(self) -> Vec<u8> {
        v1::GbfsStationList {
            stations: self.into_iter().map(Into::into).collect(),
        }
        .encode_to_vec()
    }
}
