use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
};

use axum::body::Bytes;
use prost::Message;

use crate::{
    admin::settings::GlobalNotice,
    proto::api::v1::{self, server_message},
    server::routes::v1::{
        _entity::{gbfs::GbfsStation, map_stop::MapStop, vehicle::Vehicle},
        admin_notifications::ToastType,
    },
};

/// An encoded server message, so that connections share the bytes.
#[derive(Debug, Clone, Hash)]
pub struct Frame(Bytes);

impl Frame {
    pub fn bytes(&self) -> Bytes {
        self.0.clone()
    }

    pub fn content_hash(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        self.hash(&mut hasher);
        hasher.finish()
    }
}

#[derive(Debug)]
pub enum Broadcast {
    Vehicles(Vec<Vehicle>),
    ActiveStops(Vec<String>),
    Notices(Vec<GlobalNotice>),
    /// Per-account notices (full replacement of that account's notice set).
    UserNotices(Vec<GlobalNotice>),
    Toast(ToastData),
    GbfsStations(Vec<GbfsStation>),
    SimpleStops(Vec<MapStop>),
    /// The connection's full feature-flag set (only enabled flags, mapped to
    /// `true`). Whole-map replacement.
    FeatureFlags(HashMap<String, bool>),
}

#[derive(Debug)]
pub struct ToastData {
    pub message: String,
    pub toast_type: ToastType,
    pub duration: Option<u32>,
}

impl Broadcast {
    pub fn into_frame(self) -> Frame {
        let message = v1::ServerMessage {
            message: Some(self.into()),
        };
        Frame(message.encode_to_vec().into())
    }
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
