use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Arc, LazyLock},
    time::Duration,
};

use axum::{
    body::Bytes,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, Utf8Bytes, WebSocket},
    },
    response::IntoResponse,
};
use axum_client_ip::ClientIp;
use futures::{SinkExt, StreamExt, stream::SplitSink};
use prost::Message as _;
use tokio::{
    sync::{RwLock, broadcast},
    time,
};
use tracing::{debug, error, trace, warn};

use self::message::{Broadcast, Frame, WireFormat};
use super::{
    INITIAL_STATE, V1AppState,
    admin_notifications::{AdminNotification, NotificationTarget, get_admin_notification_receiver},
};
use crate::{auth::session, proto::api::v1, server::routes::v1::Transmission};

pub mod message;

pub static WS_CONNECTIONS: LazyLock<Arc<RwLock<HashMap<IpAddr, u32>>>> =
    LazyLock::new(|| Arc::new(RwLock::new(HashMap::new())));

#[derive(Debug, serde::Deserialize)]
#[serde(tag = "t", content = "d", rename_all = "kebab-case")]
enum ClientMessage {
    Auth(Option<String>),
}

#[derive(Debug, serde::Deserialize)]
struct ClientEnvelope {
    #[serde(rename = "v")]
    version: u64,
    #[serde(flatten)]
    message: ClientMessage,
}

const CLIENT_PROTOCOL_VERSION: u64 = 1;

impl ClientMessage {
    fn parse(message: &Message, format: WireFormat) -> Option<Self> {
        match (format, message) {
            (WireFormat::Cbor, Message::Text(text)) => {
                let envelope = serde_json::from_str::<ClientEnvelope>(text).ok()?;
                (envelope.version == CLIENT_PROTOCOL_VERSION).then_some(envelope.message)
            }
            (WireFormat::Protobuf, Message::Binary(bytes)) => {
                match v1::ClientMessage::decode(bytes.clone()).ok()?.message? {
                    v1::client_message::Message::Authenticate(auth) => {
                        Some(Self::Auth(auth.session_token))
                    }
                }
            }
            _ => None,
        }
    }
}

/// Serves browser tabs that still run the previous frontend.
pub async fn cbor_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<V1AppState>>,
    ClientIp(ip): ClientIp,
) -> impl IntoResponse {
    ws.on_upgrade(move |stream| websocket(stream, ip, state, WireFormat::Cbor))
}

pub async fn protobuf_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<V1AppState>>,
    ClientIp(ip): ClientIp,
) -> impl IntoResponse {
    ws.on_upgrade(move |stream| websocket(stream, ip, state, WireFormat::Protobuf))
}

/// The sending half of a connection.
struct ClientSender {
    sink: SplitSink<WebSocket, Message>,
    format: WireFormat,
}

impl ClientSender {
    async fn send(&mut self, frame: &Frame) -> Result<(), axum::Error> {
        self.sink
            .send(Message::Binary(frame.bytes(self.format)))
            .await
    }

    async fn send_session_revoked(&mut self) -> Result<(), axum::Error> {
        let message = match self.format {
            WireFormat::Cbor => Message::Text(Utf8Bytes::from_static(
                r#"{"v":1,"d":{"sessionRevoked":true}}"#,
            )),
            WireFormat::Protobuf => {
                let message = v1::ServerMessage {
                    message: Some(v1::server_message::Message::SessionRevoked(
                        v1::SessionRevoked {},
                    )),
                };
                Message::Binary(message.encode_to_vec().into())
            }
        };
        self.sink.send(message).await
    }
}

async fn handle_admin_notification(
    notification: &AdminNotification,
    addr: IpAddr,
    user_id: Option<&str>,
    session_id: Option<&str>,
    sender: &mut ClientSender,
) -> bool {
    match notification {
        AdminNotification::Toast {
            frame,
            target,
            ips,
            account,
        } => {
            let should_send = match target {
                NotificationTarget::All => true,
                NotificationTarget::Ips => ips.contains(&addr),
                NotificationTarget::Account => account.as_deref() == user_id,
            };

            if !should_send {
                return true;
            }

            sender.send(frame).await.is_ok()
        }
        AdminNotification::SessionRevoked {
            user_id: target_user,
            session_id: target_session,
        } => {
            if Some(target_user.as_str()) != user_id || Some(target_session.as_str()) != session_id
            {
                return true;
            }

            sender.send_session_revoked().await.is_ok()
        }
    }
}

