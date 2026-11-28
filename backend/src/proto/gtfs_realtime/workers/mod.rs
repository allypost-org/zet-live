mod name;
mod relay;
mod scheduler;
mod transport;

use std::{
    future::pending,
    net::SocketAddr,
    sync::{Arc, OnceLock},
    time::Duration,
};

use anyhow::Context as _;
use axum::body::Bytes;
pub use name::WorkerName;
use prost::Message as _;
pub use scheduler::WorkerSummary;
use tokio::{
    net::TcpListener,
    sync::{Mutex, MutexGuard, Notify, watch},
    task::JoinSet,
    time::{Instant, sleep_until},
};
use tracing::{debug, error, info, warn};
pub use transport::run_worker;

use self::{
    relay::{Failure, Outcome, Relay},
    scheduler::{Job, JobId, Scheduler, Settings, WorkerId, WorkerSource},
};
use super::{
    data::transit_realtime::FeedMessage,
    feed::{METADATA_NAME, feed_sender, publish_feed},
};
use crate::{
    admin::{
        metadata::{MetadataEntry, write_metadata},
        settings::AdminSettings,
    },
    cli::{Config, ServerConfig},
};

static POOL: OnceLock<Arc<Pool>> = OnceLock::new();

pub async fn start(config: &ServerConfig, admin_settings: &AdminSettings) -> anyhow::Result<()> {
    let interval = Config::global()
        .global
        .data_fetcher
        .data_fetch_interval
        .to_duration(&jiff::Zoned::now())
        .context("Invalid realtime poll interval")?
        .unsigned_abs();
    anyhow::ensure!(
        !interval.is_zero(),
        "Realtime poll interval must be positive"
    );

    let ingest = match &config.protobuf_ingest_api_key {
        Some(key) => {
            let listener = TcpListener::bind(config.protobuf_ingest_bind_to)
                .await
                .with_context(|| {
                    format!(
                        "Failed to bind protobuf ingest API to {}",
                        config.protobuf_ingest_bind_to
                    )
                })?;
            Some((listener, key))
        }
        None => None,
    };

    let (pool, mut metadata) = Pool::new(
        interval,
        Settings::from_admin(admin_settings),
        feed_sender(),
    );
    let pool = Arc::new(pool);
    POOL.set(Arc::clone(&pool))
        .map_err(|_| anyhow::anyhow!("Realtime worker pool already initialized"))?;

    if config.disable_realtime_fetch {
        if ingest.is_none() {
            warn!("Local realtime fetching is disabled and no ingest key is set");
        }
    } else {
        let name = config.worker_name.clone().or_else(WorkerName::from_machine);
        let (id, assignments) = pool.register(WorkerSource::Local, name).await;
        tokio::spawn(Arc::clone(&pool).run_local(id, assignments));
    }

    tokio::spawn(Arc::clone(&pool).run());
    tokio::spawn(async move {
        loop {
            let entry = metadata.borrow_and_update().clone();
            if let Some(entry) = entry {
                write_metadata(METADATA_NAME, &entry).await;
            }
            if metadata.changed().await.is_err() {
                break;
            }
        }
    });

    let Some((listener, key)) = ingest else {
        return Ok(());
    };
    let router = transport::router(key.as_str(), pool);
    info!(address = %listener.local_addr()?, "Protobuf ingest API listening");
    tokio::spawn(async move {
        if let Err(error) = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        {
            error!(%error, "Protobuf ingest API stopped");
        }
    });
    Ok(())
}

pub async fn worker_list() -> Vec<WorkerSummary> {
    match POOL.get() {
        Some(pool) => pool.scheduler().await.worker_list(),
        None => Vec::new(),
    }
}

pub async fn settings_changed(settings: &AdminSettings) {
    if let Some(pool) = POOL.get() {
        pool.update_settings(Settings::from_admin(settings)).await;
    }
}

pub async fn force_sync() {
    if let Some(pool) = POOL.get() {
        pool.scheduler().await.force();
        pool.wake.notify_one();
    }
}

impl Settings {
    fn from_admin(settings: &AdminSettings) -> Self {
        Self {
            url: settings.realtime_url.clone().unwrap_or_else(|| {
                Config::global()
                    .global
                    .data_fetcher
                    .data_fetch_endpoint
                    .clone()
            }),
            paused: settings.realtime_paused.unwrap_or(false),
        }
    }
}

type FeedSender = watch::Sender<Option<Arc<FeedMessage>>>;

struct Pool {
    state: Mutex<Scheduler>,
    wake: Notify,
    feed: FeedSender,
    metadata: watch::Sender<Option<MetadataEntry>>,
}

