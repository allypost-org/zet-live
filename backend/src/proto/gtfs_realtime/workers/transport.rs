use std::{net::SocketAddr, sync::Arc, time::Duration};

use anyhow::Context as _;
use axum::{
    Router,
    body::Bytes,
    extract::{
        ConnectInfo, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header::AUTHORIZATION},
    response::{IntoResponse, Response},
    routing::get,
};
use futures::{SinkExt as _, StreamExt as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use subtle::ConstantTimeEq as _;
use tokio::{
    net::TcpStream,
    sync::watch,
    task::JoinSet,
    time::{Instant, interval, sleep, sleep_until, timeout},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{
        Message as ClientMessage, client::IntoClientRequest, handshake::client::Request,
    },
};
use tracing::{debug, trace, warn};

use super::{
    Pool, WorkerName,
    relay::{Failure, MAX_FEED_BYTES, Outcome, Relay},
    scheduler::{Job, JobId, WorkerId, WorkerSource},
};
use crate::cli::WorkerConfig;

const PATH: &str = "/internal/realtime/v1";
const NAME_HEADER: &str = "zet-worker-name";
const PING_PERIOD: Duration = Duration::from_secs(10);
const RECEIVE_TIMEOUT: Duration = Duration::from_secs(30);
const SEND_TIMEOUT: Duration = Duration::from_secs(5);
const RECONNECT_DELAY: Duration = Duration::from_secs(2);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Assignment {
    Fetch(Job),
    Cancel,
}

#[derive(Clone)]
struct Ingest {
    key_hash: [u8; 32],
    pool: Arc<Pool>,
}

pub(super) fn router(key: &str, pool: Arc<Pool>) -> Router {
    Router::new().route(PATH, get(upgrade)).with_state(Ingest {
        key_hash: Sha256::digest(key).into(),
        pool,
    })
}

async fn upgrade(
    State(state): State<Ingest>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let accepted = headers
        .get(AUTHORIZATION)
        .and_then(|header| header.as_bytes().strip_prefix(b"Bearer "))
        .is_some_and(|key| bool::from(state.key_hash.ct_eq(&Sha256::digest(key))));
    if !accepted {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let name = match headers.get(NAME_HEADER).map(|value| {
        value
            .to_str()
            .ok()
            .and_then(|value| value.parse::<WorkerName>().ok())
    }) {
        None => None,
        Some(Some(name)) => Some(name),
        Some(None) => return (StatusCode::BAD_REQUEST, "Invalid worker name").into_response(),
    };

    upgrade
        .max_message_size(MAX_FEED_BYTES + JobId::BYTES)
        .max_frame_size(MAX_FEED_BYTES + JobId::BYTES)
        .on_upgrade(move |mut socket| async move {
            let (id, assignments) = state
                .pool
                .register(WorkerSource::Remote { address: peer.ip() }, name.clone())
                .await;
            debug!(worker = %id, name = name.as_ref().map(WorkerName::as_str), %peer, "Realtime worker connected");
            let result = ingest_session(&mut socket, &state.pool, id, assignments).await;
            state.pool.unregister(id).await;
            match result {
                Ok(()) => debug!(worker = %id, %peer, "Realtime worker disconnected"),
                Err(error) => debug!(worker = %id, %peer, %error, "Realtime worker session ended"),
            }
        })
}

async fn ingest_session(
    socket: &mut WebSocket,
    pool: &Pool,
    id: WorkerId,
    mut assignments: watch::Receiver<Option<Job>>,
) -> anyhow::Result<()> {
    let mut heartbeat = interval(PING_PERIOD);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut receive_by = Instant::now() + RECEIVE_TIMEOUT;
    let mut needs_assignment = true;
    loop {
        if needs_assignment {
            let job = assignments.borrow_and_update().clone();
            let assignment = job.map_or(Assignment::Cancel, Assignment::Fetch);
            let command = serde_json::to_string(&assignment)?;
            timeout(SEND_TIMEOUT, socket.send(Message::Text(command.into()))).await??;
        }

        needs_assignment = false;
        tokio::select! {
            result = assignments.changed() => {
                result?;
                needs_assignment = true;
            },
            _ = heartbeat.tick() => {
                timeout(SEND_TIMEOUT, socket.send(Message::Ping(Bytes::new()))).await??;
            },
            () = sleep_until(receive_by) => anyhow::bail!("Realtime worker timed out"),
            message = socket.recv() => {
                let Some(message) = message else { return Ok(()) };
                receive_by = Instant::now() + RECEIVE_TIMEOUT;
                match message? {
                    Message::Binary(bytes) => {
                        let (id_bytes, _) = bytes.split_first_chunk::<{ JobId::BYTES }>()
                            .context("Missing realtime slot ID")?;
                        let job = JobId::from_be_bytes(*id_bytes);
                        pool.complete(id, job, Outcome::Feed(bytes.slice(JobId::BYTES..))).await;
                    },
                    Message::Text(text) => {
                        anyhow::ensure!(text.len() <= 4096, "Realtime failure message is too large");
                        let failure: Failure = serde_json::from_str(text.as_str())?;
                        pool.complete(id, failure.id, Outcome::Failed(failure)).await;
                    },
                    Message::Close(_) => return Ok(()),
                    Message::Ping(_) | Message::Pong(_) => {},
                }
            },
        }
    }
}

fn request(url: &str, key: &str, name: Option<&WorkerName>) -> anyhow::Result<Request> {
    let mut request = url.into_client_request()?;
    let mut header = HeaderValue::from_str(&format!("Bearer {key}"))?;
    header.set_sensitive(true);
    request.headers_mut().insert(AUTHORIZATION, header);
    if let Some(name) = name {
        request
            .headers_mut()
            .insert(NAME_HEADER, HeaderValue::from_str(name.as_str())?);
    }
    Ok(request)
}

pub async fn run_worker(config: &WorkerConfig) -> anyhow::Result<()> {
    let mut endpoint = config.central_url.clone();
    endpoint.set_path(PATH);
    let relay = Relay::new(config.realtime_url.clone());
    let name = config.name.clone().or_else(WorkerName::from_machine);
    debug!(
        central = %config.central_url,
        name = name.as_ref().map(WorkerName::as_str),
        has_realtime_url_override = config.realtime_url.is_some(),
        "Starting realtime worker"
    );
    loop {
        debug!(central = %config.central_url, "Connecting to central");
        let request = request(
            endpoint.as_str(),
            config.protobuf_ingest_api_key.as_str(),
            name.as_ref(),
        )?;
        let started = Instant::now();
        let result = match timeout(SEND_TIMEOUT, connect_async(request)).await {
            Ok(Ok((socket, _))) => {
                debug!(central = %config.central_url, elapsed = ?started.elapsed(), "Connected to central");
                worker_session(socket, &relay).await
            }
            Ok(Err(error)) => Err(error.into()),
            Err(error) => Err(error.into()),
        };
        match result {
            Ok(()) => debug!(central = %config.central_url, "Central closed the connection"),
            Err(error) => {
                warn!(central = %config.central_url, %error, "Realtime worker session ended");
            }
        }
        trace!(delay = ?RECONNECT_DELAY, "Waiting to reconnect to central");
        sleep(RECONNECT_DELAY).await;
    }
}

async fn worker_session(
    mut socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    relay: &Relay,
) -> anyhow::Result<()> {
    let mut jobs = JoinSet::new();
    let mut receive_by = Instant::now() + RECEIVE_TIMEOUT;
    loop {
        tokio::select! {
            biased;
            () = sleep_until(receive_by) => anyhow::bail!("Central realtime listener timed out"),
            message = socket.next() => {
                let Some(message) = message else { return Ok(()) };
                receive_by = Instant::now() + RECEIVE_TIMEOUT;
                match message? {
                    ClientMessage::Text(command) => match serde_json::from_str(command.as_str())? {
                        Assignment::Fetch(job) => {
                            trace!(job = %job.id, interval = ?job.interval, "Received realtime fetch assignment");
                            relay.start(&mut jobs, job);
                        },
                        Assignment::Cancel => {
                            debug!(assignments = jobs.len(), "Received realtime fetch cancellation");
                            jobs.abort_all();
                        },
                    },
                    ClientMessage::Ping(_) => {
                        // Tungstenite queues a Pong when it reads a Ping.
                        timeout(SEND_TIMEOUT, socket.flush()).await??;
                    },
                    ClientMessage::Close(_) => return Ok(()),
                    _ => {},
                }
            },
            Some(result) = jobs.join_next() => {
                if let Ok((job, outcome)) = result {
                    let message = match outcome {
                        Outcome::Feed(feed) => {
                            let mut bytes = Vec::with_capacity(JobId::BYTES + feed.len());
                            bytes.extend_from_slice(&job.to_be_bytes());
                            bytes.extend_from_slice(&feed);
                            ClientMessage::Binary(bytes.into())
                        },
                        Outcome::Failed(failure) => ClientMessage::Text(serde_json::to_string(&failure)?.into()),
                    };
                    let message_bytes = message.len();
                    let started = Instant::now();
                    timeout(SEND_TIMEOUT, socket.send(message)).await??;
                    trace!(%job, message_bytes, elapsed = ?started.elapsed(), "Sent realtime fetch result to central");
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        io,
        sync::{Arc, Mutex},
        time::Duration,
    };

    use clap::Parser as _;
    use prost::Message as _;
    use tokio::{
        net::TcpListener,
        sync::{mpsc, watch},
        task::JoinHandle,
        time::timeout,
    };
    use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

    use super::{PATH, SocketAddr, request, router, run_worker, worker_session};
    use crate::{
        cli::{CliCommands, Config},
        proto::gtfs_realtime::{
            data::transit_realtime::{FeedHeader, FeedMessage},
            workers::{Pool, Settings},
        },
    };

    #[derive(Clone, Default)]
    struct LogBuffer(Arc<Mutex<Vec<u8>>>);

    impl io::Write for LogBuffer {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().expect("log buffer").write(buf)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    async fn fake_upstream() -> (url::Url, mpsc::UnboundedReceiver<()>, JoinHandle<()>) {
        let feed_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("feed listener");
        let feed_url = format!(
            "http://{}/feed",
            feed_listener.local_addr().expect("feed address")
        )
        .parse()
        .expect("feed URL");
        let (requests, hits) = mpsc::unbounded_channel();
        let upstream = tokio::spawn(async move {
            let router = axum::Router::new().route(
                "/feed",
                axum::routing::get(move || {
                    let requests = requests.clone();
                    async move {
                        requests.send(()).expect("test observes requests");
                        FeedMessage {
                            header: FeedHeader {
                                timestamp: Some(42),
                                ..Default::default()
                            },
                            ..Default::default()
                        }
                        .encode_to_vec()
                    }
                }),
            );
            axum::serve(feed_listener, router)
                .await
                .expect("feed server");
        });
        (feed_url, hits, upstream)
    }

    async fn spawn_central(pool: &Arc<Pool>) -> (SocketAddr, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("central listener");
        let address = listener.local_addr().expect("central address");
        let app = router("test-key", Arc::clone(pool));
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .expect("central server");
        });
        (address, server)
    }

    #[tokio::test]
    async fn central_rejects_a_wrong_key_and_an_invalid_name() {
        let settings = Settings {
            url: "http://127.0.0.1/feed".parse().expect("feed URL"),
            paused: true,
        };
        let (pool, _) = Pool::new(Duration::from_secs(10), settings, watch::channel(None).0);
        let pool = Arc::new(pool);
        let (central, server) = spawn_central(&pool).await;
        let url = format!("ws://{central}{PATH}");

        let status = |error| match error {
            tokio_tungstenite::tungstenite::Error::Http(response) => response.status(),
            error => panic!("expected HTTP rejection, got {error}"),
        };
        let error = connect_async(url.as_str().into_client_request().expect("request"))
            .await
            .expect_err("key is required");
        assert_eq!(status(error), 401);

        let name = "a".repeat(65).parse().expect("header value");
        let mut invalid_name = request(&url, "test-key", None).expect("request");
        invalid_name.headers_mut().insert(super::NAME_HEADER, name);
        let error = connect_async(invalid_name)
            .await
            .expect_err("invalid name is rejected");
        assert_eq!(status(error), 400);

        assert!(pool.scheduler().await.worker_list().is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn worker_fetches_from_its_configured_url() {
        let logs = LogBuffer::default();
        let writer = logs.clone();
        let trace = tracing_subscriber::fmt()
            .with_env_filter("zet_live::proto::gtfs_realtime::workers=trace")
            .with_writer(move || writer.clone())
            .finish();
        let _guard = tracing::subscriber::set_default(trace);
        let (assigned_url, mut assigned_hits, assigned_upstream) = fake_upstream().await;
        let (mut override_url, mut override_hits, override_upstream) = fake_upstream().await;
        override_url.set_query(Some("token=example-secret"));
        let (feed, mut snapshots) = watch::channel(None);
        let (pool, _) = Pool::new(
            Duration::from_secs(10),
            Settings {
                url: assigned_url,
                paused: false,
            },
            feed,
        );
        let pool = Arc::new(pool);
        let scheduler = tokio::spawn(Arc::clone(&pool).run());
        let (central, server) = spawn_central(&pool).await;
        let central_url = format!("ws://{central}");
        let config = Config::try_parse_from([
            "zet-live",
            "worker",
            "--central-url",
            &central_url,
            "--protobuf-ingest-api-key",
            "test-key",
            "--realtime-url",
            override_url.as_str(),
            "--name",
            "test worker",
        ])
        .expect("worker configuration accepts a realtime URL");
        let CliCommands::Worker(config) = config.cmd else {
            panic!("expected worker command")
        };

        assert!(!format!("{config:?}").contains("example-secret"));

        let worker = tokio::spawn(async move { run_worker(&config).await.expect("worker runs") });
        timeout(Duration::from_secs(2), snapshots.changed())
            .await
            .expect("snapshot deadline")
            .expect("feed is open");
        assert_eq!(override_hits.try_recv(), Ok(()));
        let roster =
            serde_json::to_value(pool.scheduler().await.worker_list()).expect("worker list JSON");
        assert_eq!(roster[0]["name"], "test worker");
        assert_eq!(
            assigned_hits.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        );

        let bytes = logs.0.lock().expect("log buffer");
        let output = String::from_utf8_lossy(&bytes);
        assert!(output.contains("Connected to central"));
        assert!(output.contains("Received realtime feed response"));
        assert!(output.contains("Sent realtime fetch result to central"));
        assert!(!output.contains("test-key"));
        assert!(!output.contains("example-secret"));
        drop(bytes);

        for task in [
            worker,
            server,
            scheduler,
            assigned_upstream,
            override_upstream,
        ] {
            task.abort();
        }
    }

    #[tokio::test]
    async fn authenticated_worker_relays_the_feed_and_pause_stops_polling() {
        let (feed_url, mut hits, upstream) = fake_upstream().await;
        let (feed, mut snapshots) = watch::channel(None);
        let settings = Settings {
            url: feed_url,
            paused: true,
        };
        let (pool, _) = Pool::new(Duration::from_millis(200), settings.clone(), feed);
        let pool = Arc::new(pool);
        let scheduler = tokio::spawn(Arc::clone(&pool).run());
        let (central, server) = spawn_central(&pool).await;
        let url = format!("ws://{central}{PATH}");

        assert!(pool.scheduler().await.worker_list().is_empty());

        let (socket, _) = connect_async(request(&url, "test-key", None).expect("request"))
            .await
            .expect("worker connects");
        let worker = tokio::spawn(async move {
            worker_session(socket, &super::Relay::default())
                .await
                .expect("worker session");
        });
        assert!(
            timeout(Duration::from_millis(250), hits.recv())
                .await
                .is_err()
        );
        let roster =
            serde_json::to_value(pool.scheduler().await.worker_list()).expect("worker list JSON");
        assert_eq!(
            roster,
            serde_json::json!([{ "id": 1, "name": null, "kind": "remote", "address": "127.0.0.1", "status": "paused", "nextFetchAt": null }])
        );

        pool.update_settings(Settings {
            paused: false,
            ..settings.clone()
        })
        .await;
        timeout(Duration::from_secs(2), snapshots.changed())
            .await
            .expect("snapshot deadline")
            .expect("feed is open");
        assert_eq!(
            snapshots
                .borrow()
                .as_ref()
                .expect("feed")
                .header
                .timestamp(),
            42
        );

        let roster =
            serde_json::to_value(pool.scheduler().await.worker_list()).expect("worker list JSON");
        assert!(roster[0]["nextFetchAt"].is_string());

        pool.update_settings(settings).await;
        while hits.try_recv().is_ok() {}
        assert!(
            timeout(Duration::from_millis(350), hits.recv())
                .await
                .is_err()
        );
        worker.abort();
        timeout(Duration::from_secs(2), async {
            while !pool.scheduler().await.worker_list().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("closed connection removed");
        for task in [server, scheduler, upstream] {
            task.abort();
        }
    }
}