#[allow(clippy::too_many_lines)]
async fn websocket(stream: WebSocket, addr: IpAddr, state: Arc<V1AppState>, format: WireFormat) {
    trace!(?stream, "Websocket opened");
    debug!(?addr, "Websocket opened");
    WS_CONNECTIONS
        .write()
        .await
        .entry(addr)
        .and_modify(|x| *x += 1)
        .or_insert(1);
    let (sink, mut receiver) = stream.split();
    let mut sender = ClientSender { sink, format };

    let mut user_id = None;
    let mut session_id = None;
    let mut flag_rx = state.flag_changes.subscribe();
    // Subscribe before the initial snapshot. A receiver only sees transmissions
    // published after it subscribes, so subscribing later would lose anything
    // sent while the snapshot frames were being written. Those later frames can
    // repeat a snapshot entry, which is harmless because every kind replaces
    // the client's whole state.
    let mut transmission_rx = state.get_transmission_receiver();

    if !send_full_state(None, &mut sender).await {
        cleanup_connection(addr).await;
        return;
    }
    if !send_feature_flags(user_id.as_deref(), &mut sender).await {
        cleanup_connection(addr).await;
        return;
    }

    let mut ping_interval = {
        #[allow(clippy::cast_sign_loss)]
        let interval = (30_000 + rand::random_range(-5_000_i64..5_000)) as u64;
        time::interval(Duration::from_millis(interval))
    };
    let mut notification_rx = get_admin_notification_receiver();

    loop {
        tokio::select! {
            result = flag_rx.changed() => {
                if result.is_err() {
                    break;
                }
                flag_rx.borrow_and_update();
                if !send_feature_flags(user_id.as_deref(), &mut sender).await {
                    break;
                }
            }
            _ = ping_interval.tick() => {
                debug!(?addr, "Pinging client");
                if sender
                    .sink
                    .send(Message::Ping(Bytes::from_static(&[1, 2, 3])))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            result = transmission_rx.recv() => {
                let transmission = match result {
                    Ok(t) => t,
                    Err(broadcast::error::RecvError::Lagged(count)) => {
                        warn!(count, "Transmission channel lagged, resending full state");
                        drain_transmissions(&mut transmission_rx);
                        if !send_full_state(user_id.as_deref(), &mut sender).await {
                            break;
                        }
                        continue;
                    }
                    Err(e) => {
                        warn!(?e, "Error waiting for transmission");
                        break;
                    }
                };

                if !handle_transmission(&transmission, addr, user_id.as_deref(), &mut sender).await {
                    break;
                }
            }
            result = notification_rx.recv() => {
                let notification = match result {
                    Ok(n) => n,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(count)) => {
                        warn!(count, "Admin notification channel lagged");
                        continue;
                    }
                    Err(e) => {
                        warn!(?e, "Admin notification channel closed");
                        break;
                    }
                };

                if !handle_admin_notification(
                    &notification,
                    addr,
                    user_id.as_deref(),
                    session_id.as_deref(),
                    &mut sender,
                )
                .await
                {
                    break;
                }
            }
            msg = receiver.next() => {
                match msg {
                    Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => {
                        let Some(message) = ClientMessage::parse(&message, format) else {
                            warn!(?addr, "Malformed client message");
                            continue;
                        };
                        if let Some(new_state) = handle_client_message(message, addr, &mut sender).await {
                            match new_state {
                                AuthState::Authenticated { user_id: uid, session_id: sid } => {
                                    user_id = Some(uid);
                                    session_id = Some(sid);
                                }
                                AuthState::Unauthenticated => {
                                    user_id = None;
                                    session_id = None;
                                }
                            }
                            if !send_feature_flags(user_id.as_deref(), &mut sender).await {
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        debug!(?addr, "Client closed WS");
                        break;
                    }
                    other => {
                        trace!(?other, "Received unhandled message");
                    }
                }
            }
        }
    }

    cleanup_connection(addr).await;

    debug!(?addr, "Websocket closed");
}

async fn handle_transmission(
    transmission: &Transmission,
    addr: IpAddr,
    user_id: Option<&str>,
    sender: &mut ClientSender,
) -> bool {
    match transmission {
        Transmission::BroadcastToAll(frame) => {
            trace!(to = ?addr, "Broadcasting data");
            sender.send(frame).await.is_ok()
        }
        Transmission::UserNotice {
            user_id: target,
            frame,
        } => {
            if Some(target.as_str()) != user_id {
                return true;
            }
            trace!(to = ?addr, "Sending per-account notice");
            sender.send(frame).await.is_ok()
        }
    }
}

/// Discard the transmissions queued for a lagging connection, before the caller
/// resends the full snapshot. Every broadcast replaces its `INITIAL_STATE` entry
/// before it is published, so a transmission queued before the snapshot is read
/// is already reflected in it. Draining first therefore never drops a newer
/// value, and keeps an older frame from arriving after the snapshot and moving
/// the client backwards. A producer that outruns the drain stops it early by
/// lagging again, which the next receive detects and recovers from.
fn drain_transmissions(rx: &mut broadcast::Receiver<Arc<Transmission>>) {
    while rx.try_recv().is_ok() {}
}

async fn send_feature_flags(user_id: Option<&str>, sender: &mut ClientSender) -> bool {
    let flags = Broadcast::FeatureFlags(crate::feature_flags::enabled_map(user_id));
    let Ok(frame) = flags.into_frame() else {
        warn!("Failed to serialize feature-flags broadcast");
        return false;
    };
    sender.send(&frame).await.is_ok()
}

async fn cleanup_connection(addr: IpAddr) {
    let mut ws_connections = WS_CONNECTIONS.write().await;
    if let Some(count) = ws_connections.get_mut(&addr) {
        *count = count.saturating_sub(1);
        if *count == 0 {
            ws_connections.remove(&addr);
        }
    }
}

enum AuthState {
    Authenticated { user_id: String, session_id: String },
    Unauthenticated,
}
async fn handle_client_message(
    message: ClientMessage,
    addr: IpAddr,
    sender: &mut ClientSender,
) -> Option<AuthState> {
    match message {
        ClientMessage::Auth(Some(token)) => match session::lookup_session(&token).await {
            Ok(Some(session_row)) => {
                debug!(
                    ?addr,
                    user_id = %session_row.user_id,
                    session_id = %session_row.id,
                    "WS connection authenticated"
                );
                if let Err(e) = send_user_notices(sender, &session_row.user_id).await {
                    warn!(?e, ?addr, "Failed to send user notices after auth");
                }
                Some(AuthState::Authenticated {
                    user_id: session_row.user_id,
                    session_id: session_row.id,
                })
            }
            Ok(None) => {
                warn!(?addr, "Invalid auth token over WS");
                None
            }
            Err(e) => {
                error!(?e, ?addr, "DB error during WS auth");
                None
            }
        },
        ClientMessage::Auth(None) => {
            debug!(?addr, "WS connection deauthenticated");
            Some(AuthState::Unauthenticated)
        }
    }
}

/// Push every current snapshot entry plus the account's notices, replacing
/// whatever the client already holds. Used when a connection opens and to
/// recover one that lagged behind and missed transmissions.
async fn send_full_state(user_id: Option<&str>, sender: &mut ClientSender) -> bool {
    let snapshots = [
        INITIAL_STATE.vehicles().await.clone(),
        INITIAL_STATE.active_stops().await.clone(),
        INITIAL_STATE.notices().await.clone(),
        INITIAL_STATE.gbfs_stations().await.clone(),
        INITIAL_STATE.simple_stops().await.clone(),
    ];

    for snapshot in snapshots.into_iter().flatten() {
        if sender.send(&snapshot).await.is_err() {
            error!("Error sending full state");
            return false;
        }
    }

    if let Some(user_id) = user_id
        && send_user_notices(sender, user_id).await.is_err()
    {
        error!(%user_id, "Error sending user notices with full state");
        return false;
    }

    true
}

async fn send_user_notices(sender: &mut ClientSender, user_id: &str) -> Result<(), axum::Error> {
    let notices = crate::admin::user_notices::for_user(user_id).await;
    if notices.is_empty() {
        return Ok(());
    }
    let Ok(frame) = Broadcast::UserNotices(notices).into_frame() else {
        return Ok(());
    };
    sender.send(&frame).await
}
