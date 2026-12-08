use prost::Message;

use super::{
    SimpleStopsResponse, StopArrivalTime, StopTripsResponse, TripPath,
    departures::{DepartureRow, StopDepartures},
    trip_info::{TripInfo, TripStopTime, TripStopTimes},
};
use crate::{
    entity::util::to_f32,
    proto::api::{unix_seconds, v1},
    server::request::IntoProtobuf,
};

fn coordinates(path: Vec<(f64, f64)>) -> Vec<v1::Coordinate> {
    path.into_iter()
        .map(|(longitude, latitude)| v1::Coordinate {
            longitude: to_f32(longitude),
            latitude: to_f32(latitude),
        })
        .collect()
}

impl IntoProtobuf for SimpleStopsResponse<'_> {
    fn into_protobuf(self) -> Vec<u8> {
        v1::MapStopList {
            stops: self.simple_stops.iter().map(Into::into).collect(),
        }
        .encode_to_vec()
    }
}

impl From<StopArrivalTime> for v1::StopArrival {
    fn from(arrival: StopArrivalTime) -> Self {
        Self {
            trip_id: arrival.trip_id,
            vehicle_id: arrival.vehicle_id,
            route_id: arrival.route_id,
            stop_id: arrival.stop_id,
            arrival_time: arrival.arrival_time.map(unix_seconds),
        }
    }
}

impl IntoProtobuf for StopTripsResponse {
    fn into_protobuf(self) -> Vec<u8> {
        v1::StopTrips {
            trip_ids: self.stop_trips,
            arrivals: self.arrival_times.into_iter().map(Into::into).collect(),
        }
        .encode_to_vec()
    }
}

impl From<DepartureRow> for v1::Departure {
    fn from(row: DepartureRow) -> Self {
        let (route_id, headsign, scheduled_time, trip_id, vehicle_id, predicted_time) = row;
        Self {
            route_id,
            headsign,
            scheduled_time: unix_seconds(scheduled_time),
            trip_id,
            live: predicted_time.map(|predicted_time| v1::LiveDeparture {
                vehicle_id,
                predicted_time: unix_seconds(predicted_time),
            }),
        }
    }
}

impl IntoProtobuf for StopDepartures {
    fn into_protobuf(self) -> Vec<u8> {
        v1::StopDepartures {
            departures: self.departures.into_iter().map(Into::into).collect(),
            schedule_end: self.schedule_end.map(unix_seconds),
        }
        .encode_to_vec()
    }
}

impl From<TripStopTime> for v1::TripStopTime {
    fn from(stop_time: TripStopTime) -> Self {
        Self {
            stop_id: stop_time.stop_id,
            stop_sequence: stop_time.stop_sequence.cast_unsigned(),
            arrival_time: stop_time.arrival_time.map(unix_seconds),
        }
    }
}

impl IntoProtobuf for TripInfo {
    fn into_protobuf(self) -> Vec<u8> {
        v1::TripInfo {
            path: coordinates(self.route),
            stop_times: self.stop_times.into_iter().map(Into::into).collect(),
            partial: self.partial,
        }
        .encode_to_vec()
    }
}

impl IntoProtobuf for TripStopTimes {
    fn into_protobuf(self) -> Vec<u8> {
        v1::TripStopTimes {
            stop_times: self.stop_times.into_iter().map(Into::into).collect(),
        }
        .encode_to_vec()
    }
}

impl IntoProtobuf for TripPath {
    fn into_protobuf(self) -> Vec<u8> {
        v1::TripPath {
            points: coordinates(self.0),
        }
        .encode_to_vec()
    }
}
