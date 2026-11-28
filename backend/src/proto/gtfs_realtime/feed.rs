use std::sync::{Arc, LazyLock};

use tokio::sync::watch;

use super::data::transit_realtime::FeedMessage;

static FEED: LazyLock<watch::Sender<Option<Arc<FeedMessage>>>> =
    LazyLock::new(|| watch::channel(None).0);

pub(super) const METADATA_NAME: &str = "gtfs_realtime_fetch";

pub(super) fn feed_sender() -> watch::Sender<Option<Arc<FeedMessage>>> {
    FEED.clone()
}

pub(super) fn publish_feed(
    output: &watch::Sender<Option<Arc<FeedMessage>>>,
    incoming: FeedMessage,
    forced: bool,
) -> bool {
    let timestamp = incoming.header.timestamp();
    output.send_if_modified(|current| {
        let previous = current.as_ref().map_or(0, |feed| feed.header.timestamp());
        if timestamp > previous || (forced && timestamp == previous && timestamp != 0) {
            *current = Some(Arc::new(incoming));
            return true;
        }
        false
    })
}

pub async fn get_cached_feed() -> Option<Arc<FeedMessage>> {
    FEED.borrow().clone()
}

pub fn subscribe_feed() -> watch::Receiver<Option<Arc<FeedMessage>>> {
    FEED.subscribe()
}

pub async fn wait_for_feed_update() -> Arc<FeedMessage> {
    let mut updates = subscribe_feed();
    loop {
        let feed = updates.borrow_and_update().clone();
        if let Some(feed) = feed {
            return feed;
        }
        updates.changed().await.expect("feed sender remains alive");
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::watch;

    use super::{FeedMessage, publish_feed};

    #[test]
    fn coordinated_feed_keeps_the_newest_timestamp() {
        let (feed, rx) = watch::channel(None);
        let snapshot = |timestamp| FeedMessage {
            header: super::super::data::transit_realtime::FeedHeader {
                timestamp: Some(timestamp),
                ..Default::default()
            },
            ..Default::default()
        };

        assert!(publish_feed(&feed, snapshot(20), false));
        assert!(!publish_feed(&feed, snapshot(20), false));
        assert!(!publish_feed(&feed, snapshot(19), true));
        assert!(publish_feed(&feed, snapshot(20), true));
        assert_eq!(
            rx.borrow()
                .as_ref()
                .expect("published feed")
                .header
                .timestamp(),
            20
        );
    }
}
