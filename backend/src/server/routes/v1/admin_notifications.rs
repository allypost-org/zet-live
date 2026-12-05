use std::{
    net::IpAddr,
    sync::{Arc, LazyLock},
};

use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use tracing::debug;

use super::ws::message::{Broadcast, Frame, ToastData};

pub static ADMIN_NOTIFICATION_TX: LazyLock<broadcast::Sender<Arc<AdminNotification>>> =
    LazyLock::new(|| {
        let (tx, _) = broadcast::channel(256);
        tx
    });

pub fn get_admin_notification_receiver() -> broadcast::Receiver<Arc<AdminNotification>> {
    ADMIN_NOTIFICATION_TX.subscribe()
}

#[derive(Debug, Clone, Deserialize)]
pub struct ToastPayload {
    pub message: String,
    #[serde(rename = "type", default = "default_toast_type")]
    pub toast_type: ToastType,
    #[serde(default)]
    pub duration: Option<u32>,
    #[serde(default = "default_target")]
    pub target: NotificationTarget,
    #[serde(default)]
    pub ips: Vec<IpAddr>,
    #[serde(default)]
    pub account: Option<String>,
}

const fn default_toast_type() -> ToastType {
    ToastType::Info
}

const fn default_target() -> NotificationTarget {
    NotificationTarget::All
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, prost::Enumeration)]
#[serde(rename_all = "camelCase")]
pub enum ToastType {
    Info = 0,
    Success = 1,
    Warning = 2,
    Error = 3,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NotificationTarget {
    All,
    Ips,
    Account,
}

pub enum AdminNotification {
    Toast {
        frame: Frame,
        target: NotificationTarget,
        ips: Vec<IpAddr>,
        account: Option<String>,
    },
    SessionRevoked {
        user_id: String,
        session_id: String,
    },
}

pub async fn send_notification(payload: ToastPayload) {
    let toast = Broadcast::Toast(ToastData {
        message: payload.message,
        toast_type: payload.toast_type,
        duration: payload.duration,
    });
    let Ok(frame) = toast.into_frame() else {
        tracing::warn!("Failed to serialize toast payload");
        return;
    };

    let notification = Arc::new(AdminNotification::Toast {
        frame,
        target: payload.target,
        ips: payload.ips,
        account: payload.account,
    });

    let receiver_count = ADMIN_NOTIFICATION_TX.send(notification).unwrap_or(0);
    debug!(receiver_count, "Admin notification sent");
}
