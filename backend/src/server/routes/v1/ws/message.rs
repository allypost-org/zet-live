use std::{
    collections::HashMap,
    convert::Infallible,
    hash::{DefaultHasher, Hash, Hasher},
};

use axum::body::Bytes;
use minicbor_serde::error::EncodeError;
use prost::Message;
use serde::{Serialize, Serializer};

use crate::{
    admin::settings::GlobalNotice,
    entity::util::versioned::Versioned,
    proto::api::v1::{self, server_message},
    server::routes::v1::{
        _entity::{gbfs::GbfsStation, map_stop::MapStop, vehicle::Vehicle},
        admin_notifications::ToastType,
    },
};

/// The wire format of one WebSocket connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WireFormat {
    Cbor,
    Protobuf,
}

/// A server message in every wire format, so that connections share the bytes.
#[derive(Debug, Clone, Hash)]
pub struct Frame {
    cbor: Bytes,
    protobuf: Bytes,
}

impl Frame {
    pub fn bytes(&self, format: WireFormat) -> Bytes {
        match format {
            WireFormat::Cbor => self.cbor.clone(),
            WireFormat::Protobuf => self.protobuf.clone(),
        }
    }

    pub fn content_hash(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        self.hash(&mut hasher);
        hasher.finish()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Broadcast {
    Vehicles(#[serde(serialize_with = "vehicle_rows")] Vec<Vehicle>),
    ActiveStops(Vec<String>),
    Notices(Vec<GlobalNotice>),
    /// Per-account notices (full replacement of that account's notice set).
    UserNotices(Vec<GlobalNotice>),
    Toast(ToastData),
    GbfsStations(#[serde(serialize_with = "gbfs_station_rows")] Vec<GbfsStation>),
    SimpleStops(Vec<MapStop>),
    /// The connection's full feature-flag set (only enabled flags, mapped to
    /// `true`). Whole-map replacement.
    FeatureFlags(HashMap<String, bool>),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToastData {
    pub message: String,
    #[serde(rename = "type")]
    pub toast_type: ToastType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<u32>,
}

impl Broadcast {
    pub fn into_frame(self) -> Result<Frame, EncodeError<Infallible>> {
        let versioned = Versioned::new(1, self);
        let cbor = minicbor_serde::to_vec(&versioned)?.into();
        let protobuf = v1::ServerMessage {
            message: Some(versioned.data.into()),
        };

        Ok(Frame {
            cbor,
            protobuf: protobuf.encode_to_vec().into(),
        })
    }
}

fn vehicle_rows<S>(vehicles: &[Vehicle], serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    serializer.collect_seq(vehicles.iter().map(Vehicle::to_simple))
}

fn gbfs_station_rows<S>(stations: &[GbfsStation], serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    serializer.collect_seq(stations.iter().map(GbfsStation::to_simple))
}

impl From<Broadcast> for server_message::Message {
    fn from(broadcast: Broadcast) -> Self {
        match broadcast {
            Broadcast::Vehicles(vehicles) => Self::Vehicles(v1::VehicleList {
                vehicles: vehicles.into_iter().map(Into::into).collect(),
            }),
            Broadcast::ActiveStops(stop_ids) => Self::ActiveStops(v1::ActiveStops { stop_ids }),
            Broadcast::Notices(notices) => Self::Notices(notices.into()),
            Broadcast::UserNotices(notices) => Self::AccountNotices(notices.into()),
            Broadcast::Toast(toast) => Self::Toast(v1::Toast {
                message: toast.message,
                r#type: toast.toast_type.into(),
                duration: toast.duration,
            }),
            Broadcast::GbfsStations(stations) => Self::GbfsStations(v1::GbfsStationList {
                stations: stations.into_iter().map(Into::into).collect(),
            }),
            Broadcast::SimpleStops(stops) => Self::MapStops(v1::MapStopList {
                stops: stops.iter().map(Into::into).collect(),
            }),
            Broadcast::FeatureFlags(flags) => Self::FeatureFlags(v1::FeatureFlags {
                enabled: flags
                    .into_iter()
                    .filter_map(|(key, enabled)| enabled.then_some(key))
                    .collect(),
            }),
        }
    }
}

impl From<Vec<GlobalNotice>> for v1::NoticeList {
    fn from(notices: Vec<GlobalNotice>) -> Self {
        Self {
            notices: notices
                .into_iter()
                .map(|notice| v1::Notice {
                    id: notice.id,
                    text: notice.text,
                    severity: notice.severity.into(),
                })
                .collect(),
        }
    }
}
