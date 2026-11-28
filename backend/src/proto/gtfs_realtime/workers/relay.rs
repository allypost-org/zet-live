use std::{sync::Arc, time::Duration};

use axum::body::Bytes;
use serde::{Deserialize, Serialize};
use tokio::{
    sync::Mutex,
    task::JoinSet,
    time::{Instant, sleep_until},
};
use tracing::{debug, trace};

use super::scheduler::{Job, JobId};
use crate::http_client::{HTTP_CLIENT, retry_after};

pub(super) const MAX_FEED_BYTES: usize = 16 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) enum Outcome {
    Feed(Bytes),
    Failed(Failure),
}

#[derive(Deserialize, Serialize)]
pub(super) struct Failure {
    pub id: JobId,
    pub reason: String,
    pub retry_after: Option<Duration>,
}

#[derive(Default)]
pub(super) struct Relay {
    realtime_url: Option<url::Url>,
    last_start: Arc<Mutex<Option<Instant>>>,
}

impl Relay {
    pub fn new(realtime_url: Option<url::Url>) -> Self {
        Self {
            realtime_url,
            ..Self::default()
        }
    }

    pub fn start(&self, jobs: &mut JoinSet<(JobId, Outcome)>, mut job: Job) {
        if let Some(url) = &self.realtime_url {
            job.url.clone_from(url);
        }
        jobs.abort_all();
        let last_start = Arc::clone(&self.last_start);
        jobs.spawn(async move {
            {
                let mut last_start = last_start.lock().await;
                if let Some(last) = *last_start {
                    let deadline = last + job.interval;
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if !remaining.is_zero() {
                        trace!(
                            job = %job.id,
                            ?remaining,
                            "Waiting for worker fetch interval"
                        );
                    }
                    sleep_until(deadline).await;
                }
                *last_start = Some(Instant::now());
            }
            let outcome = fetch(&job).await.unwrap_or_else(|failure| {
                debug!(job = %job.id, reason = %failure.reason, "Realtime fetch failed");
                Outcome::Failed(failure)
            });
            (job.id, outcome)
        });
    }
}

async fn fetch(job: &Job) -> Result<Outcome, Failure> {
    let started = Instant::now();
    debug!(
        job = %job.id,
        host = job.url.host_str(),
        "Fetching realtime feed"
    );
    let mut response = HTTP_CLIENT
        .get(job.url.clone())
        .timeout(FETCH_TIMEOUT)
        .send()
        .await
        .map_err(|error| failure(job, error.without_url().to_string(), None))?;
    let backoff = retry_after(&response);
    trace!(
        job = %job.id,
        status = %response.status(),
        retry_after = ?backoff,
        elapsed = ?started.elapsed(),
        "Received realtime feed response"
    );
    response
        .error_for_status_ref()
        .map_err(|error| failure(job, error.without_url().to_string(), backoff))?;

    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| failure(job, error.without_url().to_string(), None))?
    {
        if bytes.len() + chunk.len() > MAX_FEED_BYTES {
            return Err(failure(
                job,
                "Protobuf feed exceeds the size limit".into(),
                None,
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    debug!(job = %job.id, bytes = bytes.len(), elapsed = ?started.elapsed(), "Fetched realtime feed");
    Ok(Outcome::Feed(bytes.into()))
}

const fn failure(job: &Job, reason: String, retry_after: Option<Duration>) -> Failure {
    Failure {
        id: job.id,
        reason,
        retry_after,
    }
}
