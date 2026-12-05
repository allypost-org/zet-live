use axum::{http::HeaderMap, response::IntoResponse};
use prost::Message;

use crate::{
    proto::gtfs_realtime::{
        data::transit_realtime::{FeedEntity, FeedHeader, FeedMessage},
        feed::get_cached_feed,
    },
    server::request::{IntoProtobuf, JsonOrAccept},
};

impl IntoProtobuf for &FeedMessage {
    fn into_protobuf(self) -> Vec<u8> {
        self.encode_to_vec()
    }
}

/// The response before the first feed update. GTFS Realtime requires a header, so
/// an empty body is not a valid message.
impl IntoProtobuf for [FeedEntity; 0] {
    fn into_protobuf(self) -> Vec<u8> {
        FeedMessage {
            header: FeedHeader {
                gtfs_realtime_version: "2.0".to_string(),
                ..Default::default()
            },
            ..Default::default()
        }
        .encode_to_vec()
    }
}

pub async fn get_feed(headers: HeaderMap) -> impl IntoResponse {
    let Some(feed) = get_cached_feed().await else {
        return JsonOrAccept::<[FeedEntity; 0]>([], headers).into_response();
    };

    JsonOrAccept(feed.as_ref(), headers).into_response()
}
