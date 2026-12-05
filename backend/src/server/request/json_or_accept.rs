use accept_header::Accept;
use axum::{
    http::{HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
};
use mime::Mime;
use prost::bytes::{BufMut, BytesMut};
use reqwest::header;
use serde::Serialize;

use crate::server::error::ApiError;

/// A response body that has a protobuf message.
pub trait IntoProtobuf {
    /// Returns the encoded message.
    fn into_protobuf(self) -> Vec<u8>;
}

/// Responds with CBOR or protobuf when the `Accept` header prefers it, otherwise
/// with JSON.
pub struct JsonOrAccept<T>(pub T, pub HeaderMap);

impl<T> IntoResponse for JsonOrAccept<T>
where
    T: Serialize + IntoProtobuf,
{
    fn into_response(self) -> Response {
        match Format::from_headers(&self.1) {
            Format::Json => into_json_response(self.0),
            Format::Cbor => into_cbor_response(self.0),
            Format::Protobuf => (
                [(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/x-protobuf"),
                )],
                self.0.into_protobuf(),
            )
                .into_response(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Format {
    Json,
    Cbor,
    Protobuf,
}

impl Format {
    fn from_headers(headers: &HeaderMap) -> Self {
        headers
            .get(header::ACCEPT)
            .and_then(|accept| accept.to_str().ok())
            .and_then(|accept| accept.parse::<Accept>().ok())
            .and_then(|accept| {
                // `Accept` sorts the types by weight, highest first.
                accept
                    .types
                    .iter()
                    .filter(|media_type| media_type.weight.is_none_or(|weight| weight > 0.0))
                    .find_map(|media_type| Self::from_mime(&media_type.mime))
            })
            .unwrap_or(Self::Json)
    }

    fn from_mime(mime: &Mime) -> Option<Self> {
        match mime.essence_str() {
            "application/json" => Some(Self::Json),
            "application/cbor" => Some(Self::Cbor),
            "application/protobuf" | "application/x-protobuf" => Some(Self::Protobuf),
            _ => None,
        }
    }
}

fn into_json_response<T>(value: T) -> Response
where
    T: Serialize,
{
    // Use a small initial capacity of 128 bytes like serde_json::to_vec
    // https://docs.rs/serde_json/1.0.82/src/serde_json/ser.rs.html#2189
    let mut buf = BytesMut::with_capacity(128).writer();
    match serde_json::to_writer(&mut buf, &value) {
        Ok(()) => (
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            )],
            buf.into_inner().freeze(),
        )
            .into_response(),
        Err(err) => ApiError::internal(err.to_string()).into_response(),
    }
}

fn into_cbor_response<T>(value: T) -> Response
where
    T: Serialize,
{
    let mut v = Vec::with_capacity(128);
    match value.serialize(&mut minicbor_serde::Serializer::new(&mut v)) {
        Ok(()) => (
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/cbor"),
            )],
            v,
        )
            .into_response(),
        Err(err) => ApiError::internal(err.to_string()).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_follows_the_accept_header() {
        for (accept, expected) in [
            ("application/cbor,application/json", Format::Cbor),
            ("text/html, application/cbor", Format::Cbor),
            (
                "application/json;q=0.5, application/x-protobuf",
                Format::Protobuf,
            ),
            ("application/cbor;q=0, */*", Format::Json),
            ("application/json, text/plain, */*", Format::Json),
            // Some Java clients send this invalid `*` by default.
            ("text/html, *; q=.2, */*; q=.2", Format::Json),
        ] {
            let headers =
                HeaderMap::from_iter([(header::ACCEPT, HeaderValue::from_static(accept))]);
            assert_eq!(Format::from_headers(&headers), expected, "{accept}");
        }
    }
}