impl Pool {
    fn new(
        interval: Duration,
        settings: Settings,
        feed: FeedSender,
    ) -> (Self, watch::Receiver<Option<MetadataEntry>>) {
        let (metadata, receiver) = watch::channel(settings.paused.then(MetadataEntry::paused));
        let pool = Self {
            state: Mutex::new(Scheduler::new(interval, settings)),
            wake: Notify::new(),
            feed,
            metadata,
        };
        (pool, receiver)
    }

    async fn scheduler(&self) -> MutexGuard<'_, Scheduler> {
        self.state.lock().await
    }

    async fn register(
        &self,
        source: WorkerSource,
        name: Option<WorkerName>,
    ) -> (WorkerId, watch::Receiver<Option<Job>>) {
        let worker = self.scheduler().await.register(source, name);
        self.wake.notify_one();
        worker
    }

    async fn unregister(&self, id: WorkerId) {
        if self.scheduler().await.unregister(id) {
            self.metadata.send_replace(Some(
                MetadataEntry::error().with_error_message("Realtime worker disconnected".into()),
            ));
        }
        self.wake.notify_one();
    }

    async fn update_settings(&self, settings: Settings) {
        let paused = settings.paused;
        if self.scheduler().await.update_settings(settings) {
            if paused {
                self.metadata.send_replace(Some(MetadataEntry::paused()));
            }
            self.wake.notify_one();
        }
    }

    async fn complete(&self, worker: WorkerId, job: JobId, outcome: Outcome) {
        let now = Instant::now();
        let result = match outcome {
            Outcome::Feed(bytes) => Ok(decode(bytes).await),
            Outcome::Failed(failure) => Err(failure),
        };

        let completion = {
            let mut scheduler = self.scheduler().await;
            let completion = scheduler.complete(worker, job, now);
            if completion.is_some()
                && let Err(Failure {
                    retry_after: Some(delay),
                    ..
                }) = &result
            {
                scheduler.back_off(worker, now, *delay);
            }
            completion
        };
        let Some(completion) = completion else {
            return;
        };

        let status = match result {
            Ok(Ok(feed)) => {
                let count = feed.entity.len() as u64;
                if publish_feed(&self.feed, feed, completion.forced) {
                    MetadataEntry::success().with_records_processed(count)
                } else {
                    MetadataEntry::skipped()
                }
            }
            Ok(Err(error)) => MetadataEntry::error().with_error_message(error),
            Err(failure) => {
                warn!(%worker, %job, reason = %failure.reason, "Realtime worker fetch failed");
                MetadataEntry::error().with_error_message(failure.reason)
            }
        };
        self.metadata
            .send_replace(Some(status.with_duration(completion.elapsed)));
        self.wake.notify_one();
    }

    async fn run(self: Arc<Self>) {
        loop {
            let deadline = {
                let now = Instant::now();
                let mut scheduler = self.scheduler().await;
                if scheduler.expire(now) {
                    self.metadata.send_replace(Some(
                        MetadataEntry::error()
                            .with_error_message("Realtime worker assignment expired".into()),
                    ));
                }
                if let Some(worker) = scheduler.poll(now) {
                    debug!(%worker, "Assigned realtime fetch slot");
                    self.metadata
                        .send_replace(Some(MetadataEntry::in_progress()));
                }
                scheduler.next_wake(now)
            };
            tokio::select! {
                () = wait_until(deadline) => {},
                () = self.wake.notified() => {},
            }
        }
    }

    async fn run_local(
        self: Arc<Self>,
        id: WorkerId,
        mut assignments: watch::Receiver<Option<Job>>,
    ) {
        let relay = Relay::default();
        let mut jobs = JoinSet::new();
        loop {
            let assignment = assignments.borrow_and_update().clone();
            if let Some(job) = assignment {
                relay.start(&mut jobs, job);
            } else {
                jobs.abort_all();
            }
            loop {
                tokio::select! {
                    biased;
                    result = assignments.changed() => {
                        if result.is_err() {
                            return;
                        }
                        break;
                    },
                    Some(result) = jobs.join_next() => {
                        if let Ok((job, outcome)) = result {
                            self.complete(id, job, outcome).await;
                        }
                    },
                }
            }
        }
    }
}

/// Decodes on the blocking pool, because a feed can be up to `MAX_FEED_BYTES`.
async fn decode(bytes: Bytes) -> Result<FeedMessage, String> {
    tokio::task::spawn_blocking(move || FeedMessage::decode(bytes))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

async fn wait_until(deadline: Option<Instant>) {
    if let Some(deadline) = deadline {
        sleep_until(deadline).await;
    } else {
        pending::<()>().await;
    }
}
